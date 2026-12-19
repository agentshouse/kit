import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { hostKit, lastCall, type Hosted } from './environment.ts';
import { accountOf, runKit, stop, temporaryDirectory, temporaryHome } from './kit.ts';
import { digest, fileReads, house, manifestOf, manifestPath, serveRooms, type Room, type Rooms } from './rooms.ts';

const DISK_WRITES = fileURLToPath(new URL('./disk-writes.ts', import.meta.url));

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

function zeroEnumerations(hosted: Hosted): string[][] {
  return hosted.house.requests
    .filter((request) => request.path === '/kit/door/changes/enumerate')
    .map((request) => request.body as { prefixes: string[]; positions: { position: string }[] })
    .filter((body) => body.positions.every(({ position }) => position === '0'))
    .map((body) => body.prefixes);
}

function enumerations(hosted: Hosted): unknown[] {
  return hosted.house.requests
    .filter((request) => request.path === '/kit/door/changes/enumerate')
    .map((request) => request.body as { positions: { position: string }[] })
    .filter((body) => body.positions.every(({ position }) => position !== '0'));
}

function chunkLists(hosted: Hosted): unknown[] {
  return hosted.house.requests.filter((request) => request.path === '/kit/door/room-chunks/list').map((request) => request.body);
}

function discovered(hosted: Hosted): string[][] {
  return hosted.house.requests
    .filter((request) => request.path === '/kit/door/rooms/discover')
    .map((request) => (request.body as { prefixes: string[] }).prefixes);
}

function at(room: Room, position = room.position): { authority: string; position: string; log_epoch: string } {
  return { authority: room.ref, position: String(position), log_epoch: room.logEpoch };
}

function pairs<T>(items: readonly T[]): T[][] {
  return items.flatMap((_, index) => (index % 2 === 0 ? [items.slice(index, index + 2)] : []));
}

function stores(hosted: Hosted): number {
  return hosted.store.requests.filter((request) => request.method === 'GET' && request.key.startsWith('binary/')).length;
}

async function text(room: Room, path: string): Promise<string> {
  return readFile(join(room.repository, path), 'utf8');
}

function moved(paths: Set<string>, from: string, to: string): string[] {
  const arrived = [...paths].filter((held) => held.startsWith(`${from}/`)).map((held) => [held, `${to}${held.slice(from.length)}`] as const);
  for (const [held, now] of arrived) {
    paths.delete(held);
    paths.add(now);
  }
  return arrived.map(([, now]) => now);
}

async function stopAfter(log: string): Promise<{ placed: string[]; emptied: string[] }> {
  const entries = (await readFile(log, 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, string>);
  const placed = new Set<string>();
  const unsynced = new Set<string>();
  const emptied = new Set<string>();
  for (const entry of entries) {
    if (entry.wrote !== undefined) {
      placed.add(entry.wrote);
      unsynced.add(entry.wrote);
    }
    if (entry.synced !== undefined) unsynced.delete(entry.synced);
    if (entry.renamed !== undefined && entry.to !== undefined) {
      moved(placed, entry.renamed, entry.to);
      for (const now of moved(unsynced, entry.renamed, entry.to)) emptied.add(now);
      if (placed.delete(entry.renamed)) placed.add(entry.to);
      unsynced.delete(entry.to);
      if (unsynced.delete(entry.renamed)) {
        unsynced.add(entry.to);
        emptied.add(entry.to);
      }
    }
  }
  return { placed: [...placed].sort(), emptied: [...emptied].sort() };
}

function updated(...rooms: Room[]): string {
  return rooms.map((room) => `${room.root}: 1 file updated from House\n`).join('');
}

it('changes no Local copy on the agents One-way call or a Kit call, and still takes both', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.put('a.md', 'a\n');
  await rooms.download([room]);
  const asked = hosted.house.requests.length;

  room.put('a.md', 'a, from House\n');
  hosted.connection.send({ type: 'work_available', subject: 'agents' });
  hosted.call({ kind: 'open' });

  expect(await hosted.result(lastCall())).toHaveProperty('harness_session_id');
  expect(hosted.house.requests.slice(asked).some((request) => request.path === '/kit/agents/desired/list')).toBe(true);
  expect(
    hosted.house.requests.slice(asked).filter((request) => request.path === '/kit/local-copies/selection/read' || request.path.startsWith('/kit/door/')),
  ).toEqual([]);
  expect(await text(room, 'a.md')).toBe('a\n');
});

