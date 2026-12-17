import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { HELD_SAVES, hostKit, type Hosted, type McpCall } from './environment.ts';
import { digest, house, intoCopy, manifestOf, serveRooms, upload, type Room, type Rooms } from './rooms.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const TYPES = '---\nfolders:\n  tasks/: task\ntask:\n  properties:\n    name: { type: string }\n    status: { type: string, title: Status }\n    owner: { type: string, title: Owner }\n---\n';
const TASK = '# Ship\n\n- **Status**: open\n- **Owner**: Ada\n\nFirst step.\nSecond step.\n';
const UNNAMED = TYPES.replace('    name: { type: string }\n', '');

function batches(hosted: Hosted): { operation_id: string; changes: Record<string, unknown>[] }[] {
  return hosted.house.requests
    .filter((request) => request.path === '/kit/door/update')
    .map((request) => request.body as { operation_id: string; changes: Record<string, unknown>[] });
}

function revisionsRead(hosted: Hosted): string[] {
  return hosted.house.requests
    .filter((request) => request.path === '/kit/door/files/revisions/list')
    .map((request) => (request.body as { revision: string }).revision);
}

function typed(room: Room): void {
  room.put('settings/schema.md', TYPES);
  room.put('tasks/ship.md', TASK);
}

async function copied(setup: (room: Room) => void = () => {}): Promise<{ hosted: Hosted; rooms: Rooms; room: Room }> {
  const hosted = await hostKit([{}], { node: HELD_SAVES });
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.put('plan.md', 'one\ntwo\nthree\n');
  room.put('old.md', 'old\n');
  setup(room);
  expect(await rooms.download([room])).toMatchObject({ status: 0 });
  await intoCopy(hosted, room);
  return { hosted, rooms, room };
}

it('uploads an edit, a new file and a deletion found by hash with the revisions the manifest holds, and an absent skipped attachment uploads nothing', async () => {
  const { hosted, room } = await copied((room) => room.upload('cover.jpg', JPEG));
  const [plan, old] = [room.revision('plan.md'), room.revision('old.md')];
  expect((await readdir(room.repository)).sort()).toEqual(['old.md', 'plan.md']);
  expect((await manifestOf(room)).files['cover.jpg']).toEqual({ revision: room.revision('cover.jpg'), sha256: digest(JPEG), bytes: JPEG.length, skipped: true });
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nthree\nfour\n');
  await writeFile(join(room.repository, 'new.md'), 'new\n');
  await rm(join(room.repository, 'old.md'));

  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'House accepted 3 files of rooms/notebook.\n', stderr: '' });

  expect(batches(hosted).map((batch) => batch.changes)).toEqual([
    [
      { op: 'write', path: 'rooms/notebook/new.md', content: 'new\n' },
      { op: 'delete', path: 'rooms/notebook/old.md', base: old },
      { op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo\nthree\nfour\n', base: plan },
    ],
  ]);
  expect([...room.files.keys()].sort()).toEqual(['new.md', 'plan.md']);
  expect(room.binaries.has('cover.jpg')).toBe(true);
  const { files } = await manifestOf(room);
  expect(files['plan.md']).toEqual({ revision: room.revision('plan.md'), sha256: digest('one\ntwo\nthree\nfour\n'), bytes: 19 });
  expect(files['new.md']).toEqual({ revision: room.revision('new.md'), sha256: digest('new\n'), bytes: 4 });
  expect(files['old.md']).toBeUndefined();
  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n', stderr: '' });
  expect(batches(hosted)).toHaveLength(1);
});

it("sends nothing of an AGENTS.md or a claude.md at the copy's top, whatever their case, and uploads the rest of the copy", async () => {
  const { hosted, room } = await copied();
  const plan = room.revision('plan.md');
  await writeFile(join(room.repository, 'AGENTS.md'), 'what an Agent follows here\n');
  await writeFile(join(room.repository, 'claude.md'), '@AGENTS.md\n');
  await mkdir(join(room.repository, 'docs'));
  await writeFile(join(room.repository, 'docs', 'AGENTS.md'), 'a document\n');
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nthree\nfour\n');

  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'House accepted 2 files of rooms/notebook.\n', stderr: '' });

  expect(batches(hosted).map((batch) => batch.changes)).toEqual([
    [
      { op: 'write', path: 'rooms/notebook/docs/AGENTS.md', content: 'a document\n' },
      { op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo\nthree\nfour\n', base: plan },
    ],
  ]);
  expect([...room.files.keys()].sort()).toEqual(['docs/AGENTS.md', 'old.md', 'plan.md']);
  expect(Object.keys((await manifestOf(room)).files).sort()).toEqual(['docs/AGENTS.md', 'old.md', 'plan.md']);
  await rm(join(room.repository, 'claude.md'));
  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n', stderr: '' });
  expect(await readFile(join(room.repository, 'AGENTS.md'), 'utf8')).toBe('what an Agent follows here\n');
});

