import { existsSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { earlierPrefix, kitHome, oneFolder } from './home.ts';

// A release's Node.js, Kit package and adapters are about a hundred megabytes, so an hour carries them at thirty kilobytes a second, and a placement still running then has hung.
export const PLACEMENT_MS = 60 * 60_000;

function recorded(name: string): string | null {
  try {
    return readFileSync(join(kitHome(), name), 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function installCommand(): string | null {
  return recorded('install-command');
}

export function placedPrefix(): string {
  const prefix = process.env.HOUSE_KIT_PREFIX;
  if (prefix === undefined || prefix === '') throw new Error('this Kit process was not started by a launcher its installer placed');
  return resolve(prefix);
}

export function releaseDirectory(release: string): string {
  return join(placedPrefix(), 'releases', release);
}

export function installedHouse(): string {
  return join(earlierPrefix() ?? oneFolder(), 'bin', 'house');
}

export function inRelease(path: string): boolean {
  if (!process.env.HOUSE_KIT_PREFIX) return false;
  const releases = join(placedPrefix(), 'releases');
  return [releases, ...(existsSync(releases) ? [realpathSync(releases)] : [])].some((folder) => path.startsWith(folder + sep));
}

export function turnLink(): string | null {
  if (!process.env.HOUSE_KIT_PREFIX) return null;
  const waiting = join(placedPrefix(), 'placed');
  let release: string;
  try {
    release = readFileSync(waiting, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!existsSync(releaseDirectory(release))) {
    rmSync(waiting, { force: true });
    return null;
  }
  renameSync(waiting, join(placedPrefix(), 'current'));
  return release;
}

export function placedLink(folder: string, command: string): boolean {
  try {
    return readlinkSync(join(folder, command)) === join(oneFolder(), 'bin', command);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EINVAL') return false;
    throw error;
  }
}

export async function removePlacedLinks(command: string): Promise<void> {
  for (const folder of ['/usr/local/bin', join(homedir(), '.local', 'bin')]) {
    if (placedLink(folder, command)) await rm(join(folder, command), { force: true });
  }
}
