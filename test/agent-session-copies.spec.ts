import { SESSION_META_KEY } from '@agentshouse/kit-wire';
import { agentInstructions, GUIDE } from '@agentshouse/skills';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { settle, until, type Received } from './double.ts';
import { clocked, hostKit, lastCall, MOVED_CLOCK, shelled, type Hosted, type Hosting, type McpCall, type RouteOverrides } from './environment.ts';
import { accountOf, alive, filesUnder, temporaryDirectory } from './kit.ts';
import { callUpdate, released, serveRelease } from './release.ts';
import { digest, house, manifestAt as manifestFrom, manifestOf, roomRootReads, serveRooms, upload, type ManifestEntry, type Room, type Rooms } from './rooms.ts';

const INSTRUCTIONS = 'These instructions come after House’s and your own.\n\nWrite dates as YYYY-MM-DD.\n';
const OWN_RULES = 'Keep the work in its Room.\n';
const IMPORTED = '@AGENTS.md\n';
const PLACED = '0.2.1-c000000000002';
const HOUR = 60 * 60_000;
const HALTED_REMOVAL = ['--import', fileURLToPath(new URL('./halted-removal.ts', import.meta.url))];
// Four seconds outlast the three a save waits after the last change, so a save nothing started has not come by then.
const NO_SAVE_MS = 4_000;
const REFUSED_LINKS = ['--import', fileURLToPath(new URL('./refused-links.ts', import.meta.url))];
const MEGABYTE_AND_ONE = 1_000_001;
const LIMITED = "limit_reached: you reached today's Write limit; try again at 2026-11-17T00:00:00.000Z";
const PAST_DEFAULT_SIZE = 10_000_001;
// Five documents of nine hundred thousand bytes pass the four megabytes one request to House carries, so the Kit stages their batch.
const LARGE_BATCH = ['1.md', '2.md', '3.md', '4.md', '5.md'];
const LARGE_LINES = 180_000;

function copyOf(hosted: Hosted, handle: string, name: string): string {
  return join(hosted.workspace, 'copies', name, handle);
}

async function held(folder: string): Promise<string[]> {
  return (await readdir(folder)).sort();
}

async function manifestAt(hosted: Hosted, copy: string): Promise<Record<string, unknown>> {
  return (await manifestFrom(hosted.home, copy)) as unknown as Record<string, unknown>;
}

async function absent(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

async function opened(hosted: Hosted, room: Room | null, name: string, agentSession = 'agent-session-1', agent = 'agent-1'): Promise<string> {
  hosted.call({ kind: 'open', session_id: agentSession, agent_id: agent, room_ref: room?.ref ?? null, name });
  const answer = (await hosted.result(lastCall())) as { harness_session_id?: string; refused?: string };
  if (answer.harness_session_id === undefined) throw new Error(`the open was refused: ${answer.refused}`);
  return answer.harness_session_id;
}

function said(hosted: Hosted, text: string, fields: Record<string, unknown> = {}): void {
  hosted.call({ kind: 'message', session_id: 'agent-session-1', agent_id: 'agent-1', text, first: false, ...fields });
}

async function logged(hosted: Hosted, method: string): Promise<Record<string, unknown>[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === method);
}

async function prompt(hosted: Hosted, index: number): Promise<string> {
  const prompts = await until(async () => {
    const written = await logged(hosted, 'session/prompt');
    return written.length > index ? written : undefined;
  });
  return String(prompts[index]!.text);
}

async function cwdOf(hosted: Hosted, method: 'session/new' | 'session/resume', index: number): Promise<string> {
  const sessions = await until(async () => {
    const written = await logged(hosted, method);
    return written.length > index ? written : undefined;
  });
  return (sessions[index]!.params as { cwd: string }).cwd;
}

function ended(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

async function turned(hosted: Hosted, count: number): Promise<void> {
  await until(() => ended(hosted).length >= count);
}

function changesOf(received: Received): unknown {
  return (received.body as { params: { arguments: { changes: unknown } } }).params.arguments.changes;
}

async function edited(rooms: Rooms, count: number): Promise<Received[]> {
  return until(() => (rooms.edits().length >= count ? rooms.edits() : undefined));
}

function told(hosted: Hosted, index: number, text: string, fields: Record<string, unknown> = {}): void {
  hosted.call({ kind: 'message', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, text, first: false, ...fields });
}

async function killed(hosted: Hosted, index: number, deleted?: true): Promise<unknown> {
  hosted.call({ kind: 'kill', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, ...(deleted === undefined ? {} : { deleted }) });
  return hosted.result(lastCall());
}

async function contents(folder: string, skipped = ''): Promise<Record<string, string>> {
  const files = (await filesUnder(folder)).filter((file) => skipped === '' || !file.startsWith(`${skipped}/`)).sort();
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file, (await readFile(file)).toString('base64')] as const)));
}

function savesBy(rooms: Rooms, index: number): number {
  return rooms.edits().filter((received) => (received.body as McpCall).params._meta[SESSION_META_KEY] === `agent-session-${index}`).length;
}

async function savedBy(rooms: Rooms, index: number, count: number): Promise<void> {
  await until(() => savesBy(rooms, index) >= count);
}

async function conflicted(hosted: Hosted, rooms: Rooms, marked: number, other: number): Promise<void> {
  const copy = copyOf(hosted, 'notebook', `Plan ${marked}`);
  const [theirs, ours] = [savesBy(rooms, other), savesBy(rooms, marked)];
  told(hosted, other, "@sh sed -i 's/beans/peas/' plan.md");
  await savedBy(rooms, other, theirs + 1);
  told(hosted, marked, "@sh sed -i 's/beans/corn/' plan.md");
  await savedBy(rooms, marked, ours + 1);
  await until(async () => ((await entriesOf(hosted, copy))['plan.md']!.conflicted === true ? true : undefined));
  expect(await readFile(join(copy, 'plan.md'), 'utf8')).toContain('<<<<<<<');
}

async function pending(hosted: Hosted, rooms: Rooms, index: number): Promise<void> {
  const copy = copyOf(hosted, 'notebook', `Plan ${index}`);
  const saves = savesBy(rooms, index);
  rooms.writeUnits = 0;
  told(hosted, index, '@sh echo two >> plan.md');
  await savedBy(rooms, index, saves + 1);
  rooms.writeUnits = Infinity;
  const whole = join(await temporaryDirectory(), 'plan.md');
  await writeFile(whole, 'Plant beans\n');
  await rename(whole, join(copy, 'plan.md'));
}

function bytes(text: string): Buffer {
  return Buffer.from(text);
}

async function inode(path: string): Promise<[number, number]> {
  const { dev, ino } = await stat(path);
  return [dev, ino];
}

async function replaced(path: string, content: Buffer): Promise<void> {
  await writeFile(`${path}.new`, content);
  await rename(`${path}.new`, path);
}

async function entriesOf(hosted: Hosted, copy: string): Promise<Record<string, ManifestEntry>> {
  return ((await manifestAt(hosted, copy)) as { files: Record<string, ManifestEntry> }).files;
}

function storeReads(hosted: Hosted): string[] {
  return hosted.store.requests.filter((request) => request.method === 'GET' && request.key.startsWith('binary/')).map((request) => request.key);
}

