import { existsSync } from 'node:fs';
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { hostKit, lastCall, type Hosted } from './environment.ts';
import { asides } from './refused-writes.ts';
import { temporaryDirectory } from './kit.ts';
import { house, manifestOf, serveRooms, type HouseRun, type Room } from './rooms.ts';

async function copied(): Promise<{ hosted: Hosted; rooms: ReturnType<typeof serveRooms>; notes: Room }> {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  expect((await rooms.download([notes])).status).toBe(0);
  return { hosted, rooms, notes };
}

function answered(run: Promise<HouseRun>): () => HouseRun | undefined {
  let told: HouseRun | undefined;
  void run.then((done) => {
    told = done;
  });
  return () => told;
}

function held(): { wait: () => Promise<void>; release: () => void; reached: () => boolean } {
  const released = Promise.withResolvers<void>();
  let asked = false;
  return {
    wait: () => {
      asked = true;
      return released.promise;
    },
    release: released.resolve,
    reached: () => asked,
  };
}

it('answers info on a document of a kept Room while a download waits for the changes of that Room', async () => {
  const { hosted, rooms, notes } = await copied();
  const enumeration = held();
  rooms.beforeEnumerate = enumeration.wait;
  const downloading = rooms.download([notes]);
  await until(() => enumeration.reached());

  const info = answered(house(hosted, hosted.workspace, 'info', JSON.stringify({ path: `${notes.root}/a.md` })));

  expect(await until(info)).toMatchObject({ status: 0, stderr: '' });
  enumeration.release();
  expect(await downloading).toMatchObject({ status: 0 });
});

it('lands a write while a download waits for the changes of that Room, and keeps the newer text once the download goes on', async () => {
  const { hosted, rooms, notes } = await copied();
  notes.put('a.md', 'a, from House\n');
  const enumeration = held();
  rooms.answeringEnumerate = enumeration.wait;
  const downloading = rooms.download([notes]);
  await until(() => enumeration.reached());
  rooms.answeringEnumerate = null;

  const change = { op: 'write', path: `${notes.root}/a.md`, base: notes.revision('a.md'), content: 'a, written here\n' };
  const written = answered(house(hosted, hosted.workspace, 'update', JSON.stringify({ changes: [change] })));

  expect(await until(written)).toMatchObject({ status: 0, stderr: '' });
  enumeration.release();
  expect(await downloading).toMatchObject({ status: 0 });
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('a, written here\n');
  expect(await manifestOf(notes)).toMatchObject({ files: { 'a.md': { revision: notes.revision('a.md') } } });
});

const tells = (hosted: Hosted, room: Room) => hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });

async function beside(told: 'before' | 'while' | 'missed'): Promise<void> {
  const { hosted, rooms, notes } = await copied();
  const large = rooms.room('large');
  large.put('b.md', 'b\n');
  rooms.expired.add(large.ref);
  const release = hosted.store.holdReads();
  const enumeration = held();
  if (told === 'before') rooms.beforeEnumerate = enumeration.wait;
  const downloading = rooms.download([notes, large]);
  const change = () => notes.put('a.md', 'a, later\n');
  if (told === 'before') {
    await until(() => enumeration.reached());
    change();
    tells(hosted, notes);
    await settle();
    enumeration.release();
  }
  await until(() => hosted.store.reading > 0);
  if (told !== 'before') change();
  if (told === 'while') tells(hosted, notes);
  if (told === 'missed') hosted.house.connections.at(-1)!.close(1001, 'shutting_down');

  await until(async () => (await readFile(join(notes.repository, 'a.md'), 'utf8')) === 'a, later\n');
  expect(hosted.store.reading).toBeGreaterThan(0);
  release();
  expect(await downloading).toMatchObject({ status: 0 });
  expect(await readFile(join(large.repository, 'b.md'), 'utf8')).toBe('b\n');
  expect(await manifestOf(notes)).toMatchObject({ files: { 'a.md': { revision: notes.revision('a.md') } } });
}

it.each(['before', 'while'] as const)('brings a change of a kept Room House tells of %s a new Room is copied, before that copy ends', beside);