it('writes the text House merged with a newer change into the working file and its manifest entry', async () => {
  const { hosted, room } = await copied();
  const base = room.revision('plan.md');
  room.put('plan.md', 'ONE\ntwo\nthree\n');
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nTHREE\n');

  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });

  expect(batches(hosted)[0]!.changes).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo\nTHREE\n', base }]);
  expect(room.files.get('plan.md')!.content).toBe('ONE\ntwo\nTHREE\n');
  expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe('ONE\ntwo\nTHREE\n');
  expect((await manifestOf(room)).files['plan.md']).toEqual({ revision: room.revision('plan.md'), sha256: digest('ONE\ntwo\nTHREE\n'), bytes: 14 });
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n' });
});

it('writes a merged text that ends like the cut notice House no longer writes as House answered it, reading no revision of it', async () => {
  const notice = '\noutput_cut 1 of 2 bytes';
  const { hosted, room } = await copied((held) => held.put('plan.md', `one\ntwo\nthree\nfour${notice}`));
  room.put('plan.md', `ONE\ntwo\nthree\nfour${notice}`);
  await writeFile(join(room.repository, 'plan.md'), `one\ntwo\nthree\nFOUR${notice}`);
  const before = hosted.house.requests.length;

  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });

  expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe(`ONE\ntwo\nthree\nFOUR${notice}`);
  expect(hosted.house.requests.slice(before).map((received) => received.path)).not.toContain('/kit/door/files/revisions/list');
});

it('writes the conflict markers House answers, lands the rest under a new operation, refuses the next upload naming the file while a marker remains, and uploads the resolution on the current revision', async () => {
  const { hosted, room } = await copied();
  const base = room.revision('plan.md');
  room.put('plan.md', 'one\nTWO, theirs\nthree\n');
  const current = room.revision('plan.md');
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo, mine\nthree\n');
  await writeFile(join(room.repository, 'other.md'), 'other\n');
  const marked = 'one\n<<<<<<< current\nTWO, theirs\n=======\ntwo, mine\n>>>>>>> yours\nthree\n';
  const other = { op: 'write', path: 'rooms/notebook/other.md', content: 'other\n' };

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: House accepted 1 file of rooms/notebook.\nrooms/notebook/plan.md: conflict markers written; the next save sends it once its markers go\n',
  });

  expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['plan.md']).toEqual({ revision: current, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
  const [conflicted, rest] = batches(hosted);
  expect(conflicted!.changes).toEqual([other, { op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo, mine\nthree\n', base }]);
  expect(rest!.changes).toEqual([other]);
  expect(rest!.operation_id).not.toBe(conflicted!.operation_id);
  expect(room.files.get('other.md')!.content).toBe('other\n');

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: rooms/notebook/plan.md still holds conflict markers; the next save sends it once its markers go\n',
  });
  expect(batches(hosted)).toHaveLength(2);

  await writeFile(join(room.repository, 'plan.md'), 'one\nTWO, both\nthree\n');
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(batches(hosted)[2]!.changes).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'one\nTWO, both\nthree\n', base: current }]);
  expect(room.files.get('plan.md')!.content).toBe('one\nTWO, both\nthree\n');
  expect((await manifestOf(room)).files['plan.md']!.conflicted).toBeUndefined();
});

it('refuses house upload naming a document that holds a marker line the Kit never wrote, sending nothing, and uploads it once its marker goes', async () => {
  const { hosted, room } = await copied();
  await writeFile(join(room.repository, 'plan.md'), 'one\n<<<<<<< mine\ntwo\nthree\n');

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: rooms/notebook/plan.md still holds conflict markers; the next save sends it once its markers go\n',
  });
  expect(batches(hosted)).toHaveLength(0);

  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo, mine\nthree\n');
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(room.files.get('plan.md')!.content).toBe('one\ntwo, mine\nthree\n');
});

it("merges two writers who changed different fields of one document with no conflict, reading its base from House's versions, and sends it again on House's current revision", async () => {
  const { hosted, room } = await copied(typed);
  const base = room.revision('tasks/ship.md');
  const current = room.put('tasks/ship.md', TASK.replace('open', 'done'));
  const mine = TASK.replace('Ada', 'Bea');
  const merged = TASK.replace('open', 'done').replace('Ada', 'Bea');
  await writeFile(join(room.repository, 'tasks', 'ship.md'), mine);

  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n', stderr: '' });

  expect(batches(hosted).map((batch) => batch.changes)).toEqual([
    [{ op: 'write', path: 'rooms/notebook/tasks/ship.md', content: mine, base }],
    [{ op: 'write', path: 'rooms/notebook/tasks/ship.md', content: merged, base: current }],
  ]);
  expect(revisionsRead(hosted)).toContain(base);
  expect(room.files.get('tasks/ship.md')!.content).toBe(merged);
  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(merged);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: room.revision('tasks/ship.md'), sha256: digest(merged), bytes: Buffer.byteLength(merged) });
});