it('copies every Room it may sync as a plain folder as soon as it connects, and a reconnect copies none again', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  const design = rooms.room('design');
  design.put('brief.md', 'Brief\n');
  rooms.answered = [notes, design];

  await hosted.restart();

  await until(() => [notes, design].every((room) => existsSync(join(hosted.home, 'local-copies/rooms', `${room.ref}.json`))));
  expect((await readdir(notes.repository)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md']);
  expect(await manifestOf(design)).toMatchObject({ room_ref: design.ref, files: { 'brief.md': { revision: design.revision('brief.md'), sha256: digest('Brief\n'), bytes: 6 } } });
  expect(enumerations(hosted)).toEqual([]);
  const copied = zeroEnumerations(hosted).length;

  await hosted.restart();

  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });
  expect(zeroEnumerations(hosted)).toHaveLength(copied);
});

it('moves or removes each attachment the copy holds as the Room does, records every skipped one, and brings skipped ones up to --max-size with --with-attachments', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.put('ROOM.md', 'The notes Room\n');
  room.upload('photos/small.jpg', JPEG);
  room.upload('photos/large.jpg', Buffer.alloc(2_000_001, 1));
  await rooms.download([room]);
  expect(existsSync(join(room.repository, 'photos'))).toBe(false);
  expect((await manifestOf(room)).files['photos/small.jpg']).toEqual({ revision: room.revision('photos/small.jpg'), sha256: digest(JPEG), bytes: JPEG.length, skipped: true });

  expect(await house(hosted, '/', 'download', '--with-attachments', '--max-size', '2')).toMatchObject({ status: 0, stdout: updated(room) });

  expect(await readFile(join(room.repository, 'photos/small.jpg'))).toEqual(JPEG);
  expect(existsSync(join(room.repository, 'photos/large.jpg'))).toBe(false);
  expect((await manifestOf(room)).files['photos/large.jpg']).toMatchObject({ bytes: 2_000_001, skipped: true });
  expect((await manifestOf(room)).files['photos/small.jpg']).toEqual({ revision: room.revision('photos/small.jpg'), sha256: digest(JPEG), bytes: JPEG.length });

  const fetchedBytes = stores(hosted);
  room.move('photos/small.jpg', 'archive/small.jpg');
  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stdout: updated(room) });
  expect(await readFile(join(room.repository, 'archive/small.jpg'))).toEqual(JPEG);
  expect(existsSync(join(room.repository, 'photos'))).toBe(false);
  expect(stores(hosted)).toBe(fetchedBytes);

  room.remove('archive/small.jpg');
  room.remove('photos/large.jpg');
  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stdout: updated(room) });
  expect(existsSync(join(room.repository, 'archive'))).toBe(false);
  expect(Object.keys((await manifestOf(room)).files)).toEqual(['ROOM.md']);

  room.upload('photos/new.jpg', JPEG);
  expect(await house(hosted, '/', 'download', '--with-attachments')).toMatchObject({ status: 0, stdout: updated(room) });
  expect(await readFile(join(room.repository, 'photos/new.jpg'))).toEqual(JPEG);
});

