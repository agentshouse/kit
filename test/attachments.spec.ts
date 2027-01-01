import { existsSync } from 'node:fs';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { settle, until } from './double.ts';
import { hostKit, lastCall, type Hosted, type Hosting } from './environment.ts';
import { house, manifestOf, serveRooms, type Room, type Rooms } from './rooms.ts';

const FAST_ATTACHMENTS = fileURLToPath(new URL('./fast-attachments.ts', import.meta.url));

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

async function staged(hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; notes: Room; design: Room }> {
  const hosted = await hostKit([{}], hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.upload('photos/one.jpg', JPEG);
  notes.upload('photos/two.jpg', JPEG);
  notes.upload('scans/three.jpg', JPEG);
  const design = rooms.room('design');
  design.put('brief.md', 'Brief\n');
  design.upload('logo.jpg', JPEG);
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });
  return { hosted, rooms, notes, design };
}

function here(room: Room, ...paths: string[]): boolean[] {
  return paths.map((path) => existsSync(join(room.repository, path)));
}

function holding(hosted: Hosted): () => void {
  const release = hosted.store.holdReads();
  onTestFinished(release);
  return release;
}

it('brings the attachments of the one Room, or of the one folder, that house download names', async () => {
  const { hosted, notes, design } = await staged();

  expect(await house(hosted, '/', 'download', '--with-attachments', 'rooms/notebook/photos')).toMatchObject({ status: 0, stdout: `${notes.root}: 2 files updated from House\n` });
  expect(here(notes, 'photos/one.jpg', 'photos/two.jpg', 'scans/three.jpg')).toEqual([true, true, false]);
  expect((await manifestOf(notes)).files['scans/three.jpg']).toMatchObject({ skipped: true });
  expect(here(design, 'logo.jpg')).toEqual([false]);

  expect(await house(hosted, '/', 'download', '--with-attachments', 'rooms/notebook')).toMatchObject({ status: 0, stdout: `${notes.root}: 1 file updated from House\n` });
  expect(here(notes, 'scans/three.jpg')).toEqual([true]);
  expect(here(design, 'logo.jpg')).toEqual([false]);
});

it('refuses a house download that names no Room it keeps', async () => {
  const { hosted } = await staged();

  expect(await house(hosted, '/', 'download', '--with-attachments', 'rooms/elsewhere')).toMatchObject({ status: 1, stderr: 'house: rooms/elsewhere: Kit keeps no copy of it here\n' });
  const odd = await house(hosted, '/', 'download', '--with-attachments', 'photos');
  expect(odd.status).toBe(1);
  expect(odd.stderr).toContain('photos names no Room or folder');
});

it('writes into a Room, and brings its documents, while attachments are still being fetched', async () => {
  const { hosted, rooms, notes, design } = await staged();
  const release = holding(hosted);
  const downloading = house(hosted, '/', 'download', '--with-attachments');
  await until(() => hosted.store.reading > 0 || undefined);

  const change = { op: 'write', path: 'rooms/notebook/plan.md', content: 'Mine\n' };
  expect(await house(hosted, '/', 'update', JSON.stringify({ changes: [change] }))).toMatchObject({ status: 0, stderr: '' });
  expect(here(notes, 'plan.md', 'photos/one.jpg')).toEqual([true, false]);
  design.put('later.md', 'Later\n');
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });
  expect(here(design, 'later.md', 'logo.jpg')).toEqual([true, false]);

  release();
  expect(await downloading).toMatchObject({ status: 0 });
  expect(here(notes, 'plan.md', 'photos/one.jpg', 'photos/two.jpg', 'scans/three.jpg')).toEqual([true, true, true, true]);
  expect(here(design, 'logo.jpg')).toEqual([true]);
  const { files } = await manifestOf(notes);
  expect(files['photos/one.jpg']).not.toHaveProperty('skipped');
  expect(files['plan.md']).toMatchObject({ revision: notes.revision('plan.md') });
});

it('brings every other attachment where one is refused, and names the one that was', async () => {
  const { hosted, notes, design } = await staged();
  hosted.store.refuseReads(1);

  const refused = await house(hosted, '/', 'download', '--with-attachments');

  expect(refused.status).toBe(1);
  expect(refused.stderr).toMatch(/(notebook|design)\/\S+\.jpg: the download answered \d+/);
  const all = [...here(notes, 'photos/one.jpg', 'photos/two.jpg', 'scans/three.jpg'), ...here(design, 'logo.jpg')];
  expect(all.filter((found) => !found)).toHaveLength(1);
});

