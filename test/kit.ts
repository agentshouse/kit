import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import { endHolders } from './holders.ts';

const HOUSE = fileURLToPath(new URL('../src/house-main.ts', import.meta.url));

export interface KitRun {
  pid: number;
  input: Writable;
  stdout(): string;
  stderr(): string;
  exited: Promise<number | null>;
}

export async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'kit-account-'));
  onTestFinished(() => cleared(directory));
  return directory;
}

async function writable(folder: string): Promise<void> {
  if (((await lstat(folder)).mode & 0o200) === 0) await chmod(folder, 0o755);
  for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await writable(join(folder, entry.name));
}

export async function unmarked(folder: string): Promise<void> {
  await writable(folder);
  for (const file of await filesUnder(folder)) if (((await lstat(file)).mode & 0o200) === 0) await chmod(file, 0o644);
}

export async function cleared(folder: string): Promise<void> {
  await chmod(dirname(folder), 0o755).catch(() => undefined);
  await writable(folder).catch(() => undefined);
  await rm(folder, { recursive: true, force: true, maxRetries: 10 });
}

export async function temporaryHome(): Promise<string> {
  const home = join(await temporaryDirectory(), '.agents', 'house');
  await mkdir(home, { recursive: true, mode: 0o700 });
  onTestFinished(() => endHolders(home));
  return home;
}

export function accountOf(home: string): string {
  return dirname(dirname(home));
}

export function runKit(argv: string[], environment: Record<string, string>, node: string[] = []): KitRun {
  const child = spawn(process.execPath, [...node, HOUSE, ...argv], {
    env: { ...process.env, ...environment },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  return { pid: child.pid!, input: child.stdin, stdout: () => stdout, stderr: () => stderr, exited };
}

export async function fakeBin(home: string): Promise<string> {
  const bin = join(home, 'bin');
  await mkdir(bin, { recursive: true });
  for (const tool of ['curl']) {
    await writeFile(join(bin, tool), `#!/bin/sh\nexec ${process.execPath} ${fileURLToPath(new URL(`./${tool}.ts`, import.meta.url))} "$@"\n`);
    await chmod(join(bin, tool), 0o755);
  }
  return placeKit(bin);
}

export async function placeKit(bin: string): Promise<string> {
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'house'), `#!/bin/sh\nexec ${process.execPath} ${HOUSE} "$@"\n`);
  await chmod(join(bin, 'house'), 0o755);
  return `${bin}:${process.env.PATH}`;
}

export const HOST_KEY = 'SHA256:kOo3WBbkkD4lemUHYroV3Ndz9eyygFTzdlqlS/+yLlE';

export async function placeHostKey(home: string): Promise<void> {
  const keygen = join(home, 'bin', 'ssh-keygen');
  await writeFile(
    keygen,
    `#!/bin/sh\n[ "$*" = "-l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub" ] || exit 1\necho "256 ${HOST_KEY} root@guest (ED25519)"\n`,
  );
  await chmod(keygen, 0o755);
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function stop(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

export async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

export async function textsUnder(directory: string): Promise<(readonly [file: string, text: string])[]> {
  for (;;) {
    const files = await filesUnder(directory);
    const texts = await Promise.all(
      files.map((file) =>
        readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        }),
      ),
    );
    if (!texts.includes(null)) return files.map((file, index) => [file, texts[index]!] as const);
  }
}

export async function entriesUnder(directory: string): Promise<string[]> {
  return (await readdir(directory, { recursive: true })).sort();
}