it("leaves a held attachment's file and entry as they were where the bytes of its new revision fail their SHA-256 check, and the next download brings that revision", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.put('ROOM.md', 'The notes Room\n');
  room.upload('photo.jpg', JPEG);
  await rooms.download([room], '--with-attachments');
  const held = (await manifestOf(room)).files['photo.jpg'];
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  room.upload('photo.jpg', redrawn);
  rooms.damages = true;

  expect(await house(hosted, '/', 'download')).toEqual({ status: 1, stdout: '', stderr: `house: ${room.root}/photo.jpg did not arrive whole; download it again\n` });

  expect(await readFile(join(room.repository, 'photo.jpg'))).toEqual(JPEG);
  expect((await manifestOf(room)).files['photo.jpg']).toEqual(held);
  rooms.damages = false;
  expect(await house(hosted, '/', 'download')).toEqual({ status: 0, stdout: `${updated(room)}${room.root}: attachment brought at its new revision: photo.jpg\n`, stderr: '' });
  expect(await readFile(join(room.repository, 'photo.jpg'))).toEqual(redrawn);
  expect((await manifestOf(room)).files['photo.jpg']).toEqual({ revision: room.revision('photo.jpg'), sha256: digest(redrawn), bytes: redrawn.length });
});

it("reads the new revision of a held attachment another writer changed into the Room's folder through info by its Room-scoped reference, rooms/<handle>/<reference>, with no ref", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.put('ROOM.md', 'The notes Room\n');
  room.upload('photo.jpg', JPEG);
  await rooms.download([room], '--with-attachments');
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  room.upload('photo.jpg', redrawn);
  const asked = hosted.mcp.length;

  expect(await house(hosted, '/', 'download')).toEqual({ status: 0, stdout: `${updated(room)}${room.root}: attachment brought at its new revision: photo.jpg\n`, stderr: '' });

  expect(await readFile(join(room.repository, 'photo.jpg'))).toEqual(redrawn);
  expect(fileReads(hosted, asked)).toEqual([[undefined, { path: `rooms/notebook/${room.revision('photo.jpg')}`, long: true }]]);
});

it.each([
  [['--max-size', 'big']],
  [['--with-attachments', '--max-size']],
  [['--max-size', '', '--with-attachments']],
])('refuses house download %j, whose --max-size names no number of megabytes, before it asks for anything', async (flags) => {
  const hosted = await hostKit();
  const asked = hosted.house.requests.length;
  const refused = await house(hosted, '/', 'download', ...flags);
  expect(refused.status).toBe(1);
  expect(refused.stderr).toMatch(/^house: --max-size takes a number of megabytes; usage: house download/);
  expect(hosted.house.requests.slice(asked).filter((request) => request.path === '/kit/local-copies/selection/read')).toEqual([]);
});

it("keeps the copied Rooms beneath the workspace kit.json names and none beneath Kit home", async () => {
  const workspace = await temporaryHome();
  const hosted = await hostKit([{}], { workspace });
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'plan\n');

  await rooms.download([notes]);

  const repository = join(workspace, 'rooms', 'notebook');
  expect(await readFile(join(repository, 'plan.md'), 'utf8')).toBe('plan\n');
  expect(notes.repository).toBe(repository);
  expect(existsSync(join(accountOf(hosted.home), 'house', 'rooms', 'notebook'))).toBe(false);
});

it.each([2, 3, 5])(
  'downloads %i changed Rooms in reads of at most the two prefixes House declares, each enumeration asking its own Rooms from their positions',
  async (count) => {
    const hosted = await hostKit();
    const rooms = serveRooms(hosted);
    rooms.maxPrefixes = 2;
    const copied = Array.from({ length: count }, (_, index) => rooms.room(`room-${index}`));
    for (const room of copied) room.put('a.md', 'a\n');
    await rooms.download(copied);
    const discoveries = discovered(hosted).length;
    const asked = pairs(copied.map((room) => ({ root: room.root, position: at(room) })));
    for (const room of copied) room.put('a.md', `a, from House to ${room.handle}\n`);

    expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stdout: updated(...copied) });

    const reads = discovered(hosted).slice(discoveries);
    expect(reads.every((prefixes) => prefixes.length > 0 && prefixes.length <= 2)).toBe(true);
    expect(reads.flat()).toEqual(copied.map((room) => room.root));
    expect(enumerations(hosted)).toEqual(asked.map((group) => ({ prefixes: group.map(({ root }) => root), positions: group.map(({ position }) => position) })));
    for (const room of copied) expect(await text(room, 'a.md')).toBe(`a, from House to ${room.handle}\n`);
  },
);

