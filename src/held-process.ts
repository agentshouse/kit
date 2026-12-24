import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rm, rmdir } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connected } from './bridge-wait.ts';
import type { Message } from './events.ts';
import { KIT_RELEASE } from './harnesses.ts';
import { entryOf, HOLDER_INTERFACE, type Entry, type HarnessEnd } from './holder-interface.ts';
import { kitHome, socketDirectory } from './home.ts';
import { holds, holdsNoMore, killTree, processNaming } from './kill.ts';
import { lines } from './lines.ts';

const HOLDERS = 'process-holders';

export interface Holder {
  socket: string;
  release: string;
}

export interface HeldCommand {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function idOf(holder: Holder): string {
  return basename(holder.socket, '.sock');
}

function logOf(holder: Holder): string {
  return join(kitHome(), HOLDERS, holder.release, `${idOf(holder)}.log`);
}

function endedWith(how: HarnessEnd, said: string): string {
  return 'unstarted' in how ? `the harness did not start: ${how.unstarted}` : `the harness exited with ${how.exited}${said === '' ? '' : `: ${said}`}`;
}

async function forget(holder: Holder): Promise<void> {
  await rm(logOf(holder), { force: true });
  await rm(holder.socket, { force: true });
}

export async function endHolder(holder: Holder): Promise<void> {
  const pid = processNaming(holder.socket);
  if (pid !== null) killTree({ pid });
  await forget(holder);
}

export async function heldNow(): Promise<Holder[]> {
  const folder = join(kitHome(), HOLDERS);
  const releases = await readdir(folder).catch(() => [] as string[]);
  await Promise.all(releases.filter((release) => release !== KIT_RELEASE).map((release) => rmdir(join(folder, release)).catch(() => undefined)));
  const held = await Promise.all(
    releases.map(async (release) => (await readdir(join(folder, release)).catch(() => [] as string[])).map((log) => ({ release, socket: join(socketDirectory(), `${basename(log, extname(log))}.sock`) }))),
  );
  return held.flat();
}

export type OwnEntry = { acted: number } & ({ message: Message } | { note: Record<string, any> });

export async function ownEntries(holder: Holder): Promise<{ own: OwnEntry[]; logged: number }> {
  const log = await open(logOf(holder));
  const own: OwnEntry[] = [];
  let logged = 0;
  for await (const line of log.readLines()) {
    if (logged++ === 0 || !(line.startsWith('>') || line.startsWith('n'))) continue;
    const { kind, acted, text } = entryOf(line);
    own.push({ acted, ...(kind === 'n' ? { note: JSON.parse(text) as Record<string, any> } : { message: JSON.parse(text) as Message }) });
  }
  return { own, logged: logged - 1 };
}

export class HeldProcess {
  readonly holder: Holder;
  readonly ended: Promise<string>;
  acted = 0;
  private readonly pid: number;
  private readonly socket: Socket;
  private readonly end: (cause: string) => void;
  private acting: Promise<void> = Promise.resolve();
  private runsOn = false;
  private said = '';

  private constructor(holder: Holder, pid: number, socket: Socket) {
    this.holder = holder;
    this.pid = pid;
    this.socket = socket;
    const { promise, resolve } = Promise.withResolvers<string>();
    this.ended = promise;
    this.end = resolve;
    holds(pid, [logOf(holder), holder.socket]);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      if (this.runsOn) return;
      holdsNoMore(pid, false);
      resolve('the process that held the harness ended');
      void forget(holder);
    });
  }

  static async start({ command, args, cwd, env }: HeldCommand): Promise<HeldProcess> {
    const holder = { socket: join(socketDirectory(), `${randomUUID()}.sock`), release: KIT_RELEASE };
    await mkdir(join(kitHome(), HOLDERS, holder.release), { recursive: true, mode: 0o700 });
    const main = fileURLToPath(new URL(`./process-holder${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
    const child = spawn(process.execPath, [main, holder.socket, logOf(holder), command, ...args], { cwd, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true });
    const early = await new Promise<string | null>((resolve) => {
      child.once('message', () => resolve(null));
      child.once('exit', (code, signal) => resolve(`its process holder ended with ${code ?? signal}`));
      child.once('error', (error) => resolve(error.message));
    });
    if (early !== null) {
      await forget(holder);
      throw new Error(`the harness did not start: ${early}`);
    }
    child.unref();
    const socket = await connected(holder.socket).catch(async (error: Error) => {
      await endHolder(holder);
      throw new Error(`the harness did not start: ${error.message}`);
    });
    return new HeldProcess(holder, child.pid!, socket);
  }

  static async attach(holder: Holder): Promise<HeldProcess> {
    const socket = await connected(holder.socket);
    const pid = processNaming(holder.socket);
    if (pid !== null) return new HeldProcess(holder, pid, socket);
    socket.destroy();
    throw new Error('its process holder is gone');
  }

  read(act: (entry: Entry, at: number) => void | Promise<void>, failed: (error: Error) => void): void {
    let spoken = false;
    const pending: string[] = [];
    const split = lines((line) => pending.push(line.slice(0, -1)));
    const take = async () => {
      for (const line of pending.splice(0)) {
        if (this.runsOn) return;
        if (!spoken) {
          const { interface: version } = JSON.parse(line) as { interface: unknown };
          if (version !== HOLDER_INTERFACE) throw new Error(`its process holder speaks interface ${String(version)}, and this Kit ${HOLDER_INTERFACE}`);
          spoken = true;
          continue;
        }
        const entry = entryOf(line);
        this.acted++;
        if (entry.kind === '!') this.said = entry.text.trim() || this.said;
        const acted = act(entry, this.acted);
        if (acted !== undefined) await acted;
        if (entry.kind === 'x') this.exited(JSON.parse(entry.text) as HarnessEnd);
      }
    };
    this.socket.setEncoding('utf8').on('data', (chunk: string) => {
      split(chunk);
      this.socket.pause();
      this.acting = take().then(() => void this.socket.resume(), failed);
    });
  }

  write(message: object, secret = false): void {
    this.send(`${secret ? '*' : '>'}${this.acted} ${JSON.stringify(message)}`);
  }

  note(note: object): void {
    this.send(`n${this.acted} ${JSON.stringify(note)}`);
  }

  async letGo(): Promise<void> {
    this.runsOn = true;
    await this.acting;
    holdsNoMore(this.pid, true);
    await new Promise<void>((resolve) => this.socket.end(resolve));
    this.socket.destroy();
  }

  kill(): void {
    killTree({ pid: this.pid });
  }

  private exited(how: HarnessEnd): void {
    this.end(endedWith(how, this.said));
    this.send('x');
  }

  private send(frame: string): void {
    if (this.socket.writable) this.socket.write(`${frame}\n`);
  }
}
