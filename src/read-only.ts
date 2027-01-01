import { chmodSync, renameSync, statSync, type Dirent } from 'node:fs';
import { chmod, cp, lstat, mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { roomsFolder } from './home.ts';
import { present, within } from './workspace.ts';

const WRITES = 0o222;
const OWNER_WRITES = 0o200;
const PERMISSIONS = 0o777;

const lifts = new Map<string, number>();

export function asRoot(): boolean {
  return process.getuid!() === 0;
}

function lift(folder: string): boolean {
  if (asRoot()) return false;
  const count = lifts.get(folder) ?? 0;
  if (count === 0) {
    const found = statSync(folder, { throwIfNoEntry: false });
    if (found === undefined || (found.mode & OWNER_WRITES) !== 0) return false;
    chmodSync(folder, (found.mode & PERMISSIONS) | OWNER_WRITES);
  }
  lifts.set(folder, count + 1);
  return true;
}

function lower(folder: string): void {
  const count = lifts.get(folder)! - 1;
  if (count > 0) {
    lifts.set(folder, count);
    return;
  }
  lifts.delete(folder);
  const found = statSync(folder, { throwIfNoEntry: false });
  if (found !== undefined) chmodSync(folder, found.mode & PERMISSIONS & ~WRITES);
}

function governed(folder: string): boolean {
  return !asRoot() && within(folder, roomsFolder());
}

async function lifted<T>(folder: string, work: (marked: boolean) => Promise<T>): Promise<T> {
  const marked = lift(folder);
  try {
    return await work(marked || governed(folder));
  } finally {
    if (marked) lower(folder);
  }
}

async function permitted(path: string, next: (mode: number) => number, whole: boolean): Promise<void> {
  const found = await present(path);
  if (found === null || found.isSymbolicLink()) return;
  const mode = found.mode & PERMISSIONS;
  if (next(mode) !== mode) {
    await chmod(path, next(mode)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPERM') throw error;
    });
  }
  if (whole && found.isDirectory()) for (const name of await readdir(path).catch(() => [])) await permitted(join(path, name), next, true);
}

export function mark(path: string, whole: boolean): Promise<void> {
  return permitted(path, (mode) => mode & ~WRITES, whole);
}

export function freed(path: string): Promise<void> {
  return permitted(path, (mode) => mode | OWNER_WRITES, true);
}

export async function folderMade(folder: string, mode = PERMISSIONS): Promise<void> {
  if ((await stat(folder).catch(() => null))?.isDirectory()) return;
  await folderMade(dirname(folder), mode);
  await lifted(dirname(folder), async (marked) => {
    await mkdir(folder, { recursive: true, mode });
    if (marked) await mark(folder, false);
  });
}

async function listed(path: string): Promise<string[]> {
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  const shown = await Promise.all(
    entries.map(async (entry) => {
      const at = join(entry.parentPath, entry.name);
      return `${at.slice(path.length)} ${entry.isFile() ? (await lstat(at)).size : entry.isDirectory() ? 'folder' : 'link'}`;
    }),
  );
  return shown.sort();
}

async function moved(source: string, target: string): Promise<void> {
  try {
    await rename(source, target);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  const copy = `${target}.moving`;
  await dropped(copy);
  try {
    await cp(source, copy, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    const folder = (await lstat(source)).isDirectory();
    if (folder && JSON.stringify(await listed(source)) !== JSON.stringify(await listed(copy))) {
      throw new Error(`${source} could not be copied to ${target} whole`);
    }
  } catch (error) {
    await dropped(copy);
    throw error;
  }
  await rename(copy, target);
  await dropped(source);
}

export async function put(source: string, target: string): Promise<void> {
  await folderMade(dirname(target));
  await lifted(dirname(target), (marked) =>
    lifted(dirname(source), async () => {
      if (marked) await mark(source, true);
      const folder = (await lstat(source)).isDirectory();
      if (folder && !asRoot()) await permitted(source, (mode) => mode | OWNER_WRITES, false);
      await moved(source, target);
      if (folder && marked) await mark(target, false);
    }),
  );
}

export async function dropped(path: string): Promise<void> {
  const found = await present(path);
  if (found === null) return;
  await lifted(dirname(path), async () => {
    if (found.isDirectory()) await freed(path);
    await rm(path, { recursive: true, force: true });
  });
}

export interface Exchange {
  target: string;
  source: string | null;
  aside: string;
}

// Folders that change places in one run of renames, so whoever looks finds all the earlier ones or all the new ones.
export async function exchanged(changes: readonly Exchange[]): Promise<void> {
  const marked = new Set<string>();
  const standing = new Set<string>();
  const writable = (path: string) => (asRoot() ? Promise.resolve() : permitted(path, (mode) => mode | OWNER_WRITES, false));
  for (const { target, source } of changes) {
    if ((await present(target)) !== null) {
      standing.add(target);
      await writable(target);
    }
    if (source === null) continue;
    await folderMade(dirname(target));
    await lifted(dirname(target), async (under) => {
      if (!under) return;
      marked.add(target);
      await mark(source, true);
    });
    await writable(source);
  }
  const left = [...changes];
  const lifts = [...new Set(changes.flatMap(({ target, aside }) => [dirname(target), dirname(aside)]))].filter(lift);
  try {
    for (const { target, source, aside } of changes) {
      if (standing.has(target)) renameSync(target, aside);
      if (source !== null) renameSync(source, target);
      left.shift();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  } finally {
    lifts.forEach(lower);
  }
  for (const { target, source } of left) {
    await dropped(target);
    if (source !== null) await put(source, target);
  }
  for (const { target, aside } of changes) {
    if (marked.has(target)) await mark(target, false);
    await dropped(aside);
  }
}

export async function emptyDropped(folder: string): Promise<boolean> {
  if ((await present(folder)) === null) return false;
  return lifted(dirname(folder), () => rmdir(folder).then(() => true, () => false));
}

export type Placement = 'stays' | 'opens' | 'moves';

export async function merged(
  from: string,
  to: string,
  placed: (source: string, entry: Dirent) => Placement = () => 'moves',
): Promise<void> {
  const found = await present(from);
  if (found === null || !found.isDirectory()) return;
  await folderMade(to, 0o700);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const placement = placed(source, entry);
    if (placement === 'stays') continue;
    const target = join(to, entry.name);
    const held = await present(target);
    if (held === null && placement === 'moves') await put(source, target);
    else if (entry.isDirectory() && (held === null || held.isDirectory())) await merged(source, target, placed);
    else await dropped(source);
  }
  await emptyDropped(from);
}
