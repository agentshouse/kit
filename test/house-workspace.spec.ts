import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { hostKit, type Hosted } from './environment.ts';
import { accountOf, runKit, stop, temporaryDirectory, unmarked } from './kit.ts';
import { asides } from './refused-writes.ts';
import { manifestOf, manifestPath, serveRooms, type Room, type Rooms } from './rooms.ts';

const KIT = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

const CONFLICTED = '<<<<<<< current\nc, from House\n=======\nc, mine\n>>>>>>> yours\n';

async function absent(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

function recordOf(hosted: Hosted, room: Room): string {
  return join(hosted.home, 'local-copies', 'rooms', `${room.ref}.json`);
}

async function settings(hosted: Hosted): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(hosted.home, 'kit.json'), 'utf8')) as Record<string, unknown>;
}

async function earlierCopy(hosted: Hosted, room: Room, root: string): Promise<string> {
  const earlier = join(root, 'local-copies', 'rooms', room.ref);
  await mkdir(dirname(earlier), { recursive: true });
  await rename(room.repository, earlier);
  const record = JSON.parse(await readFile(recordOf(hosted, room), 'utf8')) as Record<string, unknown>;
  await writeFile(recordOf(hosted, room), JSON.stringify({ ...record, repository: earlier }));
  return earlier;
}

async function earlierKit(hosted: Hosted, rooms: Room[], root: string): Promise<void> {
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  await unmarked(dirname(rooms[0]!.repository));
  for (const room of rooms) await earlierCopy(hosted, room, root);
  if (root !== hosted.workspace) {
    await rename(join(hosted.workspace, 'agents'), join(root, 'agents'));
    await rm(hosted.workspace, { recursive: true, force: true });
  } else {
    await rm(join(root, 'rooms'), { recursive: true, force: true });
  }
  await writeFile(join(hosted.home, 'kit.json'), JSON.stringify({ ...(await settings(hosted)), workspace: root }));
}

async function copied(rooms: Rooms): Promise<{ notes: Room; design: Room }> {
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.put('c.md', 'c\n');
  const design = rooms.room('design');
  design.put('brief.md', 'Brief\n');
  await rooms.download([notes, design]);
  await rooms.download([notes]);
  await unmarked(dirname(notes.repository));
  await writeFile(join(notes.repository, 'a.md'), 'a, changed here\n');
  await writeFile(join(notes.repository, 'new.md'), 'new here\n');
  await writeFile(join(notes.repository, 'c.md'), CONFLICTED);
  const manifest = await manifestOf(notes);
  manifest.files['c.md'] = { ...manifest.files['c.md']!, conflicted: true } as (typeof manifest.files)[string];
  await writeFile(manifestPath(notes.home, notes.repository), `${JSON.stringify(manifest)}\n`);
  await writeFile(join(design.repository, 'draft.md'), 'draft\n');
  return { notes, design };
}

async function started(hosted: Hosted): Promise<{ status: number | null; stderr: string }> {
  const kit = runKit(['resident'], hosted.environment);
  hosted.kit = kit;
  const status = await kit.exited;
  return { status, stderr: kit.stderr() };
}

async function reportedAgain(hosted: Hosted): Promise<Record<string, unknown>> {
  const reported = hosted.reports.length;
  await hosted.restart();
  return until(() => hosted.reports.slice(reported).find((report) => report.settings !== undefined));
}

it('lays out a fresh install in ~/house holding its rooms, and reports no Agent base', async () => {
  const hosted = await hostKit([{}], { folders: false });
  const folder = join(accountOf(hosted.home), 'house');

  expect(await readdir(folder)).toEqual(['rooms']);
  expect((await stat(folder)).mode & 0o777).toBe(0o700);
  expect((await stat(join(folder, 'rooms'))).mode & 0o777).toBe(0o500);
  expect(await settings(hosted)).toMatchObject({ workspace: folder });
  expect(await until(() => hosted.reports[0])).not.toHaveProperty('agent_base');
  await absent(join(hosted.home, 'agents'));
  await absent(join(hosted.home, 'rooms'));
});

it("moves an earlier workspace in Kit home to ~/house at its first start, each copy to its Room's handle with its changed, new and conflicted files and manifest, a copy it no longer follows aside, ends for its supervisor, and sets the changed, new and conflicted files aside at its next start, sending none", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const { notes, design } = await copied(rooms);
  const manifest = await manifestOf(notes);
  await writeFile(join(hosted.workspace, 'agents', 'agent-1', 'notes.md'), 'kept\n');
  await earlierKit(hosted, [notes, design], hosted.home);

  const moved = await started(hosted);

  expect(moved.status).toBe(1);
  expect(moved.stderr.split('\n').at(-2)).toBe(`kit: Kit ${KIT.version} moved its workspace to ${hosted.workspace}; its supervisor starts it there`);
  expect(await readFile(join(hosted.workspace, 'rooms', 'notebook', 'a.md'), 'utf8')).toBe('a, changed here\n');
  expect(await readFile(join(hosted.workspace, 'rooms', 'notebook', 'new.md'), 'utf8')).toBe('new here\n');
  expect(await readFile(join(hosted.workspace, 'rooms', 'notebook', 'c.md'), 'utf8')).toBe(CONFLICTED);
  expect(await manifestOf(notes)).toEqual(manifest);
  const kept = join(hosted.workspace, 'rooms', `${design.ref} (kept)`);
  expect(await readFile(join(kept, 'draft.md'), 'utf8')).toBe('draft\n');
  expect(await readFile(join(hosted.workspace, 'agents', 'agent-1', 'notes.md'), 'utf8')).toBe('kept\n');
  expect(JSON.parse(await readFile(recordOf(hosted, notes), 'utf8'))).toMatchObject({ repository: notes.repository });
  expect(JSON.parse(await readFile(recordOf(hosted, design), 'utf8'))).toMatchObject({ repository: kept });
  expect(await settings(hosted)).toMatchObject({ workspace: hosted.workspace });
  expect((await readdir(join(hosted.home, 'local-copies', 'rooms'))).sort()).toEqual([`${design.ref}.house`, `${design.ref}.json`, `${notes.ref}.house`, `${notes.ref}.json`].sort());
  await absent(join(hosted.home, 'agents'));
  await absent(join(hosted.home, 'rooms'));

  expect(await reportedAgain(hosted)).toMatchObject({ settings: { workspace: hosted.workspace } });

  expect((await readdir(join(hosted.workspace, 'rooms'))).filter((name) => !name.startsWith('.')).sort()).toEqual([`${design.ref} (kept)`, 'notebook'].sort());
  await until(async () => (await asides(hosted.workspace, 'notebook'))[0]);
  await until(async () => ((await readFile(join(notes.repository, 'c.md'), 'utf8').catch(() => null)) === 'c\n' ? true : undefined));
  expect((await asides(hosted.workspace, 'notebook')).map(({ files }) => files)).toEqual([{ 'a.md': 'a, changed here\n', 'c.md': CONFLICTED, 'new.md': 'new here\n' }]);
  expect((await readdir(notes.repository)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'c.md']);
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('a\n');
  expect(hosted.house.requests.filter((request) => request.path === '/kit/door/update')).toEqual([]);
});

