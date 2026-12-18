import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeRoomPath } from '@agentshouse/mdmodel';
import { kitHome, setAsideFolder } from './home.ts';
import { emptied, keptFile } from './manifest.ts';
import { emptyDropped, freed, put } from './read-only.ts';

const UNTOLD = join('local-copies', 'set-aside');
const NAMED = 20;

export interface SetAside {
  room_ref: string | null;
  handle: string;
  folder: string;
  files: string[];
}

async function timeFolder(handle: string): Promise<string> {
  const time = join(setAsideFolder(), handle, new Date().toISOString().replaceAll(':', '-'));
  await mkdir(dirname(time), { recursive: true, mode: 0o700 });
  for (let count = 1; ; count++) {
    const folder = count === 1 ? time : `${time} ${count}`;
    const made = await mkdir(folder, { mode: 0o700 }).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return false;
        throw error;
      },
    );
    if (made) return folder;
  }
}

export async function setAside(room: { ref: string | null; handle: string }, from: string, names: readonly string[], answered = true): Promise<string[]> {
  if (names.length === 0) return [];
  const folder = await timeFolder(room.handle);
  const untold = join(kitHome(), UNTOLD, `${randomUUID()}.json`);
  const told = async (files: readonly string[]) => {
    if (answered) await keptFile(untold, JSON.stringify({ room_ref: room.ref, handle: room.handle, folder, files: [...files] } satisfies SetAside));
  };
  await told(names);
  const moved: string[] = [];
  for (const name of names) {
    const target = join(folder, name);
    try {
      await put(join(from, name), target);
      moved.push(name);
    } catch (error) {
      process.stderr.write(`kit: ${join(from, name)} could not be set aside and stays where it is: ${(error as Error).message}\n`);
      continue;
    }
    await freed(target);
    await emptied(from, name);
  }
  if (moved.length === 0) {
    await rm(untold, { force: true });
    await emptyDropped(folder);
  } else if (moved.length < names.length) await told(moved);
  return moved;
}

export async function setAsideTold(named: (aside: SetAside) => boolean): Promise<string | null> {
  const untold = join(kitHome(), UNTOLD);
  const told: SetAside[] = [];
  for (const name of await readdir(untold).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const aside = JSON.parse(await readFile(join(untold, name), 'utf8')) as SetAside;
    if (!named(aside)) continue;
    if (await unlink(join(untold, name)).then(() => true, () => false)) told.push(aside);
  }
  if (told.length === 0) return null;
  told.sort((left, right) => (left.folder < right.folder ? -1 : 1));
  const listed = told.map(({ handle, folder, files }) => {
    const shown = files.slice(0, NAMED).map((path) => writeRoomPath({ handle, path }));
    const more = files.length - shown.length;
    return `${shown.join(', ')}${more === 0 ? '' : ` and ${more} more`} in ${folder}`;
  });
  return `Set aside, not sent, since a Room's folder is read-only: ${listed.join('; ')}; house write <path> <file> sends one`;
}
