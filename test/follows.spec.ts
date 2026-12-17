import { SESSION_META_KEY } from '@agentshouse/kit-wire';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { settle, until, type Received } from './double.ts';
import { hostKit, lastCall, type Hosted, type Hosting, type AgentOverrides } from './environment.ts';
import { alive, stop, temporaryDirectory } from './kit.ts';
import { callUpdate, released, serveRelease } from './release.ts';
import { house, intoCopy, serveRooms, upload, type Room, type Rooms } from './rooms.ts';

const PLACED = '0.2.1-c000000000002';
const PROTECTED = 'protected_path: rooms/notebook/capture/x.md is not writable';
const LIMITED = "limit_reached: you reached today's Write limit; try again at 2026-11-17T00:00:00.000Z";
const LOST_WATCH = ['--import', fileURLToPath(new URL('./lost-watch.ts', import.meta.url))];
const QUIET_MS = 3_000;
// Four seconds outlast the three a save waits after the last change, so a save nothing started has not come by then.
const NO_SAVE_MS = 4_000;
// A save of what the first fifteen seconds wrote comes within three more, so twenty seconds see it on a loaded runner.
const SAVED_MS = 20_000;

interface Staged {
  hosted: Hosted;
  rooms: Rooms;
  notes: Room;
  arrivals: number[];
}

async function staged(routes: AgentOverrides[] = [{}], hosting: Hosting = {}): Promise<Staged> {
  const hosted = await hostKit(routes, hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'Plant beans\n');
  notes.put('a.md', 'one\ntwo\nthree\n');
  rooms.answered = [notes];
  await rooms.download([notes]);
  const arrivals: number[] = [];
  rooms.beforeEdit = () => arrivals.push(Date.now());
  return { hosted, rooms, notes, arrivals };
}

function copyOf(hosted: Hosted, name: string): string {
  return join(hosted.workspace, 'copies', name, 'notebook');
}

async function opened(hosted: Hosted, index: number, room: Room, name: string, run = false): Promise<void> {
  const ran = run ? { run: { name, repository: null } } : {};
  hosted.call({ kind: 'open', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, room_ref: room.ref, name, ...ran });
  const answer = (await hosted.result(lastCall())) as { harness_session_id?: string; refused?: string };
  if (answer.harness_session_id === undefined) throw new Error(`the open was refused: ${answer.refused}`);
}

function told(hosted: Hosted, index: number, text: string): void {
  hosted.call({ kind: 'message', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, text, first: false });
}