it('marks one field both writers changed to different values, keeping the rest merged, on the current revision with the conflicted mark', async () => {
  const { hosted, room } = await copied(typed);
  const current = room.put('tasks/ship.md', TASK.replace('open', 'done'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), TASK.replace('open', 'blocked').replace('Ada', 'Bea'));
  const marked = '# Ship\n\n<<<<<<< current\n- **Status**: done\n=======\n- **Status**: blocked\n>>>>>>> yours\n- **Owner**: Bea\n\nFirst step.\nSecond step.\n';

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: rooms/notebook/tasks/ship.md: conflict markers written; the next save sends it once its markers go\n',
  });

  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: current, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
  expect(batches(hosted)).toHaveLength(1);
  expect(room.files.get('tasks/ship.md')!.content).toBe(TASK.replace('open', 'done'));
});

it("keeps House's merge of a text clash below the fields, with the fields merged, on the current revision with the conflicted mark", async () => {
  const { hosted, room } = await copied(typed);
  const current = room.put('tasks/ship.md', TASK.replace('open', 'done').replace('First step.', 'First step, theirs.'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), TASK.replace('Ada', 'Bea').replace('First step.', 'First step, mine.'));
  const marked = '# Ship\n\n- **Status**: done\n- **Owner**: Bea\n\n<<<<<<< current\nFirst step, theirs.\n=======\nFirst step, mine.\n>>>>>>> yours\nSecond step.\n';

  expect((await upload(hosted, room)).stderr).toBe('house: rooms/notebook/tasks/ship.md: conflict markers written; the next save sends it once its markers go\n');

  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: current, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
  expect(batches(hosted)).toHaveLength(1);
});

