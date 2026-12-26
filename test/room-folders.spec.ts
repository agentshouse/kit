import { chmod, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentInstructions } from '@agentshouse/skills';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until } from './double.ts';
import { hostKit, ProtocolRefusal, type Hosted, type McpCall } from './environment.ts';
import { unmarked } from './kit.ts';
import { asides } from './refused-writes.ts';
import { earlierFolder, manifestOf, manifestPath, roomRootReads, serveRooms, type Room } from './rooms.ts';

const FIRST = 'These instructions come after House’s and your own.\n\nWrite dates as YYYY-MM-DD.\n';
const SECOND = 'These instructions come after House’s and your own.\n\nWrite dates as YYYY-MM-DD.\nPut new tasks on the map.\n';
const IMPORTED = '@AGENTS.md\n';
const LONG = 'Write dates as YYYY-MM-DD.\n'.repeat(1500);
const HOUSE = `${agentInstructions().join('\n')}\n`;

function agents(text: string): string {
  return text === '' ? HOUSE : `${HOUSE}\n${text}`;
}

function folderOf(hosted: Hosted, handle: string): string {
  return join(hosted.workspace, 'rooms', handle);
}

async function held(folder: string): Promise<string[]> {
  return (await readdir(folder)).sort();
}

async function readOnly(path: string): Promise<boolean> {
  return ((await stat(path)).mode & 0o777) === 0o444;
}

async function absent(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

async function roomFolders(hosted: Hosted): Promise<string[]> {
  return (await held(join(hosted.workspace, 'rooms'))).filter((name) => !name.startsWith('.'));
}

function chunked(hosted: Hosted, room: Room): unknown[] {
  return hosted.house.requests.filter((request) => request.path.startsWith('/kit/door/') && JSON.stringify(request.body).includes(room.root));
}

it("writes a copied Room's AGENTS.md and CLAUDE.md read-only, deletes both with their manifest entries once the Environment no longer reaches the Room, and reads that copy no more once Kit home holds no manifest of it", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.instructions = FIRST;

  expect(await rooms.download([notes])).toMatchObject({ status: 0, stdout: `${notes.root}: copied to ${notes.repository}\n` });

  expect(await held(notes.repository)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md']);
  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(agents(FIRST));
  expect(await readFile(join(notes.repository, 'CLAUDE.md'), 'utf8')).toBe(IMPORTED);
  expect(await readOnly(join(notes.repository, 'AGENTS.md'))).toBe(true);
  expect(await readOnly(join(notes.repository, 'CLAUDE.md'))).toBe(true);
  expect(await manifestOf(notes)).toMatchObject({ kit: ['AGENTS.md', 'CLAUDE.md'] });
  expect(Object.keys((await manifestOf(notes)).files)).toEqual(['a.md']);

  expect(await rooms.download([])).toMatchObject({ status: 0, stdout: `${notes.root}: no longer followed; kept as it is\n` });

  expect(await held(notes.repository)).toEqual(['a.md']);
  expect(await manifestOf(notes)).not.toHaveProperty('kit');

  await rm(manifestPath(hosted.home, notes.repository));
  expect(await rooms.download([])).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });
  expect(await held(notes.repository)).toEqual(['a.md']);
});

it("writes each link of a Room's instructions, which House shows as a Room path, into AGENTS.md as the relative path from that file, keeping its key and fragment, and leaves a web address and a link naming a Room by its reference as written", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.put('a.md', 'a\n');
  garden.instructions = [
    'Plan in [the plan](rooms/garden/plans/q4.md#dates), [the Room](rooms/garden) and [my rules](rooms/private/rooms/garden/AGENTS.md).',
    'See [the photo](rooms/garden/photos/a.jpg?key=k_1), [the map][map], [the site](https://agents.house/rooms/garden/plan.md) and [by reference](rooms/r_8k2m/plan.md).',
    '',
    '[map]: <rooms/open-questions/map.md>',
    '',
  ].join('\n');

  expect((await rooms.download([garden])).status).toBe(0);

  expect(await readFile(join(garden.repository, 'AGENTS.md'), 'utf8')).toBe(
    agents([
      'Plan in [the plan](plans/q4.md#dates), [the Room](.) and [my rules](../private/rooms/garden/AGENTS.md).',
      'See [the photo](photos/a.jpg?key=k_1), [the map][map], [the site](https://agents.house/rooms/garden/plan.md) and [by reference](rooms/r_8k2m/plan.md).',
      '',
      '[map]: <../open-questions/map.md>',
      '',
    ].join('\n')),
  );
  expect(await readFile(join(garden.repository, 'CLAUDE.md'), 'utf8')).toBe(IMPORTED);
});