it('brings an attachment that is changed, and one that is moved, while they are fetched, as they are once it ends', async () => {
  const { hosted, rooms, notes, design } = await staged();
  const release = holding(hosted);
  const downloading = house(hosted, '/', 'download', '--with-attachments', 'rooms/notebook/photos');
  await until(() => hosted.store.reading === 2 || undefined);
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  notes.upload('photos/one.jpg', redrawn);
  notes.move('photos/two.jpg', 'photos/moved.jpg');
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });

  release();

  expect(await downloading).toMatchObject({ status: 0, stdout: `${notes.root}: 2 files updated from House\n` });
  expect(await readFile(join(notes.repository, 'photos/one.jpg'))).toEqual(redrawn);
  expect(here(notes, 'photos/two.jpg', 'photos/moved.jpg', 'scans/three.jpg')).toEqual([false, true, false]);
  const { files } = await manifestOf(notes);
  for (const path of ['photos/one.jpg', 'photos/moved.jpg']) expect(files[path]).toEqual({ revision: notes.revision(path), sha256: expect.any(String), bytes: expect.any(Number) });
});

it('gives up an attachment the store sends nothing of, and names it', async () => {
  const { hosted, design } = await staged({ node: ['--import', FAST_ATTACHMENTS] });
  holding(hosted);

  const refused = await house(hosted, '/', 'download', '--with-attachments', 'rooms/design');

  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('rooms/design/logo.jpg: the store went silent');
  expect(here(design, 'logo.jpg')).toEqual([false]);
});

function reads(hosted: Hosted): number {
  return hosted.store.requests.filter((request) => request.method === 'GET' && request.key.startsWith('binary/')).length;
}

function selections(hosted: Hosted): number {
  return hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
}

it('fetches each attachment once where the download is asked for twice at once', async () => {
  const { hosted } = await staged();
  const release = holding(hosted);
  const first = house(hosted, '/', 'download', '--with-attachments');
  await until(() => hosted.store.reading > 0 || undefined);
  const asked = selections(hosted);
  const second = house(hosted, '/', 'download', '--with-attachments');
  await until(() => selections(hosted) > asked || undefined);
  await settle();

  release();

  expect(await first).toMatchObject({ status: 0 });
  expect(await second).toMatchObject({ status: 0 });
  expect(reads(hosted)).toBe(4);
});

async function broken(): Promise<{ hosted: Hosted; rooms: Rooms; notes: Room; design: Room }> {
  const stage = await staged();
  const { hosted, rooms, notes, design } = stage;
  for (let at = 0; at < 17; at++) notes.upload(`many/${at}.jpg`, JPEG);
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });
  return { hosted, rooms, notes, design };
}

it('leaves a Room after twenty failures in a row, and goes on to the Rooms after it', async () => {
  const { hosted, design } = await broken();
  hosted.store.refuseReads(20);

  const refused = await house(hosted, '/', 'download', '--with-attachments');

  expect(refused.status).toBe(1);
  expect(here(design, 'logo.jpg')).toEqual([true]);
  expect(refused.stderr).toContain('rooms/notebook: Kit left it after 20 failures in a row');
  expect(refused.stderr).not.toContain('Kit stopped');
  const lines = refused.stderr.trim().split('\n');
  expect(lines.filter((line) => line.includes('the download answered 500'))).toHaveLength(10);
  expect(refused.stderr).toContain('and 10 more failed');
});

it('asks no further Room once two Rooms in a row failed that way', async () => {
  const { hosted, rooms, notes, design } = await broken();
  const second = rooms.room('second');
  for (let at = 0; at < 20; at++) second.upload(`many/${at}.jpg`, JPEG);
  const third = rooms.room('third');
  third.upload('last.jpg', JPEG);
  expect(await rooms.download([notes, second, third, design])).toMatchObject({ status: 0 });
  hosted.store.refuseReads(1_000);

  const refused = await house(hosted, '/', 'download', '--with-attachments');

  expect(refused.status).toBe(1);
  expect(hosted.store.requests.filter((request) => request.key.startsWith(`binary/${third.ref}/`))).toEqual([]);
  expect(refused.stderr).toContain('rooms/second: Kit left it after 20 failures in a row');
  expect(refused.stderr).toContain('Kit stopped, as 2 Rooms in a row failed that way');
});

it('stops after forty failures in a row over all Rooms, where no one Room has twenty', async () => {
  const { hosted, rooms, notes, design } = await staged();
  const more = ['first', 'second', 'third', 'fourth'].map((handle) => {
    const room = rooms.room(handle);
    for (let at = 0; at < 15; at++) room.upload(`many/${at}.jpg`, JPEG);
    return room;
  });
  expect(await rooms.download([notes, design, ...more])).toMatchObject({ status: 0 });
  hosted.store.refuseReads(1_000);

  const refused = await house(hosted, '/', 'download', '--with-attachments');

  expect(refused.status).toBe(1);
  expect(hosted.store.requests.filter((request) => request.key.startsWith(`binary/${more[3]!.ref}/`))).toEqual([]);
  expect(refused.stderr).toContain('Kit stopped after 40 failures in a row; download the attachments again');
});

