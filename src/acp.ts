import {
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientApp,
  type ClientConnection,
  type InitializeResponse,
} from '@agentclientprotocol/sdk';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { HeldProcess, type HeldCommand } from './held-process.ts';
import { heldStream } from './held-stream.ts';
import { HARNESSES, KIT_RELEASE, PLAIN_LAUNCH, adapterCommand, harnessEnvironment, type Launch } from './harnesses.ts';
import type { Message } from './events.ts';
import { killTree } from './kill.ts';
import { connectionTakes, type Events, type HarnessStream, type MessageStream } from './messages.ts';

export interface Adapter {
  connection: ClientConnection;
  initialized: InitializeResponse;
  held: HeldProcess | null;
  exited: Promise<string>;
  lost: Promise<string>;
  kill(): void;
  retire(): void;
  gone(): boolean;
  killed(): boolean;
}

export interface HarnessProcess {
  stream(events: Events): MessageStream;
  ended: Promise<string>;
  kill(): void;
}

const RETIRED = 'the harness was retired';

const SIGNED_OUT = RequestError.authRequired().code;

export function signedOut(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === SIGNED_OUT;
}

function childProcess({ command, args, cwd, env }: HeldCommand): HarnessProcess {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });
  const ended = new Promise<string>((resolve) => {
    child.on('error', (error) => resolve(`the harness did not start: ${error.message}`));
    child.on('exit', (code, signal) => {
      const last = stderr.trim().split('\n').at(-1);
      resolve(`the harness exited with ${code ?? signal}${last ? `: ${last}` : ''}`);
    });
  });
  const stream = (): MessageStream => {
    const own = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    return {
      writable: own.writable,
      readable: own.readable.pipeThrough(
        new TransformStream({
          transform(message, controller) {
            if (connectionTakes(message as Message)) controller.enqueue(message);
          },
        }),
      ),
    };
  };
  const kill = () => {
    if (child.pid !== undefined) killTree(child);
  };
  return { stream, ended, kill };
}

export function heldProcess(held: HeldProcess, harness: HarnessStream): HarnessProcess {
  return { stream: (events) => heldStream(held, events, harness), ended: held.ended, kill: () => held.kill() };
}

export type Connected = Omit<Adapter, 'initialized' | 'held'>;

export function connected(process: HarnessProcess, app: ClientApp, events: Events): Connected {
  let owned = true;
  let retired = false;
  let killed = false;
  let gone = false;
  const connection = app.connect(process.stream((message) => (owned ? events(message) : null)));
  const { promise: lost, resolve: lose } = Promise.withResolvers<string>();
  const exited = process.ended.then((cause) => {
    gone = true;
    if (owned) lose(cause);
    owned = false;
    connection.close(new Error(cause));
    return cause;
  });
  const retire = () => {
    owned = false;
    if (retired) return;
    retired = true;
    process.kill();
    connection.close(new Error(RETIRED));
  };
  const kill = () => {
    killed = true;
    process.kill();
  };
  return { connection, exited, lost, kill, retire, gone: () => gone, killed: () => killed };
}

export async function startAdapter(
  kind: string,
  harness: string,
  cwd: string,
  app: ClientApp,
  events: Events = () => null,
  added: Record<string, string> = {},
  signal?: AbortSignal,
  fullAccess = false,
  launch: Launch = PLAIN_LAUNCH,
  work: HarnessStream | null = null,
): Promise<Adapter> {
  const adapter = HARNESSES[kind]!.adapter;
  const command: HeldCommand = {
    command: adapter === null ? harness : adapterCommand(kind),
    args: HARNESSES[kind]!.args(fullAccess),
    cwd,
    env: { ...(await harnessEnvironment(kind)), ...(adapter === null ? {} : { ...adapter.env(launch), [adapter.executable]: harness }), ...added },
    stream: HARNESSES[kind]!.stream,
  };
  const held = work === null ? null : await HeldProcess.start(command);
  const running = connected(held === null ? childProcess(command) : heldProcess(held, work!), app, events);
  if (signal?.aborted === true) running.retire();
  else signal?.addEventListener('abort', running.retire, { once: true });
  void running.exited.then(() => signal?.removeEventListener('abort', running.retire));
  try {
    const initialized = await running.connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(launch.unable ? {} : { elicitation: { form: {} } }),
        session: { compaction: {}, notices: {} },
        _meta: { jetbrains: { air: { version: 1, capabilities: HARNESSES[kind]!.air } } },
      },
      clientInfo: { name: '@agentshouse/kit', version: KIT_RELEASE },
    });
    return { ...running, held, initialized };
  } catch (error) {
    running.retire();
    throw error;
  }
}