it("makes no folder of a Room below the Keep level and reads no instructions of it, takes the two files and the skills from the folder of a Room lowered from it, and gives them back once the Room is raised", async () => {
  const hosted = await hostKit([{}], { skills: [], tools: { guide: catalogue([]) } });
  const rooms = serveRooms(hosted);
  const [garden, notes, bare] = ['garden', 'notebook', 'bare'].map((handle) => {
    const room = rooms.room(handle);
    room.instructions = FIRST;
    return room;
  }) as [Room, Room, Room];
  garden.put('plan.md', 'Plant beans\n');
  notes.put('a.md', 'a\n');
  notes.skills = [{ name: 'weeding', own: true, files: { 'SKILL.md': '---\nname: weeding\ndescription: Weed.\n---\n' } }];
  rooms.open = [garden];

  expect(await rooms.download([notes, bare])).toMatchObject({ status: 0, stdout: `${notes.root}: copied to ${notes.repository}\n${bare.root}: copied to ${bare.repository}\n` });

  expect(await roomFolders(hosted)).toEqual(['bare', 'notebook']);
  expect(await held(notes.repository)).toEqual(['.agents', '.claude', 'AGENTS.md', 'CLAUDE.md', 'a.md']);
  expect(roomRootReads(hosted).sort()).toEqual([bare.root, notes.root]);
  expect(chunked(hosted, garden)).toEqual([]);

  rooms.open = [garden, notes, bare];
  expect(await rooms.download([])).toMatchObject({ status: 0, stdout: `${notes.root}: no longer followed; kept as it is\n` });

  expect(await roomFolders(hosted)).toEqual(['notebook']);
  expect(await held(notes.repository)).toEqual(['a.md']);
  const reads = roomRootReads(hosted).length;
  expect(await rooms.download([])).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });
  expect(roomRootReads(hosted)).toHaveLength(reads);

  rooms.open = [garden];
  await rooms.download([notes, bare]);

  expect(await held(notes.repository)).toEqual(['.agents', '.claude', 'AGENTS.md', 'CLAUDE.md', 'a.md']);
  expect(await held(bare.repository)).toEqual(['AGENTS.md', 'CLAUDE.md']);
  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(agents(FIRST));
});

it("takes away the folder an earlier Kit made for a Room below the Keep level where it holds nothing but the two files, and keeps every document of one that holds more, a changed and an added one among them, through a restart too", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const [garden, notes, shed, club] = ['garden', 'notebook', 'shed', 'club'].map((handle) => rooms.room(handle)) as [Room, Room, Room, Room];
  notes.put('a.md', 'a\n');
  notes.put('plan.md', 'Plant beans\n');
  notes.instructions = FIRST;
  await rooms.download([notes]);
  rooms.answered = [];
  rooms.open = [garden, notes, shed, club];

  await hosted.restart(async () => {
    for (const room of [garden, shed, club]) await earlierFolder(hosted, room);
    await writeFile(join(shed.repository, 'tools.txt'), 'my spade\n');
    await chmod(join(club.repository, 'AGENTS.md'), 0o644);
    await writeFile(join(club.repository, 'AGENTS.md'), 'my own rule\n');
    await unmarked(notes.repository);
    await writeFile(join(notes.repository, 'plan.md'), 'my unsaved plan\n');
    await writeFile(join(notes.repository, 'draft.md'), 'my unsent draft\n');
  });
  const kept = async () => {
    expect(await roomFolders(hosted)).toEqual(['notebook', 'shed']);
    expect(await held(shed.repository)).toEqual(['tools.txt']);
    expect(await readFile(join(shed.repository, 'tools.txt'), 'utf8')).toBe('my spade\n');
    expect(await held(notes.repository)).toEqual(['a.md', 'draft.md', 'plan.md']);
    expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('a\n');
    expect(await readFile(join(notes.repository, 'plan.md'), 'utf8')).toBe('my unsaved plan\n');
    expect(await readFile(join(notes.repository, 'draft.md'), 'utf8')).toBe('my unsent draft\n');
    expect((await asides(hosted.workspace, 'club')).map(({ files }) => files)).toEqual([{ 'AGENTS.md': 'my own rule\n' }]);
    expect(await held(join(hosted.workspace, 'set-aside'))).toEqual(['club']);
  };
  await until(async () => ((await roomFolders(hosted)).length === 2 && !(await held(notes.repository)).includes('AGENTS.md') ? true : undefined));
  await kept();

  await hosted.restart();
  expect((await rooms.download([])).status).toBe(0);

  await kept();
});

