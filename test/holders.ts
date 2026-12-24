import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HandedOver } from '../src/planned-restart.ts';
import { until, type Received } from './double.ts';
import { hostKit, opened, type Hosted, type Hosting } from './environment.ts';
import { runKit, stop } from './kit.ts';

const HOLDERS = 'process-holders';

export const CLAUDE = 'claude-agent-acp';
export const CODEX = 'codex-acp';
export const GROK = 'grok-build';

export async function hostedOn(harness: string, hosting: Hosting = {}): Promise<Hosted> {
  const hosted = await hostKit([{ harness }], hosting);
  await opened(hosted);
  return hosted;
}

export function claude(hosting: Hosting = {}): Promise<Hosted> {
  return hostedOn(CLAUDE, hosting);
}

export function ended(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

export async function gate(hosted: Hosted, name: string): Promise<void> {
  await writeFile(join(hosted.home, name), '');
}

interface Named {
  pid: number;
  socket: string;
  log: string;
}

export function holdersOf(home: string): Named[] {
  return readdirSync('/proc').flatMap((entry) => {
    if (!/^\d+$/.test(entry)) return [];
    let command: string[];
    try {
      command = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0');
    } catch {
      return [];
    }
    const log = command.findIndex((argument) => argument.startsWith(`${join(home, HOLDERS)}/`));
    return log === -1 ? [] : [{ pid: Number(entry), socket: command[log - 1]!, log: command[log]! }];
  });
}

export async function endHolders(home: string): Promise<void> {
  for (const { pid } of holdersOf(home)) stop(pid);
  await until(() => holdersOf(home).length === 0);
}

async function logsOf(home: string): Promise<string[]> {
  const entries = await readdir(join(home, HOLDERS), { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map(({ name }) => name);
}

export async function streamsOf(home: string): Promise<string[]> {
  const folder = createHash('sha256').update(realpathSync(home)).digest('hex').slice(0, 12);
  const sockets = await readdir(join('/tmp', `hk-${process.geteuid!()}`, folder)).catch(() => []);
  return sockets.filter((name) => name.endsWith('.stream'));
}

export async function noneHeld(home: string): Promise<void> {
  await until(async () => holdersOf(home).length === 0 && (await logsOf(home)).length === 0);
}

export async function held(hosted: Hosted): Promise<Named & { entries: string[] }> {
  const [holder] = holdersOf(hosted.home);
  return { ...holder!, entries: (await readFile(holder!.log, 'utf8')).trimEnd().split('\n') };
}

export function record(home: string): HandedOver[] {
  const text = readFileSync(join(home, 'planned-restart'), 'utf8');
  return text === '' ? [] : (JSON.parse(text) as HandedOver[]);
}

export async function stopped(hosted: Hosted): Promise<void> {
  process.kill(hosted.kit.pid, 'SIGTERM');
  await hosted.kit.exited;
}

export async function started(hosted: Hosted): Promise<void> {
  const opened = hosted.house.connections.length;
  hosted.kit = runKit(['resident'], hosted.environment, hosted.node);
  await until(() => hosted.house.connections.length > opened);
}

export async function next(hosted: Hosted, meanwhile: () => unknown = () => undefined): Promise<void> {
  await stopped(hosted);
  await meanwhile();
  await started(hosted);
}

export async function killed(hosted: Hosted, ...agentSessions: string[]): Promise<void> {
  for (const session_id of agentSessions.length === 0 ? ['agent-session-1'] : agentSessions) hosted.call({ kind: 'kill', session_id });
  await noneHeld(hosted.home);
}