function fetchedBytes(hosted: Hosted): number {
  return storeReads(hosted).length;
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

function roomAsks(hosted: Hosted): number {
  return hosted.house.requests.filter((request) => /^\/kit\/(?:door|local-copies)\//.test(request.path)).length + hosted.mcp.length;
}

async function shows(path: string, text: string): Promise<void> {
  await until(async () => ((await readFile(path, 'utf8').catch(() => null)) === text ? true : undefined));
}

function placeOf(hosted: Hosted, index: number): string {
  return join(hosted.home, 'local-copies', 'places', `agent-session-${index}.json`);
}

async function placeRecord(hosted: Hosted, index: number): Promise<unknown> {
  return JSON.parse(await readFile(placeOf(hosted, index), 'utf8')) as unknown;
}

function copyRecordOf(hosted: Hosted, index: number, room: Room): string {
  return join(hosted.home, 'local-copies', 'conversations', `agent-session-${index}.${room.ref}.json`);
}

async function repositoryOf(hosted: Hosted, index: number, room: Room): Promise<string> {
  return (JSON.parse(await readFile(copyRecordOf(hosted, index, room), 'utf8')) as { repository: string }).repository;
}

async function movedInto(hosted: Hosted, into: number, room: Room, from: number, other: Room, ended: number, removed: string[] = []): Promise<void> {
  const [kept, moved] = [await repositoryOf(hosted, into, room), await repositoryOf(hosted, from, other)];
  const copies = { [other.ref]: moved, [room.ref]: kept };
  const marked = removed.length === 0 ? {} : { removed };
  await writeFile(placeOf(hosted, into), JSON.stringify({ copies, session: kept, ended: { [other.ref]: ended, [room.ref]: ended }, ...marked }));
  await rm(placeOf(hosted, from));
  const copy = JSON.parse(await readFile(copyRecordOf(hosted, from, other), 'utf8')) as Record<string, unknown>;
  await writeFile(copyRecordOf(hosted, into, other), JSON.stringify({ ...copy, key: `conversations/agent-session-${into}.${other.ref}` }));
  await rm(copyRecordOf(hosted, from, other));
  await rename(copyRecordOf(hosted, from, other).replace(/\.json$/u, '.house'), copyRecordOf(hosted, into, other).replace(/\.json$/u, '.house'));
}

function earlierCopyOf(hosted: Hosted, handle: string, name: string): string {
  return join(hosted.workspace, 'conversations', handle, name);
}

function claudeSessions(hosted: Hosted, cwd: string): string {
  return join(accountOf(hosted.home), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

function grokSessions(hosted: Hosted, cwd: string): string {
  return join(accountOf(hosted.home), '.grok', 'sessions', encodeURIComponent(cwd));
}

async function laidOutEarlier(hosted: Hosted, room: Room, index: number, name: string, place: (held: Record<string, unknown>) => Record<string, unknown> | null): Promise<string> {
  const [from, to] = [copyOf(hosted, room.handle, name), earlierCopyOf(hosted, room.handle, name)];
  await mkdir(dirname(to), { recursive: true });
  await rename(from, to);
  await rm(dirname(from), { recursive: true });
  await rename(copyRecordOf(hosted, index, room).replace(/\.json$/u, '.house'), join(to, '.house'));
  const copy = JSON.parse(await readFile(copyRecordOf(hosted, index, room), 'utf8')) as Record<string, unknown>;
  await writeFile(copyRecordOf(hosted, index, room), JSON.stringify({ ...copy, repository: to }));
  const earlier = place({ ...((await placeRecord(hosted, index)) as Record<string, unknown>), copy: { room: room.ref, path: to }, session: to });
  if (earlier === null) await rm(placeOf(hosted, index));
  else await writeFile(placeOf(hosted, index), JSON.stringify(earlier));
  return to;
}

async function staged(routes: RouteOverrides[] = [{}], hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; notes: Room }> {
  const hosted = await hostKit(routes, hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\ntwo\nthree\n');
  notes.put('plan.md', 'Plant beans\n');
  notes.instructions = INSTRUCTIONS;
  rooms.answered = [notes];
  await rooms.download([notes]);
  return { hosted, rooms, notes };
}

it("makes a Session's copy at copies/<name>/<handle> from House's state linking each attachment the Room's folder holds unchanged, keeping its manifest in Kit home, numbers a second copy of one name, keeps its path through renames, makes it again where a person deleted it and makes nothing under conversations/", async () => {
  const hosted = await hostKit([{}, { kind: 'claude-agent-acp' }]);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  notes.upload('kept.jpg', bytes('kept bytes'));
  notes.upload('changed.jpg', bytes('House bytes'));
  notes.upload('unbrought.jpg', bytes('never downloaded'));
  notes.instructions = INSTRUCTIONS;
  await rooms.download([notes], '--with-attachments');
  await rm(join(notes.repository, 'unbrought.jpg'));
  await writeFile(join(notes.repository, 'changed.jpg'), 'changed here');
  await writeFile(join(notes.repository, 'a.md'), 'changed here\n');
  const copy = copyOf(hosted, 'notebook', 'Plan- Q3 - Q4-');

  const session = await opened(hosted, notes, 'Plan: Q3 / Q4.');

  expect(await cwdOf(hosted, 'session/new', 0)).toBe(copy);
  expect(await held(copy)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'kept.jpg']);
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('one\n');
  expect(await readFile(join(copy, 'kept.jpg'), 'utf8')).toBe('kept bytes');
  const folders = await inode(join(notes.repository, 'kept.jpg'));
  expect(await inode(join(copy, 'kept.jpg'))).toEqual(folders);
  expect(await readFile(join(copy, 'AGENTS.md'), 'utf8')).toBe(INSTRUCTIONS);
  expect(await readFile(join(copy, 'CLAUDE.md'), 'utf8')).toBe(IMPORTED);
  const manifest = (await manifestAt(hosted, copy)) as { kit: string[]; files: Record<string, { skipped?: true }> };
  expect(manifest.kit).toEqual(['AGENTS.md', 'CLAUDE.md']);
  expect(Object.keys(manifest.files).sort()).toEqual(['a.md', 'changed.jpg', 'kept.jpg', 'unbrought.jpg']);
  expect([manifest.files['kept.jpg']!.skipped, manifest.files['changed.jpg']!.skipped, manifest.files['unbrought.jpg']!.skipped]).toEqual([undefined, true, true]);
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('changed here\n');

  await opened(hosted, notes, 'Plan: Q3 / Q4.', 'agent-session-2', 'agent-2');
  expect(await cwdOf(hosted, 'session/new', 1)).toBe(copyOf(hosted, 'notebook', 'Plan- Q3 - Q4- 2'));

  notes.rehandle('notes-2');
  await opened(hosted, notes, 'Renamed');
  expect(await cwdOf(hosted, 'session/new', 2)).toBe(copy);

  hosted.call({ kind: 'kill', session_id: 'agent-session-1', agent_id: 'agent-1' });
  await hosted.result(lastCall());
  await rm(copy, { recursive: true, force: true });
  said(hosted, '@say again', { harness_session_id: session });

  expect(await cwdOf(hosted, 'session/resume', 0)).toBe(copy);
  expect(await held(copy)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'kept.jpg']);
  expect(await inode(join(copy, 'kept.jpg'))).toEqual(folders);
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('one\n');
  expect(await held(join(hosted.workspace, 'copies'))).toEqual(['Plan- Q3 - Q4-', 'Plan- Q3 - Q4- 2']);
  await absent(join(hosted.workspace, 'conversations'));
});

it("makes a Session's copy though House's selection was asked over a connection dropped before any answer, asking it again", async () => {
  const { hosted, rooms, notes } = await staged();
  const selections = () => hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
  const asked = selections();
  rooms.dropsSelections = 1;

  await opened(hosted, notes, 'Plan');

  expect(selections() - asked).toBe(2);
  expect(await readFile(join(copyOf(hosted, notes.handle, 'Plan'), 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  expect(hosted.kit.stderr()).toContain('kit: /kit/local-copies/selection/read did not reach House: fetch failed (UND_ERR_SOCKET); Kit sends it again\n');
});

it("refuses a Session's opening as uncopied when House answers its selection with a 5xx, asking it once", async () => {
  const { hosted, rooms, notes } = await staged();
  const selections = () => hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
  const asked = selections();
  rooms.refusesSelections = [{ status: 500, body: { error: { code: 'internal', message: 'internal', retryable: false } } }];

  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', room_ref: notes.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ refused: "the Agent's computer could not copy this chat's Room; try again" });
  expect(selections() - asked).toBe(1);
  expect(hosted.kit.stderr()).not.toContain('Kit sends it again');
});

it("refuses a Session's opening as uncopied once every connection asking House's selection dropped, naming the failure's cause in its log", async () => {
  const { hosted, rooms, notes } = await staged();
  rooms.dropsSelections = Infinity;

  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', room_ref: notes.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ refused: "the Agent's computer could not copy this chat's Room; try again" });
  expect(hosted.kit.stderr()).toMatch(/kit: Session agent-session-1 did not start: .*fetch failed \(UND_ERR_SOCKET\)\n/u);
});

it("makes the copy of a Session its owner renamed before its first session at the Session's own name, which its open carries, and opens its Claude Code session with that name", async () => {
  const { hosted, notes } = await staged([{ kind: 'claude-agent-acp' }]);

  await opened(hosted, notes, 'studio-3');

  expect(await cwdOf(hosted, 'session/new', 0)).toBe(copyOf(hosted, 'notebook', 'studio-3'));
  expect(await held(join(hosted.workspace, 'copies', 'studio-3'))).toEqual(['notebook']);
  expect((await logged(hosted, 'session/new'))[0]!.params).toMatchObject({ _meta: { claudeCode: { options: { extraArgs: { name: 'studio-3' } } } } });
});

it("writes each link of the instructions into a Session's copy's AGENTS.md as the relative path from that file, one into its own Room within the copy and one into another Room to that Room's folder", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  notes.instructions = 'Plan in [the plan](rooms/notebook/plans/q4.md#dates), [my rules](rooms/private/rooms/notebook/AGENTS.md) and [the map](<rooms/open-questions/map.md>).\n';
  rooms.answered = [notes];
  await rooms.download([notes]);

  await opened(hosted, notes, 'Beds');

  expect(await readFile(join(copyOf(hosted, 'notebook', 'Beds'), 'AGENTS.md'), 'utf8')).toBe(
    'Plan in [the plan](plans/q4.md#dates), [my rules](../../../rooms/private/rooms/notebook/AGENTS.md) and [the map](<../../../rooms/open-questions/map.md>).\n',
  );
  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(
    'Plan in [the plan](plans/q4.md#dates), [my rules](../private/rooms/notebook/AGENTS.md) and [the map](<../open-questions/map.md>).\n',
  );
});

it("asks House nothing before a turn while no notice came, the first turn after the copy's making included, and downloads into a copy at once at a notice that its Room changed, reading the instructions of the copy's Room and its folder's alone and keeping what the Session changed for its save", async () => {
  const { hosted, rooms, notes } = await staged();
  const garden = rooms.room('garden');
  garden.put('beds.md', 'Two beds\n');
  rooms.answered = [notes, garden];
  await rooms.download([notes, garden]);
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  await settle();
  let asked = roomAsks(hosted);

  said(hosted, '@gate first-ends');

  expect(await prompt(hosted, 0)).toBe('@gate first-ends');
  expect(roomAsks(hosted)).toBe(asked);
  await writeFile(join(hosted.home, 'first-ends'), '');
  await turned(hosted, 1);
  await settle();
  const read = roomRootReads(hosted).length;

  notes.put('a.md', 'one\ntwo\nthree, from House\n');
  notes.instructions = `${INSTRUCTIONS}Put new tasks on the map.\n`;
  await writeFile(join(copy, 'plan.md'), 'Plant beans and peas\n');
  noticed(hosted, garden);
  await until(() => roomRootReads(hosted).length > read);
  await settle();
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  noticed(hosted, notes);

  await shows(join(copy, 'AGENTS.md'), `${INSTRUCTIONS}Put new tasks on the map.\n`);
  await shows(join(notes.repository, 'AGENTS.md'), `${INSTRUCTIONS}Put new tasks on the map.\n`);
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('one\ntwo\nthree, from House\n');
  expect(await readFile(join(copy, 'plan.md'), 'utf8')).toBe('Plant beans and peas\n');
  expect(roomRootReads(hosted).slice(read)).toEqual(['rooms/garden', 'rooms/notebook', 'rooms/notebook']);
  await until(() => (notes.files.get('plan.md')!.content === 'Plant beans and peas\n' ? true : undefined));
  await settle();
  asked = roomAsks(hosted);

  said(hosted, '@gate second-ends');

  expect(await prompt(hosted, 1)).toBe('@gate second-ends');
  expect(roomAsks(hosted)).toBe(asked);
  await writeFile(join(hosted.home, 'second-ends'), '');
});

it("downloads a notice that arrives during a turn into the copy at once, and leaves the copy as it stands where that download fails, until the next notice downloads again", async () => {
  const { hosted, rooms, notes } = await staged();
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  said(hosted, '@gate first-ends');
  await prompt(hosted, 0);

  notes.put('a.md', 'one\ntwo\nthree, from House\n');
  noticed(hosted, notes);
  await shows(join(copy, 'a.md'), 'one\ntwo\nthree, from House\n');
  expect(ended(hosted)).toHaveLength(0);

  notes.put('a.md', 'one\n');
  rooms.unreadable.add(notes.ref);
  noticed(hosted, notes);
  await settle();
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('one\ntwo\nthree, from House\n');
  rooms.unreadable.delete(notes.ref);
  noticed(hosted, notes);
  await shows(join(copy, 'a.md'), 'one\n');
  expect(ended(hosted)).toHaveLength(0);
  await writeFile(join(hosted.home, 'first-ends'), '');
  await turned(hosted, 1);
});

it("takes a change of the Environment's rights in the copy's Room at House's notice, and at a notice for the Private Room only rewrites the instructions of every copy and every other Room's folder", async () => {
  const { hosted, rooms, notes } = await staged();
  const own = rooms.room('private');
  rooms.answered = [notes, own];
  await rooms.download([notes, own]);
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  await settle();
  expect((await entriesOf(hosted, copy))['a.md']!.read_only).toBeUndefined();

  notes.write = [];
  noticed(hosted, notes);

  await until(async () => ((await entriesOf(hosted, copy))['a.md']!.read_only === true ? true : undefined));
  await until(async () => ((await manifestOf(notes)).files['a.md']!.read_only === true ? true : undefined));
  await settle();
  const asked = roomAsks(hosted);
  const read = roomRootReads(hosted).length;
  notes.instructions = `${INSTRUCTIONS}Your owner rules changed.\n`;
  notes.put('a.md', 'one\n');
  noticed(hosted, own);
  await shows(join(copy, 'AGENTS.md'), `${INSTRUCTIONS}Your owner rules changed.\n`);
  await shows(join(notes.repository, 'AGENTS.md'), `${INSTRUCTIONS}Your owner rules changed.\n`);
  await until(() => roomRootReads(hosted).length >= read + 3 && roomAsks(hosted) >= asked + 6);
  await settle();
  expect(roomRootReads(hosted).slice(read).sort()).toEqual(['rooms/notebook', 'rooms/notebook', 'rooms/private']);
  expect(roomAsks(hosted)).toBe(asked + 6);
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
});

it('downloads into each copy once at a reconnection, which a notice lost to the disconnection leaves owed', async () => {
  const { hosted, notes } = await staged();
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  await settle();

  notes.put('a.md', 'one\ntwo\nthree, from House\n');
  hosted.connection.close(1012, 'deploy');
  await until(() => hosted.house.connections[1]);

  await shows(join(copy, 'a.md'), 'one\ntwo\nthree, from House\n');
});

it("sends a batch left pending in a Session's copy only by that copy's next save, never by another Session's or the Room folder's", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}]);
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  await opened(hosted, notes, 'Other', 'agent-session-2', 'agent-2');
  rooms.writeUnits = 0;

  said(hosted, '@sh echo two >> plan.md');
  await turned(hosted, 1);
  await edited(rooms, 1);
  await settle();
  rooms.writeUnits = Infinity;
  expect(notes.files.get('plan.md')!.content).toBe('Plant beans\n');

  hosted.call({ kind: 'message', session_id: 'agent-session-2', agent_id: 'agent-2', text: '@say nothing', first: false });
  await turned(hosted, 2);
  expect(await upload(hosted, notes)).toMatchObject({ status: 0, stdout: `Nothing to upload: ${notes.root} matches House.\n` });
  expect(await house(hosted, notes.repository, 'download')).toMatchObject({ status: 0 });
  await settle();
  expect(rooms.edits()).toHaveLength(1);

  said(hosted, '@sh echo three >> plan.md');
  const [first, sent, newer] = await edited(rooms, 3);

  expect(sent!.headers.authorization).toBe('Bearer ahk_held');
  expect(operationOf(sent!)).toBe(operationOf(first!));
  expect(changesOf(sent!)).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant beans\ntwo\n', base: expect.any(String) }]);
  expect(changesOf(newer!)).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant beans\ntwo\nthree\n', base: expect.any(String) }]);
  expect(notes.files.get('plan.md')!.content).toBe('Plant beans\ntwo\nthree\n');
  expect(await prompt(hosted, 2)).toBe(`@sh echo three >> plan.md\nNot saved:\n- rooms/notebook/plan.md: ${LIMITED}`);
  expect(await readFile(join(copy, 'plan.md'), 'utf8')).toBe('Plant beans\ntwo\nthree\n');
});

it("sends a batch the Kit before Session staged and held under its conversation: caller again from that staged upload, staging nothing anew", async () => {
  const { hosted, rooms, notes } = await staged();
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  const record = copyRecordOf(hosted, 1, notes);
  const pendingIn = async () => (JSON.parse(await readFile(record, 'utf8')) as { pending?: { caller: string; upload?: unknown } }).pending;
  rooms.dropsEdits = Infinity;
  for (const name of LARGE_BATCH) await writeFile(join(copy, name), `${name}\n`.repeat(LARGE_LINES));
  const held = await until(async () => {
    const pending = await pendingIn();
    return pending?.upload === undefined ? undefined : pending;
  });

  await hosted.restart(async () => {
    const kept = JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>;
    await writeFile(record, JSON.stringify({ ...kept, pending: { ...held, caller: 'conversation:agent-session-1' } }));
    rooms.dropsEdits = 0;
  });

  await until(async () => ((await pendingIn()) === undefined ? true : undefined));
  expect(rooms.prepared).toHaveLength(1);
  expect(new Set(rooms.edits().map(operationOf)).size).toBe(1);
  expect(held.caller).toBe('conversation:agent-session-1');
  expect(notes.files.get(LARGE_BATCH[0]!)!.content).toBe(`${LARGE_BATCH[0]}\n`.repeat(LARGE_LINES));
});

it("saves the copy as the Session's call while its turn runs and brings the merged text back, starts no save at a turn that changed nothing, and saves what a killed turn wrote", async () => {
  const { hosted, rooms, notes } = await staged();
  notes.put('old.md', 'old\n');
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');

  said(hosted, "@sh sed -i 's/one/ONE/' a.md && echo new > new.md && rm old.md\n@gate merged");
  await until(async () => ((await readFile(join(copy, 'new.md'), 'utf8').catch(() => '')) === 'new\n' ? true : undefined));
  notes.put('a.md', 'one\ntwo\nTHREE\n');
  const [batch] = await edited(rooms, 1);

  expect(ended(hosted)).toHaveLength(0);
  expect(batch!.headers.authorization).toBe('Bearer ahk_held');
  expect(changesOf(batch!)).toEqual([
    { op: 'write', path: 'rooms/notebook/a.md', content: 'ONE\ntwo\nthree\n', base: expect.any(String) },
    { op: 'write', path: 'rooms/notebook/new.md', content: 'new\n' },
    { op: 'delete', path: 'rooms/notebook/old.md', base: expect.any(String) },
  ]);
  expect(notes.files.get('a.md')!.content).toBe('ONE\ntwo\nTHREE\n');
  await shows(join(copy, 'a.md'), 'ONE\ntwo\nTHREE\n');
  await writeFile(join(hosted.home, 'merged'), '');
  await turned(hosted, 1);

  said(hosted, '@say nothing changed');
  await turned(hosted, 2);
  await new Promise((resolve) => setTimeout(resolve, NO_SAVE_MS));
  expect(rooms.edits()).toHaveLength(1);

  said(hosted, '@sh echo killed >> plan.md\n@wait');
  await until(async () => ((await readFile(join(copy, 'plan.md'), 'utf8')).includes('killed') ? true : undefined));
  hosted.call({ kind: 'kill', session_id: 'agent-session-1', agent_id: 'agent-1' });
  await turned(hosted, 3);
  const [, saved] = await edited(rooms, 2);
  expect(changesOf(saved!)).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant beans\nkilled\n', base: expect.any(String) }]);
});

it("brings back the whole text House merged where its update answer cuts that text with cut beside it", async () => {
  const { hosted, rooms, notes } = await staged();
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  notes.bound = 8;

  said(hosted, "@sh sed -i 's/one/ONE/' a.md\n@gate merged");
  await until(async () => ((await readFile(join(copy, 'a.md'), 'utf8')) === 'ONE\ntwo\nthree\n' ? true : undefined));
  notes.put('a.md', 'one\ntwo\nTHREE\n');
  await writeFile(join(hosted.home, 'merged'), '');
  const [saved] = await edited(rooms, 1);
  const merged = notes.revision('a.md');
  const files = await until(async () => {
    const { files } = (await manifestAt(hosted, copy)) as { files: Record<string, { revision: string }> };
    return files['a.md']!.revision === merged ? files : undefined;
  });

  expect(notes.files.get('a.md')!.content).toBe('ONE\ntwo\nTHREE\n');
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('ONE\ntwo\nTHREE\n');
  expect(files['a.md']).toMatchObject({ bytes: 14 });
  expect((saved!.body as { params: { arguments: Record<string, unknown> } }).params.arguments.long).toBe(true);
});

function reports(hosted: Hosted): Received[] {
  return hosted.unsaved.filter((received) => received.path === '/kit/turns/not-saved/report');
}

async function reported(hosted: Hosted, count: number): Promise<Record<string, unknown>[]> {
  return until(() => (reports(hosted).length >= count ? reports(hosted).map((received) => received.body as Record<string, unknown>) : undefined));
}

function endedTurn(hosted: Hosted, index: number): string {
  return (ended(hosted)[index]!.body as { turn: string }).turn;
}

function operationOf(received: Received): string {
  return (received.body as { params: { _meta: Record<string, string> } }).params._meta['agents.house/agent-operation']!;
}

const MARKED = { path: 'rooms/notebook/plan.md', markers: true };
const MARKED_TEXT = 'Not saved:\n- rooms/notebook/plan.md: it holds conflict markers';

it("lands the rest of a save around a file House answers in conflict, leaves the marked file out of the Kit's own saves until its markers go, reports each turn's end that leaves a file unsaved, and ends the next prompt with House's text, a /command taking none", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}]);
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  await opened(hosted, notes, 'Other', 'agent-session-2', 'agent-2');
  const alpha = notes.revision('a.md');

  hosted.call({ kind: 'message', session_id: 'agent-session-2', agent_id: 'agent-2', text: "@sh sed -i 's/beans/peas/' plan.md", first: false });
  await edited(rooms, 1);
  said(hosted, "@sh sed -i 's/beans/corn/' plan.md && echo four >> a.md");
  const edits = await edited(rooms, 3);
  await until(async () => ((await readFile(join(copy, 'plan.md'), 'utf8')).includes('<<<<<<<') ? true : undefined));
  const peas = notes.revision('plan.md');

  expect(changesOf(edits[1]!)).toEqual([
    { op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nthree\nfour\n', base: alpha },
    { op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant corn\n', base: expect.any(String) },
  ]);
  expect(changesOf(edits[2]!)).toEqual([{ op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nthree\nfour\n', base: alpha }]);
  expect(operationOf(edits[2]!)).not.toBe(operationOf(edits[1]!));
  expect(notes.files.get('a.md')!.content).toBe('one\ntwo\nthree\nfour\n');
  expect(notes.files.get('plan.md')!.content).toBe('Plant peas\n');
  await turned(hosted, 2);
  expect(await reported(hosted, 1)).toEqual([{ session: 'agent-session-1', turn: endedTurn(hosted, 1), files: [MARKED] }]);

  said(hosted, 'carry on', { recent: 'Earlier: the plan' });
  const second = await prompt(hosted, 2);
  expect(second.split('\n').slice(-4)).toEqual(['Earlier: the plan', 'carry on', ...MARKED_TEXT.split('\n')]);
  await turned(hosted, 3);
  expect((await reported(hosted, 2))[1]).toEqual({ session: 'agent-session-1', turn: endedTurn(hosted, 2), files: [MARKED] });

  said(hosted, '/compact');
  expect(await prompt(hosted, 3)).toBe('/compact');
  await turned(hosted, 4);
  await reported(hosted, 3);
  said(hosted, "@sh echo five >> a.md && sed -i 's/corn/maize/' plan.md");
  expect((await prompt(hosted, 4)).endsWith(`\n${MARKED_TEXT}`)).toBe(true);
  const marking = await edited(rooms, 4);
  expect(changesOf(marking[3]!)).toEqual([{ op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nthree\nfour\nfive\n', base: expect.any(String) }]);
  await turned(hosted, 5);
  await reported(hosted, 4);

  said(hosted, "@sh printf 'Plant peas and corn\\n' > plan.md");
  const resolved = await edited(rooms, 5);
  expect(changesOf(resolved[4]!)).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant peas and corn\n', base: peas }]);
  await turned(hosted, 6);
  said(hosted, 'landed');
  expect(await prompt(hosted, 6)).toBe('landed');
  expect(notes.files.get('plan.md')!.content).toBe('Plant peas and corn\n');
  await turned(hosted, 7);
  await settle();
  expect(reports(hosted)).toHaveLength(4);
});

it("reports a turn's end that leaves a file House refused, which the next prompt names unless it was saved meanwhile, drops the text once no file is left, and reports nothing for a turn's end that leaves none", async () => {
  const { hosted, rooms, notes } = await staged();
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  const x = 'protected_path: rooms/notebook/capture/x.md is not writable';
  const y = 'protected_path: rooms/notebook/capture/y.md is not writable';

  said(hosted, '@sh mkdir -p capture && echo held > capture/x.md && echo held > capture/y.md && echo four >> a.md');
  const edits = await edited(rooms, 3);
  await turned(hosted, 1);

  expect(edits.map(changesOf)).toEqual([
    [
      { op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nthree\nfour\n', base: expect.any(String) },
      { op: 'write', path: 'rooms/notebook/capture/x.md', content: 'held\n' },
      { op: 'write', path: 'rooms/notebook/capture/y.md', content: 'held\n' },
    ],
    [
      { op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nthree\nfour\n', base: expect.any(String) },
      { op: 'write', path: 'rooms/notebook/capture/y.md', content: 'held\n' },
    ],
    [{ op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nthree\nfour\n', base: expect.any(String) }],
  ]);
  expect(new Set(edits.map(operationOf)).size).toBe(3);
  expect(notes.files.get('a.md')!.content).toBe('one\ntwo\nthree\nfour\n');
  expect(await reported(hosted, 1)).toEqual([
    {
      session: 'agent-session-1',
      turn: endedTurn(hosted, 0),
      files: [
        { path: 'rooms/notebook/capture/x.md', refused: x },
        { path: 'rooms/notebook/capture/y.md', refused: y },
      ],
    },
  ]);
  expect(JSON.parse(await readFile(join(hosted.home, 'local-copies', 'conversations', `agent-session-1.${notes.ref}.json`), 'utf8'))).toMatchObject({
    refused: { 'capture/x.md': x, 'capture/y.md': y },
  });

  await rm(join(copy, 'capture', 'y.md'));
  said(hosted, 'and then');
  expect((await prompt(hosted, 1)).split('\n').slice(-3)).toEqual(['and then', 'Not saved:', `- rooms/notebook/capture/x.md: ${x}`]);
  await turned(hosted, 2);
  expect((await reported(hosted, 2))[1]).toEqual({ session: 'agent-session-1', turn: endedTurn(hosted, 1), files: [{ path: 'rooms/notebook/capture/x.md', refused: x }] });

  await rm(join(copy, 'capture', 'x.md'));
  said(hosted, 'saved meanwhile');
  expect(await prompt(hosted, 2)).toBe('saved meanwhile');
  await turned(hosted, 3);
  said(hosted, '@say nothing left');
  await turned(hosted, 4);
  await settle();
  expect(reports(hosted)).toHaveLength(2);
});

it("opens a first prompt in a copy with House's lines, ending with the where-work-goes page, and nothing after them for a harness that reads the copy's file, the copy's AGENTS.md after them for one that reads neither, with no read of owner-rules.md", async () => {
  const routes = [{}, { kind: 'claude-agent-acp' }, { kind: 'grok-build' }];
  const { hosted, notes } = await staged(routes);
  hosted.tools.shell = () => shelled(OWN_RULES);
  const house = agentInstructions().join('\n');
  expect(house.endsWith(`\n${GUIDE.find((page) => page.path === 'where-work-goes')!.text.trimEnd()}`)).toBe(true);

  for (const [index] of routes.entries()) {
    const agentSession = `agent-session-${index + 1}`;
    await opened(hosted, notes, `Plan ${index + 1}`, agentSession, `agent-${index + 1}`);
    hosted.call({ kind: 'message', session_id: agentSession, agent_id: `agent-${index + 1}`, text: '@say hello', first: true });
    await turned(hosted, index + 1);
  }

  expect(await prompt(hosted, 0)).toBe(`${house}\n@say hello`);
  expect(await prompt(hosted, 1)).toBe(`${house}\n@say hello`);
  expect(await prompt(hosted, 2)).toBe(`${house}\n\n${INSTRUCTIONS.trimEnd()}\n@say hello`);
  expect(hosted.mcp.filter((received) => JSON.stringify((received.body as McpCall).params).includes('owner-rules.md'))).toEqual([]);
});

it("runs a Session in a Room held at the Open level in a copy holding the two files alone, one with no Room or in a Room no longer reached in its launch directory with House's lines alone, and drops the two files from a copy whose Room is no longer reached", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}]);
  hosted.tools.shell = () => shelled(OWN_RULES);
  const garden = rooms.room('garden');
  garden.put('beds.md', 'Two beds\n');
  garden.instructions = INSTRUCTIONS;
  const elsewhere = rooms.room('elsewhere');
  rooms.open = [garden];
  const house = agentInstructions().join('\n');
  const first = (agentSession: string, agent: string) =>
    hosted.call({ kind: 'message', session_id: agentSession, agent_id: agent, text: '@say hello', first: true });

  await opened(hosted, garden, 'Beds', 'agent-session-2', 'agent-2');
  expect(await cwdOf(hosted, 'session/new', 0)).toBe(copyOf(hosted, 'garden', 'Beds'));
  expect(await held(copyOf(hosted, 'garden', 'Beds'))).toEqual(['AGENTS.md', 'CLAUDE.md']);

  await opened(hosted, null, 'Loose', 'agent-session-3', 'agent-3');
  await opened(hosted, elsewhere, 'Far', 'agent-session-4', 'agent-4');
  expect(await cwdOf(hosted, 'session/new', 1)).toBe(hosted.workingDirectory);
  expect(await cwdOf(hosted, 'session/new', 2)).toBe(hosted.workingDirectory);
  first('agent-session-3', 'agent-3');
  expect(await prompt(hosted, 0)).toBe(`${house}\n@say hello`);
  await turned(hosted, 1);

  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  expect(await manifestAt(hosted, copy)).toMatchObject({ kit: ['AGENTS.md', 'CLAUDE.md'] });
  rooms.answered = [];
  rooms.open = [];
  noticed(hosted, notes);
  said(hosted, '@say unreached');
  await turned(hosted, 2);

  await until(async () => (await held(copy)).length === 2 && !('kit' in (await manifestAt(hosted, copy))));
  expect(await held(copy)).toEqual(['a.md', 'plan.md']);
  expect(await manifestAt(hosted, copy)).not.toHaveProperty('kit');
  await rooms.download([]);
  expect(await held(copyOf(hosted, 'garden', 'Beds'))).toEqual([]);
});

it('moves the copies folder with the workspace and its records, keeping each manifest in Kit home, so the next turn runs in the copy at its new path, and refuses a root holding a copies folder', async () => {
  const { hosted, notes } = await staged();
  const session = await opened(hosted, notes, 'Plan');
  said(hosted, '@say first');
  await turned(hosted, 1);
  const manifest = await manifestAt(hosted, copyOf(hosted, 'notebook', 'Plan'));
  const taken = join(await temporaryDirectory(), 'taken');
  await mkdir(join(taken, 'copies'), { recursive: true });
  const refusal = 'settings-refused';
  hosted.call({ input_id: refusal, session_id: null, agent_id: null, harness_session_id: null, kind: 'settings', workspace: taken });
  expect(await hosted.result(refusal)).toEqual({ refused: `${taken} already holds ${join(taken, 'copies')}` });
  expect(await held(taken)).toEqual(['copies']);
  const workspace = join(await temporaryDirectory(), 'workspace');
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));

  hosted.call({ input_id: 'settings-move', session_id: null, agent_id: null, harness_session_id: null, kind: 'settings', workspace });
  expect(await hosted.kit.exited).toBe(1);
  await hosted.restart();
  said(hosted, '@say moved', { harness_session_id: session });

  const moved = join(workspace, 'copies', 'Plan', 'notebook');
  expect(await cwdOf(hosted, 'session/resume', 0)).toBe(moved);
  expect((await stat(moved)).isDirectory()).toBe(true);
  await absent(join(hosted.workspace, 'copies'));
  expect(await readFile(join(moved, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect(await manifestAt(hosted, moved)).toEqual(manifest);
  expect(await held(moved)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  await turned(hosted, 2);
});

it("removes on a deletion's kill a copy whose every file matches its manifest and keeps, naming them, copies holding a changed, a new or a deleted file House refused or a conflicted one, each as its download leaves it, while a Session kill removes and names nothing", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}, {}, {}]);
  for (const index of [1, 2, 3, 4, 5, 6]) await opened(hosted, notes, `Plan ${index}`, `agent-session-${index}`, `agent-${index}`);
  const copy = (index: number) => copyOf(hosted, 'notebook', `Plan ${index}`);
  for (const index of [2, 3, 4]) rooms.denied.add(`agent-session-${index}`);
  await writeFile(join(copy(2), 'a.md'), 'one\ntwo\nchanged\n');
  await writeFile(join(copy(3), 'new.md'), 'new\n');
  await rm(join(copy(4), 'plan.md'));
  await conflicted(hosted, rooms, 5, 6);
  for (const index of [2, 3, 4, 5]) await house(hosted, copy(index), 'download');
  const kept = await Promise.all([2, 3, 4, 5].map((index) => contents(copy(index))));

  expect(await killed(hosted, 1)).toEqual({});
  expect(await held(copy(1))).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);

  expect(await killed(hosted, 1, true)).toEqual({});
  await absent(copy(1));
  for (const [at, index] of [2, 3, 4, 5].entries()) {
    expect(await killed(hosted, index, true)).toEqual({ kept: [{ room_ref: notes.ref, path: copy(index) }] });
    expect(await contents(copy(index))).toEqual(kept[at]);
  }
});

it("removes on a deletion's kill a clean copy of a Room no longer reached and one differing only in a read-only or Kit-marked path, and keeps one whose files match but which holds a pending batch", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}]);
  notes.put('capture/log.md', 'House wrote this\n');
  await rooms.download([notes]);
  for (const index of [1, 2, 3]) await opened(hosted, notes, `Plan ${index}`, `agent-session-${index}`, `agent-${index}`);
  const copy = (index: number) => copyOf(hosted, 'notebook', `Plan ${index}`);
  await writeFile(join(copy(2), 'capture', 'log.md'), 'changed here\n');
  await rm(join(copy(2), 'AGENTS.md'));
  await pending(hosted, rooms, 3);
  rooms.answered = [];
  await rooms.download([]);

  expect(await killed(hosted, 1, true)).toEqual({});
  await absent(copy(1));
  expect(await killed(hosted, 2, true)).toEqual({});
  await absent(copy(2));
  expect(await killed(hosted, 3, true)).toEqual({ kept: [{ room_ref: notes.ref, path: copy(3) }] });
  expect(await readFile(join(copy(3), 'plan.md'), 'utf8')).toBe('Plant beans\n');
});