it('brings an attachment the store sends slowly, however long the whole of it takes', async () => {
  const { hosted, design } = await staged({ node: ['--import', FAST_ATTACHMENTS] });
  hosted.store.dripReads(700);

  expect(await house(hosted, '/', 'download', '--with-attachments', 'rooms/design')).toMatchObject({ status: 0, stderr: '' });
  expect(here(design, 'logo.jpg')).toEqual([true]);
});

it.each([
  ['a notice brings', (hosted: Hosted, room: Room) => void hosted.connection.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref })],
  ['house download brings', (hosted: Hosted) => void house(hosted, '/', 'download')],
])('holds back no write while %s a changed attachment the folder holds', async (_, bring) => {
  const { hosted, notes } = await staged();
  expect(await house(hosted, '/', 'download', '--with-attachments')).toMatchObject({ status: 0 });
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  notes.upload('photos/one.jpg', redrawn);
  const release = holding(hosted);
  bring(hosted, notes);
  await until(() => hosted.store.reading > 0 || undefined);

  const change = { op: 'write', path: 'rooms/notebook/plan.md', content: 'Mine\n' };
  expect(await house(hosted, '/', 'update', JSON.stringify({ changes: [change] }))).toMatchObject({ status: 0, stderr: '' });
  expect(await readFile(join(notes.repository, 'photos/one.jpg'))).toEqual(JPEG);

  release();
  await until(async () => (await readFile(join(notes.repository, 'photos/one.jpg'))).equals(redrawn) || undefined);
  await until(async () => (await manifestOf(notes)).files['photos/one.jpg']!.revision === notes.revision('photos/one.jpg') || undefined);
});

it('keeps a held attachment in the folder where it is changed, and moved before its new bytes have arrived', async () => {
  const { hosted, notes } = await staged();
  expect(await house(hosted, '/', 'download', '--with-attachments')).toMatchObject({ status: 0 });
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  notes.upload('photos/one.jpg', redrawn);
  const release = holding(hosted);
  const changed = house(hosted, '/', 'download');
  await until(() => hosted.store.reading > 0 || undefined);
  notes.move('photos/one.jpg', 'scans/one.jpg');
  const moved = house(hosted, '/', 'download');
  await until(() => here(notes, 'photos/one.jpg')[0] === false || undefined);

  release();

  expect(await changed).toMatchObject({ status: 0 });
  expect(await moved).toMatchObject({ status: 0 });
  expect(await readFile(join(notes.repository, 'scans/one.jpg'))).toEqual(redrawn);
  expect((await manifestOf(notes)).files['scans/one.jpg']).toEqual({ revision: notes.revision('scans/one.jpg'), sha256: expect.any(String), bytes: redrawn.length });
});

it('brings the newest bytes of a held attachment its agent moves before they have arrived', async () => {
  const { hosted, notes } = await staged();
  expect(await house(hosted, '/', 'download', '--with-attachments')).toMatchObject({ status: 0 });
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  notes.upload('photos/one.jpg', redrawn);
  const release = holding(hosted);
  const changed = house(hosted, '/', 'download');
  await until(() => hosted.store.reading > 0 || undefined);
  const change = { op: 'move', path: 'rooms/notebook/photos/one.jpg', to: 'rooms/notebook/scans/one.jpg' };
  expect(await house(hosted, '/', 'update', JSON.stringify({ changes: [change] }))).toMatchObject({ status: 0, stderr: '' });

  release();

  expect(await changed).toMatchObject({ status: 0 });
  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0 });
  expect(await readFile(join(notes.repository, 'scans/one.jpg'))).toEqual(redrawn);
  expect((await manifestOf(notes)).files['scans/one.jpg']).toEqual({ revision: notes.revision('scans/one.jpg'), sha256: expect.any(String), bytes: redrawn.length });
});

it.each([
  ['edited', (path: string) => writeFile(path, 'mine')],
  ['deleted', (path: string) => rm(path)],
])('puts a held attachment %s on disk back once a chat there compares the folder, with no further notice', async (_, spoil) => {
  const { hosted, notes } = await staged();
  expect(await house(hosted, '/', 'download', '--with-attachments')).toMatchObject({ status: 0 });
  const folder = join(notes.repository, 'photos');
  await chmod(folder, 0o755);
  await chmod(join(folder, 'one.jpg'), 0o644);
  await spoil(join(folder, 'one.jpg'));

  hosted.call({ kind: 'open', room_ref: notes.ref, name: 'house-1' });
  await hosted.result(lastCall());

  await until(async () => (await readFile(join(folder, 'one.jpg')).catch(() => null))?.equals(JPEG) || undefined);
});