it('keeps a workspace its person set elsewhere at its path and lays its Local copies out there by handle', async () => {
  const workspace = join(await temporaryDirectory(), 'Work');
  const hosted = await hostKit([{}], { workspace });
  const rooms = serveRooms(hosted);
  const { notes, design } = await copied(rooms);
  await earlierKit(hosted, [notes, design], workspace);

  const moved = await started(hosted);

  expect(moved.status).toBe(1);
  expect(moved.stderr.split('\n').at(-2)).toBe(`kit: Kit ${KIT.version} laid out its workspace ${workspace}; its supervisor starts it again`);
  expect(await readFile(join(workspace, 'rooms', 'notebook', 'new.md'), 'utf8')).toBe('new here\n');
  expect(await readFile(join(workspace, 'rooms', `${design.ref} (kept)`, 'draft.md'), 'utf8')).toBe('draft\n');
  await absent(join(workspace, 'local-copies'));
  await absent(join(accountOf(hosted.home), 'house'));
  expect(await settings(hosted)).toMatchObject({ workspace });
  expect(await reportedAgain(hosted)).toMatchObject({ settings: { workspace } });
});

it("keeps an earlier workspace in Kit home where ~/house holds what is not Kit's, lays it out there and names it as the setting, and moves nothing at the next start", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const { notes, design } = await copied(rooms);
  await earlierKit(hosted, [notes, design], hosted.home);
  const folder = join(accountOf(hosted.home), 'house');
  await mkdir(folder);
  await writeFile(join(folder, 'mine.txt'), 'mine\n');

  const moved = await started(hosted);

  expect(moved.status).toBe(1);
  expect(moved.stderr.split('\n').at(-2)).toBe(`kit: Kit ${KIT.version} laid out its workspace ${hosted.home}; its supervisor starts it again`);
  expect(await readFile(join(hosted.home, 'rooms', 'notebook', 'a.md'), 'utf8')).toBe('a, changed here\n');
  expect(await readdir(folder)).toEqual(['mine.txt']);
  expect(await settings(hosted)).toMatchObject({ workspace: hosted.home });

  expect(await reportedAgain(hosted)).toMatchObject({ settings: { workspace: hosted.home } });
  expect(await readdir(folder)).toEqual(['mine.txt']);
  expect((await readdir(join(hosted.home, 'rooms'))).filter((name) => !name.startsWith('.')).sort()).toEqual([`${design.ref} (kept)`, 'notebook'].sort());
});

it("moves every folder of an earlier workspace at its first start, one an Agent's owner chose among them, reading no Agent from House, and a Session's record of its folder with it", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const { notes, design } = await copied(rooms);
  await earlierKit(hosted, [notes, design], hosted.home);
  const reader = join(hosted.home, 'agents', 'reader');
  await mkdir(reader, { recursive: true });
  await writeFile(join(reader, 'chosen.md'), 'chosen\n');
  const place = join(hosted.home, 'local-copies', 'places', 'session-in-reader.json');
  await mkdir(dirname(place), { recursive: true });
  await writeFile(place, JSON.stringify({ session: reader }));
  const desired = () => hosted.house.requests.filter((request) => request.path === '/kit/agents/desired/list').length;
  const read = desired();

  const moved = await started(hosted);

  expect(moved.status).toBe(1);
  expect(moved.stderr.split('\n').at(-2)).toBe(`kit: Kit ${KIT.version} moved its workspace to ${hosted.workspace}; its supervisor starts it there`);
  expect(await readFile(join(hosted.workspace, 'agents', 'reader', 'chosen.md'), 'utf8')).toBe('chosen\n');
  await absent(reader);
  expect(JSON.parse(await readFile(place, 'utf8'))).toEqual({ session: join(hosted.workspace, 'agents', 'reader') });
  expect(await readFile(join(hosted.workspace, 'rooms', 'notebook', 'new.md'), 'utf8')).toBe('new here\n');
  expect(await readFile(join(hosted.workspace, 'rooms', `${design.ref} (kept)`, 'draft.md'), 'utf8')).toBe('draft\n');
  expect(desired()).toBe(read);
});