it('brings a change of a kept Room House told of while the Kit was away, before the copy of a new Room ends', () => beside('missed'));

// Two kept Rooms and one held open, with the lock of the second kept Room held by a compare that waits for House.
async function lockedBeside() {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const [garden, orchard, studio] = ['garden', 'orchard', 'studio'].map((handle) => {
    const room = rooms.room(handle);
    room.put('plan.md', `Plan of the ${handle}\n`);
    room.put('week.md', 'Monday\n');
    return room;
  }) as [Room, Room, Room];
  rooms.open = [studio];
  expect((await rooms.download([garden, orchard])).status).toBe(0);
  const chunks = held();
  rooms.beforeChunks = async (prefixes) => {
    if (prefixes.includes(orchard.root)) await chunks.wait();
  };
  const lock = async () => {
    await chmod(orchard.repository, 0o755);
    await chmod(join(orchard.repository, 'plan.md'), 0o644);
    await writeFile(join(orchard.repository, 'plan.md'), 'mine\n');
    const told = answered(house(hosted, hosted.workspace, 'info', JSON.stringify({ path: `${orchard.root}/plan.md` })));
    await until(() => chunks.reached());
    return told;
  };
  return { hosted, rooms, garden, orchard, studio, lock, release: chunks.release };
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

it('answers info on a kept Room while a download looks at a Room held open and another Room is compared', async () => {
  const { hosted, rooms, garden, lock, release } = await lockedBeside();
  const compared = await lock();
  noticed(hosted, garden);
  await settle();

  const info = answered(house(hosted, hosted.workspace, 'info', JSON.stringify({ path: `${garden.root}/week.md` })));

  expect(await until(info)).toMatchObject({ status: 0, stderr: '' });
  release();
  await until(compared);
});

it('keeps one record of a Room raised from open to kept where a Session starts in it as the copy is made', async () => {
  const { hosted, rooms, garden, orchard, studio, lock, release } = await lockedBeside();
  // More text than one answer carries, so House serves the raised Room in chunks and the copy waits for House between finding the folder and placing into it.
  studio.put('plan.md', 'a'.repeat(9 * 1024 * 1024));
  const chunks = held();
  const orchardChunks = rooms.beforeChunks!;
  rooms.beforeChunks = async (prefixes) => {
    if (prefixes.includes(studio.root)) await chunks.wait();
    else await orchardChunks(prefixes);
  };
  const downloading = rooms.download([garden, orchard, studio]);
  rooms.open = [];
  await until(() => chunks.reached());
  const compared = await lock();
  chunks.release();
  await settle();

  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', room_ref: studio.ref, name: 'Plan' });
  await settle();
  release();
  await hosted.result(lastCall());
  await until(compared);
  expect(await downloading).toMatchObject({ status: 0 });

  expect((await readdir(studio.repository)).filter((name) => name.endsWith('.md')).sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'plan.md', 'week.md']);
  expect(await asides(hosted.workspace, 'studio')).toEqual([]);
});

it('moves the workspace while House still holds an answer of a copy being made, and copies that Room at its next start', async () => {
  const { hosted, rooms, notes } = await copied();
  const big = rooms.room('archive');
  for (const name of ['a.md', 'b.md', 'c.md']) big.put(name, `${name}\n`);
  rooms.carriedDocuments = 1;
  const chunks = held();
  rooms.beforeChunks = chunks.wait;
  const downloading = rooms.download([notes, big]);
  await until(() => chunks.reached());
  const workspace = join(await temporaryDirectory(), 'workspace');

  hosted.call({ input_id: 'settings-move', session_id: null, agent_id: null, harness_session_id: null, kind: 'settings', workspace });

  expect(await hosted.kit.exited).toBe(1);
  await downloading;
  chunks.release();
  rooms.beforeChunks = null;
  expect(existsSync(join(hosted.workspace, 'rooms'))).toBe(false);
  expect((await readdir(join(workspace, 'rooms'))).filter((name) => !name.startsWith('.'))).toEqual(['notebook']);
  await hosted.restart();
  await until(() => existsSync(join(workspace, 'rooms', 'archive', 'c.md')));
});