it("keeps the folder of a Room below the Keep level a Session opened in with its two files, renames it with the Room's handle, empties it while the Room is not reached and takes it back once it is", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.instructions = FIRST;
  rooms.open = [garden];
  await hosted.restart(() => earlierFolder(hosted, garden, 'agent-session-1'));

  expect(await rooms.download([])).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });
  expect(await held(garden.repository)).toEqual(['AGENTS.md', 'CLAUDE.md']);
  expect(await readFile(join(garden.repository, 'AGENTS.md'), 'utf8')).toBe(agents(FIRST));
  expect(await readOnly(join(garden.repository, 'AGENTS.md'))).toBe(true);

  garden.rehandle('garden-club');
  await rooms.download([]);
  expect(await roomFolders(hosted)).toEqual(['garden-club']);
  expect(await held(garden.repository)).toEqual(['AGENTS.md', 'CLAUDE.md']);

  rooms.open = [];
  await rooms.download([]);
  expect(await held(garden.repository)).toEqual([]);

  rooms.open = [garden];
  await rooms.download([]);
  expect(await readFile(join(garden.repository, 'AGENTS.md'), 'utf8')).toBe(agents(FIRST));
  expect(chunked(hosted, garden)).toEqual([]);
});

it("copies a Room raised to the Keep level into the folder a Session opened in below it, beside what else the folder holds, setting aside only what a document of the Room takes the name of", async () => {
  const hosted = await hostKit();
  const folder = folderOf(hosted, 'garden');
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.put('plan.md', 'Plant beans\n');
  garden.instructions = FIRST;
  rooms.open = [garden];
  await hosted.restart(() => earlierFolder(hosted, garden, 'agent-session-1'));
  await rooms.download([]);
  await unmarked(folder);
  await mkdir(join(folder, '.claude'));
  await writeFile(join(folder, '.claude', 'settings.local.json'), '{}\n');
  await writeFile(join(folder, 'plan.md'), 'my plan\n');
  rooms.open = [];

  expect(await rooms.download([garden])).toMatchObject({ status: 0, stdout: `${garden.root}: copied to ${folder}\n` });

  expect(await held(folder)).toEqual(['.claude', 'AGENTS.md', 'CLAUDE.md', 'plan.md']);
  expect(await readFile(join(folder, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect((await asides(hosted.workspace, 'garden')).map(({ files }) => files)).toEqual([{ 'plan.md': 'my plan\n' }]);
  expect(await readFile(join(folder, '.claude', 'settings.local.json'), 'utf8')).toBe('{}\n');
  expect(await readFile(join(folder, 'AGENTS.md'), 'utf8')).toBe(agents(FIRST));
  expect(await manifestOf(garden)).toMatchObject({ kit: ['AGENTS.md', 'CLAUDE.md'] });
  expect((await readdir(join(hosted.workspace, 'rooms'))).filter((name) => !name.startsWith('.'))).toEqual(['garden']);
});

it('changes AGENTS.md at the next connection after an approval or a new version, and leaves it at the download after it', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.instructions = FIRST;
  const garden = rooms.room('garden');
  garden.instructions = FIRST;
  await rooms.download([notes, garden]);
  notes.instructions = SECOND;
  garden.instructions = SECOND;
  const selections = hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
  const reads = roomRootReads(hosted).length;

  await hosted.restart();
  await until(() => hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length > selections || undefined);
  await until(async () => ((await readFile(join(folderOf(hosted, 'garden'), 'AGENTS.md'), 'utf8')) === agents(SECOND) ? true : undefined));
  await until(async () => ((await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')) === agents(SECOND) ? true : undefined));

  expect(roomRootReads(hosted).slice(reads).sort()).toEqual([garden.root, notes.root]);

  expect(await rooms.download([notes, garden])).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });

  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(agents(SECOND));
  expect(await readFile(join(folderOf(hosted, 'garden'), 'AGENTS.md'), 'utf8')).toBe(agents(SECOND));
});

it("writes AGENTS.md whole from a Room's instructions House cuts in two parts, reading on through next_cursor to the last part", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.instructions = LONG;

  expect(await rooms.download([notes])).toMatchObject({ status: 0, stdout: `${notes.root}: copied to ${notes.repository}\n` });

  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(agents(LONG));
  expect(roomRootReads(hosted)).toEqual([notes.root, notes.root]);
  const reads = hosted.mcp.map((received) => (received.body as McpCall).params).filter((params) => params.name === 'info');
  expect(reads.map((params) => params.arguments)).toEqual([
    { path: notes.root, long: true },
    { path: notes.root, cursor: expect.any(String), long: true },
  ]);
});

it("writes House's lines alone into AGENTS.md once House answers a Room's instructions empty, and keeps the last text where it cannot read them, saying so", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.instructions = FIRST;
  const garden = rooms.room('garden');
  garden.instructions = FIRST;
  await rooms.download([notes, garden]);

  const info = hosted.tools.info!;
  hosted.tools.info = () => {
    throw new ProtocolRefusal(401, { code: -32000, message: 'token_rejected: sign in again', data: { code: 'token_rejected', retryable: false } });
  };
  notes.instructions = SECOND;
  expect(await rooms.download([notes, garden])).toMatchObject({
    status: 0,
    stdout: `${garden.root}, ${notes.root}: AGENTS.md kept as it was: House no longer accepts this computer; run house login\n`,
  });
  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(agents(FIRST));

  hosted.tools.info = info;
  notes.instructions = '';
  garden.instructions = '';
  expect(await rooms.download([notes, garden])).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });

  expect(await held(notes.repository)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md']);
  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(HOUSE);
  expect(await readFile(join(folderOf(hosted, 'garden'), 'AGENTS.md'), 'utf8')).toBe(HOUSE);
  expect(await manifestOf(notes)).toMatchObject({ kit: ['AGENTS.md', 'CLAUDE.md'] });
});