it('counts an attachment House no longer holds toward no limit, and brings every one listed after many of them', async () => {
  const { hosted, rooms, notes, design } = await staged();
  const gone = Array.from({ length: 45 }, (_, at) => notes.upload(`many/${at}.jpg`, JPEG));
  notes.upload('zz/last.jpg', JPEG);
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });
  for (const revision of gone) notes.binaryHistory.delete(revision);
  for (let at = 0; at < 45; at++) notes.binaries.delete(`many/${at}.jpg`);

  const refused = await house(hosted, '/', 'download', '--with-attachments');

  expect(refused.status).toBe(1);
  expect(here(notes, 'zz/last.jpg')).toEqual([true]);
  expect(here(design, 'logo.jpg')).toEqual([true]);
  expect(refused.stderr).toContain('House holds no attachment at rooms/notebook/many/');
  expect(refused.stderr).toContain('and 35 more failed');
  expect(refused.stderr).not.toContain('Kit left it');
  expect(refused.stderr).not.toContain('Kit stopped');
});

it('counts an answer about an attachment that it cannot read toward the limits', async () => {
  const { hosted, rooms, notes, design } = await staged();
  const unreadable = new Set(Array.from({ length: 45 }, (_, at) => notes.upload(`many/${at}.jpg`, JPEG)));
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });
  const info = hosted.tools.info!;
  hosted.tools.info = (args, request) =>
    unreadable.has(String(args.path).split('/').at(-1)!) ? { content: [{ type: 'text', text: 'path: rooms/notebook/many\n' }] } : info(args, request);

  const refused = await house(hosted, '/', 'download', '--with-attachments');

  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('rooms/notebook: Kit left it after 20 failures in a row');
});

it.each([
  ['shows after two answers, and brings it', 2, 0, 3],
  ['never shows, and names it after asking five times', Infinity, 1, 5],
])('asks again for a newer attachment House %s', async (_, unseen, status, asked) => {
  const { hosted, notes } = await staged();
  expect(await house(hosted, '/', 'download', '--with-attachments')).toMatchObject({ status: 0 });
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  const revision = notes.upload('photos/one.jpg', redrawn);
  const info = hosted.tools.info!;
  let asks = 0;
  hosted.tools.info = (args, request) =>
    String(args.path).endsWith(revision) && ++asks <= unseen
      ? { isError: true, content: [{ type: 'text', text: 'not_found: nothing you can reach is there; check what you passed\n' }] }
      : info(args, request);
  const since = Date.now();

  const answered = await house(hosted, '/', 'download');

  expect(answered.status).toBe(status);
  expect(asks).toBe(asked);
  expect(await readFile(join(notes.repository, 'photos/one.jpg'))).toEqual(status === 0 ? redrawn : JPEG);
  if (status !== 0) {
    expect(answered.stderr).toContain('House holds no attachment at rooms/notebook/photos/one.jpg');
    expect(Date.now() - since).toBeGreaterThan(10_000);
  }
});

it('refuses a delete of an attachment its agent moved while the folder still held the earlier bytes', async () => {
  const { hosted, notes } = await staged();
  expect(await house(hosted, '/', 'download', '--with-attachments')).toMatchObject({ status: 0 });
  const seen = (await manifestOf(notes)).files['photos/one.jpg']!.revision;
  const redrawn = Buffer.concat([JPEG, Buffer.from('redrawn')]);
  notes.upload('photos/one.jpg', redrawn);
  const release = holding(hosted);
  const changed = house(hosted, '/', 'download');
  await until(() => hosted.store.reading > 0 || undefined);
  const moved = { op: 'move', path: 'rooms/notebook/photos/one.jpg', to: 'rooms/notebook/scans/one.jpg' };
  expect(await house(hosted, '/', 'update', JSON.stringify({ changes: [moved] }))).toMatchObject({ status: 0, stderr: '' });

  const removed = { op: 'delete', path: 'rooms/notebook/scans/one.jpg' };
  expect(await house(hosted, '/', 'update', JSON.stringify({ changes: [removed] }))).toMatchObject({ status: 1 });
  expect(notes.binaries.has('scans/one.jpg')).toBe(true);
  expect((await manifestOf(notes)).files['scans/one.jpg']!.revision).toBe(seen);

  release();
  expect(await changed).toMatchObject({ status: 0 });
  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0 });
  expect(await readFile(join(notes.repository, 'scans/one.jpg'))).toEqual(redrawn);
  expect((await manifestOf(notes)).files['scans/one.jpg']!.revision).toBe(notes.revision('scans/one.jpg'));
});
