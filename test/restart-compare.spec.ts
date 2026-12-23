import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until } from './double.ts';
import { hostKit, lastCall, type Hosted } from './environment.ts';
import { temporaryDirectory } from './kit.ts';
import { house, manifestOf, serveRooms, type Room, type Rooms } from './rooms.ts';
import { asides } from './refused-writes.ts';

interface Staged {
  hosted: Hosted;
  rooms: Rooms;
  garden: Room;
  orchard: Room;
  meadow: Room;
}

async function staged(): Promise<Staged> {
  const hosted = await hostKit([{}], { tools: { guide: catalogue([], () => ({})) } });
  const rooms = serveRooms(hosted);
  const made = ['garden', 'orchard', 'meadow'].map((handle) => {
    const room = rooms.room(handle);
    room.put('plan.md', `Plan of the ${handle}\n`);
    room.put('week.md', 'Monday\n');
    return room;
  });
  expect((await rooms.download(made)).status).toBe(0);
  const [garden, orchard, meadow] = made as [Room, Room, Room];
  return { hosted, rooms, garden, orchard, meadow };
}

async function lifted(room: Room, path: string): Promise<string> {
  await chmod(room.repository, 0o755);
  await chmod(join(room.repository, path), 0o644).catch(() => undefined);
  return join(room.repository, path);
}

async function lost(room: Room, path: string): Promise<void> {
  await rm(await lifted(room, path), { force: true });
}

async function changed(room: Room, path: string, text: string): Promise<void> {
  await writeFile(await lifted(room, path), text);
}