it('reads a Room whole again when its grant changed or House no longer holds its position', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const copied = ['notebook', 'regranted', 'expired'].map((handle) => rooms.room(handle));
  const [notes, regranted, expired] = copied as [Room, Room, Room];
  for (const room of copied) {
    room.put('a.md', 'a\n');
  }
  await rooms.download(copied);
  for (const room of copied) {
    room.put('a.md', `a, from House to ${room.handle}\n`);
  }
  regranted.protected = [...regranted.protected, 'archive'];
  rooms.expired.add(expired.ref);

  expect((await house(hosted, '/', 'download')).status).toBe(0);

  for (const room of copied) {
    expect(await text(room, 'a.md')).toBe(`a, from House to ${room.handle}\n`);
  }
  expect(chunkLists(hosted)).toEqual([{ prefixes: [regranted.root] }, { prefixes: [expired.root] }]);
  expect(enumerations(hosted)).toContainEqual({ prefixes: [notes.root, expired.root], positions: [at(notes, 2), at(expired, 2)] });
});

it("brings House's text, once, into a document an earlier Kit recorded at House's revision with the text it sent, as it did where House carried that text's link to a moved document, catching the copy up from its position while the Room's chunks are not ready", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const stored = 'See [old](new.md).\n';
  const sent = 'See [old](old.md).\n';
  room.put('new.md', 'held\n');
  room.put('index.md', stored);
  await rooms.download([room]);
  const record = join(hosted.home, 'local-copies/rooms', `${room.ref}.json`);
  room.put('later.md', 'later, from House\n');
  rooms.notReady.set(room.ref, Number.MAX_SAFE_INTEGER);

  await hosted.restart(async () => {
    spawnSync('chmod', ['-R', 'u+w', room.repository]);
    await writeFile(join(room.repository, 'index.md'), sent);
    const manifest = manifestPath(hosted.home, room.repository);
    const held = JSON.parse(await readFile(manifest, 'utf8')) as { files: Record<string, object> };
    held.files['index.md'] = { ...held.files['index.md'], sha256: digest(sent), bytes: Buffer.byteLength(sent) };
    await writeFile(manifest, JSON.stringify(held));
    const { levelled: _levelled, ...earlier } = JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>;
    await writeFile(record, JSON.stringify(earlier));
  });

  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stderr: '' });
  expect(await text(room, 'later.md')).toBe('later, from House\n');
  expect(await text(room, 'index.md')).toBe(sent);
  rooms.notReady.delete(room.ref);

  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stdout: updated(room) });
  expect(await text(room, 'index.md')).toBe(stored);
  expect((await manifestOf(room)).files['index.md']).toEqual({ revision: room.revision('index.md'), sha256: digest(stored), bytes: Buffer.byteLength(stored) });
  const lists = chunkLists(hosted).length;

  await hosted.restart();

  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });
  expect(chunkLists(hosted)).toHaveLength(lists);
  expect(await text(room, 'index.md')).toBe(stored);
});

it("renames a copy's folder with the handle House names keeping its record and its manifest in Kit home, and builds its paths with that handle", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.put('a.md', 'a\n');
  room.put('c.md', 'c\n');
  await rooms.download([room]);
  const earlier = room.repository;

  room.rehandle('renamed-notes');
  room.put('a.md', 'a, from House\n');
  expect(await rooms.download([room])).toMatchObject({ status: 0, stdout: 'rooms/renamed-notes: 1 file updated from House\n' });

  expect(room.repository).toBe(join(hosted.workspace, 'rooms', 'renamed-notes'));
  expect(existsSync(earlier)).toBe(false);
  expect(JSON.parse(await readFile(join(hosted.home, 'local-copies/rooms', `${room.ref}.json`), 'utf8'))).toMatchObject({ room_handle: 'renamed-notes', repository: room.repository });
  expect(await text(room, 'a.md')).toBe('a, from House\n');
  expect(await text(room, 'c.md')).toBe('c\n');
  expect(manifestPath(hosted.home, room.repository)).toBe(join(hosted.home, 'local-copies', 'rooms', `${room.ref}.house`));
  expect(existsSync(join(room.repository, '.house'))).toBe(false);
});