it("merges the frontmatter fields of a document no type reads one by one, and marks the whole frontmatter where both writers changed one field", async () => {
  const { hosted, room } = await copied((held) => held.put('notes/seeds.md', '---\nkind: beans\nrows: 4\n---\nSow in May.\n'));
  const current = room.put('notes/seeds.md', '---\nkind: peas\nrows: 4\n---\nSow in May.\n');
  await writeFile(join(room.repository, 'notes', 'seeds.md'), '---\nkind: beans\nrows: 6\n---\nSow in May.\n');

  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(batches(hosted).at(-1)!.changes).toEqual([{ op: 'write', path: 'rooms/notebook/notes/seeds.md', content: '---\nkind: peas\nrows: 6\n---\nSow in May.\n', base: current }]);

  const now = room.put('notes/seeds.md', '---\nkind: corn\nrows: 6\n---\nSow in May.\n');
  await writeFile(join(room.repository, 'notes', 'seeds.md'), '---\nkind: oats\nrows: 6\n---\nSow in May.\n');
  const marked = '<<<<<<< current\n---\nkind: corn\nrows: 6\n---\n=======\n---\nkind: oats\nrows: 6\n---\n>>>>>>> yours\nSow in May.\n';

  expect((await upload(hosted, room)).stderr).toBe('house: rooms/notebook/notes/seeds.md: conflict markers written; the next save sends it once its markers go\n');
  expect(await readFile(join(room.repository, 'notes', 'seeds.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['notes/seeds.md']).toEqual({ revision: now, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
});

it('merges the fields into the side that changed the heading a type does not read as a field, keeping that heading where both writers changed one field', async () => {
  const { hosted, room } = await copied((held) => {
    held.put('settings/schema.md', UNNAMED);
    held.put('tasks/ship.md', TASK);
  });
  const current = room.put('tasks/ship.md', TASK.replace('open', 'done'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), TASK.replace('# Ship', '# Ship now').replace('Ada', 'Bea'));
  const merged = TASK.replace('# Ship', '# Ship now').replace('open', 'done').replace('Ada', 'Bea');

  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n', stderr: '' });
  expect(batches(hosted).at(-1)!.changes).toEqual([{ op: 'write', path: 'rooms/notebook/tasks/ship.md', content: merged, base: current }]);

  const now = room.put('tasks/ship.md', merged.replace('done', 'review'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), merged.replace('# Ship now', '# Ship today').replace('done', 'blocked'));
  const marked = '# Ship today\n\n<<<<<<< current\n- **Status**: review\n=======\n- **Status**: blocked\n>>>>>>> yours\n- **Owner**: Bea\n\nFirst step.\nSecond step.\n';

  expect((await upload(hosted, room)).stderr).toBe('house: rooms/notebook/tasks/ship.md: conflict markers written; the next save sends it once its markers go\n');
  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: now, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
});

it("keeps House's merge whole where both writers changed the heading a type does not read as a field to different text", async () => {
  const { hosted, room } = await copied((held) => {
    held.put('settings/schema.md', UNNAMED);
    held.put('tasks/ship.md', TASK);
  });
  const current = room.put('tasks/ship.md', TASK.replace('# Ship', '# Ship it'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), TASK.replace('# Ship', '# Ship now'));
  const marked = TASK.replace('# Ship\n', '<<<<<<< current\n# Ship it\n=======\n# Ship now\n>>>>>>> yours\n');

  expect((await upload(hosted, room)).stderr).toBe('house: rooms/notebook/tasks/ship.md: conflict markers written; the next save sends it once its markers go\n');
  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: current, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
  expect(batches(hosted)).toHaveLength(1);
});

it('marks a field both writers changed on the last line of a document with no final newline, and lands the rest of the batch', async () => {
  const task = '# Ship\n\n- **Status**: open\n- **Owner**: Ada';
  const { hosted, room } = await copied((held) => {
    held.put('settings/schema.md', TYPES);
    held.put('tasks/ship.md', task);
  });
  const current = room.put('tasks/ship.md', task.replace('Ada', 'Bea'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), task.replace('Ada', 'Cy'));
  await writeFile(join(room.repository, 'other.md'), 'other\n');
  const marked = '# Ship\n\n- **Status**: open\n<<<<<<< current\n- **Owner**: Bea\n=======\n- **Owner**: Cy\n>>>>>>> yours\n';

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: House accepted 1 file of rooms/notebook.\nrooms/notebook/tasks/ship.md: conflict markers written; the next save sends it once its markers go\n',
  });
  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: current, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
  expect(room.files.get('other.md')!.content).toBe('other\n');
});

it("keeps House's merge whole where House's text opens a conflict it never closes, and marks rather than sends again a merge holding a marker line House holds", async () => {
  const { hosted, room } = await copied(typed);
  const opened = room.put('tasks/ship.md', TASK.replace('open', 'done').replace('Second step.', '<<<<<<< current\nSecond step.'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), TASK.replace('Ada', 'Bea'));
  const kept = '# Ship\n\n<<<<<<< current\n- **Status**: done\n- **Owner**: Ada\n=======\n- **Status**: open\n- **Owner**: Bea\n>>>>>>> yours\n\nFirst step.\n<<<<<<< current\nSecond step.\n';

  expect((await upload(hosted, room)).stderr).toBe('house: rooms/notebook/tasks/ship.md: conflict markers written; the next save sends it once its markers go\n');
  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(kept);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: opened, sha256: digest(kept), bytes: Buffer.byteLength(kept), conflicted: true });

  await writeFile(join(room.repository, 'tasks', 'ship.md'), TASK.replace('open', 'done').replace('Ada', 'Bea'));
  expect(await upload(hosted, room)).toMatchObject({ status: 0 });
  const held = room.put('tasks/ship.md', TASK.replace('open', 'review').replace('Ada', 'Bea').replace('Second step.', '<<<<<<< mine\nSecond step.'));
  await writeFile(join(room.repository, 'tasks', 'ship.md'), TASK.replace('open', 'done').replace('Ada', 'Cy'));
  const marked = TASK.replace('open', 'review').replace('Ada', 'Cy').replace('Second step.', '<<<<<<< mine\nSecond step.');
  const sent = batches(hosted).length;

  expect((await upload(hosted, room)).stderr).toBe('house: rooms/notebook/tasks/ship.md: conflict markers written; the next save sends it once its markers go\n');
  expect(await readFile(join(room.repository, 'tasks', 'ship.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['tasks/ship.md']).toEqual({ revision: held, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
  expect(batches(hosted)).toHaveLength(sent + 1);
});

it('uploads a renamed file holding the same bytes as one move, and brings the links House rewrote into the working files', async () => {
  const { hosted, room } = await copied((room) => {
    room.put('a.md', 'Alpha\n');
    room.put('index.md', 'See [alpha](a.md).\n');
  });
  const alpha = room.revision('a.md');
  await rename(join(room.repository, 'a.md'), join(room.repository, 'b.md'));

  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });

  expect(batches(hosted)[0]!.changes).toEqual([{ op: 'move', path: 'rooms/notebook/a.md', to: 'rooms/notebook/b.md', base: alpha }]);
  expect(room.files.get('b.md')!.revision).toBe(alpha);
  expect(await readFile(join(room.repository, 'index.md'), 'utf8')).toBe('See [alpha](b.md).\n');
  expect((await manifestOf(room)).files['index.md']!.revision).toBe(room.revision('index.md'));
  expect(await upload(hosted, room)).toMatchObject({ stdout: 'Nothing to upload: rooms/notebook matches House.\n' });
});

