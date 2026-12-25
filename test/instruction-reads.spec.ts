import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { hostKit, type Hosted } from './environment.ts';
import { unmarked } from './kit.ts';
import { roomRootReads, serveRooms, type Room } from './rooms.ts';

const FIRST = 'Write dates as YYYY-MM-DD.\n';
const SECOND = 'Put new tasks on the map.\n';
const HANDLES = ['garden', 'notebook', 'orchard', 'studio'];

async function four(open: readonly string[] = []) {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const all = HANDLES.map((handle) => {
    const room = rooms.room(handle);
    room.put('a.md', 'a\n');
    room.instructions = FIRST;
    return room;
  });
  const kept = all.filter((room) => !open.includes(room.handle));
  rooms.open = all.filter((room) => open.includes(room.handle));
  expect((await rooms.download(kept)).status).toBe(0);
  return { hosted, rooms, all, kept };
}

function readSince(hosted: Hosted, before: number): string[] {
  return roomRootReads(hosted).slice(before).sort();
}

function told(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

async function shows(room: Room, text: string): Promise<void> {
  await until(async () => ((await readFile(join(room.repository, 'AGENTS.md'), 'utf8').catch(() => '')).includes(text) ? true : undefined));
}

it("reads no Room's instructions at a download that finds nothing they are made from changed", async () => {
  const { hosted, rooms, kept } = await four(['studio']);
  const before = roomRootReads(hosted).length;

  expect((await rooms.download(kept)).status).toBe(0);

  expect(readSince(hosted, before)).toEqual([]);
});

it('reads the instructions of the one Room House tells of, a Room held at the Open level too, and no other then or at the download after', async () => {
  const { hosted, rooms, all, kept } = await four(['studio']);
  const studio = all[3]!;
  const before = roomRootReads(hosted).length;
  studio.instructions = SECOND;

  told(hosted, studio);
  await until(async () => ((await readFile(join(studio.repository, 'AGENTS.md'), 'utf8')).includes(SECOND) ? true : undefined));
  expect((await rooms.download(kept)).status).toBe(0);

  expect(readSince(hosted, before)).toEqual([studio.root]);
});

it("reads a Room's instructions at a download that brings a new version of their document", async () => {
  const { hosted, rooms, all, kept } = await four();
  const before = roomRootReads(hosted).length;
  all[1]!.put('settings/instructions.md', SECOND);
  all[1]!.instructions = SECOND;

  expect((await rooms.download(kept)).status).toBe(0);

  expect(readSince(hosted, before)).toEqual([all[1]!.root]);
  await shows(all[1]!, SECOND);
});

it("reads again the one Room whose instructions in the private Room changed, and every Room after the instructions for every Room changed", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const own = rooms.room('private');
  own.put('my-instructions-for-every-room.md', FIRST);
  own.put('rooms/garden/AGENTS.md', FIRST);
  const all = [own, ...['garden', 'notebook'].map((handle) => rooms.room(handle))];
  expect((await rooms.download(all)).status).toBe(0);
  let before = roomRootReads(hosted).length;

  own.put('rooms/garden/AGENTS.md', SECOND);
  expect((await rooms.download(all)).status).toBe(0);
  expect(readSince(hosted, before)).toEqual(['rooms/garden']);

  before = roomRootReads(hosted).length;
  own.put('my-instructions-for-every-room.md', SECOND);
  expect((await rooms.download(all)).status).toBe(0);
  expect(readSince(hosted, before)).toEqual(['rooms/garden', 'rooms/notebook', 'rooms/private']);
});

it("writes a Room's AGENTS.md again at a download once it no longer stands as Kit wrote it", async () => {
  const { hosted, rooms, all, kept } = await four();
  const garden = all[0]!;
  const before = roomRootReads(hosted).length;
  await unmarked(garden.repository);
  await rm(join(garden.repository, 'AGENTS.md'));

  expect((await rooms.download(kept)).status).toBe(0);

  await shows(garden, FIRST);
  expect(readSince(hosted, before)).toEqual([garden.root]);
});