it("sets aside the folder of a Room it no longer follows as ' (kept)' where another Room's folder takes its name, every file kept, and leaves the folder of a Room it stopped following under its name", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const [notes, design, lowered] = ['notebook', 'design', 'lowered'].map((handle) => rooms.room(handle)) as [Room, Room, Room];
  for (const room of [notes, design, lowered]) room.put('a.md', `a of ${room.handle}\n`);
  await rooms.download([notes, design, lowered]);
  const left = notes.repository;
  await rooms.download([design]);
  notes.rehandle('old-notes');

  design.rehandle('notebook');
  expect((await rooms.download([design])).status).toBe(0);

  expect(design.repository).toBe(left);
  expect(await text(design, 'a.md')).toBe('a of design\n');
  const kept = join(hosted.workspace, 'rooms', 'notebook (kept)');
  expect(await readFile(join(kept, 'a.md'), 'utf8')).toBe('a of notebook\n');
  expect(JSON.parse(await readFile(join(hosted.home, 'local-copies/rooms', `${notes.ref}.json`), 'utf8'))).toMatchObject({ repository: kept });
  expect(await text(lowered, 'a.md')).toBe('a of lowered\n');
  expect((await readdir(join(hosted.workspace, 'rooms'))).filter((name) => !name.startsWith('.')).sort()).toEqual(['lowered', 'notebook', 'notebook (kept)']);
});

it("keeps a Room's folder an Agent's owner chose as its launch directory through a handle change, and leaves it where another Room's folder is to take its name, saying so", async () => {
  const home = await temporaryHome();
  const chosen = join(accountOf(home), 'house', 'rooms', 'notebook');
  const hosted = await hostKit([{ working_directory: chosen }], { home });
  const rooms = serveRooms(hosted);
  const [notes, design] = ['notebook', 'design'].map((handle) => rooms.room(handle)) as [Room, Room];
  notes.put('a.md', 'a\n');
  design.put('brief.md', 'Brief\n');
  await rooms.download([notes, design]);

  notes.rehandle('renamed-notes');
  expect((await rooms.download([notes, design])).status).toBe(0);

  expect(await readFile(join(chosen, 'a.md'), 'utf8')).toBe('a\n');
  expect(JSON.parse(await readFile(join(hosted.home, 'local-copies/rooms', `${notes.ref}.json`), 'utf8'))).toMatchObject({ room_handle: 'renamed-notes', repository: chosen });
  design.rehandle('notebook');
  expect(await rooms.download([notes, design])).toMatchObject({
    status: 1,
    stderr: `house: rooms/notebook: ${chosen} holds a folder an Agent works in, so Kit leaves it as it is\n`,
  });
  expect(await readFile(join(chosen, 'a.md'), 'utf8')).toBe('a\n');
  expect(await readFile(join(hosted.workspace, 'rooms', 'design', 'brief.md'), 'utf8')).toBe('Brief\n');
});

