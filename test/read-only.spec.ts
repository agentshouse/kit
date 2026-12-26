import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until } from './double.ts';
import { hostKit, lastCall, type Hosted, type Hosting } from './environment.ts';
import { accountOf, filesUnder, runKit, temporaryDirectory } from './kit.ts';
import { earlierFolder, house, manifestPath, serveRooms, type HouseRun, type Room, type Rooms } from './rooms.ts';
import { asides, bytesUnder, tried, writableUnder } from './refused-writes.ts';

const REFUSED_ASIDES = fileURLToPath(new URL('./refused-asides.ts', import.meta.url));
const DENIED = ['Permission denied', 'Permission denied', 'Permission denied', 'Permission denied'];
const INSTRUCTIONS = 'Write dates as YYYY-MM-DD.\n';

interface Staged {
  hosted: Hosted;
  rooms: Rooms;
  garden: Room;
}

async function staged(hosting: Hosting = {}): Promise<Staged> {
  const hosted = await hostKit([{}], { ...hosting, tools: { guide: catalogue([], () => ({})), ...hosting.tools } });
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.put('plan.md', 'Plant beans\n');
  garden.put('notes/week.md', 'Monday: rain\n');
  garden.instructions = INSTRUCTIONS;
  garden.skills = [{ name: 'weeding', own: true, files: { 'SKILL.md': '---\nname: weeding\ndescription: Weed.\n---\n\nPull.\n' } }];
  rooms.answered = [garden];
  expect((await rooms.download([garden])).status).toBe(0);
  return { hosted, rooms, garden };
}

