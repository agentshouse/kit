import { execFileSync, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';

const LISTING_BYTES = 1 << 28;
const GONE = new Set(['ENOENT', 'ESRCH']);

function failure(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? '';
}

function listed(environment: boolean): Map<number, { parent: number; command: string }> {
  const found = new Map<number, { parent: number; command: string }>();
  const output = execFileSync('ps', [environment ? '-AEww' : '-Aww', '-o', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    maxBuffer: LISTING_BYTES,
  });
  for (const line of output.split('\n')) {
    const fields = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line);
    if (fields !== null) found.set(Number(fields[1]), { parent: Number(fields[2]), command: fields[3]! });
  }
  return found;
}

function parents(): Map<number, number> {
  if (process.platform === 'darwin') return new Map([...listed(false)].map(([pid, { parent }]) => [pid, parent]));
  const found = new Map<number, number>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      found.set(Number(entry), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch (error) {
      if (!GONE.has(failure(error))) throw error;
    }
  }
  return found;
}

const holders = new Map<number, string[]>();
const letGo = new Set<number>();

function descendants(roots: number[]): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, parent] of parents()) children.set(parent, [...(children.get(parent) ?? []), pid]);
  const tree: number[] = [];
  const pending = roots.flatMap((root) => children.get(root) ?? []);
  while (pending.length > 0) {
    const pid = pending.pop()!;
    if (letGo.has(pid)) continue;
    tree.push(pid);
    pending.push(...(children.get(pid) ?? []));
  }
  return tree;
}

function marked(marker: string): number[] {
  if (process.platform === 'darwin') {
    return [...listed(true)].filter(([, { command }]) => ` ${command} `.includes(` ${marker} `)).map(([pid]) => pid);
  }
  return readdirSync('/proc')
    .filter((entry) => /^\d+$/.test(entry) && carries(entry, marker))
    .map(Number);
}

function read(pid: string, name: string): string | null {
  try {
    return readFileSync(`/proc/${pid}/${name}`, 'utf8');
  } catch (error) {
    if (GONE.has(failure(error)) || failure(error) === 'EACCES') return null;
    throw error;
  }
}

function carries(pid: string, marker: string): boolean {
  return (read(pid, 'environ') ?? '').split('\0').includes(marker);
}

function killAll(pids: number[]): void {
  for (const pid of pids) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch {}
    }
  }
}

export function killTree(child: Pick<ChildProcess, 'pid'>): void {
  killAll([child.pid!, ...descendants([child.pid!])]);
}

export function killMarked(marker: string): void {
  const pids = marked(marker);
  killAll([...pids, ...descendants(pids)]);
}

export function holds(pid: number, files: string[]): void {
  holders.set(pid, files);
}

export function holdsNoMore(pid: number, runsOn: boolean): boolean {
  if (runsOn) letGo.add(pid);
  return holders.delete(pid);
}

export function killDescendants(): void {
  const held = [...holders.keys()];
  killAll([...held, ...descendants([process.pid, ...held])]);
  for (const file of [...holders.values()].flat()) rmSync(file, { force: true });
  holders.clear();
}

export function processNaming(argument: string): number | null {
  if (process.platform === 'darwin') return [...listed(false)].find(([, { command }]) => command.includes(argument))?.[0] ?? null;
  for (const entry of readdirSync('/proc')) {
    if (/^\d+$/.test(entry) && (read(entry, 'cmdline') ?? '').split('\0').includes(argument)) return Number(entry);
  }
  return null;
}