it('uploads a change past one batch as consecutive whole batches in path order and counts them', async () => {
  const { hosted, room } = await copied();
  const names = Array.from({ length: 1001 }, (_, index) => `n${String(index).padStart(4, '0')}.md`);
  await mkdir(join(room.repository, 'many'));
  for (const name of names) await writeFile(join(room.repository, 'many', name), `${name}\n`);

  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1001 files of rooms/notebook in 2 batches.\n' });

  const sent = batches(hosted).map((batch) => batch.changes.map((change) => change.path));
  expect(sent.map((paths) => paths.length)).toEqual([1000, 1]);
  expect(sent.flat()).toEqual(names.map((name) => `rooms/notebook/many/${name}`));
  expect(new Set(batches(hosted).map((batch) => batch.operation_id)).size).toBe(2);
  expect(room.batches).toHaveLength(2);
});

it('keeps a batch whose answer did not arrive and sends it first, unchanged under its operation, on the next upload', async () => {
  const { hosted, rooms, room } = await copied();
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nthree\nfour\n');
  rooms.dropping = 4;

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: "house: House's answer to this upload did not arrive; Kit sends it again with the next change\n",
  });
  expect(room.batches).toHaveLength(1);
  await writeFile(join(room.repository, 'later.md'), 'later\n');

  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 2 files of rooms/notebook in 2 batches.\n' });

  const sent = batches(hosted);
  const [lost] = sent;
  const newer = sent.at(-1);
  expect(sent).toHaveLength(6);
  expect(sent.slice(0, 5)).toEqual(Array(5).fill(lost));
  expect(newer!.changes).toEqual([{ op: 'write', path: 'rooms/notebook/later.md', content: 'later\n' }]);
  expect(newer!.operation_id).not.toBe(lost!.operation_id);
  expect(room.batches).toHaveLength(2);
  expect((await manifestOf(room)).files['plan.md']!.revision).toBe(room.revision('plan.md'));
});

it('keeps the bytes of a file changed while it uploaded and its former entry, says its local integration is pending, and the next upload merges it', async () => {
  const lines = (...changed: string[]) => Array.from({ length: 9 }, (_, index) => (changed.includes(`l${index + 1}`) ? `L${index + 1}` : `l${index + 1}`)).map((line) => `${line}\n`).join('');
  const { hosted, rooms, room } = await copied((room) => room.put('long.md', lines()));
  const base = room.revision('long.md');
  room.put('long.md', lines('l1'));
  await writeFile(join(room.repository, 'long.md'), lines('l5'));
  rooms.beforeEdit = () => {
    rooms.beforeEdit = null;
    writeFileSync(join(room.repository, 'long.md'), lines('l5', 'l9'));
  };

  expect(await upload(hosted, room)).toMatchObject({
    status: 0,
    stdout:
      'House accepted 1 file of rooms/notebook.\nrooms/notebook/long.md: changed while it uploaded; House accepted it and local integration is pending, so the next save merges it\n',
  });

  expect(room.files.get('long.md')!.content).toBe(lines('l1', 'l5'));
  expect(await readFile(join(room.repository, 'long.md'), 'utf8')).toBe(lines('l5', 'l9'));
  expect((await manifestOf(room)).files['long.md']!.revision).toBe(base);
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(batches(hosted)[1]!.changes).toEqual([{ op: 'write', path: 'rooms/notebook/long.md', content: lines('l5', 'l9'), base }]);
  expect(room.files.get('long.md')!.content).toBe(lines('l1', 'l5', 'l9'));
  expect(await readFile(join(room.repository, 'long.md'), 'utf8')).toBe(lines('l1', 'l5', 'l9'));
});

it('sends an upload a handle rename met between building and sending once more under the handle House names, and it lands once', async () => {
  const { hosted, rooms, room } = await copied();
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nthree\nfour\n');
  rooms.beforeEdit = () => {
    rooms.beforeEdit = null;
    room.rehandle('renamed');
  };

  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'House accepted 1 file of rooms/renamed.\n', stderr: '' });

  const [first, second] = batches(hosted);
  expect(first!.changes.map((change) => change.path)).toEqual(['rooms/notebook/plan.md']);
  expect(second).toEqual({ ...first, changes: [{ ...first!.changes[0], path: 'rooms/renamed/plan.md' }] });
  expect(room.batches).toHaveLength(1);
  expect(room.files.get('plan.md')!.content).toBe('one\ntwo\nthree\nfour\n');
  expect(JSON.parse(await readFile(join(hosted.home, 'local-copies/conversations', `agent-session-1.${room.ref}.json`), 'utf8'))).toMatchObject({ room_handle: 'renamed' });
});