async function forced(folder: string, path: string, text: string): Promise<void> {
  const parts = path.split('/').slice(0, -1);
  for (let depth = 0; depth <= parts.length; depth++) {
    const at = join(folder, ...parts.slice(0, depth));
    await mkdir(at, { recursive: true });
    await chmod(at, 0o755);
  }
  await chmod(join(folder, path), 0o644).catch(() => undefined);
  await writeFile(join(folder, path), text);
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

async function shows(path: string, text: string): Promise<void> {
  await until(async () => ((await readFile(path, 'utf8').catch(() => null)) === text ? true : undefined));
}

function info(hosted: Hosted, path: string): Promise<HouseRun> {
  return house(hosted, hosted.workspace, 'info', JSON.stringify({ path }));
}

function sentTo(hosted: Hosted, text: string): unknown[] {
  return hosted.house.requests.filter((request) => JSON.stringify(request.body ?? null).includes(text));
}

it("refuses an ordinary account's write, new file, rename and delete in a Room's folder, its skills and generated files included, in the folder of a Room below the Keep level a Session opened in too, and lands the Room's next text with the mark standing again", async () => {
  const { hosted, rooms, garden } = await staged();
  const club = rooms.room('club');
  club.instructions = INSTRUCTIONS;
  rooms.open = [club];
  await hosted.restart(() => earlierFolder(hosted, club, 'agent-session-9'));
  expect((await rooms.download([garden])).status).toBe(0);
  const all = join(hosted.workspace, 'rooms');
  const before = await bytesUnder(all);

  for (const [folder, name] of [
    ['garden', 'plan.md'],
    ['garden/notes', 'week.md'],
    ['garden', 'AGENTS.md'],
    ['garden/.claude/skills/weeding', 'SKILL.md'],
    ['club', 'CLAUDE.md'],
    ['.', 'garden'],
  ] as const) {
    const refused = tried(join(all, folder), name);
    expect(name === 'garden' ? refused.slice(1) : refused).toEqual(name === 'garden' ? ['Permission denied', 'Permission denied', 'Is a directory'] : DENIED);
  }
  expect(await bytesUnder(all)).toEqual(before);

  garden.put('plan.md', 'Plant peas\n');
  garden.put('beds/north.md', 'Peas\n');
  garden.remove('notes/week.md');
  noticed(hosted, garden);
  await shows(join(garden.repository, 'plan.md'), 'Plant peas\n');
  await shows(join(garden.repository, 'beds/north.md'), 'Peas\n');
  await until(async () => ((await readdir(garden.repository)).includes('notes') ? undefined : true));
  expect((await rooms.download([garden])).status).toBe(0);

  expect(await writableUnder(all)).toEqual([]);
  expect(tried(garden.repository, 'plan.md')).toEqual(DENIED);
});

it('marks everything again at its start after a write cut short', async () => {
  const { hosted, garden } = await staged();

  await hosted.restart(async () => {
    await chmod(garden.repository, 0o755);
    await chmod(join(garden.repository, 'notes'), 0o755);
    await chmod(join(garden.repository, 'plan.md'), 0o644);
  });

  expect(await writableUnder(join(hosted.workspace, 'rooms'))).toEqual([]);
});

it('marks each file and folder it writes into a Room folder whose mark someone lifted', async () => {
  const { hosted, garden } = await staged();
  await chmod(garden.repository, 0o755);

  garden.put('plan.md', 'Plant peas\n');
  garden.put('beds/north.md', 'Peas\n');
  noticed(hosted, garden);
  await shows(join(garden.repository, 'beds/north.md'), 'Peas\n');
  await shows(join(garden.repository, 'plan.md'), 'Plant peas\n');

  expect(await writableUnder(garden.repository)).toEqual(['']);
});

it('keeps a changed file it cannot set aside, bringing nothing over it, and says so, naming no save', async () => {
  const { hosted, garden } = await staged({ node: ['--import', REFUSED_ASIDES] });
  await forced(garden.repository, 'plan.md', 'mine\n');
  garden.put('plan.md', 'Plant peas\n');

  const downloaded = await house(hosted, hosted.workspace, 'download');

  expect(downloaded).toMatchObject({ status: 0, stdout: "rooms/garden/plan.md: what stands there could not be set aside, so House's change was not brought\n" });
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('mine\n');
  expect(await asides(hosted.workspace, 'garden')).toEqual([]);
});

it("takes House's newer text in a file as its own write, cut short before its record, and sets nothing aside", async () => {
  const { hosted, garden } = await staged();

  await hosted.restart(async () => {
    garden.put('plan.md', 'Plant peas\n');
    await forced(garden.repository, 'plan.md', 'Plant peas\n');
  });
  expect((await info(hosted, 'rooms/garden/plan.md')).stdout).not.toContain('Set aside');

  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant peas\n');
  expect(await asides(hosted.workspace, 'garden')).toEqual([]);
});

it("sets aside at its start a file changed past the refusal, a file added and a changed generated file and skill, puts House's text back, sends none of them, and names them once in the next answer that names the Room", async () => {
  const { hosted, rooms, garden } = await staged();
  const before = await bytesUnder(garden.repository);
  const other = rooms.room('club');
  rooms.open = [other];

  await hosted.restart(async () => {
    await forced(garden.repository, 'plan.md', 'my secret plan\n');
    await forced(garden.repository, 'drafts/new.md', 'my secret draft\n');
    await forced(garden.repository, 'AGENTS.md', 'my secret rule\n');
    await forced(garden.repository, '.claude/skills/weeding/SKILL.md', 'my secret skill\n');
    await chmod(join(garden.repository, 'notes'), 0o755);
    await rm(join(garden.repository, 'notes/week.md'), { force: true });
  });
  await until(async () => (JSON.stringify(await bytesUnder(garden.repository).catch(() => null)) === JSON.stringify(before) ? true : undefined));

  const moved = await asides(hosted.workspace, 'garden');
  const files = Object.fromEntries(moved.flatMap((aside) => Object.entries(aside.files)));
  expect(files).toEqual({
    '.claude/skills/weeding/SKILL.md': 'my secret skill\n',
    'AGENTS.md': 'my secret rule\n',
    'drafts/new.md': 'my secret draft\n',
    'plan.md': 'my secret plan\n',
  });
  const drafts = moved.find((aside) => 'drafts/new.md' in aside.files)!;
  expect((await stat(join(drafts.time, 'drafts'))).mode & 0o200).toBe(0o200);
  expect(await writableUnder(join(hosted.workspace, 'rooms'))).toEqual([]);

  expect((await info(hosted, 'rooms/club')).stdout).not.toContain('Set aside');
  const told = (await info(hosted, 'rooms/garden')).stdout.trimEnd().split('\n').at(-1)!;
  expect(told).toMatch(/^Set aside, not sent, since a Room's folder is read-only: .*; house write <path> <file> sends one$/);
  for (const path of Object.keys(files)) expect(told).toContain(`rooms/garden/${path}`);
  for (const { time } of moved) expect(told).toContain(` in ${time};`);
  expect((await info(hosted, 'rooms/garden')).stdout).not.toContain('Set aside');
  expect(sentTo(hosted, 'my secret')).toEqual([]);
  expect(rooms.edits()).toEqual([]);
});

it("sets a changed document aside before it writes the Room's newer text into it, and again later, keeping both", async () => {
  const { hosted, rooms, garden } = await staged();
  const plan = join(garden.repository, 'plan.md');

  await forced(garden.repository, 'plan.md', 'first of mine\n');
  garden.put('plan.md', 'Plant peas\n');
  noticed(hosted, garden);
  await shows(plan, 'Plant peas\n');
  await forced(garden.repository, 'plan.md', 'second of mine\n');
  garden.put('plan.md', 'Plant leeks\n');
  noticed(hosted, garden);
  await shows(plan, 'Plant leeks\n');

  expect((await asides(hosted.workspace, 'garden')).map(({ files }) => files)).toEqual([{ 'plan.md': 'first of mine\n' }, { 'plan.md': 'second of mine\n' }]);
  const told = (await info(hosted, 'rooms/garden/plan.md')).stdout;
  for (const { time } of await asides(hosted.workspace, 'garden')) expect(told).toContain(time);
  expect(rooms.edits()).toEqual([]);
});

it("sets aside a document a house call names and puts House's text back before the command ends, the accepted text where the call changes it", async () => {
  const { hosted, rooms, garden } = await staged();
  await forced(garden.repository, 'plan.md', 'mine\n');

  expect((await info(hosted, 'rooms/garden/plan.md')).stdout).toContain('Set aside, not sent');
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant beans\n');

  await forced(garden.repository, 'plan.md', 'mine again\n');
  const draft = join(await temporaryDirectory(), 'draft.md');
  await writeFile(draft, 'Plant garlic\n');
  const written = await house(hosted, hosted.workspace, 'write', 'rooms/garden/plan.md', draft);

  expect(written.status).toBe(0);
  expect(written.stdout.trimEnd().split('\n').at(-1)).toContain('Set aside, not sent');
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant garlic\n');
  expect(garden.files.get('plan.md')!.content).toBe('Plant garlic\n');
  expect((await asides(hosted.workspace, 'garden')).map(({ files }) => files)).toEqual([{ 'plan.md': 'mine\n' }, { 'plan.md': 'mine again\n' }]);
  expect(rooms.edits()).toHaveLength(1);
  expect(await writableUnder(join(hosted.workspace, 'rooms'))).toEqual([]);
});

it("sets a Room's folder whose record is gone aside whole and makes it again, sending nothing of it", async () => {
  const { hosted, garden } = await staged();
  await hosted.restart(async () => {
    await rm(manifestPath(hosted.home, garden.repository));
    await forced(garden.repository, 'plan.md', 'unrecorded\n');
  });

  await shows(join(garden.repository, 'plan.md'), 'Plant beans\n');
  expect((await asides(hosted.workspace, 'garden')).flatMap(({ files }) => Object.entries(files))).toContainEqual(['plan.md', 'unrecorded\n']);
  expect(await writableUnder(join(hosted.workspace, 'rooms'))).toEqual([]);
  expect(sentTo(hosted, 'unrecorded')).toEqual([]);
});

it('sets nothing aside where house write sends the very text a file was changed to', async () => {
  const { hosted, garden } = await staged();
  await forced(garden.repository, 'plan.md', 'Plant garlic\n');

  const written = await house(hosted, hosted.workspace, 'write', 'rooms/garden/plan.md', join(garden.repository, 'plan.md'));

  expect(written).toMatchObject({ status: 0 });
  expect(written.stdout).not.toContain('Set aside');
  expect(await asides(hosted.workspace, 'garden')).toEqual([]);
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant garlic\n');
});

it('compares the whole folder at the start of a Session in the Room, moving a folder with its own Git whole', async () => {
  const { hosted, garden } = await staged();
  await forced(garden.repository, 'notes/week.md', 'mine\n');
  await forced(garden.repository, 'clone/.git/HEAD', 'ref: refs/heads/main\n');
  await forced(garden.repository, 'clone/code.ts', 'export {};\n');

  hosted.call({ kind: 'open', room_ref: garden.ref, name: 'Plan' });
  await hosted.result(lastCall());

  expect(await readFile(join(garden.repository, 'notes/week.md'), 'utf8')).toBe('Monday: rain\n');
  expect((await readdir(garden.repository)).includes('clone')).toBe(false);
  expect((await asides(hosted.workspace, 'garden')).map(({ files }) => files)).toEqual([{ 'clone/.git/HEAD': 'ref: refs/heads/main\n', 'clone/code.ts': 'export {};\n', 'notes/week.md': 'mine\n' }]);
});

it("sends nothing from a Room's folder, and refuses house upload with no JSON object there with its usage", async () => {
  const { hosted, rooms, garden } = await staged();
  await forced(garden.repository, 'plan.md', 'mine\n');

  expect(await house(hosted, garden.repository, 'upload')).toMatchObject({
    status: 1,
    stderr: `house: usage: house upload '{"file":"<local file>","path":"rooms/<handle>/<path>"}', adding "base", the revision it replaces, or house upload '{"path":"rooms/<handle>/<folder>"}' for the link where your User picks the files\n`,
  });
  // Four seconds outlast the three an earlier release's save waited after the last change, so a save this write started would have come.
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  expect(rooms.edits()).toEqual([]);
  expect(sentTo(hosted, 'mine')).toEqual([]);
});

it("carries the set-aside folder with the workspace's move and leaves the Rooms read-only at the new root", async () => {
  const { hosted, garden } = await staged();
  await forced(garden.repository, 'plan.md', 'mine\n');
  await info(hosted, 'rooms/garden/plan.md');
  const [aside] = await asides(hosted.workspace, 'garden');
  const root = join(await temporaryDirectory(), 'moved');

  const settings = runKit(['settings', 'workspace', root], { HOME: accountOf(hosted.home) });
  expect(await settings.exited).toBe(0);
  await hosted.kit.exited;

  const kept = join(root, aside!.time.slice(hosted.workspace.length + 1), 'plan.md');
  expect(await readFile(kept, 'utf8')).toBe('mine\n');
  expect(await readdir(hosted.workspace).catch(() => [])).toEqual([]);
  expect(await writableUnder(join(root, 'rooms'))).toEqual([]);
  expect(tried(join(root, 'rooms', 'garden'), 'plan.md')).toEqual(DENIED);
  expect(await readFile(join(root, 'rooms', 'garden', 'plan.md'), 'utf8')).toBe('Plant beans\n');
});

it("names at the new root the files it set aside before the workspace's move and told no answer of", async () => {
  const { hosted, garden } = await staged();
  const before = await bytesUnder(garden.repository);
  await hosted.restart(() => forced(garden.repository, 'plan.md', 'mine\n'));
  await until(async () => (JSON.stringify(await bytesUnder(garden.repository).catch(() => null)) === JSON.stringify(before) ? true : undefined));
  const [aside] = await asides(hosted.workspace, 'garden');
  const root = join(await temporaryDirectory(), 'moved');

  const settings = runKit(['settings', 'workspace', root], { HOME: accountOf(hosted.home) });
  expect(await settings.exited).toBe(0);
  await hosted.kit.exited;
  await hosted.restart();

  const told = (await info(hosted, 'rooms/garden')).stdout.trimEnd().split('\n').at(-1)!;
  expect(told).toBe(`Set aside, not sent, since a Room's folder is read-only: rooms/garden/plan.md in ${join(root, aside!.time.slice(hosted.workspace.length + 1))}; house write <path> <file> sends one`);
});