function held(rooms: Rooms, room: Room): { asked: () => Promise<true>; release: () => void } {
  const gate = Promise.withResolvers<void>();
  let reached = false;
  rooms.beforeChunks = async (prefixes) => {
    if (!prefixes.includes(room.root)) return;
    reached = true;
    await gate.promise;
  };
  return { asked: () => until(() => reached || undefined), release: () => gate.resolve() };
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

async function shows(room: Room, path: string, text: string): Promise<void> {
  await until(async () => ((await readFile(join(room.repository, path), 'utf8').catch(() => null)) === text ? true : undefined));
}

async function draft(text: string): Promise<string> {
  const file = join(await temporaryDirectory(), 'draft.md');
  await writeFile(file, text);
  return file;
}

it("brings another Room's change, answers a download and writes a house write locally while one Room's compare waits for House", async () => {
  const { hosted, rooms, garden, orchard } = await staged();
  const hold = held(rooms, garden);
  await hosted.restart(() => lost(garden, 'plan.md'));
  await hold.asked();

  orchard.put('week.md', 'Tuesday\n');
  noticed(hosted, orchard);
  await shows(orchard, 'week.md', 'Tuesday\n');

  const downloaded = await house(hosted, hosted.workspace, 'download');
  expect(downloaded).toMatchObject({ status: 0 });
  expect(downloaded.stdout).toContain('rooms/garden: still being checked against its folder; House’s changes follow');

  expect(await house(hosted, hosted.workspace, 'write', 'rooms/orchard/beds.md', await draft('Dig\n'))).toMatchObject({ status: 0 });
  expect(await readFile(join(orchard.repository, 'beds.md'), 'utf8')).toBe('Dig\n');

  hold.release();
  await shows(garden, 'plan.md', 'Plan of the garden\n');
});

it("brings the compared Room's own House change and local write after its compare, undoing neither and calling neither a hand edit", async () => {
  const { hosted, rooms, garden } = await staged();
  const hold = held(rooms, garden);
  await hosted.restart(() => lost(garden, 'week.md'));
  await hold.asked();

  garden.put('plan.md', 'Plant peas\n');
  noticed(hosted, garden);
  let ended = false;
  const written = house(hosted, hosted.workspace, 'write', 'rooms/garden/beds.md', await draft('Dig\n')).finally(() => (ended = true));
  await until(() => garden.files.get('beds.md')?.content === 'Dig\n' || undefined);
  expect(ended).toBe(false);
  hold.release();

  const answer = await written;
  expect(answer).toMatchObject({ status: 0 });
  expect(answer.stdout).not.toContain('Set aside');
  await shows(garden, 'week.md', 'Monday\n');
  await shows(garden, 'plan.md', 'Plant peas\n');
  await shows(garden, 'beds.md', 'Dig\n');
  expect(await asides(hosted.workspace, 'garden')).toEqual([]);
});

it('finds a hand edit and a lost file after a Kit that stopped in the middle of the compare', async () => {
  const { hosted, rooms, garden, meadow } = await staged();
  const hold = held(rooms, garden);
  await hosted.restart(async () => {
    await lost(garden, 'plan.md');
    await changed(meadow, 'plan.md', 'mine\n');
  });
  await hold.asked();
  expect(await readFile(join(meadow.repository, 'plan.md'), 'utf8')).toBe('mine\n');

  await hosted.restart(async () => {
    hold.release();
    rooms.beforeChunks = null;
  });

  await shows(garden, 'plan.md', 'Plan of the garden\n');
  await shows(meadow, 'plan.md', 'Plan of the meadow\n');
  expect((await asides(hosted.workspace, 'meadow')).map(({ files }) => files)).toEqual([{ 'plan.md': 'mine\n' }]);
});

it("starts a Session in a Room not yet compared without waiting, and compares that Room next", async () => {
  const { hosted, rooms, garden, orchard, meadow } = await staged();
  const chunks: string[] = [];
  const gate = Promise.withResolvers<void>();
  rooms.beforeChunks = async (prefixes) => {
    chunks.push(...prefixes);
    if (prefixes.includes(garden.root)) await gate.promise;
  };
  await hosted.restart(async () => {
    for (const room of [garden, orchard, meadow]) await lost(room, 'week.md');
  });
  await until(() => chunks.length > 0 || undefined);

  hosted.call({ kind: 'open', room_ref: meadow.ref, name: 'Plan' });
  await hosted.result(lastCall());
  expect(chunks).toEqual([garden.root]);
  gate.resolve();

  await shows(orchard, 'week.md', 'Monday\n');
  expect(chunks).toEqual([garden.root, meadow.root, orchard.root]);
});

it('copies a newly followed Room while another Room is compared', async () => {
  const { hosted, rooms, garden, orchard, meadow } = await staged();
  const hold = held(rooms, garden);
  await hosted.restart(() => lost(garden, 'plan.md'));
  await hold.asked();

  const cellar = rooms.room('cellar');
  cellar.put('plan.md', 'Store apples\n');
  rooms.answered = [garden, orchard, meadow, cellar];
  noticed(hosted, cellar);

  await shows(cellar, 'plan.md', 'Store apples\n');
  hold.release();
  await shows(garden, 'plan.md', 'Plan of the garden\n');
});

it("waits for the compare where another Room takes the compared Room's folder, and keeps both Rooms' files apart", async () => {
  const { hosted, rooms, garden, orchard } = await staged();
  const hold = held(rooms, garden);
  await hosted.restart(() => lost(garden, 'week.md'));
  await hold.asked();

  garden.rehandle('cellar');
  orchard.rehandle('garden');
  const read = hosted.house.requests.length;
  noticed(hosted, orchard);
  noticed(hosted, garden);
  await until(() => hosted.house.requests.slice(read).some((request) => request.path === '/kit/local-copies/selection/read') || undefined);
  // A pass that did not wait would have moved the folder well within this.
  await delay(1_000);
  expect((await readdir(join(hosted.workspace, 'rooms'))).sort()).toEqual(['garden', 'meadow', 'orchard']);
  hold.release();

  await shows(orchard, 'plan.md', 'Plan of the orchard\n');
  await shows(garden, 'plan.md', 'Plan of the garden\n');
  await shows(garden, 'week.md', 'Monday\n');
  for (const handle of ['garden', 'orchard', 'cellar']) expect(await asides(hosted.workspace, handle)).toEqual([]);
});

it('brings an attachment to a Room not yet compared, setting aside what was put where it goes', async () => {
  const { hosted, rooms, garden, orchard, meadow } = await staged();
  orchard.upload('photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  expect((await rooms.download([garden, orchard, meadow])).status).toBe(0);
  const hold = held(rooms, garden);
  await hosted.restart(async () => {
    await lost(garden, 'plan.md');
    await chmod(orchard.repository, 0o755);
    await writeFile(join(orchard.repository, 'photo.jpg'), 'mine');
  });
  await hold.asked();

  expect((await rooms.download([garden, orchard, meadow], '--with-attachments')).status).toBe(0);

  expect(await readFile(join(orchard.repository, 'photo.jpg'))).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  expect((await asides(hosted.workspace, 'orchard')).map(({ files }) => files)).toEqual([{ 'photo.jpg': 'mine' }]);
  hold.release();
});

it.each([
  ['changes', (room: Room) => void room.put('plan.md', 'Theirs\n'), 'Theirs\n'],
  ['removes', (room: Room) => room.remove('plan.md'), null],
])("writes nothing older over the disk where someone else %s the document while an accepted write waits behind the compare", async (_name, later, stands) => {
  const { hosted, rooms, garden } = await staged();
  const hold = held(rooms, garden);
  await hosted.restart(() => lost(garden, 'week.md'));
  await hold.asked();

  const change = { op: 'write', path: 'rooms/garden/plan.md', content: 'Mine\n', base: garden.revision('plan.md') };
  const written = house(hosted, hosted.workspace, 'update', JSON.stringify({ changes: [change] }));
  await until(() => garden.files.get('plan.md')!.content === 'Mine\n' || undefined);
  later(garden);
  hold.release();

  expect(await written).toMatchObject({ status: 0 });
  await shows(garden, 'week.md', 'Monday\n');
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8').catch(() => null)).toBe(stands);
  expect((await manifestOf(garden)).files['plan.md']?.revision).toBe(garden.files.get('plan.md')?.revision);
});

it('brings attachments past whatever was put where they go in a Room not yet compared', async () => {
  const { hosted, rooms, garden, orchard, meadow } = await staged();
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const paths = ['photos/a.jpg', 'full.jpg', 'empty.jpg', 'nest.jpg'];
  for (const path of paths) orchard.upload(path, jpeg);
  meadow.upload('b.jpg', jpeg);
  expect((await rooms.download([garden, orchard, meadow])).status).toBe(0);
  const hold = held(rooms, garden);
  await hosted.restart(async () => {
    await lost(garden, 'plan.md');
    await chmod(orchard.repository, 0o755);
    await rm(join(orchard.repository, 'photos'), { recursive: true, force: true });
    await writeFile(join(orchard.repository, 'photos'), 'in the way');
    await mkdir(join(orchard.repository, 'full.jpg'));
    await writeFile(join(orchard.repository, 'full.jpg', 'note.md'), 'mine\n');
    await mkdir(join(orchard.repository, 'full.jpg', 'bare'));
    await mkdir(join(orchard.repository, 'empty.jpg'));
    await mkdir(join(orchard.repository, 'nest.jpg', 'inner'), { recursive: true });
  });
  await hold.asked();

  expect((await rooms.download([garden, orchard, meadow], '--with-attachments')).status).toBe(0);

  for (const path of paths) expect(await readFile(join(orchard.repository, path))).toEqual(jpeg);
  expect(await readFile(join(meadow.repository, 'b.jpg'))).toEqual(jpeg);
  expect(Object.assign({}, ...(await asides(hosted.workspace, 'orchard')).map(({ files }) => files))).toEqual({ photos: 'in the way', 'full.jpg/note.md': 'mine\n' });
  hold.release();
});