it("takes a renamed Room's handle from the refusal's current_path alone, so a refusal whose words name a path but whose detail names none ends the upload with House's line and sends nothing again", async () => {
  const { hosted, room } = await copied();
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\n');
  const line = 'handle_changed: its handle changed; use rooms/renamed/plan.md';
  hosted.house.route('POST', '/kit/door/update', () => ({ status: 409, body: { error: { code: 'handle_changed', path: 'rooms/notebook/plan.md', message: line, retryable: false } } }));

  expect(await upload(hosted, room)).toMatchObject({ status: 1, stderr: expect.stringContaining(line) });

  expect(batches(hosted)).toHaveLength(1);
  expect(JSON.parse(await readFile(join(hosted.home, 'local-copies/conversations', `agent-session-1.${room.ref}.json`), 'utf8'))).toMatchObject({ room_handle: 'notebook' });
});

it("drops at its start a batch a release before Room paths kept, which names no Room path, and builds it again from the copy, so it lands once under Room paths", async () => {
  const { hosted, rooms, room } = await copied();
  rooms.writeUnits = 0;
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nthree\nfour\n');
  expect(await upload(hosted, room)).toMatchObject({ status: 1 });
  const record = join(hosted.home, 'local-copies/conversations', `agent-session-1.${room.ref}.json`);
  const [kept] = batches(hosted);
  expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({ pending: { operation_id: kept!.operation_id } });
  rooms.writeUnits = Infinity;

  await hosted.restart(async () => {
    const copy = JSON.parse(await readFile(record, 'utf8')) as { pending: { changes: { path: string }[] } };
    copy.pending.changes = copy.pending.changes.map((change) => ({ ...change, path: `/${change.path}` }));
    await writeFile(record, JSON.stringify(copy));
  });
  await until(() => (room.files.get('plan.md')!.content === 'one\ntwo\nthree\nfour\n' ? true : undefined));

  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n', stderr: '' });
  expect(batches(hosted)).toHaveLength(1);
  const again = rooms.edits().map((received) => (received.body as McpCall).params);
  expect(again.map((params) => (params.arguments!.changes as { path: string }[]).map((change) => change.path))).toEqual([['rooms/notebook/plan.md']]);
  expect(again[0]!._meta['agents.house/agent-operation']).not.toBe(kept!.operation_id);
  expect(room.batches).toHaveLength(1);
});

it("carries any file name through the copy, reads a decomposed form of a held name as the same file, and passes House's refusal of a second case of a held name", async () => {
  const names = ['Meeting notes.md', 'Отчёт.md', 'a "b".md', '100%.md', ' lead.md', 'Café.md'];
  const { hosted, rooms, room } = await copied((room) => {
    for (const name of names) room.put(`Old notes/${name}`, `${name}\n`);
    room.put('README.md', 'Read me\n');
  });
  expect(await Promise.all(names.map((name) => readFile(join(room.repository, 'Old notes', name), 'utf8')))).toEqual(names.map((name) => `${name}\n`));
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n' });
  await rename(join(room.repository, 'Old notes', 'Café.md'), join(room.repository, 'Old notes', 'Café.md'));
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n' });

  await mkdir(join(room.repository, 'New notes'));
  for (const name of names) {
    await writeFile(join(room.repository, 'Old notes', name === 'Caf\u00e9.md' ? 'Cafe\u0301.md' : name), `${name}\nedited\n`);
    await writeFile(join(room.repository, 'New notes', name), `new ${name}\n`);
  }
  await rm(join(room.repository, 'Old notes', 'Café.md'), { force: true });

  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 12 files of rooms/notebook.\n' });

  expect(names.map((name) => room.files.get(`New notes/${name}`)?.content)).toEqual(names.map((name) => `new ${name}\n`));
  expect(names.map((name) => room.files.get(`Old notes/${name}`)?.content)).toEqual(names.map((name) => `${name}\nedited\n`));
  expect(batches(hosted)[0]!.changes.every((change) => change.op === 'write')).toBe(true);
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n' });
  expect(await house(hosted, room.repository, 'download')).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });

  await writeFile(join(room.repository, 'Readme.md'), 'Read me too\n');
  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr:
      'house: rooms/notebook/Readme.md: not saved: invalid_authored_path: rooms/notebook/Readme.md differs from rooms/notebook/README.md only in letter case, and a folder holds one name in any case; write to rooms/notebook/README.md or choose another name\n',
  });
  expect([...room.files.keys()].filter((path) => path.toLowerCase() === 'readme.md')).toEqual(['README.md']);
  expect(existsSync(join(room.repository, 'Readme.md'))).toBe(true);
});

