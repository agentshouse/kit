import { execFile } from 'node:child_process';
import { mkdir, readFile, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { kitHome, ownRooms, roomsFolder } from './home.ts';
import { asRoot } from './read-only.ts';
import { physical, present, within } from './workspace.ts';

const TRIED = '.rooms-tried';

const ran = promisify(execFile);
let attached = false;

export function heldRooms(): string {
  return attached ? ownRooms() : roomsFolder();
}

export function keepsCopies(): boolean {
  return !asRoot() || attached;
}

export function heldAt(path: string): string {
  return attached && within(path, roomsFolder()) ? join(ownRooms(), path.slice(roomsFolder().length)) : path;
}

export function shownAt(path: string): string {
  return within(path, ownRooms()) ? join(roomsFolder(), path.slice(ownRooms().length)) : path;
}

async function standing(folder: string): Promise<'read-only' | 'writable' | null> {
  const at = await physical(folder);
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').map((line) => line.split(' '));
  const found = mounts.findLast((fields) => fields[4]?.replace(/\\(\d{3})/g, (_escaped, code: string) => String.fromCharCode(parseInt(code, 8))) === at);
  if (found === undefined) return null;
  const [own, shown] = [await stat(ownRooms()), await stat(folder)];
  if (own.dev !== shown.dev || own.ino !== shown.ino) return null;
  return found[5]!.split(',').includes('ro') ? 'read-only' : 'writable';
}

export async function attachedHere(folder: string): Promise<boolean> {
  return (await standing(folder).catch(() => null)) !== null;
}

async function detached(folder: string): Promise<void> {
  if ((await standing(folder)) !== null) await ran('umount', ['--lazy', folder]);
}

async function attachedAt(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await ran('mount', ['--bind', '-o', 'ro', ownRooms(), folder]);
    if ((await standing(folder)) !== 'read-only') throw new Error('the system attached it writable');
  } catch (error) {
    await detached(folder);
    throw error;
  }
}

async function tried(): Promise<void> {
  const folder = join(kitHome(), TRIED);
  if ((await present(folder)) !== null) await detached(folder);
  try {
    await attachedAt(folder);
    await detached(folder);
  } finally {
    await rmdir(folder);
  }
}

export async function attachRooms(cleared: (folder: string) => Promise<void>): Promise<void> {
  const [own, shown] = [ownRooms(), roomsFolder()];
  attached = false;
  try {
    if (process.platform !== 'linux') throw new Error('this system has no read-only mount of a folder');
    if (own === shown) throw new Error('the workspace is Kit home');
    await mkdir(own, { recursive: true, mode: 0o700 });
    await mkdir(shown, { recursive: true, mode: 0o700 });
    if ((await standing(shown)) !== 'read-only') {
      await tried();
      await detached(shown);
      await cleared(shown);
      await attachedAt(shown);
    }
    attached = true;
  } catch (error) {
    const { stderr = '', message } = error as Error & { stderr?: string };
    const cause = stderr.trim() || message;
    process.stderr.write(`kit: Kit runs as root and could not attach the Rooms' files read-only at ${shown}, so this computer keeps no Local copy: ${cause}\n`);
  }
}

export async function detachRooms(root: string): Promise<void> {
  const folder = join(root, 'rooms');
  if (!asRoot() || process.platform !== 'linux' || (await present(folder)) === null || (await present(ownRooms())) === null) return;
  await detached(folder);
  attached = false;
}
