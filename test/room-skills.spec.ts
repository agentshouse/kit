import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { agentInstructions, listSkills } from '@agentshouse/skills';
import { beforeEach, expect, it } from 'vitest';
import { catalogue, type OwnSkills } from './catalogue.ts';
import { settle, until } from './double.ts';
import { clocked, hostKit, lastCall, ProtocolRefusal, type Hosted, type Hosting } from './environment.ts';
import { accountOf, runKit, unmarked } from './kit.ts';
import { heldBack, house, manifestOf, manifestPath, serveRooms, type Room, type Rooms, type RoomSkill } from './rooms.ts';

const SKILL_SET = fileURLToPath(new URL('../node_modules/@agentshouse/skills/set/', import.meta.url));
const [FIRST, SECOND] = listSkills().map((skill) => skill.name) as [string, string];
const UPSTREAM = listSkills().map((skill) => skill.name);
const FOLDERS = [join('.agents', 'skills'), join('.claude', 'skills')];
const INSTRUCTIONS = 'Write dates as YYYY-MM-DD.\n';
const OWNED = 'weekly-review';
const OWNED_FILES = {
  'SKILL.md': `---\nname: ${OWNED}\ndescription: Reviews the week.\n---\n# Weekly review\n\nReviews the week.\n`,
  'steps/first.md': 'Read the week.\n',
};
const EDITED_FILES = { ...OWNED_FILES, 'steps/first.md': 'Read the week twice.\n' };
const MINE = { 'SKILL.md': `---\nname: ${OWNED}\ndescription: My own weekly review.\n---\n# My weekly review\n` };
const NEWER = 'newer-house-skill';
const HELD_SKILLS: Hosting = { node: ['--import', fileURLToPath(new URL('./held-skills.ts', import.meta.url))] };

let own: OwnSkills = {};

beforeEach(() => {
  own = {};
});

interface Staged {
  hosted: Hosted;
  rooms: Rooms;
  notes: Room;
}

async function staged(hosting: Hosting = {}, skills: RoomSkill[] = []): Promise<Staged> {
  const hosted = await hostKit([{}], { skills: [], ...hosting, tools: { guide: catalogue(UPSTREAM, () => own), ...hosting.tools } });
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.instructions = INSTRUCTIONS;
  notes.skills = skills;
  return { hosted, rooms, notes };
}

function owned(files: Readonly<Record<string, string>> = OWNED_FILES): RoomSkill {
  return { name: OWNED, own: true, files };
}

async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

async function folderTree(folder: string): Promise<string[]> {
  const trees = await Promise.all(FOLDERS.map((skills) => tree(join(folder, skills))));
  expect(trees[1], 'the .claude/skills of the folder').toEqual(trees[0]);
  return trees[0]!;
}

async function filesOf(root: string): Promise<Record<string, string>> {
  return Object.fromEntries(await Promise.all((await tree(root)).map(async (path) => [path, await readFile(join(root, path), 'utf8')] as const)));
}

async function written(folder: string, name: string): Promise<Record<string, string>> {
  const files = await Promise.all(FOLDERS.map((skills) => filesOf(join(folder, skills, name))));
  expect(files[1], `.claude/skills/${name}`).toEqual(files[0]);
  return files[0]!;
}

async function holds(folder: string, name: string, files: Readonly<Record<string, string>>): Promise<void> {
  const read = () => Promise.all(FOLDERS.map((skills) => filesOf(join(folder, skills, name)).catch(() => null)));
  await until(async () => (await read()).every((held) => isDeepStrictEqual(held, files))).catch(async (error: unknown) => {
    for (const [index, held] of (await read()).entries()) expect(held, `${FOLDERS[index]}/${name}`).toEqual(files);
    throw error;
  });
}

function packaged(name: string): Promise<Record<string, string>> {
  return filesOf(join(SKILL_SET, name));
}