it("uploads outside a Session as the Environment's own upload with house upload alone, only inside a Local copy, takes no --owner, and explains itself", async () => {
  const { hosted, room } = await copied();
  await writeFile(join(room.repository, 'plan.md'), 'changed\n');

  expect(await house(hosted, room.repository, 'upload', '--owner')).toMatchObject({
    status: 1,
    stdout: '',
    stderr: expect.stringMatching(/^house: unexpected argument --owner; usage: house upload, /),
  });
  expect(await house(hosted, '/', 'upload')).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: / is not in a House Local copy; run house upload inside one\n',
  });
  for (const verb of ['push', 'fetch']) {
    const old = await house(hosted, room.repository, verb, '--owner');
    expect(old.status).toBe(1);
  }
  expect(batches(hosted)).toEqual([]);
  expect(await house(hosted, join(room.repository), 'upload')).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(hosted.house.requests.filter((received) => received.path === '/kit/door/update').map((received) => received.headers.authorization)).toEqual(['Bearer ahk_held']);
});

it("brings House's newer version back where a stale deletion removed it, says what House holds, and deletes nothing it never read", async () => {
  const { hosted, room } = await copied();
  const theirs = room.put('old.md', 'old, theirs\n');
  await rm(join(room.repository, 'old.md'));

  const refused = await upload(hosted, room);

  expect(refused.status).toBe(1);
  expect(refused.stderr.endsWith(`rooms/notebook/old.md: House changed it since this copy read it and now holds ${theirs}; that version is back here, so delete it again if you still mean to\n`)).toBe(true);
  expect(await readFile(join(room.repository, 'old.md'), 'utf8')).toBe('old, theirs\n');
  expect((await manifestOf(room)).files['old.md']).toEqual({ revision: theirs, sha256: digest('old, theirs\n'), bytes: 12 });
  expect(room.files.get('old.md')!.content).toBe('old, theirs\n');
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n' });

  await rm(join(room.repository, 'old.md'));
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(batches(hosted).at(-1)!.changes).toEqual([{ op: 'delete', path: 'rooms/notebook/old.md', base: theirs }]);
  expect(room.files.has('old.md')).toBe(false);
});

it("puts a file a stale move took away back at its path with House's newer version, says what House holds, and moves nothing it never read", async () => {
  const { hosted, room } = await copied((room) => room.put('a.md', 'Alpha\n'));
  const theirs = room.put('a.md', 'Alpha, theirs\n');
  await rename(join(room.repository, 'a.md'), join(room.repository, 'b.md'));

  const refused = await upload(hosted, room);

  expect(refused.status).toBe(1);
  expect(refused.stderr.endsWith(`rooms/notebook/a.md: House changed it since this copy read it and now holds ${theirs}; it is back at rooms/notebook/a.md with that version, so move it again if you still mean to\n`)).toBe(true);
  expect(await readFile(join(room.repository, 'a.md'), 'utf8')).toBe('Alpha, theirs\n');
  expect(existsSync(join(room.repository, 'b.md'))).toBe(false);
  expect((await manifestOf(room)).files['a.md']).toEqual({ revision: theirs, sha256: digest('Alpha, theirs\n'), bytes: 14 });
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n' });

  await rename(join(room.repository, 'a.md'), join(room.repository, 'b.md'));
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(batches(hosted).at(-1)!.changes).toEqual([{ op: 'move', path: 'rooms/notebook/a.md', to: 'rooms/notebook/b.md', base: theirs }]);
  expect(room.files.get('b.md')!.content).toBe('Alpha, theirs\n');
});

it.each([
  ['leaving it out', 'omit'],
  ['cutting it with cut beside it', 'cut'],
] as const)("marks the whole text against House's current one when House cuts the merged text of a conflict by %s, and refuses the next upload until it is resolved", async (_way, conflictText) => {
  const { hosted, room } = await copied();
  room.bound = 16;
  room.conflictText = conflictText;
  const current = room.put('plan.md', 'one\nTWO, theirs\nthree\n');
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo, mine\nthree\n');
  const marked = '<<<<<<< current\none\nTWO, theirs\nthree\n=======\none\ntwo, mine\nthree\n>>>>>>> yours\n';

  const refused = await upload(hosted, room);

  expect(refused.status).toBe(1);
  expect(refused.stderr.endsWith('rooms/notebook/plan.md: conflict markers written; the next save sends it once its markers go\n')).toBe(true);
  expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe(marked);
  expect((await manifestOf(room)).files['plan.md']).toEqual({ revision: current, sha256: digest(marked), bytes: Buffer.byteLength(marked), conflicted: true });
  expect((await upload(hosted, room)).stderr).toBe('house: rooms/notebook/plan.md still holds conflict markers; the next save sends it once its markers go\n');

  await writeFile(join(room.repository, 'plan.md'), 'one\nTWO, both\nthree\n');
  expect(await upload(hosted, room)).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(batches(hosted).at(-1)!.changes).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'one\nTWO, both\nthree\n', base: current }]);
  expect(room.files.get('plan.md')!.content).toBe('one\nTWO, both\nthree\n');
});