function ended(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

function changesOf(received: Received): unknown {
  return (received.body as { params: { arguments: { changes: unknown } } }).params.arguments.changes;
}

function operationOf(received: Received): string {
  return (received.body as { params: { _meta: Record<string, string> } }).params._meta['agents.house/agent-operation']!;
}

function labelOf(received: Received): string | undefined {
  return (received.body as { params: { _meta: Record<string, string> } }).params._meta[SESSION_META_KEY];
}

function savedBy(rooms: Rooms, agentSession: string): Received[] {
  return rooms.edits().filter((received) => labelOf(received) === agentSession);
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

async function shows(path: string, text: string): Promise<void> {
  await until(async () => ((await readFile(path, 'utf8').catch(() => null)) === text ? true : undefined));
}

async function quiet(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function recordOf(hosted: Hosted, room: Room): Promise<{ refused?: Record<string, string>; pending?: unknown }> {
  return JSON.parse(await readFile(join(hosted.home, 'local-copies/conversations', `agent-session-1.${room.ref}.json`), 'utf8')) as { refused?: Record<string, string>; pending?: unknown };
}

it("saves a write in a Session's copy and in a Run's copy as one batch 3 seconds after the last change, while each turn runs and under each Session's label", { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes, arrivals } = await staged([{}, {}]);
  await opened(hosted, 1, notes, 'Plan');
  await opened(hosted, 2, notes, 'imp-1', true);
  await settle();

  const copy = copyOf(hosted, 'Plan');
  await writeFile(join(copy, 'first.md'), 'first\n');
  await quiet(1_500);
  await writeFile(join(copy, 'second.md'), 'second\n');
  const written = Date.now();
  const [both] = await until(() => (savedBy(rooms, 'agent-session-1').length === 1 ? savedBy(rooms, 'agent-session-1') : undefined), SAVED_MS);

  expect(arrivals.at(-1)! - written).toBeGreaterThanOrEqual(QUIET_MS);
  expect(changesOf(both!)).toEqual([
    { op: 'write', path: 'rooms/notebook/first.md', content: 'first\n' },
    { op: 'write', path: 'rooms/notebook/second.md', content: 'second\n' },
  ]);

  told(hosted, 1, '@sh echo one > one.md && sleep 1 && echo two > two.md\n@gate plan-done');
  told(hosted, 2, '@sh echo imp > imp.md\n@gate imp-done');
  const [, plan] = await until(() => (savedBy(rooms, 'agent-session-1').length === 2 ? savedBy(rooms, 'agent-session-1') : undefined), SAVED_MS);
  const [imp] = await until(() => (savedBy(rooms, 'agent-session-2').length === 1 ? savedBy(rooms, 'agent-session-2') : undefined), SAVED_MS);

  expect(ended(hosted)).toHaveLength(0);
  expect(changesOf(plan!)).toEqual([
    { op: 'write', path: 'rooms/notebook/one.md', content: 'one\n' },
    { op: 'write', path: 'rooms/notebook/two.md', content: 'two\n' },
  ]);
  expect(changesOf(imp!)).toEqual([{ op: 'write', path: 'rooms/notebook/imp.md', content: 'imp\n' }]);
  expect(notes.files.get('imp.md')!.content).toBe('imp\n');
});

it("starts no save at a turn's end, for a file Kit itself wrote, in a skills folder or in a folder below the top holding a .git", { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  await opened(hosted, 1, notes, 'Plan');
  const copy = copyOf(hosted, 'Plan');
  await settle();

  told(hosted, 1, '@say nothing written');
  await until(() => ended(hosted)[0]);
  notes.put('plan.md', 'Plant corn\n');
  noticed(hosted, notes);
  await shows(join(notes.repository, 'plan.md'), 'Plant corn\n');
  await shows(join(copy, 'plan.md'), 'Plant corn\n');
  await mkdir(join(copy, '.claude', 'skills', 'mine'), { recursive: true });
  await writeFile(join(copy, '.claude', 'skills', 'mine', 'SKILL.md'), 'mine\n');
  await mkdir(join(copy, 'code', '.git'), { recursive: true });
  await writeFile(join(copy, 'code', 'notes.md'), 'code\n');
  await quiet(NO_SAVE_MS);

  expect(rooms.edits()).toEqual([]);
});

it('sends a refused file again only with the next change, and the whole set a refusal naming no file kept at the time House named and at the next change', { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  await intoCopy(hosted, notes);
  await mkdir(join(notes.repository, 'capture'));
  await writeFile(join(notes.repository, 'capture', 'x.md'), 'held\n');
  await writeFile(join(notes.repository, 'plan.md'), 'Plant beans\nand peas\n');
  await until(() => (rooms.edits().length === 2 ? true : undefined), SAVED_MS);
  const held = { op: 'write', path: 'rooms/notebook/capture/x.md', content: 'held\n' };
  expect(rooms.edits().map(changesOf)).toEqual([[held, { op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant beans\nand peas\n', base: expect.any(String) }], [expect.objectContaining({ path: 'rooms/notebook/plan.md' })]]);
  const settled = await until(async () => {
    const record = await recordOf(hosted, notes);
    return record.pending === undefined && record.refused !== undefined ? record : undefined;
  });
  expect(settled).toMatchObject({ refused: { 'capture/x.md': PROTECTED } });

  await quiet(NO_SAVE_MS);
  expect(rooms.edits()).toHaveLength(2);

  await writeFile(join(notes.repository, 'a.md'), 'one\n');
  await until(() => (rooms.edits().length === 4 ? true : undefined), SAVED_MS);
  expect(rooms.edits().slice(2).map(changesOf)).toEqual([[expect.objectContaining({ path: 'rooms/notebook/a.md' }), held], [expect.objectContaining({ path: 'rooms/notebook/a.md' })]]);

  rooms.writeUnits = 0;
  rooms.retryAfter = 3;
  await rm(join(notes.repository, 'capture'), { recursive: true });
  await writeFile(join(notes.repository, 'b.md'), 'b\n');
  await until(async () => ((await recordOf(hosted, notes)).refused?.['b.md'] === LIMITED ? true : undefined), SAVED_MS);
  expect(rooms.edits()).toHaveLength(5);
  rooms.writeUnits = Infinity;

  await until(async () => ((await recordOf(hosted, notes)).refused === undefined ? true : undefined), SAVED_MS);
  expect(notes.files.get('b.md')!.content).toBe('b\n');
  expect(rooms.edits()).toHaveLength(6);
});

it("sends a batch that did not reach House again unchanged before newer changes at the next connection, and a Session's copy limited at the time House named", { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged([{}, {}]);
  await intoCopy(hosted, notes);
  await opened(hosted, 2, notes, 'Other');
  await settle();
  rooms.dropsEdits = 1;
  await writeFile(join(notes.repository, 'plan.md'), 'Plant beans\nfirst\n');
  await until(() => (savedBy(rooms, 'agent-session-1').length === 1 ? true : undefined), SAVED_MS);
  const [lost] = savedBy(rooms, 'agent-session-1');
  expect(await recordOf(hosted, notes)).toMatchObject({ pending: { operation_id: operationOf(lost!) } });

  await hosted.restart();
  const [, again] = await until(() => (savedBy(rooms, 'agent-session-1').length === 2 ? savedBy(rooms, 'agent-session-1') : undefined), SAVED_MS);
  expect(operationOf(again!)).toBe(operationOf(lost!));
  expect(changesOf(again!)).toEqual(changesOf(lost!));
  expect(notes.files.get('plan.md')!.content).toBe('Plant beans\nfirst\n');
  await until(async () => ((await recordOf(hosted, notes)).pending === undefined ? true : undefined));

  rooms.writeUnits = 0;
  rooms.retryAfter = 3;
  await writeFile(join(copyOf(hosted, 'Other'), 'a.md'), 'one\ntwo\n');
  await until(() => (savedBy(rooms, 'agent-session-2').length === 1 ? true : undefined), SAVED_MS);
  rooms.writeUnits = Infinity;
  await until(() => (notes.files.get('a.md')?.content === 'one\ntwo\n' ? true : undefined), SAVED_MS);
  expect(savedBy(rooms, 'agent-session-2')).toHaveLength(2);
});

it("lands a notice at once in a clean file of a copy while its turn runs, leaves a file changed there for the save to merge three ways and a folder holding a .git as it is", { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  notes.put('code/notes.md', 'House code\n');
  noticed(hosted, notes);
  await opened(hosted, 1, notes, 'Plan');
  const copy = copyOf(hosted, 'Plan');
  await settle();
  told(hosted, 1, "@sh sed -i 's/one/ONE/' a.md && mkdir -p code/.git && echo mine > code/notes.md\n@gate plan-done");
  await shows(join(copy, 'a.md'), 'ONE\ntwo\nthree\n');

  notes.put('a.md', 'one\ntwo\nTHREE\n');
  notes.put('plan.md', 'Plant corn\n');
  notes.put('code/notes.md', 'House code, changed\n');
  noticed(hosted, notes);
  await shows(join(copy, 'plan.md'), 'Plant corn\n');

  expect(ended(hosted)).toHaveLength(0);
  expect(await readFile(join(copy, 'a.md'), 'utf8')).toMatch(/^ONE\ntwo\n/);
  expect(await readFile(join(copy, 'code', 'notes.md'), 'utf8')).toBe('mine\n');
  await until(() => (notes.files.get('a.md')?.content === 'ONE\ntwo\nTHREE\n' ? true : undefined), SAVED_MS);
  await shows(join(copy, 'a.md'), 'ONE\ntwo\nTHREE\n');
  expect(notes.files.get('code/notes.md')!.content).toBe('House code, changed\n');
});

it('downloads every folder at each connection and then saves what differs, and walks a folder whose watch was lost', { timeout: 60_000 }, async () => {
  const signals = await temporaryDirectory();
  const deaf = join(signals, 'deaf');
  const lost = join(signals, 'lost');
  const { hosted, rooms, notes } = await staged([{}], { node: LOST_WATCH, environment: { KIT_DEAF_WATCH: deaf, KIT_LOST_WATCH: lost } });
  await intoCopy(hosted, notes);
  const requests = hosted.house.requests;
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  notes.put('plan.md', 'Plant corn\n');
  await writeFile(join(notes.repository, 'a.md'), 'one\ntwo\nthree\nfour\n');
  const from = requests.length;
  await hosted.restart();
  await until(() => notes.files.get('a.md')?.content === 'one\ntwo\nthree\nfour\n', SAVED_MS);
  const read = requests.slice(from).findIndex((request) => request.path === '/kit/door/changes/enumerate');
  expect(read).toBeGreaterThanOrEqual(0);
  expect(await readFile(join(notes.repository, 'plan.md'), 'utf8')).toBe('Plant corn\n');

  const saves = rooms.edits().length;
  await writeFile(deaf, '');
  await writeFile(join(notes.repository, 'plan.md'), 'Plant corn\nunseen\n');
  await quiet(NO_SAVE_MS);
  expect(rooms.edits()).toHaveLength(saves);
  await rm(deaf);
  await writeFile(lost, '');
  await until(() => notes.files.get('plan.md')?.content === 'Plant corn\nunseen\n', SAVED_MS);
  expect(rooms.edits()).toHaveLength(saves + 1);
});

it('watches and saves every followed folder after a connection whose downloads House refused', { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  await intoCopy(hosted, notes);
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  let refusing = true;
  hosted.house.route('POST', '/kit/local-copies/selection/read', () => {
    if (!refusing) return { body: { local_copy: { rooms: rooms.answered.map((room) => ({ room_ref: room.ref, room_handle: room.handle, level: 'keep' })) } } };
    refusing = false;
    return { status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: House is unavailable; call again shortly', retryable: true } } };
  });
  await writeFile(join(notes.repository, 'a.md'), 'one\ntwo\nthree, while the Kit was down\n');
  await hosted.restart();

  await until(() => notes.files.get('a.md')?.content === 'one\ntwo\nthree, while the Kit was down\n', SAVED_MS);
  await writeFile(join(notes.repository, 'b.md'), 'b\n');
  await until(() => notes.files.get('b.md'), SAVED_MS);
  expect(refusing).toBe(false);
});

it("holds an update's end and the Sandbox idle report while a save of the folder a process works in is due or runs, and not for a refused file alone", { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted, 1, notes, 'Plan');
  const copy = copyOf(hosted, 'Plan');
  await settle();
  const before = hosted.idles.length;

  told(hosted, 1, '@sh mkdir -p capture && echo held > capture/x.md');
  await until(async () => (await recordOf(hosted, notes)).refused, SAVED_MS);
  await until(() => (hosted.idles.length > before ? true : undefined));
  await settle();
  let release!: () => void;
  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });
  const update = hosted.tools.update!;
  hosted.tools.update = async (args, request) => {
    await holding;
    return update(args, request);
  };
  const idled = hosted.idles.length;
  await writeFile(join(copy, 'plan.md'), 'Plant beans\nagain\n');
  await settle();
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await until(() => (rooms.edits().length === 2 ? true : undefined), SAVED_MS);
  await settle();
  expect(hosted.idles).toHaveLength(idled);
  expect(alive(hosted.kit.pid)).toBe(true);

  release();

  expect(await hosted.kit.exited).toBe(1);
  expect(notes.files.get('plan.md')!.content).toBe('Plant beans\nagain\n');
});

it('leaves a document holding a marker line the Kit never wrote out of every save, saves a heading underlined with seven = and an attachment holding marker lines, and saves the document once its markers go', { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  await intoCopy(hosted, notes);
  const markers = '<<<<<<<\nmine\n=======\ntheirs\n>>>>>>>\n';
  await writeFile(join(notes.repository, 'a.md'), `one\n${markers}`);
  await writeFile(join(notes.repository, 'heading.md'), 'Plans\n=======\n\nBeans first.\n');
  await writeFile(join(notes.repository, 'markers.txt'), markers);
  await until(() => (notes.files.has('heading.md') && notes.binaries.has('markers.txt') ? true : undefined), SAVED_MS);

  expect(notes.files.get('heading.md')!.content).toBe('Plans\n=======\n\nBeans first.\n');
  expect(notes.binaries.get('markers.txt')!.bytes.toString()).toBe(markers);
  expect(notes.files.get('a.md')!.content).toBe('one\ntwo\nthree\n');
  expect(rooms.edits().flatMap((received) => (changesOf(received) as { path: string }[]).map((change) => change.path))).not.toContain('rooms/notebook/a.md');

  await writeFile(join(notes.repository, 'a.md'), 'one\ntwo, mine\nthree\n');
  await until(() => (notes.files.get('a.md')?.content === 'one\ntwo, mine\nthree\n' ? true : undefined), SAVED_MS);
});

it("merges the fields of a document House changed meanwhile one by one at the folder's save and sends it again on the current revision, holding no marker", { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  const task = '# Ship\n\n- **Status**: open\n- **Owner**: Ada\n\nFirst step.\n';
  notes.put('settings/schema.md', '---\nfolders:\n  tasks/: task\ntask:\n  properties:\n    name: { type: string }\n    status: { type: string, title: Status }\n    owner: { type: string, title: Owner }\n---\n');
  notes.put('tasks/ship.md', task);
  expect(await rooms.download([notes])).toMatchObject({ status: 0 });
  await intoCopy(hosted, notes);
  const current = notes.put('tasks/ship.md', task.replace('open', 'done'));
  const merged = task.replace('open', 'done').replace('Ada', 'Bea');

  await writeFile(join(notes.repository, 'tasks', 'ship.md'), task.replace('Ada', 'Bea'));
  await until(() => (notes.files.get('tasks/ship.md')?.content === merged ? true : undefined), SAVED_MS);

  expect(changesOf(rooms.edits().at(-1)!)).toEqual([{ op: 'write', path: 'rooms/notebook/tasks/ship.md', content: merged, base: current }]);
  await shows(join(notes.repository, 'tasks', 'ship.md'), merged);
});

it("refuses house upload on a marker line, answers house download that the next save merges a file changed here, and names the next save on an update answer, naming no command", { timeout: 60_000 }, async () => {
  const { hosted, rooms, notes } = await staged();
  await intoCopy(hosted, notes);
  notes.put('plan.md', 'Plant beans\nTHEIRS\n');
  await writeFile(join(notes.repository, 'plan.md'), 'Plant beans\nmine\n');
  await until(async () => ((await readFile(join(notes.repository, 'plan.md'), 'utf8')).includes('<<<<<<<') ? true : undefined), SAVED_MS);

  expect(await upload(hosted, notes)).toEqual({
    status: 1,
    stdout: '',
    stderr: 'house: rooms/notebook/plan.md still holds conflict markers; the next save sends it once its markers go\n',
  });

  const saves = rooms.edits().length;
  rooms.denied.add('agent-session-1');
  await writeFile(join(notes.repository, 'a.md'), 'one\ntwo\nthree, mine\n');
  await until(() => (rooms.edits().length > saves ? true : undefined), SAVED_MS);
  notes.put('a.md', 'one\ntwo\nTHREE\n');
  rooms.denied.clear();
  const downloaded = await house(hosted, notes.repository, 'download');
  const updated = await house(hosted, notes.repository, 'update', JSON.stringify({ changes: [{ op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nTHREE, too\n', base: notes.revision('a.md') }] }));

  expect(downloaded).toMatchObject({ status: 0, stdout: "rooms/notebook/a.md: changed here, so House's change was not brought; the next save merges it\n" });
  expect(updated.stdout).toContain('rooms/notebook/a.md: changed here, so House accepted the update and local integration is pending; the next save sends this file as it is');
  expect(`${downloaded.stdout}${updated.stdout}`).not.toMatch(/house (upload|download)/);
});