it("keeps at its first start the copy its session opened in of a Session's record holding copies of two Rooms, with its time and its removal mark, and none of a record whose session opened in none, removes each other where nothing is left to upload, leaves one holding work where it is, naming it in its log, and rewrites nothing at the next start", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}, {}]);
  const garden = rooms.room('garden');
  garden.put('beds.md', 'Two beds\n');
  rooms.answered = [notes, garden];
  await rooms.download([notes, garden]);
  for (const [index, room, name] of [[1, notes, 'Plan'], [2, garden, 'Plan'], [3, notes, 'Beds'], [4, garden, 'Beds'], [5, notes, 'Loose']] as const) {
    await opened(hosted, room, name, `agent-session-${index}`, `agent-${index}`);
  }
  const [plan, beds, clean, working, loose] = [
    copyOf(hosted, 'notebook', 'Plan'),
    copyOf(hosted, 'notebook', 'Beds'),
    copyOf(hosted, 'garden', 'Plan'),
    copyOf(hosted, 'garden', 'Beds'),
    copyOf(hosted, 'notebook', 'Loose'),
  ];
  const ended = Date.now();

  await hosted.restart(async () => {
    await movedInto(hosted, 1, notes, 2, garden, ended, [notes.ref]);
    await movedInto(hosted, 3, notes, 4, garden, ended);
    await writeFile(placeOf(hosted, 5), JSON.stringify({ copies: { [notes.ref]: loose }, session: hosted.workingDirectory, ended: { [notes.ref]: ended } }));
    await writeFile(join(working, 'beds.md'), 'Three beds\n');
  });

  const one = [
    { copy: { room: notes.ref, path: plan }, session: plan, ended, removed: true },
    { copy: { room: notes.ref, path: beds }, session: beds, ended },
    { session: hosted.workingDirectory },
  ];
  const records = () => Promise.all([1, 3, 5].map((index) => placeRecord(hosted, index)));
  expect(await records()).toEqual(one);
  for (const gone of [clean, copyRecordOf(hosted, 1, garden), loose, copyRecordOf(hosted, 5, notes)]) await absent(gone);
  expect(await readFile(join(working, 'beds.md'), 'utf8')).toBe('Three beds\n');
  expect(hosted.kit.stderr()).toContain(`kit: ${working}: left where it is, since it holds work not uploaded and its Session no longer works in it\n`);
  expect(hosted.kit.stderr()).not.toContain(clean);
  expect(hosted.kit.stderr()).not.toContain(loose);
  await until(() => (garden.files.get('beds.md')?.content === 'Three beds\n' ? true : undefined));
  const written = await Promise.all([1, 3, 5].map(async (index) => (await stat(placeOf(hosted, index))).mtimeMs));

  await hosted.restart();

  expect(await Promise.all([1, 3, 5].map(async (index) => (await stat(placeOf(hosted, index))).mtimeMs))).toEqual(written);
  expect(await records()).toEqual(one);
  expect(await readFile(join(working, 'beds.md'), 'utf8')).toBe('Three beds\n');
  expect(hosted.kit.stderr()).not.toContain(working);
});