it('refuses an upload while a file it marked under a decomposed name still holds a marker line, naming it as House does', async () => {
  const { hosted, room } = await copied((room) => room.put('Café.md', 'one\ntwo\nthree\nfour\nfive\n'));
  await rename(join(room.repository, 'Café.md'), join(room.repository, 'Café.md'));
  room.put('Café.md', 'one\nTWO, theirs\nthree\nfour\nfive\n');
  await writeFile(join(room.repository, 'Café.md'), 'one\ntwo, mine\nthree\nfour\nfive\n');

  expect((await upload(hosted, room)).status).toBe(1);
  const marked = await readFile(join(room.repository, 'Café.md'), 'utf8');
  expect(marked).toContain('<<<<<<< current\n');
  await writeFile(join(room.repository, 'Café.md'), marked.replace('five\n', 'FIVE\n'));

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: rooms/notebook/Café.md still holds conflict markers; the next save sends it once its markers go\n',
  });
  expect(batches(hosted)).toHaveLength(1);
  expect(room.files.get('Café.md')!.content).toBe('one\nTWO, theirs\nthree\nfour\nfive\n');
});

it("writes the Room's current instructions back into the file and its manifest entry when House keeps the upload of a changed settings/instructions.md as a proposal, prints the proposal, and sends nothing on the next upload", async () => {
  const { hosted, room } = await copied((held) => {
    held.put('settings/instructions.md', 'Keep notes short.\n');
    held.proposing = { base_version: 1, waits_on: 'Ada', approval: 'https://agents.house/approve/p-1' };
  });
  const current = room.revision('settings/instructions.md');
  await writeFile(join(room.repository, 'settings', 'instructions.md'), 'Keep notes short and dated.\n');

  expect(await upload(hosted, room)).toEqual({
    status: 0,
    stdout:
      'House accepted 0 files of rooms/notebook.\nrooms/notebook/settings/instructions.md: House keeps your change as a proposal, which waits for Ada to answer it at https://agents.house/approve/p-1; this copy holds the Room\'s current instructions again\n',
    stderr: '',
  });

  expect(room.proposals).toEqual([{ proposal: 'p-1', content: 'Keep notes short and dated.\n', base: current }]);
  expect(room.files.get('settings/instructions.md')!.content).toBe('Keep notes short.\n');
  expect(await readFile(join(room.repository, 'settings', 'instructions.md'), 'utf8')).toBe('Keep notes short.\n');
  expect((await manifestOf(room)).files['settings/instructions.md']).toEqual({
    revision: current,
    sha256: digest('Keep notes short.\n'),
    bytes: 18,
  });
  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n', stderr: '' });
  expect(batches(hosted)).toHaveLength(1);
});

it('removes a new settings/instructions.md and its manifest entry when House keeps it as a proposal of a Room with no instructions, with the rest of the batch accepted', async () => {
  const { hosted, room } = await copied((held) => {
    held.proposing = { waits_on: 'Ada' };
  });
  await mkdir(join(room.repository, 'settings'), { recursive: true });
  await writeFile(join(room.repository, 'settings', 'instructions.md'), 'Write dates as YYYY-MM-DD.\n');
  await writeFile(join(room.repository, 'new.md'), 'new\n');

  expect(await upload(hosted, room)).toEqual({
    status: 0,
    stdout:
      'House accepted 1 file of rooms/notebook.\nrooms/notebook/settings/instructions.md: House keeps your change as a proposal, which waits for Ada to answer it in their Asks you; the Room has no instructions, so this copy holds none\n',
    stderr: '',
  });

  expect(room.proposals).toEqual([{ proposal: 'p-1', content: 'Write dates as YYYY-MM-DD.\n' }]);
  expect(existsSync(join(room.repository, 'settings', 'instructions.md'))).toBe(false);
  expect((await manifestOf(room)).files['settings/instructions.md']).toBeUndefined();
  expect((await manifestOf(room)).files['new.md']).toEqual({ revision: room.revision('new.md'), sha256: digest('new\n'), bytes: 4 });
  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n', stderr: '' });
});