async function absent(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

function roomAsks(hosted: Hosted): Record<string, unknown>[] {
  return hosted.mcp
    .map((request) => (request.body as { params: { name?: string; arguments?: Record<string, unknown> } }).params)
    .filter(({ name, arguments: args }) => name === 'guide' && args?.room !== undefined)
    .map(({ arguments: args }) => args!);
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

async function recorded(room: Room): Promise<unknown> {
  return ((await manifestOf(room)) as { skills?: unknown }).skills;
}

async function recordedWhole(room: Room): Promise<void> {
  await until(async () => ((await recorded(room)) as { digest?: string } | undefined)?.digest !== '');
}

function record(names: readonly string[], listed: readonly string[], approved: number | null = 1): Record<string, unknown> {
  return { approved, listed: [...listed].sort(), sources: expect.any(Object), names: [...names].sort(), digest: names.length === 0 ? expect.any(String) : expect.stringMatching(/^[0-9a-f]{64}$/u) };
}

async function opened(hosted: Hosted, index: number, room: Room, name: string, run = false): Promise<void> {
  const ran = run ? { run: { name, repository: null } } : {};
  hosted.call({ kind: 'open', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, room_ref: room.ref, name, ...ran });
  const answer = (await hosted.result(lastCall())) as { harness_session_id?: string; refused?: string };
  if (answer.harness_session_id === undefined) throw new Error(`the open was refused: ${answer.refused}`);
}

async function reconnected(hosted: Hosted): Promise<void> {
  const opens = hosted.house.connections.length;
  hosted.connection.close(1012, 'deploy');
  await until(() => hosted.house.connections.length > opens);
}

async function kitSettings(hosted: Hosted, ...operands: string[]): Promise<void> {
  const kit = runKit(['settings', ...operands], { HOME: accountOf(hosted.home) });
  expect(await kit.exited, kit.stderr()).toBe(0);
}

it("writes into a copied Room's folder, in .agents/skills and .claude/skills alike, the Room owner's own skill at the files the member's approved version carries and House's at the package's text whatever House's answer holds, none of a name among the Environment's skills nor of a House skill the package lacks, and marks what it wrote in the manifest", async () => {
  const { hosted, rooms, notes } = await staged({ skills: [FIRST] }, [
    { name: FIRST, files: { 'SKILL.md': 'House answers its first skill\n' } },
    { name: SECOND, files: { 'SKILL.md': 'House answers another text\n' } },
    owned(),
    { name: NEWER, files: { 'SKILL.md': 'a skill of a newer package\n' } },
  ]);

  expect(await rooms.download([notes])).toMatchObject({ status: 0, stdout: `${notes.root}: copied to ${notes.repository}\n` });

  expect((await readdir(join(notes.repository, '.agents', 'skills'))).sort()).toEqual([OWNED, SECOND].sort());
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
  expect(await written(notes.repository, SECOND)).toEqual(await packaged(SECOND));
  await absent(join(notes.repository, '.agents', 'skills', FIRST));
  await absent(join(notes.repository, '.claude', 'skills', FIRST));
  await absent(join(notes.repository, '.agents', 'skills', NEWER));
  expect(await recorded(notes)).toEqual(record([OWNED, SECOND], [FIRST, SECOND, OWNED, NEWER]));
  expect(((await recorded(notes)) as { sources: unknown }).sources).toEqual({ [FIRST]: 'environment', [SECOND]: expect.stringMatching(/^house:[0-9a-f]{64}$/u) });
  expect(Object.keys((await manifestOf(notes)).files)).toEqual(['a.md']);
  expect(roomAsks(hosted)).toEqual([{ op: 'skill', room: notes.ref, long: true }]);
});

it("writes each listed skill as House answers it for the Room, whatever the member's own skill of that name holds", async () => {
  own = { [OWNED]: MINE, [SECOND]: { 'SKILL.md': 'My own second skill\n' } };
  const { hosted, rooms, notes } = await staged();
  await rooms.download([notes]);
  notes.approved = 2;
  notes.skills = [owned(), { name: SECOND, files: {} }];

  expect(await house(hosted, notes.repository, 'download')).toMatchObject({ status: 0 });

  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
  expect(await written(notes.repository, SECOND)).toEqual(await packaged(SECOND));
  expect(await recorded(notes)).toEqual(record([OWNED, SECOND], [OWNED, SECOND], 2));
});

it("writes none for a member at no version, asking House nothing of the Room's skills", async () => {
  const { hosted, rooms, notes } = await staged({}, [owned()]);
  notes.approved = null;

  await rooms.download([notes]);

  await absent(join(notes.repository, '.agents'));
  await absent(join(notes.repository, '.claude'));
  expect(await recorded(notes)).toEqual(record([], [], null));
  expect(roomAsks(hosted)).toEqual([]);
});

it("writes the skills of an approved version whose text compiles to nothing beside an AGENTS.md of House's lines alone, keeps them once the folder's text goes, and deletes them once the Environment no longer reaches the Room", async () => {
  const { rooms, notes } = await staged({}, [owned()]);
  const plans = rooms.room('plans');
  plans.put('p.md', 'p\n');
  plans.instructions = '';
  plans.skills = [owned()];
  await rooms.download([notes, plans]);

  expect(await written(plans.repository, OWNED)).toEqual(OWNED_FILES);
  expect(await readFile(join(plans.repository, 'AGENTS.md'), 'utf8')).toBe(`${agentInstructions().join('\n')}\n`);
  expect(await readFile(join(plans.repository, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
  expect(await recorded(plans)).toEqual(record([OWNED], [OWNED]));

  notes.instructions = '';
  expect(await rooms.download([notes, plans])).toMatchObject({ status: 0 });

  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(`${agentInstructions().join('\n')}\n`);
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
  expect(await recorded(notes)).toEqual(record([OWNED], [OWNED]));

  expect(await rooms.download([notes])).toMatchObject({ status: 0 });

  await absent(join(plans.repository, '.agents'));
  await absent(join(plans.repository, '.claude'));
  expect(await recorded(plans)).toBeUndefined();
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
});

it("rewrites a Room's folder's skills at the notice naming the Room once the member follows a new version, and asks House nothing of them while the approved version stays", async () => {
  const { hosted, rooms, notes } = await staged({}, [owned()]);
  await rooms.download([notes]);
  await opened(hosted, 1, notes, 'Chat');
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
  const asked = roomAsks(hosted).length;

  notes.put('b.md', 'b\n');
  noticed(hosted, notes);
  await until(async () => (await readFile(join(notes.repository, 'b.md'), 'utf8').catch(() => null)) === 'b\n');
  await settle();
  expect(roomAsks(hosted)).toHaveLength(asked);

  notes.approved = 2;
  notes.skills = [owned(EDITED_FILES)];
  noticed(hosted, notes);
  await holds(notes.repository, OWNED, EDITED_FILES);
  await recordedWhole(notes);

  expect(await recorded(notes)).toEqual(record([OWNED], [OWNED], 2));
});

it("keeps the skills a Room's folder holds, a changed and a dropped one among them, until the new set is written, and then holds the new set alone", async () => {
  const { hosted, rooms, notes } = await staged(HELD_SKILLS, [owned(), { name: FIRST, files: {} }]);
  await rooms.download([notes]);
  await writeFile(join(hosted.home, 'hold-skills'), '');

  notes.approved = 2;
  notes.skills = [owned(EDITED_FILES), { name: SECOND, files: {} }];
  noticed(hosted, notes);
  await until(() => existsSync(join(hosted.home, 'skills-held')));

  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
  expect(await written(notes.repository, FIRST)).toEqual(await packaged(FIRST));
  await rm(join(hosted.home, 'hold-skills'));
  await holds(notes.repository, OWNED, EDITED_FILES);
  await recordedWhole(notes);
  expect(await written(notes.repository, SECOND)).toEqual(await packaged(SECOND));
  for (const skills of FOLDERS) await absent(join(notes.repository, skills, FIRST));
  expect(await recorded(notes)).toEqual(record([OWNED, SECOND], [OWNED, SECOND], 2));
});

it("holds a skill under its new name alone once only the case of its name changed", async () => {
  const { hosted, rooms, notes } = await staged({}, [{ name: 'Weekly-Review', own: true, files: OWNED_FILES }]);
  await rooms.download([notes]);

  notes.approved = 2;
  notes.skills = [owned(EDITED_FILES)];
  noticed(hosted, notes);
  await holds(notes.repository, OWNED, EDITED_FILES);
  await recordedWhole(notes);

  for (const skills of FOLDERS) expect(await readdir(join(notes.repository, skills))).toEqual([OWNED]);
  expect(await recorded(notes)).toEqual(record([OWNED], [OWNED], 2));
});

it("rewrites the skills in every Room's folder, the one a Run works in among them, when house settings changes the Environment's skills, a name the Environment now holds going and one it no longer holds coming back", async () => {
  const { hosted, rooms, notes } = await staged({}, [{ name: SECOND, files: {} }, owned()]);
  await rooms.download([notes]);
  await opened(hosted, 1, notes, 'Fresh', true);
  expect(await folderTree(notes.repository)).toContain(join(SECOND, 'SKILL.md'));

  await kitSettings(hosted, 'skills', SECOND);

  await absent(join(notes.repository, '.agents', 'skills', SECOND));
  await absent(join(notes.repository, '.claude', 'skills', SECOND));
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
  expect(await recorded(notes)).toEqual(record([OWNED], [SECOND, OWNED]));

  await kitSettings(hosted, 'skills');

  expect(await written(notes.repository, SECOND)).toEqual(await packaged(SECOND));
  expect(await recorded(notes)).toEqual(record([OWNED, SECOND], [SECOND, OWNED]));
});

it("keeps a listed skill at the version the member follows while their own skill of that name changes, rewrites it once they follow the version that carries the change, and rewrites a listed House skill as a Kit release starts that changed the package's text of it", async () => {
  const { hosted, rooms, notes } = await staged({}, [owned(), { name: SECOND, files: {} }]);
  const privateRoom = rooms.room('private');
  privateRoom.instructions = INSTRUCTIONS;
  rooms.open = [privateRoom];
  await rooms.download([notes]);
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);

  own = { [OWNED]: MINE };
  noticed(hosted, privateRoom);
  await settle();
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);

  notes.approved = 2;
  notes.skills = [owned(MINE), { name: SECOND, files: {} }];
  noticed(hosted, notes);
  await holds(notes.repository, OWNED, MINE);
  await recordedWhole(notes);

  const manifest = (await manifestOf(notes)) as { skills: { sources: Record<string, string>; digest: string } };
  const { sources, digest } = manifest.skills;
  expect(sources[SECOND]).toMatch(/^house:[0-9a-f]{64}$/u);
  const earlierRelease = { ...manifest.skills, sources: { ...sources, [SECOND]: 'house:an earlier package' }, digest: 'an earlier package' };
  await writeFile(manifestPath(hosted.home, notes.repository), JSON.stringify({ ...manifest, skills: earlierRelease }));
  await unmarked(notes.repository);
  await writeFile(join(notes.repository, '.agents', 'skills', SECOND, 'SKILL.md'), 'edited here\n');

  await hosted.restart();
  await until(async () => ((await recorded(notes)) as { digest: string }).digest === digest);
  expect(await written(notes.repository, SECOND)).toEqual(await packaged(SECOND));
  expect(await written(notes.repository, OWNED)).toEqual(MINE);

  expect(await recorded(notes)).toEqual({ ...record([OWNED, SECOND], [OWNED, SECOND], 2), sources });
});

it("asks House nothing of a Room's skills at a connection's opening or a notice naming the Private Room while nothing they come from changed, and reads again only the Rooms listing a name whose source changed", async () => {
  const { hosted, rooms, notes } = await staged({}, [owned()]);
  const plans = rooms.room('plans');
  plans.put('p.md', 'p\n');
  plans.instructions = INSTRUCTIONS;
  plans.skills = [{ name: SECOND, files: {} }];
  const privateRoom = rooms.room('private');
  privateRoom.instructions = INSTRUCTIONS;
  rooms.open = [privateRoom];
  await rooms.download([notes, plans]);
  await opened(hosted, 1, plans, 'Chat');
  expect(await written(plans.repository, SECOND)).toEqual(await packaged(SECOND));
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
  const asked = roomAsks(hosted).length;

  await reconnected(hosted);
  own = { [OWNED]: MINE };
  noticed(hosted, privateRoom);
  await settle();

  expect(roomAsks(hosted)).toHaveLength(asked);

  await kitSettings(hosted, 'skills', SECOND);

  expect(roomAsks(hosted).slice(asked)).toEqual([{ op: 'skill', room: plans.ref, long: true }]);
  await absent(join(plans.repository, '.agents', 'skills', SECOND));
  expect(await written(notes.repository, OWNED)).toEqual(OWNED_FILES);
});

it("deletes only the skills it wrote, with their manifest record, once the Environment no longer reaches the Room, and keeps a file House holds in a skills folder", async () => {
  const { rooms, notes } = await staged({}, [owned()]);
  notes.put('.agents/skills/served/SKILL.md', 'House holds this\n');
  await rooms.download([notes]);

  expect(await rooms.download([])).toMatchObject({ status: 0 });

  await absent(join(notes.repository, '.agents', 'skills', OWNED));
  await absent(join(notes.repository, '.claude', 'skills', OWNED));
  expect(await readFile(join(notes.repository, '.agents', 'skills', 'served', 'SKILL.md'), 'utf8')).toBe('House holds this\n');
  expect(await recorded(notes)).toBeUndefined();
});

it("reads the Room's skills whole where House cuts their files across the pages of its answer, each cut value continued by the cut beside it", async () => {
  const long = (line: string) => Array.from({ length: 80 }, (_, index) => `${line} ${index}.\n`).join('');
  const notesText = `---\nname: notes\ndescription: Keeps notes.\n---\n${long('Keep the note')}`;
  const stepText = long('Then the step');
  const { hosted, rooms, notes } = await staged();
  const cut = (text: string, shown: number) => text.slice(0, shown);
  notes.skillPages = [
    {
      skills: [
        { name: 'notes', own: true, files: { 'SKILL.md': cut(notesText, 300), cut: { field: 'SKILL.md', shown: 300, total: notesText.length }, 'step.md': 'Short step.\n' } },
        { name: SECOND, files: { 'SKILL.md': 'House text\n' } },
        { name: OWNED, own: true, files: { 'SKILL.md': OWNED_FILES['SKILL.md'], 'steps/first.md': cut(stepText, 100), cut: { field: 'steps/first.md', shown: 100, total: stepText.length } } },
      ],
      next_cursor: '1',
    },
    { skills: [{ files: { 'SKILL.md': notesText.slice(300, 900), cut: { field: 'SKILL.md', shown: 900, total: notesText.length } } }], next_cursor: '2' },
    { skills: [{ files: { 'SKILL.md': notesText.slice(900) } }], next_cursor: '3' },
    { skills: [{ files: { 'steps/first.md': stepText.slice(100) } }], next_cursor: '4' },
    { skills: [{ name: 'tail', own: true, files: { 'SKILL.md': 'Tail.\n' } }] },
  ];

  await rooms.download([notes]);

  expect(await written(notes.repository, 'notes')).toEqual({ 'SKILL.md': notesText, 'step.md': 'Short step.\n' });
  expect(await written(notes.repository, OWNED)).toEqual({ 'SKILL.md': OWNED_FILES['SKILL.md'], 'steps/first.md': stepText });
  expect(await written(notes.repository, SECOND)).toEqual(await packaged(SECOND));
  expect(await written(notes.repository, 'tail')).toEqual({ 'SKILL.md': 'Tail.\n' });
  expect(roomAsks(hosted)).toEqual([
    { op: 'skill', room: notes.ref, long: true },
    ...['1', '2', '3', '4'].map((cursor) => ({ op: 'skill', room: notes.ref, cursor, long: true })),
  ]);
});

it('writes a skill file back at a later pass after the read that should have restored it failed', async () => {
  const { hosted, rooms, notes } = await staged({}, [owned()]);
  const plans = rooms.room('plans');
  plans.put('p.md', 'p\n');
  await rooms.download([notes, plans]);
  const skill = join(notes.repository, '.agents', 'skills', OWNED, 'SKILL.md');
  await unmarked(notes.repository);
  await rm(skill);
  const info = hosted.tools.info!;
  let refused = 0;
  hosted.tools.info = (args, request) => {
    if (args.path !== notes.root) return info(args, request);
    refused++;
    return { isError: true, content: [{ type: 'text', text: 'path_not_found: the Room is not there\n' }] };
  };
  await opened(hosted, 1, notes, 'Chat');
  expect(refused).toBeGreaterThan(0);
  await absent(skill);
  hosted.tools.info = info;

  noticed(hosted, plans);

  await holds(notes.repository, OWNED, OWNED_FILES);
});

it('asks for skills no longer than the pass reads instructions', async () => {
  const clock = await clocked();
  const { hosted, rooms, notes } = await staged(clock.hosting, [owned()]);
  await rooms.download([notes]);
  notes.approved = 2;
  const info = hosted.tools.info!;
  const released = Promise.withResolvers<void>();
  let reading = false;
  hosted.tools.info = async (args, request) => {
    reading = true;
    await released.promise;
    return info(args, request);
  };
  const guide = hosted.tools.guide!;
  let asked = 0;
  hosted.tools.guide = (args, request) => {
    if (args.op !== 'skill') return guide(args, request);
    asked++;
    return { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 1 s\n' }] };
  };

  const downloading = rooms.download([notes]);
  await until(() => reading || undefined);
  await clock.shift(120_000);
  await settle();
  released.resolve();

  expect(await downloading).toMatchObject({ status: 0 });
  expect(asked).toBe(1);
});

it("writes a Room's skills at a later pass once a House too busy for them has room", async () => {
  const { hosted, rooms, notes } = await staged({}, [owned()]);
  await rooms.download([notes]);
  notes.approved = 2;
  notes.skills = [owned(EDITED_FILES)];
  const guide = hosted.tools.guide!;
  let refused = false;
  hosted.tools.guide = (args, request) => {
    if (args.op !== 'skill') return guide(args, request);
    refused = true;
    return { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 3 s\n' }] };
  };
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: notes.ref });
  await until(() => refused || undefined);

  hosted.tools.guide = guide;

  await until(async () => isDeepStrictEqual(await written(notes.repository, OWNED).catch(() => null), EDITED_FILES) || undefined, 25_000);
}, 40_000);

it("follows a change of the Environment's skills in a Room's folder after House was too busy at the restart that found it", async () => {
  const { hosted, rooms, notes } = await staged({}, [{ name: SECOND, files: {} }, owned()]);
  await rooms.download([notes]);
  const guide = hosted.tools.guide!;
  let busy = true;
  hosted.tools.guide = (args, request) =>
    busy ? { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 3 s\n' }] } : guide(args, request);
  await hosted.restart(async () => {
    const settings = join(hosted.home, 'kit.json');
    await writeFile(settings, JSON.stringify({ ...(JSON.parse(await readFile(settings, 'utf8')) as object), skills: [SECOND] }));
  });
  await until(() => hosted.kit.stderr().includes("the Rooms' skills kept as they were") || undefined);

  busy = false;

  await until(() => FOLDERS.every((skills) => !existsSync(join(notes.repository, skills, SECOND))) || undefined, 25_000);
  await holds(notes.repository, OWNED, OWNED_FILES);
  await recordedWhole(notes);
  for (const skills of FOLDERS) expect(await readdir(join(notes.repository, skills))).toEqual([OWNED]);
}, 60_000);

it("writes a Room's skills at a download one of whose skill reads got no answer", async () => {
  const { hosted, rooms, notes } = await staged({}, [owned()]);
  await rooms.download([notes]);
  notes.approved = 2;
  notes.skills = [owned(EDITED_FILES)];
  const guide = hosted.tools.guide!;
  let dropped = false;
  hosted.tools.guide = (args, request) => {
    if (dropped || args.op !== 'skill') return guide(args, request);
    dropped = true;
    throw new ProtocolRefusal(503, { code: -32000, message: 'house_unavailable: try again', data: { code: 'house_unavailable', retryable: true } });
  };

  expect(await rooms.download([notes])).toMatchObject({ status: 0 });

  expect(await written(notes.repository, OWNED)).toEqual(EDITED_FILES);
});

it.each<[string, number, string]>([
  ['whatever time House named to the Kit', 60, ''],
  ['once House, too busy for that change itself, has time, and says that it waits', 0, 'house: House is busy; this waits and asks again\n'],
])("brings the Rooms' folders in line with a changed choice of skills before the command ends, %s", async (_when, quiet, said) => {
  const { hosted, rooms, notes } = await staged({ skills: [] }, [{ name: FIRST, files: { 'SKILL.md': 'House answers its first skill\n' } }]);
  await rooms.download([notes]);
  expect(await written(notes.repository, FIRST)).toEqual(await packaged(FIRST));
  const guide = hosted.tools.guide!;
  if (quiet > 0) await heldBack(hosted, rooms, quiet);
  let refusals = quiet === 0 ? 1 : 0;
  let choices = 0;
  hosted.tools.guide = (args, request) => {
    if (refusals === 0 || ++choices < 2) return guide(args, request);
    refusals--;
    return { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 2 s\n' }] };
  };

  const kit = runKit(['settings', 'skills', FIRST], { HOME: accountOf(hosted.home) });

  expect([await kit.exited, kit.stderr()]).toEqual([0, said]);
  await absent(join(notes.repository, '.agents', 'skills', FIRST));
});