it("moves at its first start on this release each manifest its records name into Kit home and each living Session's copy, a Run's included, followed or not, from conversations/<handle>/<name> to copies/<name>/<handle> with the sessions its harnesses keep for it, leaves a deleted Session's kept copy and one whose target is taken where they are, naming the taken one in its log, resumes the moved Session in its new copy and does nothing at the next start", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}]);
  const sessions: string[] = [];
  for (const [index, name] of [[1, 'Plan'], [2, 'imp-1'], [3, 'Gone'], [4, 'Taken']] as const) sessions.push(await opened(hosted, notes, name, `agent-session-${index}`, `agent-${index}`));
  said(hosted, '@say first');
  await turned(hosted, 1);
  const [plan, imp, gone, taken] = ['Plan', 'imp-1', 'Gone', 'Taken'].map((name) => copyOf(hosted, 'notebook', name)) as [string, string, string, string];
  const manifests = new Map<string, string>();
  for (const copy of [plan, imp, gone, taken]) manifests.set(copy, JSON.stringify(await manifestAt(hosted, copy)));
  const roomManifest = JSON.stringify(await manifestOf(notes));
  const earlier = { plan: earlierCopyOf(hosted, 'notebook', 'Plan'), gone: earlierCopyOf(hosted, 'notebook', 'Gone'), taken: earlierCopyOf(hosted, 'notebook', 'Taken') };
  const stray = join(taken, 'stray.md');

  await hosted.restart(async () => {
    await laidOutEarlier(hosted, notes, 1, 'Plan', (place) => place);
    await laidOutEarlier(hosted, notes, 2, 'imp-1', (place) => ({ ...place, run: { copy: 'new' } }));
    await laidOutEarlier(hosted, notes, 3, 'Gone', () => null);
    await laidOutEarlier(hosted, notes, 4, 'Taken', (place) => place);
    await rename(join(hosted.home, 'local-copies', 'rooms', `${notes.ref}.house`), join(notes.repository, '.house'));
    await mkdir(taken, { recursive: true });
    await writeFile(stray, 'stray\n');
    await mkdir(claudeSessions(hosted, earlier.plan), { recursive: true });
    await writeFile(join(claudeSessions(hosted, earlier.plan), `${sessions[0]}.jsonl`), 'transcript\n');
    await mkdir(join(grokSessions(hosted, earlier.plan), sessions[0]!), { recursive: true });
    await writeFile(join(grokSessions(hosted, earlier.plan), sessions[0]!, 'chat_history.jsonl'), 'history\n');
  });

  for (const copy of [plan, imp]) {
    expect(await held(copy)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
    expect(JSON.stringify(await manifestAt(hosted, copy))).toBe(manifests.get(copy));
  }
  expect(await placeRecord(hosted, 1)).toMatchObject({ copy: { room: notes.ref, path: plan }, session: plan });
  expect(await placeRecord(hosted, 2)).toMatchObject({ copy: { room: notes.ref, path: imp }, session: imp, run: { copy: 'new' } });
  expect(await repositoryOf(hosted, 3, notes)).toBe(earlier.gone);
  expect(await held(earlier.gone)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  expect(JSON.stringify(await manifestAt(hosted, earlier.gone))).toBe(manifests.get(gone));
  expect(await placeRecord(hosted, 4)).toMatchObject({ copy: { room: notes.ref, path: earlier.taken }, session: earlier.taken });
  expect(await held(earlier.taken)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  expect(JSON.stringify(await manifestAt(hosted, earlier.taken))).toBe(manifests.get(taken));
  expect(await readFile(stray, 'utf8')).toBe('stray\n');
  expect(hosted.kit.stderr()).toContain(`kit: ${earlier.taken}: left where it is, since ${taken} already holds a folder\n`);
  expect(await held(join(hosted.workspace, 'conversations', 'notebook'))).toEqual(['Gone', 'Taken']);
  expect(await held(notes.repository)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  expect(JSON.stringify(await manifestOf(notes))).toBe(roomManifest);
  expect(await readFile(join(claudeSessions(hosted, plan), `${sessions[0]}.jsonl`), 'utf8')).toBe('transcript\n');
  expect(await readFile(join(grokSessions(hosted, plan), sessions[0]!, 'chat_history.jsonl'), 'utf8')).toBe('history\n');
  await absent(claudeSessions(hosted, earlier.plan));
  await absent(grokSessions(hosted, earlier.plan));
  await absent(join(hosted.home, 'copy-move.json'));
  const records = async () => Promise.all([1, 2, 4].map(async (index) => (await stat(placeOf(hosted, index))).mtimeMs));
  const written = await records();

  await hosted.restart();

  expect(await records()).toEqual(written);
  expect(await held(join(hosted.workspace, 'conversations', 'notebook'))).toEqual(['Gone', 'Taken']);
  expect(await held(plan)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  told(hosted, 1, '@say again', { harness_session_id: sessions[0] });
  expect(await cwdOf(hosted, 'session/resume', 0)).toBe(plan);
  await turned(hosted, 2);
  expect(rooms.edits()).toEqual([]);
});

it("removes conversations/ once the step leaves nothing in it, and finds the moved copy by its folder for house upload and house download with no file in it", async () => {
  const { hosted, notes } = await staged();
  await opened(hosted, notes, 'Plan');
  const plan = copyOf(hosted, 'notebook', 'Plan');

  await hosted.restart(async () => {
    await laidOutEarlier(hosted, notes, 1, 'Plan', (place) => place);
  });

  await absent(join(hosted.workspace, 'conversations'));
  expect(await held(plan)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  notes.put('a.md', 'one\ntwo\nthree, from House\n');
  expect(await house(hosted, plan, 'download')).toMatchObject({ status: 0, stdout: 'rooms/notebook: 1 file updated from House\n' });
  await writeFile(join(plan, 'b.md'), 'mine\n');
  expect(await house(hosted, plan, 'upload')).toMatchObject({ status: 0, stderr: '' });
  await until(() => (notes.files.get('b.md')?.content === 'mine\n' ? true : undefined));
});

it("makes the copy of the Room an open names where the Session's record holds another Room's, as one House moved before it stopped moving Sessions does, removing that copy where nothing is left to upload and leaving one holding work where it is, naming it in its log", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}]);
  const garden = rooms.room('garden');
  garden.put('beds.md', 'Two beds\n');
  rooms.answered = [notes, garden];
  await rooms.download([notes, garden]);
  for (const index of [1, 2]) await opened(hosted, notes, `Plan ${index}`, `agent-session-${index}`, `agent-${index}`);
  const copy = (index: number) => copyOf(hosted, 'notebook', `Plan ${index}`);
  const moved = (index: number) => copyOf(hosted, 'garden', `Plan ${index}`);
  await pending(hosted, rooms, 2);

  for (const index of [1, 2]) await opened(hosted, garden, `Plan ${index}`, `agent-session-${index}`, `agent-${index}`);

  expect([await cwdOf(hosted, 'session/new', 2), await cwdOf(hosted, 'session/new', 3)]).toEqual([moved(1), moved(2)]);
  for (const index of [1, 2]) {
    expect(await placeRecord(hosted, index)).toEqual({ copy: { room: garden.ref, path: moved(index) }, session: moved(index), ended: expect.any(Number) });
    expect(await readFile(join(moved(index), 'beds.md'), 'utf8')).toBe('Two beds\n');
  }
  await absent(copy(1));
  await absent(copyRecordOf(hosted, 1, notes));
  expect(await repositoryOf(hosted, 2, notes)).toBe(copy(2));
  expect(await readFile(join(copy(2), 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect(hosted.kit.stderr()).toContain(`kit: ${copy(2)}: left where it is, since it holds work not uploaded and its Session no longer works in it\n`);
  expect(hosted.kit.stderr()).not.toContain(copy(1));
});

it("removes a clean copy idle for 24 hours once it makes a new copy and not at a turn's end or at going idle, keeps one used within them and one holding a changed file House refused, a conflicted file or a pending batch however long idle, notifying nobody, then makes the removed copy again at its path for the next turn, which resumes its session there, while a new Session of its name takes another path", async () => {
  const clock = await clocked();
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}, {}, {}, {}], clock.hosting);
  const sessions: string[] = [];
  for (const index of [1, 2, 3, 4, 5, 6]) sessions.push(await opened(hosted, notes, `Plan ${index}`, `agent-session-${index}`, `agent-${index}`));
  const copy = (index: number) => copyOf(hosted, 'notebook', `Plan ${index}`);
  told(hosted, 1, '@say first');
  await turned(hosted, 1);
  told(hosted, 2, '@say first');
  await turned(hosted, 2);
  rooms.denied.add('agent-session-3');
  await writeFile(join(copy(3), 'a.md'), 'one\ntwo\nchanged\n');
  await pending(hosted, rooms, 4);
  await conflicted(hosted, rooms, 5, 6);
  for (const index of [1, 2, 3, 4, 5, 6]) expect(await killed(hosted, index)).toEqual({});
  for (const index of [3, 4, 5]) await house(hosted, copy(index), 'download');
  const kept = await Promise.all([3, 4, 5].map((index) => contents(copy(index))));
  const results = hosted.results.length;

  await clock.shift(25 * HOUR);
  const turns = ended(hosted).length;
  told(hosted, 2, '@say later', { harness_session_id: sessions[1] });
  await turned(hosted, turns + 1);
  expect(await killed(hosted, 2)).toEqual({});
  told(hosted, 6, '@say again', { harness_session_id: sessions[5] });
  await turned(hosted, turns + 2);
  expect(await killed(hosted, 6)).toEqual({});
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(await held(copy(1))).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);

  await opened(hosted, notes, 'Plan 1', 'agent-session-7', 'agent-7');

  expect(await cwdOf(hosted, 'session/new', 6)).toBe(copyOf(hosted, 'notebook', 'Plan 1 2'));
  await until(async () => !existsSync(copy(1)));
  await absent(join(hosted.workspace, 'copies', 'Plan 1'));
  expect(await held(copy(2))).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  for (const [at, index] of [3, 4, 5].entries()) expect(await contents(copy(index))).toEqual(kept[at]);
  expect(hosted.results.slice(results).filter((one) => JSON.stringify(one.body).includes('"kept"'))).toEqual([]);
  told(hosted, 1, '@say again', { harness_session_id: sessions[0] });

  expect(await cwdOf(hosted, 'session/resume', 2)).toBe(copy(1));
  expect(await held(copy(1))).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);
  expect(await readFile(join(copy(1), 'plan.md'), 'utf8')).toBe('Plant peas\n');
});