it("reads which folders its Agents' owners chose from House for a download before its first read of the Agents, so the chosen folder keeps its path", async () => {
  const home = await temporaryHome();
  const chosen = join(accountOf(home), 'house', 'rooms', 'notebook');
  const hosted = await hostKit([{ working_directory: chosen }], { home });
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  await rooms.download([notes]);
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  hosted.house.route('POST', '/kit/kits/report-restart', () => new Promise<never>(() => undefined));
  const restarts = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').length;
  hosted.kit = runKit(['resident'], hosted.environment);
  await until(() => hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').length > restarts || undefined);

  notes.rehandle('renamed-notes');
  expect((await rooms.download([notes])).status).toBe(0);

  expect(await readFile(join(chosen, 'a.md'), 'utf8')).toBe('a\n');
  expect(JSON.parse(await readFile(join(hosted.home, 'local-copies/rooms', `${notes.ref}.json`), 'utf8'))).toMatchObject({ room_handle: 'renamed-notes', repository: chosen });
});

async function unfollowed(rooms: Rooms, held: (notes: Room) => Promise<void> = async () => {}): Promise<{ notes: Room; design: Room }> {
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.put('capture/mail/one.md', 'one\n');
  const design = rooms.room('design');
  design.put('brief.md', 'Brief\n');
  await rooms.download([notes, design]);
  await held(notes);
  expect(await rooms.download([design])).toMatchObject({ status: 0, stdout: `${notes.root}: no longer followed; kept as it is\n` });
  return { notes, design };
}

it('keeps a Room House no longer answers with its files and record, says once that it no longer follows it, and refreshes the other Rooms', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const { notes, design } = await unfollowed(rooms);
  design.put('brief.md', 'Brief, from House\n');
  notes.put('a.md', 'a, from House\n');
  const asked = hosted.house.requests.length;

  expect(await rooms.download([design])).toMatchObject({ status: 0, stdout: updated(design) });

  expect(JSON.stringify(hosted.house.requests.slice(asked).filter((request) => request.path.startsWith('/kit/door/')))).not.toContain(notes.ref);
  expect(await text(notes, 'a.md')).toBe('a\n');
  expect(existsSync(join(hosted.home, 'local-copies/rooms', `${notes.ref}.json`))).toBe(true);
});

it('catches a Room House answers again up from the position it kept, reading no chunk', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const { notes, design } = await unfollowed(rooms);
  const position = at(notes);
  notes.put('b.md', 'b, from House\n');
  const enumerated = enumerations(hosted).length;

  expect(await rooms.download([notes, design])).toMatchObject({ status: 0, stdout: updated(notes) });

  expect(chunkLists(hosted)).toEqual([]);
  expect(enumerations(hosted).slice(enumerated)).toEqual([{ prefixes: [notes.root, design.root], positions: [position, at(design)] }]);
  expect(await text(notes, 'b.md')).toBe('b, from House\n');
});

it('places every file of a copy and every record of it only once its bytes are on disk, so a machine that stops at any moment of a download finds none of them emptied', async () => {
  const writes = join(await temporaryDirectory(), 'writes.jsonl');
  const hosted = await hostKit([{}], { node: ['--import', DISK_WRITES], environment: { KIT_DISK_WRITES: writes } });
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.instructions = 'Write dates as YYYY-MM-DD.\n';
  room.put('a.md', 'a\n');
  room.put('plans/q4.md', 'Ship it\n');
  room.upload('photos/small.jpg', JPEG);

  expect(await rooms.download([room], '--with-attachments')).toMatchObject({ status: 0 });
  room.put('a.md', 'a, from House\n');
  room.put('plans/q1.md', 'Plan it\n');
  expect(await rooms.download([room])).toMatchObject({ status: 0 });

  expect(await readFile(join(room.repository, 'photos/small.jpg'))).toEqual(JPEG);
  expect(await text(room, 'a.md')).toBe('a, from House\n');
  const record = join(hosted.home, 'local-copies/rooms', `${room.ref}.json`);
  const copied = ['AGENTS.md', 'CLAUDE.md', 'a.md', 'plans/q4.md', 'plans/q1.md', 'photos/small.jpg'].map((path) => join(room.repository, path));
  const stopped = await stopAfter(writes);
  expect(stopped.placed).toEqual(expect.arrayContaining([...copied, manifestPath(hosted.home, room.repository), record]));
  expect(stopped.emptied.filter((path) => [room.repository, join(hosted.home, 'local-copies')].some((folder) => path.startsWith(`${folder}/`)))).toEqual([]);
});