it("reads a Room's instructions again once House answers that read busy, so the download rewrites every Room's AGENTS.md and keeps none as it was", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  notes.instructions = FIRST;
  const garden = rooms.room('garden');
  garden.instructions = FIRST;
  await rooms.download([notes, garden]);

  const info = hosted.tools.info!;
  const busy = new Map([
    [notes.root, 'house_overloaded: House is busy and changed nothing; call again in 1 s\n'],
    [garden.root, 'reading_paused: reading is paused while writes still work; call again in 1 s\n'],
  ]);
  const refused: string[] = [];
  hosted.tools.info = (args, request) => {
    const text = busy.get(args.path as string);
    if (text === undefined) return info(args, request);
    busy.delete(args.path as string);
    refused.push(args.path as string);
    return { isError: true, content: [{ type: 'text', text }] };
  };
  notes.instructions = SECOND;
  garden.instructions = SECOND;

  expect(await rooms.download([notes, garden])).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });

  expect(refused.sort()).toEqual([garden.root, notes.root]);
  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(agents(SECOND));
  expect(await readFile(join(folderOf(hosted, 'garden'), 'AGENTS.md'), 'utf8')).toBe(agents(SECOND));
});

it("reads at most two Rooms' instructions at once in a download, half of what House runs at a time for one User", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const made = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'].map((name) => {
    const room = rooms.room(`room-${name}`);
    room.instructions = FIRST;
    return room;
  });
  const info = hosted.tools.info!;
  let reading = 0;
  let most = 0;
  hosted.tools.info = async (args, request) => {
    if (!made.some((room) => room.root === args.path)) return info(args, request);
    most = Math.max(most, ++reading);
    await new Promise((resolve) => setTimeout(resolve, 50));
    reading--;
    return info(args, request);
  };

  expect(await rooms.download(made)).toMatchObject({ status: 0 });

  expect(roomRootReads(hosted).sort()).toEqual(made.map((room) => room.root).sort());
  for (const room of made) expect(await readFile(join(folderOf(hosted, room.handle), 'AGENTS.md'), 'utf8')).toBe(agents(FIRST));
  expect(most).toBe(2);
});