it('looks for no copy to remove at its start, reporting a Sandbox idle with a clean copy idle for 24 hours still in place, and removes that copy once it makes a new one', async () => {
  const clock = await clocked();
  const { hosted, notes } = await staged([{}, {}], { ...clock.hosting, environment: { ...clock.hosting.environment, HOUSE_KIT_SANDBOX: '1' } });
  await opened(hosted, notes, 'Plan');
  const copy = copyOf(hosted, 'notebook', 'Plan');
  said(hosted, '@say first');
  await turned(hosted, 1);
  expect(await killed(hosted, 1)).toEqual({});

  await clock.shift(25 * HOUR);
  await hosted.restart();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(await held(copy)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md']);

  await opened(hosted, notes, 'Other', 'agent-session-2', 'agent-2');

  await until(async () => !existsSync(copy));
});

it('runs the next turn of a Session whose Kit ended halfway through removing its idle copy, which making a new copy began, in a whole copy made again from House, whose save deletes nothing', async () => {
  const clock = await clocked();
  const halted = join(await temporaryDirectory(), 'halted-removal');
  const { hosted, rooms, notes } = await staged([{}, {}], { environment: { ...clock.hosting.environment, KIT_HALTED_REMOVAL: halted }, node: [...MOVED_CLOCK, ...HALTED_REMOVAL] });
  const session = await opened(hosted, notes, 'Plan');
  const copy = copyOf(hosted, 'notebook', 'Plan');
  said(hosted, '@say first');
  await turned(hosted, 1);
  expect(await killed(hosted, 1)).toEqual({});
  await writeFile(halted, join(copy, 'a.md'));

  await clock.shift(25 * HOUR);
  hosted.call({ kind: 'open', session_id: 'agent-session-2', agent_id: 'agent-2', room_ref: notes.ref, name: 'Other' });
  await hosted.kit.exited;
  await absent(join(copy, 'a.md'));
  expect(await readFile(join(copy, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  await hosted.restart();

  said(hosted, '@sh echo again >> plan.md', { harness_session_id: session });
  const [batch] = await edited(rooms, 1);

  expect(await cwdOf(hosted, 'session/resume', 0)).toBe(copy);
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  expect(changesOf(batch!)).toEqual([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant beans\nagain\n', base: expect.any(String) }]);
  expect(notes.files.get('a.md')!.content).toBe('one\ntwo\nthree\n');
});

it("links into a Session's copy at its making an attachment only another Session's copy holds unchanged, downloading nothing, and leaves one a folder holds changed or at an older revision, and one no folder holds, its manifest entry with no file", async () => {
  const hosted = await hostKit([{}, {}]);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  notes.upload('kept.jpg', bytes('kept bytes'));
  notes.upload('changed.jpg', bytes('House bytes'));
  notes.upload('older.jpg', bytes('older bytes'));
  await rooms.download([notes], '--with-attachments');
  notes.upload('older.jpg', bytes('newer bytes'));
  notes.upload('elsewhere.jpg', bytes('elsewhere bytes'));
  notes.upload('unbrought.jpg', bytes('never downloaded'));
  await writeFile(join(notes.repository, 'changed.jpg'), 'changed here');
  await opened(hosted, notes, 'First');
  const first = copyOf(hosted, 'notebook', 'First');
  const wanted = { path: 'rooms/notebook/elsewhere.jpg', file: join(first, 'elsewhere.jpg') };
  expect(await house(hosted, first, 'download', JSON.stringify(wanted))).toMatchObject({ status: 0 });
  const fetched = fetchedBytes(hosted);

  await opened(hosted, notes, 'Second', 'agent-session-2', 'agent-2');

  const second = copyOf(hosted, 'notebook', 'Second');
  expect(await held(second)).toEqual(['a.md', 'elsewhere.jpg', 'kept.jpg']);
  expect(await inode(join(second, 'kept.jpg'))).toEqual(await inode(join(notes.repository, 'kept.jpg')));
  expect(await inode(join(second, 'elsewhere.jpg'))).toEqual(await inode(join(first, 'elsewhere.jpg')));
  expect(await readFile(join(second, 'elsewhere.jpg'), 'utf8')).toBe('elsewhere bytes');
  const files = await entriesOf(hosted, second);
  expect([files['kept.jpg']!.skipped, files['elsewhere.jpg']!.skipped]).toEqual([undefined, undefined]);
  for (const path of ['changed.jpg', 'older.jpg', 'unbrought.jpg']) {
    expect(files[path]).toEqual({ revision: notes.revision(path), sha256: digest(notes.binaries.get(path)!.bytes), bytes: notes.binaries.get(path)!.bytes.length, skipped: true });
  }
  expect(fetchedBytes(hosted)).toBe(fetched);
});

it('leaves an attachment its manifest entry, copying nothing in its place, where the filesystem refuses the link, and --with-attachments then downloads it', async () => {
  const hosted = await hostKit([{}], { node: REFUSED_LINKS });
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  notes.upload('photo.jpg', bytes('photo bytes'));
  await rooms.download([notes], '--with-attachments');
  const copy = copyOf(hosted, 'notebook', 'Plan');

  await opened(hosted, notes, 'Plan');

  expect(await held(copy)).toEqual(['a.md']);
  expect((await entriesOf(hosted, copy))['photo.jpg']).toMatchObject({ skipped: true });
  const fetched = fetchedBytes(hosted);
  expect(await house(hosted, copy, 'download', '--with-attachments')).toMatchObject({ status: 0, stdout: `${notes.root}: 1 file updated from House\n` });
  expect(await readFile(join(copy, 'photo.jpg'), 'utf8')).toBe('photo bytes');
  expect(await inode(join(copy, 'photo.jpg'))).not.toEqual(await inode(join(notes.repository, 'photo.jpg')));
  expect(fetchedBytes(hosted)).toBe(fetched + 1);
  expect((await entriesOf(hosted, copy))['photo.jpg']).not.toHaveProperty('skipped');
});

it("removes an idle copy holding only linked attachments and manifest entries as one with nothing left to upload once it makes a new copy, and leaves the Room's folder's file and every other copy's link whole", async () => {
  const clock = await clocked();
  const hosted = await hostKit([{}, {}, {}], clock.hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  notes.upload('photo.jpg', bytes('photo bytes'));
  await rooms.download([notes], '--with-attachments');
  notes.upload('far.jpg', bytes('far bytes'));
  const copy = (index: number) => copyOf(hosted, 'notebook', `Plan ${index}`);
  for (const index of [1, 2]) await opened(hosted, notes, `Plan ${index}`, `agent-session-${index}`, `agent-${index}`);
  expect((await stat(join(notes.repository, 'photo.jpg'))).nlink).toBe(3);
  expect(await killed(hosted, 1)).toEqual({});
  const results = hosted.results.length;

  await clock.shift(25 * HOUR);
  await opened(hosted, notes, 'Plan 3', 'agent-session-3', 'agent-3');
  await until(async () => !existsSync(copy(1)));

  expect(await readFile(join(notes.repository, 'photo.jpg'), 'utf8')).toBe('photo bytes');
  expect(await readFile(join(copy(2), 'photo.jpg'), 'utf8')).toBe('photo bytes');
  expect(await inode(join(copy(2), 'photo.jpg'))).toEqual(await inode(join(notes.repository, 'photo.jpg')));
  expect((await stat(join(notes.repository, 'photo.jpg'))).nlink).toBe(3);
  expect(hosted.results.slice(results).filter((one) => JSON.stringify(one.body).includes('"kept"'))).toEqual([]);
});

it("removes a copy whose linked attachment another folder wrote in place and uploaded, on its Session's deletion and when idle at the making of a new copy, after its download and notifying nobody, and keeps one holding a change of its own", async () => {
  const clock = await clocked();
  const hosted = await hostKit([{}, {}, {}, {}], clock.hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  notes.upload('photo.jpg', bytes('photo bytes'));
  await rooms.download([notes], '--with-attachments');
  const copy = (index: number) => copyOf(hosted, 'notebook', `Plan ${index}`);
  for (const index of [1, 2, 3]) await opened(hosted, notes, `Plan ${index}`, `agent-session-${index}`, `agent-${index}`);
  rooms.denied.add('agent-session-3');
  await replaced(join(copy(3), 'photo.jpg'), bytes('own bytes'));
  await writeFile(join(notes.repository, 'photo.jpg'), 'written in place');
  expect(await readFile(join(copy(1), 'photo.jpg'), 'utf8')).toBe('written in place');
  expect(await upload(hosted, notes)).toMatchObject({ status: 0, stdout: `House accepted 1 file of ${notes.root}.\n` });
  const results = hosted.results.length;

  expect(await killed(hosted, 1, true)).toEqual({});
  await absent(copy(1));
  expect(await killed(hosted, 3, true)).toEqual({ kept: [{ room_ref: notes.ref, path: copy(3) }] });
  expect(await readFile(join(copy(3), 'photo.jpg'), 'utf8')).toBe('own bytes');
  expect(await killed(hosted, 2)).toEqual({});
  await clock.shift(25 * HOUR);
  await opened(hosted, notes, 'Plan 4', 'agent-session-4', 'agent-4');
  await until(async () => !existsSync(copy(2)));

  expect(hosted.results.slice(results).filter((one) => JSON.stringify(one.body).includes('"kept"'))).toHaveLength(1);
  expect(await readFile(join(notes.repository, 'photo.jpg'), 'utf8')).toBe('written in place');
});

it("keeps House's bytes in every other folder when a copy replaces a linked attachment, by a file renamed over it or by a delete and a write, or a person replaces it in the Room's folder, and when a download in the Room's folder brings a new revision, moves or removes one", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  for (const name of ['renamed', 'rewritten', 'brought', 'moved', 'removed', 'replaced']) notes.upload(`${name}.jpg`, bytes(`${name} bytes`));
  await rooms.download([notes], '--with-attachments');
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  for (const name of ['renamed', 'rewritten', 'brought', 'moved', 'removed', 'replaced']) {
    expect(await inode(join(copy, `${name}.jpg`))).toEqual(await inode(join(notes.repository, `${name}.jpg`)));
  }
  const revisions = Object.fromEntries(['renamed', 'rewritten', 'brought'].map((name) => [name, notes.revision(`${name}.jpg`)]));
  await replaced(join(copy, 'renamed.jpg'), bytes('renamed here'));
  await rm(join(copy, 'rewritten.jpg'));
  await writeFile(join(copy, 'rewritten.jpg'), 'rewritten here');

  expect(await house(hosted, copy, 'upload')).toMatchObject({ status: 0, stdout: `House accepted 2 files of ${notes.root}.\n` });

  expect(notes.batches.at(-1)).toEqual([
    { op: 'upload', path: 'rooms/notebook/renamed.jpg', base: revisions.renamed, bytes: 12, sha256: digest('renamed here'), media_type: 'image/jpeg' },
    { op: 'upload', path: 'rooms/notebook/rewritten.jpg', base: revisions.rewritten, bytes: 14, sha256: digest('rewritten here'), media_type: 'image/jpeg' },
  ]);
  expect(await readFile(join(notes.repository, 'renamed.jpg'), 'utf8')).toBe('renamed bytes');
  expect(await readFile(join(notes.repository, 'rewritten.jpg'), 'utf8')).toBe('rewritten bytes');

  await replaced(join(notes.repository, 'replaced.jpg'), bytes('replaced here'));
  notes.upload('brought.jpg', bytes('brought, from House'));
  notes.move('moved.jpg', 'archive/moved.jpg');
  notes.remove('removed.jpg');
  expect((await rooms.download([notes], '--with-attachments')).status).toBe(0);

  expect(await readFile(join(notes.repository, 'brought.jpg'), 'utf8')).toBe('brought, from House');
  expect(await readFile(join(notes.repository, 'archive/moved.jpg'), 'utf8')).toBe('moved bytes');
  expect(existsSync(join(notes.repository, 'removed.jpg'))).toBe(false);
  expect(await readFile(join(notes.repository, 'replaced.jpg'), 'utf8')).toBe('replaced here');
  for (const name of ['brought', 'moved', 'removed', 'replaced']) expect(await readFile(join(copy, `${name}.jpg`), 'utf8')).toBe(`${name} bytes`);
  expect((await entriesOf(hosted, copy))['brought.jpg']).toEqual({ revision: revisions.brought, sha256: digest('brought bytes'), bytes: 13 });
});

it("brings a held attachment another writer changed down at its new revision, linked from a folder holding it and otherwise downloaded through info's link and checked, whatever its size, records that revision and names it in the answer, removes no file, keeps one changed here, does the same with a read-only one whatever its file holds, and leaves one the copy does not hold on House", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  for (const path of ['photo.jpg', 'cover.jpg', 'mine.jpg', 'capture/linked.jpg', 'capture/left.jpg']) notes.upload(path, bytes(`${path} bytes`));
  notes.upload('big.bin', Buffer.alloc(PAST_DEFAULT_SIZE, 1));
  await rooms.download([notes], '--with-attachments', '--max-size', '11');
  notes.upload('far.jpg', bytes('far bytes'));
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  await replaced(join(copy, 'photo.jpg'), bytes('photo, drawn here'));
  expect(await house(hosted, copy, 'upload')).toMatchObject({ status: 0, stdout: `House accepted 1 file of ${notes.root}.\n` });
  notes.upload('capture/linked.jpg', bytes('capture/linked.jpg, from House'));
  const wanted = { path: 'rooms/notebook/capture/linked.jpg', file: join(copy, 'capture/linked.jpg') };
  expect(await house(hosted, copy, 'download', JSON.stringify(wanted))).toMatchObject({ status: 0 });
  expect(await house(hosted, copy, 'download')).toMatchObject({ status: 0 });
  const mine = notes.revision('mine.jpg');
  for (const path of ['cover.jpg', 'mine.jpg', 'capture/left.jpg', 'far.jpg']) notes.upload(path, bytes(`${path}, from House`));
  notes.upload('big.bin', Buffer.alloc(PAST_DEFAULT_SIZE, 2));
  await replaced(join(notes.repository, 'mine.jpg'), bytes('mine, drawn here'));
  await replaced(join(notes.repository, 'capture/linked.jpg'), bytes('scribbled here'));
  await replaced(join(notes.repository, 'capture/left.jpg'), bytes('scribbled here too'));
  const fetched = storeReads(hosted).length;

  expect(await house(hosted, '/', 'download')).toEqual({
    status: 0,
    stdout: [
      `${notes.root}: 5 files updated from House`,
      `${notes.root}: attachments brought at their new revision: big.bin, capture/left.jpg, capture/linked.jpg, cover.jpg, photo.jpg`,
      `${notes.root}/mine.jpg: changed here, so House's change was not brought; the next save merges it`,
      '',
    ].join('\n'),
    stderr: '',
  });

  expect(await inode(join(notes.repository, 'photo.jpg'))).toEqual(await inode(join(copy, 'photo.jpg')));
  expect(await inode(join(notes.repository, 'capture/linked.jpg'))).toEqual(await inode(join(copy, 'capture/linked.jpg')));
  expect(await readFile(join(notes.repository, 'capture/linked.jpg'), 'utf8')).toBe('capture/linked.jpg, from House');
  expect(await readFile(join(notes.repository, 'cover.jpg'), 'utf8')).toBe('cover.jpg, from House');
  expect(await readFile(join(notes.repository, 'capture/left.jpg'), 'utf8')).toBe('capture/left.jpg, from House');
  expect(digest(await readFile(join(notes.repository, 'big.bin')))).toBe(digest(Buffer.alloc(PAST_DEFAULT_SIZE, 2)));
  expect(await readFile(join(notes.repository, 'mine.jpg'), 'utf8')).toBe('mine, drawn here');
  expect(existsSync(join(notes.repository, 'far.jpg'))).toBe(false);
  expect(storeReads(hosted).slice(fetched).sort()).toEqual(['big.bin', 'capture/left.jpg', 'cover.jpg'].map((path) => `binary/${notes.ref}/${notes.revision(path)}`).sort());
  const { files } = await manifestOf(notes);
  expect(files['cover.jpg']).toEqual({ revision: notes.revision('cover.jpg'), sha256: digest('cover.jpg, from House'), bytes: 21 });
  expect(files['capture/left.jpg']).toEqual({ revision: notes.revision('capture/left.jpg'), sha256: digest('capture/left.jpg, from House'), bytes: 28, read_only: true });
  expect(files['big.bin']).toEqual({ revision: notes.revision('big.bin'), sha256: digest(Buffer.alloc(PAST_DEFAULT_SIZE, 2)), bytes: PAST_DEFAULT_SIZE });
  expect(files['photo.jpg']).toEqual({ revision: notes.revision('photo.jpg'), sha256: digest('photo, drawn here'), bytes: 17 });
  expect(files['mine.jpg']).toEqual({ revision: mine, sha256: digest('mine.jpg bytes'), bytes: 14 });
  expect(files['far.jpg']).toEqual({ revision: notes.revision('far.jpg'), sha256: digest('far.jpg, from House'), bytes: 19, skipped: true });
});

it("with --with-attachments links what a folder holds unchanged and downloads the rest up to --max-size, leaving one over it an entry though a folder holds it, links a held attachment's new revision whatever its size, and a one-file download at a skipped attachment's own path, a read-only one's too, is held after the next download, which brings its new revision", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'one\n');
  notes.upload('small.jpg', bytes('small bytes'));
  notes.upload('big.bin', Buffer.alloc(MEGABYTE_AND_ONE, 1));
  await rooms.download([notes], '--with-attachments', '--max-size', '3');
  notes.upload('extra.jpg', bytes('extra bytes'));
  const copy = copyOf(hosted, 'notebook', 'Plan');
  await opened(hosted, notes, 'Plan');
  expect(await held(copy)).toEqual(['a.md', 'big.bin', 'small.jpg']);
  notes.upload('small.jpg', bytes('small, from House'));
  notes.upload('big.bin', Buffer.alloc(MEGABYTE_AND_ONE, 2));
  notes.upload('huge.bin', Buffer.alloc(MEGABYTE_AND_ONE, 3));
  await rooms.download([notes], '--with-attachments', '--max-size', '3');
  notes.upload('far.jpg', bytes('far bytes'));
  const fetched = fetchedBytes(hosted);

  expect(await house(hosted, copy, 'download', '--with-attachments', '--max-size', '1')).toEqual({
    status: 0,
    stdout: `${notes.root}: 4 files updated from House\n${notes.root}: attachments brought at their new revision: big.bin, small.jpg\n`,
    stderr: '',
  });

  expect(await held(copy)).toEqual(['a.md', 'big.bin', 'extra.jpg', 'far.jpg', 'small.jpg']);
  expect(await inode(join(copy, 'small.jpg'))).toEqual(await inode(join(notes.repository, 'small.jpg')));
  expect(await inode(join(copy, 'extra.jpg'))).toEqual(await inode(join(notes.repository, 'extra.jpg')));
  expect(await inode(join(copy, 'big.bin'))).toEqual(await inode(join(notes.repository, 'big.bin')));
  expect(await readFile(join(copy, 'far.jpg'), 'utf8')).toBe('far bytes');
  expect(fetchedBytes(hosted)).toBe(fetched + 1);
  expect((await entriesOf(hosted, copy))['big.bin']).toEqual({ revision: notes.revision('big.bin'), sha256: digest(Buffer.alloc(MEGABYTE_AND_ONE, 2)), bytes: MEGABYTE_AND_ONE });
  expect((await entriesOf(hosted, copy))['huge.bin']).toEqual({ revision: notes.revision('huge.bin'), sha256: digest(Buffer.alloc(MEGABYTE_AND_ONE, 3)), bytes: MEGABYTE_AND_ONE, skipped: true });

  const wanted = { path: 'rooms/notebook/huge.bin', file: join(copy, 'huge.bin') };
  expect(await house(hosted, copy, 'download', JSON.stringify(wanted))).toMatchObject({ status: 0 });
  expect(await house(hosted, copy, 'download')).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });
  expect((await entriesOf(hosted, copy))['huge.bin']).not.toHaveProperty('skipped');
  const sent = notes.batches.length;
  expect(await house(hosted, copy, 'upload')).toMatchObject({ status: 0, stdout: `Nothing to upload: ${notes.root} matches House.\n` });
  expect(notes.batches).toHaveLength(sent);

  notes.upload('capture/shot.jpg', bytes('shot bytes'));
  expect(await house(hosted, copy, 'download')).toMatchObject({ status: 0 });
  expect((await entriesOf(hosted, copy))['capture/shot.jpg']).toMatchObject({ read_only: true, skipped: true });
  const shot = { path: 'rooms/notebook/capture/shot.jpg', file: join(copy, 'capture/shot.jpg') };
  expect(await house(hosted, copy, 'download', JSON.stringify(shot))).toMatchObject({ status: 0 });
  expect(await house(hosted, copy, 'download')).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });
  expect((await entriesOf(hosted, copy))['capture/shot.jpg']).not.toHaveProperty('skipped');
  notes.upload('capture/shot.jpg', bytes('shot, from House'));

  expect(await house(hosted, copy, 'download')).toEqual({
    status: 0,
    stdout: `${notes.root}: 1 file updated from House\n${notes.root}: attachment brought at its new revision: capture/shot.jpg\n`,
    stderr: '',
  });

  expect(await readFile(join(copy, 'capture/shot.jpg'), 'utf8')).toBe('shot, from House');
  expect((await entriesOf(hosted, copy))['capture/shot.jpg']).toEqual({ revision: notes.revision('capture/shot.jpg'), sha256: digest('shot, from House'), bytes: 16, read_only: true });
});
