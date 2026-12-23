import { agent, client, PROTOCOL_VERSION, type AnyMessage, type ClientConnection, type RequestPermissionResponse, type Stream } from '@agentclientprotocol/sdk';
import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { until } from './double.ts';

type Wired = AnyMessage & { id?: unknown; method?: string; result?: unknown };

const ALLOWED: RequestPermissionResponse = { outcome: { outcome: 'selected', optionId: 'allow' } };

interface Pipe {
  toAdapter: Wired[];
  fromAdapter: Wired[];
  send(message: Wired): Promise<void>;
  attach(hearing: (message: Wired) => void): void;
}

function adapterPipe(): Pipe {
  const inward = new TransformStream<AnyMessage, AnyMessage>();
  const outward = new TransformStream<AnyMessage, AnyMessage>();
  agent({ name: 'adapter' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', () => ({ sessionId: 'session-1' }))
    .onRequest('session/set_mode', () => new Promise(() => undefined))
    .onRequest('session/prompt', async ({ params, client: asking }) => {
      const { outcome } = await asking.request('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'call-1' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      return { stopReason: 'end_turn', _meta: { outcome } };
    })
    .connect({ readable: inward.readable, writable: outward.writable });
  const writer = inward.writable.getWriter();
  const pipe: Pipe = {
    toAdapter: [],
    fromAdapter: [],
    send: (message) => {
      pipe.toAdapter.push(message);
      return writer.write(message);
    },
    attach: (hearing) => {
      heard = hearing;
    },
  };
  let heard: (message: Wired) => void = () => undefined;
  void outward.readable.pipeTo(
    new WritableStream({
      write: (message) => {
        pipe.fromAdapter.push(message);
        heard(message);
      },
    }),
  );
  return pipe;
}

function streamOf(pipe: Pipe): Stream {
  return {
    readable: new ReadableStream({ start: (controller) => pipe.attach((message) => controller.enqueue(message)) }),
    writable: new WritableStream({ write: (message) => pipe.send(message) }),
  };
}

async function openTurn(): Promise<{ pipe: Pipe; prompt: Wired; permission: Wired }> {
  const pipe = adapterPipe();
  const first = client({ name: 'first' })
    .onRequest('session/request_permission', () => new Promise(() => undefined))
    .connect(streamOf(pipe));
  await first.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  await first.agent.request('session/new', { cwd: '/', mcpServers: [] });
  first.agent.request('session/prompt', { sessionId: 'session-1', prompt: [] }).catch(() => undefined);
  const permission = await until(() => pipe.fromAdapter.find(({ method }) => method === 'session/request_permission'));
  pipe.attach(() => undefined);
  first.close();
  return { pipe, prompt: pipe.toAdapter.find(({ method }) => method === 'session/prompt')!, permission };
}

function next(stream: Stream): { connection: ClientConnection; asked: unknown[] } {
  const asked: unknown[] = [];
  const connection = client({ name: 'next' })
    .onRequest('session/request_permission', ({ params }) => {
      asked.push(params.toolCall.toolCallId);
      return ALLOWED;
    })
    .connect(stream);
  return { connection, asked };
}

it('reads the takeover of the SDK the Kit pins', async () => {
  const manifest = JSON.parse(await readFile(new URL('../node_modules/@agentclientprotocol/sdk/package.json', import.meta.url), 'utf8')) as { version: string };
  expect(manifest.version).toBe('2.4.0');
});

it("adopts neither an earlier connection's open permission request nor its open prompt: the next connection is never asked, and drops the prompt's answer", async () => {
  const { pipe, prompt, permission } = await openTurn();
  const dropped = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { connection, asked } = next(streamOf(pipe));

  await pipe.send({ jsonrpc: '2.0', id: permission.id, result: ALLOWED } as Wired);

  await until(() => dropped.mock.calls.length > 0);
  expect(dropped.mock.calls).toEqual([['Got response to unknown request', prompt.id]]);
  expect(asked).toEqual([]);
  expect(connection.signal.aborted).toBe(false);
  dropped.mockRestore();
});

it("takes the open prompt's answer for that of a request of its own which drew the same id, since each connection counts its ids from 0", async () => {
  const { pipe, prompt, permission } = await openTurn();
  const { connection } = next(streamOf(pipe));
  const answers = [0, 1, 2].map(() => connection.agent.request('session/set_mode', { sessionId: 'session-1', modeId: 'mode' }));
  await until(() => pipe.toAdapter.filter(({ method }) => method === 'session/set_mode')[2]);
  expect(pipe.toAdapter.filter(({ method }) => method === 'session/set_mode').map(({ id }) => id)).toEqual([0, 1, 2]);
  expect(prompt.id).toBe(2);

  await pipe.send({ jsonrpc: '2.0', id: permission.id, result: ALLOWED } as Wired);

  expect(await answers[2]).toMatchObject({ stopReason: 'end_turn' });
});

it("answers the open permission request and receives the open prompt's answer where the stream below it hands it the request again, holds back a prompt of its own in the open one's place, and keeps its ids apart from the earlier connection's", async () => {
  const { pipe, prompt, permission } = await openTurn();
  let carried: unknown;
  const { connection, asked } = next({
    readable: new ReadableStream({
      start: (controller) => {
        controller.enqueue(permission);
        pipe.attach((message) => {
          if (message.method !== undefined) controller.enqueue(message);
          else controller.enqueue({ ...message, id: message.id === prompt.id ? carried : Number(String(message.id).slice('next-'.length)) } as Wired);
        });
      },
    }),
    writable: new WritableStream({
      write: async (message: Wired) => {
        if (message.method === undefined || message.id === undefined) return pipe.send(message);
        if (message.method === 'session/prompt') carried = message.id;
        else await pipe.send({ ...message, id: `next-${message.id}` } as Wired);
      },
    }),
  });

  const answer = await connection.agent.request('session/prompt', { sessionId: 'session-1', prompt: [] });

  expect(answer).toEqual({ stopReason: 'end_turn', _meta: { outcome: ALLOWED.outcome } });
  expect(asked).toEqual(['call-1']);
  expect(pipe.toAdapter.filter(({ method }) => method === 'session/prompt')).toEqual([prompt]);
  expect(pipe.toAdapter.filter(({ id, method }) => method === undefined && id === permission.id)).toEqual([{ jsonrpc: '2.0', id: permission.id, result: ALLOWED }]);
  expect(await connection.agent.request('session/new', { cwd: '/', mcpServers: [] })).toEqual({ sessionId: 'session-1' });
});
