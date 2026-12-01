import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { settle, until, type Received } from './double.ts';
import { CONVERSATION_META_KEY } from '@agentshouse/kit-wire';
import { clocked, HELD_SAVES, hostKit, lastCall, type Hosted, type Hosting, type RouteOverrides } from './environment.ts';
import { stop } from './kit.ts';
import { fileReads, house, manifestAt, manifestOf, serveRooms, type Room, type Rooms } from './rooms.ts';

const INSTRUCTIONS = 'Write dates as YYYY-MM-DD.\n';
const HOUR = 60 * 60_000;
const MADE = ['AGENTS.md', 'CLAUDE.md', 'a.md', 'plan.md'];
// Four seconds outlast the three a save waits after the last change, so a save nothing started has not come by then.
const NO_SAVE_MS = 4_000;

type Copy = { kind: 'none' } | { kind: 'new' } | { kind: 'existing'; path: string };

function copyOf(hosted: Hosted, handle: string, name: string): string {
  return join(hosted.workspace, 'copies', name, handle);
}

async function held(folder: string): Promise<string[]> {
  return (await readdir(folder)).sort();
}

async function absent(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

async function staged(routes: RouteOverrides[], hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; notes: Room }> {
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

async function opened(hosted: Hosted, index: number, room: Room, name: string, copy?: Copy): Promise<{ provider_session_id?: string; refused?: string }> {
  const run = copy === undefined ? {} : { run: { name, copy, repository: null } };
  hosted.call({ kind: 'open', conversation_id: `conversation-${index}`, agent_id: `agent-${index}`, room_ref: room.ref, name, ...run });
  return (await hosted.result(lastCall())) as { provider_session_id?: string; refused?: string };
}

async function session(hosted: Hosted, index: number, room: Room, name: string, copy?: Copy): Promise<string> {
  const answer = await opened(hosted, index, room, name, copy);
  if (answer.provider_session_id === undefined) throw new Error(`the open was refused: ${answer.refused}`);
  return answer.provider_session_id;
}

function told(hosted: Hosted, index: number, text: string, fields: Record<string, unknown> = {}): void {
  hosted.call({ kind: 'message', conversation_id: `conversation-${index}`, agent_id: `agent-${index}`, text, first: false, ...fields });
}

async function killed(hosted: Hosted, index: number, deleted?: true): Promise<unknown> {
  hosted.call({ kind: 'kill', conversation_id: `conversation-${index}`, agent_id: `agent-${index}`, ...(deleted === undefined ? {} : { deleted }) });
  return hosted.result(lastCall());
}

async function logged(hosted: Hosted, method: string): Promise<Record<string, unknown>[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === method);
}

async function opening(hosted: Hosted, method: 'session/new' | 'session/resume', index: number): Promise<{ cwd: string; _meta: Record<string, unknown> }> {
  const sessions = await until(async () => {
    const written = await logged(hosted, method);
    return written.length > index ? written : undefined;
  });
  return sessions[index]!.params as { cwd: string; _meta: Record<string, unknown> };
}

async function prompt(hosted: Hosted, index: number): Promise<string> {
  const prompts = await until(async () => {
    const written = await logged(hosted, 'session/prompt');
    return written.length > index ? written : undefined;
  });
  return String(prompts[index]!.text);
}

function ended(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

async function turned(hosted: Hosted, count: number): Promise<void> {
  await until(() => ended(hosted).length >= count);
}

async function turn(hosted: Hosted, index: number, text: string, fields: Record<string, unknown> = {}): Promise<void> {
  const before = ended(hosted).length;
  told(hosted, index, text, fields);
  await turned(hosted, before + 1);
  await settle();
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

function downloads(hosted: Hosted): number {
  return hosted.house.requests.filter((request) => /^\/kit\/door\/(?:changes\/enumerate|room-chunks\/list)$/.test(request.path)).length;
}

async function shows(path: string, text: string): Promise<void> {
  await until(async () => ((await readFile(path, 'utf8').catch(() => null)) === text ? true : undefined));
}

async function emptyFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'kit-folder-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function updating(changes: Record<string, unknown>[]): string {
  return `'${JSON.stringify({ changes })}'`;
}

it("starts a Run with no copy in its Agent's launch directory, one with a new copy in a copy named by the Run made once from House, and one with an existing copy in that folder, another conversation's copy or a Room's folder, and leaves a Run in a folder with no manifest or a copy of another Room not started, naming why", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}, {}, {}]);
  const garden = rooms.room('garden');
  garden.put('beds.md', 'Two beds\n');
  rooms.answered = [notes, garden];
  await rooms.download([notes, garden]);
  const made = copyOf(hosted, 'notebook', 'imp-1');
  const bare = await emptyFolder();

  await session(hosted, 1, notes, 'rev-1', { kind: 'none' });
  await session(hosted, 2, notes, 'imp-1', { kind: 'new' });
  await session(hosted, 3, notes, 'rev-2', { kind: 'existing', path: made });
  await session(hosted, 4, notes, 'rev-3', { kind: 'existing', path: notes.repository });

  expect((await opening(hosted, 'session/new', 0)).cwd).toBe(hosted.workingDirectory);
  await absent(copyOf(hosted, 'notebook', 'rev-1'));
  expect((await opening(hosted, 'session/new', 1)).cwd).toBe(made);
  expect(await held(made)).toEqual(MADE);
  expect(await readFile(join(made, 'AGENTS.md'), 'utf8')).toBe(INSTRUCTIONS);
  expect((await opening(hosted, 'session/new', 2)).cwd).toBe(made);
  expect((await opening(hosted, 'session/new', 3)).cwd).toBe(notes.repository);
  expect(await readdir(join(hosted.workspace, 'copies'))).toEqual(['imp-1']);
  await absent(join(hosted.workspace, 'conversations'));
  expect(await opened(hosted, 5, notes, 'rev-4', { kind: 'existing', path: bare })).toEqual({ refused: `${bare} holds no Local copy of a Room` });
  expect(await opened(hosted, 6, notes, 'rev-5', { kind: 'existing', path: garden.repository })).toEqual({
    refused: `${garden.repository} is a Local copy of another Room`,
  });
  expect(await logged(hosted, 'session/new')).toHaveLength(4);
});

it("makes a Run's new copy follow its Room as every copy, downloading at a notice and saving what its turns write under the Run's label, while a copy made for a Run before this release stays unfollowed and house upload there sends its work", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}]);
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  const earlier = copyOf(hosted, 'notebook', 'imp-0');
  await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  await session(hosted, 3, notes, 'imp-0', { kind: 'new' });
  const place = join(hosted.home, 'local-copies', 'places', 'conversation-3.json');
  const recorded = JSON.parse(await readFile(place, 'utf8')) as { run: Record<string, unknown> };
  expect(recorded.run.follows).toBe(true);
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  const { follows: _follows, ...run } = recorded.run;
  await writeFile(place, JSON.stringify({ ...recorded, run }));
  await hosted.restart();

  notes.put('a.md', 'one\ntwo\nthree, from House\n');
  noticed(hosted, notes);
  await shows(join(imp, 'a.md'), 'one\ntwo\nthree, from House\n');
  await turn(hosted, 1, '@sh echo mine >> plan.md');
  await until(() => (notes.files.get('plan.md')!.content === 'Plant beans\nmine\n' ? true : undefined));
  await turn(hosted, 3, '@sh echo earlier > b.md');
  await new Promise((resolve) => setTimeout(resolve, NO_SAVE_MS));

  expect(rooms.edits().map((received) => (received.body as { params: { _meta: Record<string, string> } }).params._meta[CONVERSATION_META_KEY])).toEqual(['conversation-1']);
  expect(await readFile(join(earlier, 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  expect(await prompt(hosted, 1)).toBe('@sh echo earlier > b.md');
  expect(await house(hosted, earlier, 'upload')).toMatchObject({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n' });
  expect(notes.files.get('b.md')!.content).toBe('earlier\n');
});

it("keeps a Run's copy another Run given it as existing had a turn in within 24 hours, removes it once no turn ran in it for 24 hours when it makes a new copy and makes it again from a fresh download at that Run's next turn, never removes a Room's folder, and reckons a Run's copy holding work after its download", async () => {
  const clock = await clocked();
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}, {}, {}], clock.hosting);
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  const worked = copyOf(hosted, 'notebook', 'cha-1');
  const sessions = [
    await session(hosted, 1, notes, 'imp-1', { kind: 'new' }),
    await session(hosted, 2, notes, 'rev-1', { kind: 'existing', path: imp }),
    await session(hosted, 3, notes, 'rev-2', { kind: 'existing', path: notes.repository }),
    await session(hosted, 4, notes, 'cha-1', { kind: 'new' }),
  ];
  const resumed = (index: number) => ({ provider_session_id: sessions[index - 1] });
  for (const index of [1, 2, 3]) await turn(hosted, index, '@say first');
  rooms.denied.add('conversation-4');
  await turn(hosted, 4, '@sh echo mine >> plan.md');
  for (const index of [1, 2, 3, 4]) expect(await killed(hosted, index)).toEqual({});
  notes.put('a.md', 'one\ntwo\nthree, from House\n');

  await clock.shift(20 * HOUR);
  await turn(hosted, 2, '@say later', resumed(2));
  expect(await killed(hosted, 2)).toEqual({});
  await clock.shift(25 * HOUR);
  const fetched = downloads(hosted);
  await session(hosted, 5, notes, 'look-1');

  await shows(join(worked, 'a.md'), 'one\ntwo\nthree, from House\n');
  expect(await held(imp)).toEqual(MADE);
  expect(await readFile(join(worked, 'plan.md'), 'utf8')).toBe('Plant beans\nmine\n');
  expect(downloads(hosted)).toBeGreaterThan(fetched);

  await clock.shift(46 * HOUR);
  await session(hosted, 6, notes, 'look-2');
  await until(() => (existsSync(imp) ? undefined : true));

  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  expect(await readFile(join(worked, 'plan.md'), 'utf8')).toBe('Plant beans\nmine\n');

  await turn(hosted, 2, '@say back', resumed(2));

  expect((await opening(hosted, 'session/resume', 1)).cwd).toBe(imp);
  expect(await readFile(join(imp, 'a.md'), 'utf8')).toBe('one\ntwo\nthree, from House\n');
});

it("keeps a Run's new copy while its process runs, removes it once the Run is idle, its process has ended and its save has ended with nothing left to upload, and makes it again at the Run's next message, keeps one holding work until a look at a new copy finds it clean, and leaves the folder a Run with no copy or an existing one works in", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}, {}, {}, {}]);
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  const worked = copyOf(hosted, 'notebook', 'cha-1');
  const made = await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  await session(hosted, 2, notes, 'rev-1', { kind: 'none' });
  await session(hosted, 3, notes, 'rev-2', { kind: 'existing', path: notes.repository });
  await session(hosted, 4, notes, 'cha-1', { kind: 'new' });
  rooms.denied.add('conversation-4');

  await turn(hosted, 1, '@sh echo mine >> plan.md');
  await until(() => (notes.files.get('plan.md')!.content === 'Plant beans\nmine\n' ? true : undefined));
  await new Promise((resolve) => setTimeout(resolve, NO_SAVE_MS));
  expect(await held(imp)).toEqual(MADE);
  expect(await killed(hosted, 1)).toEqual({});
  await until(() => (existsSync(imp) ? undefined : true));
  await absent(join(hosted.workspace, 'copies', 'imp-1'));
  for (const index of [2, 3]) {
    await turn(hosted, index, '@say first');
    expect(await killed(hosted, index)).toEqual({});
  }
  await turn(hosted, 4, '@sh echo mine > b.md');
  expect(await killed(hosted, 4)).toEqual({});
  await new Promise((resolve) => setTimeout(resolve, NO_SAVE_MS));

  expect(existsSync(hosted.workingDirectory)).toBe(true);
  expect(await held(notes.repository)).toEqual(MADE);
  expect(await readFile(join(worked, 'b.md'), 'utf8')).toBe('mine\n');
  await turn(hosted, 1, '@sh echo again >> plan.md', { provider_session_id: made });
  expect((await opening(hosted, 'session/resume', 0)).cwd).toBe(imp);
  await until(() => (notes.files.get('plan.md')!.content === 'Plant beans\nmine\nagain\n' ? true : undefined));
  expect(await killed(hosted, 1)).toEqual({});
  await until(() => (existsSync(imp) ? undefined : true));

  rooms.denied.delete('conversation-4');
  expect(await house(hosted, worked, 'upload')).toMatchObject({ status: 0, stderr: '' });
  await new Promise((resolve) => setTimeout(resolve, NO_SAVE_MS));
  expect(existsSync(worked)).toBe(true);
  await session(hosted, 5, notes, 'look-1');

  await until(() => (existsSync(worked) ? undefined : true));
  expect(notes.files.get('b.md')!.content).toBe('mine\n');
});

it("removes a deleted conversation's copy only once no other living conversation works in it, keeping it while a Run given it as existing lives and naming it at that Run's deletion where it holds work", async () => {
  const { hosted, notes } = await staged([{}, {}, {}, {}]);
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  const cha = copyOf(hosted, 'notebook', 'cha-1');
  await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  await session(hosted, 2, notes, 'rev-1', { kind: 'existing', path: imp });
  await session(hosted, 3, notes, 'cha-1', { kind: 'new' });
  await session(hosted, 4, notes, 'rev-2', { kind: 'existing', path: cha });
  await turn(hosted, 3, '@sh echo mine >> plan.md');

  expect(await killed(hosted, 1, true)).toEqual({});
  expect(await killed(hosted, 3, true)).toEqual({});
  expect(await held(imp)).toEqual(MADE);
  expect(await readFile(join(cha, 'plan.md'), 'utf8')).toBe('Plant beans\nmine\n');

  expect(await killed(hosted, 2, true)).toEqual({});
  await absent(imp);
  expect(await killed(hosted, 4, true)).toEqual({ kept: [{ room_ref: notes.ref, path: cha }] });
  expect(await readFile(join(cha, 'plan.md'), 'utf8')).toBe('Plant beans\nmine\n');
  expect(await held(notes.repository)).toEqual(MADE);
});

it("writes each document a house update changed and each attachment write of a file the copy holds, as House accepted it, into the file of the copy the conversation works in, or else of the copy holding the working directory, advancing its manifest entry, and keeps the bytes of a file changed since its entry, saying its local integration is pending", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}], { node: HELD_SAVES });
  notes.upload('table.csv', Buffer.from('a,b\n'));
  await rooms.download([notes], '--with-attachments');
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  await session(hosted, 2, notes, 'rev-1', { kind: 'none' });
  await writeFile(join(imp, 'plan.md'), 'Plant beans here\n');
  const plan = (await manifestOf(notes)).files['plan.md']!;

  await turn(
    hosted,
    1,
    `@sh cd ${hosted.workingDirectory} && house update ${updating([
      { op: 'write', path: 'rooms/notebook/a.md', content: 'one\ntwo\nfour\n', base: notes.revision('a.md') },
      { op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant peas\n', base: notes.revision('plan.md') },
      { op: 'write', path: 'rooms/notebook/new.md', content: 'new\n' },
      { op: 'write', path: 'rooms/notebook/table.csv', content: 'a,b,c\n', base: notes.revision('table.csv') },
      { op: 'write', path: 'rooms/notebook/new.csv', content: 'x\n' },
    ])}`,
  );

  expect(await readFile(join(imp, 'a.md'), 'utf8')).toBe('one\ntwo\nfour\n');
  expect(await readFile(join(imp, 'new.md'), 'utf8')).toBe('new\n');
  expect(await readFile(join(imp, 'plan.md'), 'utf8')).toBe('Plant beans here\n');
  expect(await readFile(join(imp, 'table.csv'), 'utf8')).toBe('a,b,c\n');
  await absent(join(imp, 'new.csv'));
  const entries = (await manifestAt(hosted.home, imp)) as { files: Record<string, { revision: string }> };
  for (const path of ['a.md', 'new.md', 'table.csv']) expect(entries.files[path]!.revision).toBe(notes.revision(path));
  expect(entries.files['plan.md']!.revision).toBe(plan.revision);
  expect(entries.files).not.toHaveProperty('new.csv');
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  expect(await readFile(join(notes.repository, 'table.csv'), 'utf8')).toBe('a,b\n');

  await turn(hosted, 2, `@sh cd ${notes.repository} && house update ${updating([{ op: 'write', path: 'rooms/notebook/a.md', content: 'one\n', base: notes.revision('a.md') }])}`);

  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('one\n');
  expect((await manifestOf(notes)).files['a.md']!.revision).toBe(notes.revision('a.md'));
  expect(await readFile(join(imp, 'a.md'), 'utf8')).toBe('one\ntwo\nfour\n');

  await writeFile(join(notes.repository, 'plan.md'), 'Plant beans there\n');
  const pending = await house(hosted, notes.repository, 'update', JSON.stringify({ changes: [{ op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant corn\n', base: notes.revision('plan.md') }] }));
  const outside = await house(hosted, '/', 'update', JSON.stringify({ changes: [{ op: 'write', path: 'rooms/notebook/a.md', content: 'one, outside\n', base: notes.revision('a.md') }] }));

  expect(pending).toMatchObject({ status: 0, stderr: '' });
  expect(pending.stdout).toContain('rooms/notebook/plan.md: changed here, so House accepted the update and local integration is pending; the next save sends this file as it is\n');
  expect(await readFile(join(notes.repository, 'plan.md'), 'utf8')).toBe('Plant beans there\n');
  expect((await manifestOf(notes)).files['plan.md']).toEqual(plan);
  expect(outside).toMatchObject({ status: 0, stderr: '' });
  expect(notes.files.get('a.md')!.content).toBe('one, outside\n');
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('one\n');
});

it("says House accepted a house update whose write into a Run's copy failed and that its local integration is pending, keeping the entries of what it wrote, so a house download there brings House's text", async () => {
  const { hosted, rooms, notes } = await staged([{}]);
  notes.put('c.md', 'one\ntwo\n');
  await rooms.download([notes]);
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  const read = notes.revision('c.md');
  notes.put('c.md', 'zero\none\ntwo\n');
  notes.bound = 8;
  rooms.refusesReads = [
    { status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: House is unavailable; call again shortly', retryable: true } } },
  ];
  const entries = async () => ((await manifestAt(hosted.home, imp)) as { files: Record<string, { revision: string }> }).files;

  const updated = await house(
    hosted,
    imp,
    'update',
    JSON.stringify({
      changes: [
        { op: 'write', path: 'rooms/notebook/a.md', content: 'one, here\n', base: notes.revision('a.md') },
        { op: 'write', path: 'rooms/notebook/c.md', content: 'one\ntwo\nthree\n', base: read },
      ],
    }),
  );

  expect(updated).toMatchObject({ status: 0, stderr: '' });
  expect(updated.stdout).toContain(
    `${imp}: House accepted the update, but Kit could not write it here (house_unavailable: House is unavailable; call again shortly), so local integration is pending; the next notice brings House's text\n`,
  );
  expect(notes.files.get('c.md')!.content).toBe('zero\none\ntwo\nthree\n');
  expect(await readFile(join(imp, 'a.md'), 'utf8')).toBe('one, here\n');
  expect((await entries())['a.md']!.revision).toBe(notes.revision('a.md'));
  expect(await readFile(join(imp, 'c.md'), 'utf8')).toBe('one\ntwo\n');
  expect((await entries())['c.md']!.revision).toBe(read);

  expect(await house(hosted, imp, 'download')).toMatchObject({ status: 0, stderr: '' });
  expect(await readFile(join(imp, 'c.md'), 'utf8')).toBe('zero\none\ntwo\nthree\n');
  expect((await entries())['c.md']!.revision).toBe(notes.revision('c.md'));
});

it("opens every Claude Code session, a Run's and its owner's alike, with the name its open carries, names each Grok Build session it opens with that name once it opens, resumes either naming none, names none for a session a first message opens in place of one Claude Code does not hold, and names no Codex session", async () => {
  const { hosted, notes } = await staged([{}, { kind: 'claude-agent-acp' }, { kind: 'claude-agent-acp' }, { kind: 'grok-build' }]);
  await session(hosted, 1, notes, 'rev-1', { kind: 'none' });
  const named = await session(hosted, 2, notes, 'rev-2', { kind: 'none' });
  const unprompted = await session(hosted, 3, notes, 'studio-3');
  const scouted = await session(hosted, 4, notes, 'scout-4');
  await turn(hosted, 2, '@say first');
  await turn(hosted, 4, '@say first');
  expect(await killed(hosted, 2)).toEqual({});
  expect(await killed(hosted, 4)).toEqual({});

  await turn(hosted, 2, '@say again', { provider_session_id: named });
  await turn(hosted, 4, '@say again', { provider_session_id: scouted });
  expect(await killed(hosted, 3)).toEqual({});
  await turn(hosted, 3, '@say started', { provider_session_id: unprompted, first: true });

  const options = (opened: { _meta: Record<string, unknown> }) => (opened._meta.claudeCode as { options: Record<string, unknown> } | undefined)?.options;
  expect((await opening(hosted, 'session/new', 0))._meta).toEqual({});
  expect(options(await opening(hosted, 'session/new', 1))).toMatchObject({ extraArgs: { name: 'rev-2' } });
  expect(options(await opening(hosted, 'session/new', 2))).toMatchObject({ extraArgs: { name: 'studio-3' } });
  expect((await opening(hosted, 'session/new', 3))._meta).toEqual({});
  expect(options(await opening(hosted, 'session/new', 4))).not.toHaveProperty('extraArgs');
  expect(options(await opening(hosted, 'session/resume', 0))).not.toHaveProperty('extraArgs');
  expect((await opening(hosted, 'session/resume', 1))._meta).toEqual({});
  expect((await logged(hosted, '_x.ai/session/rename')).map((entry) => entry.params)).toEqual([{ sessionId: scouted, title: 'scout-4' }]);
});

it("moves and deletes with a house update each file unchanged since its entry, writes the text House merged, keeps a file changed since its entry saying its local integration is pending, and leaves the copy as it was where House refused the update", async () => {
  const { hosted, rooms, notes } = await staged([{}], { node: HELD_SAVES });
  notes.put('b.md', 'bee\n');
  notes.put('c.md', 'one\ntwo\n');
  await rooms.download([notes]);
  const read = (await manifestOf(notes)).files['c.md']!.revision;
  const bee = (await manifestOf(notes)).files['b.md']!;
  notes.put('c.md', 'zero\none\ntwo\n');
  await writeFile(join(notes.repository, 'b.md'), 'bee, mine\n');
  const changes = [
    { op: 'move', path: 'rooms/notebook/plan.md', to: 'rooms/notebook/done.md', base: notes.revision('plan.md') },
    { op: 'delete', path: 'rooms/notebook/a.md', base: notes.revision('a.md') },
    { op: 'delete', path: 'rooms/notebook/b.md', base: notes.revision('b.md') },
    { op: 'write', path: 'rooms/notebook/c.md', content: 'one\ntwo\nthree\n', base: read },
  ];
  const refused = await house(hosted, notes.repository, 'update', JSON.stringify({ changes: [{ ...changes[1], base: read }] }));

  expect(refused.status).toBe(1);
  expect(await held(notes.repository)).toEqual(['AGENTS.md', 'CLAUDE.md', 'a.md', 'b.md', 'c.md', 'plan.md']);

  const answered = await house(hosted, notes.repository, 'update', JSON.stringify({ changes }));

  expect(answered).toMatchObject({ status: 0, stderr: '' });
  expect(answered.stdout).toContain('rooms/notebook/b.md: changed here, so House accepted the update and local integration is pending; the next save sends this file as it is\n');
  expect(await held(notes.repository)).toEqual(['AGENTS.md', 'CLAUDE.md', 'b.md', 'c.md', 'done.md']);
  expect(await readFile(join(notes.repository, 'done.md'), 'utf8')).toBe('Plant beans\n');
  expect(await readFile(join(notes.repository, 'b.md'), 'utf8')).toBe('bee, mine\n');
  expect(await readFile(join(notes.repository, 'c.md'), 'utf8')).toBe('zero\none\ntwo\nthree\n');
  const { files } = await manifestOf(notes);
  expect(Object.keys(files).sort()).toEqual(['b.md', 'c.md', 'done.md']);
  expect(files['b.md']).toEqual(bee);
  for (const path of ['c.md', 'done.md']) expect(files[path]!.revision).toBe(notes.revision(path));
});

it("keeps a Room's folder a Run works in through the Room's handle change, so the Run's next session opens where it worked, moves it to the new handle once that Run is deleted, and writes a house update naming the new handle into a Run's copy", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}]);
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  const folder = notes.repository;
  await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  await mkdir(join(imp, 'tools', '.git'), { recursive: true });
  const worked = await session(hosted, 2, notes, 'rev-1', { kind: 'existing', path: folder });
  await turn(hosted, 2, '@say first');
  expect(await killed(hosted, 2)).toEqual({});

  notes.rehandle('notes-2');
  expect(await rooms.download([notes])).toMatchObject({ status: 0, stderr: '' });
  await turn(hosted, 1, `@sh house update ${updating([{ op: 'write', path: 'rooms/notes-2/a.md', content: 'one\n', base: notes.revision('a.md') }])}`);
  await turn(hosted, 2, '@say again', { provider_session_id: worked });

  expect(await readFile(join(imp, 'a.md'), 'utf8')).toBe('one\n');
  expect((await manifestAt(hosted.home, imp)).files['a.md'].revision).toBe(notes.revision('a.md'));
  expect((await opening(hosted, 'session/resume', 0)).cwd).toBe(folder);
  expect(await held(folder)).toEqual(MADE);

  expect(await killed(hosted, 2, true)).toEqual({});
  expect(await rooms.download([notes])).toMatchObject({ status: 0, stderr: '' });

  expect(notes.repository).not.toBe(folder);
  expect(await held(notes.repository)).toEqual(MADE);
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('one\n');
  await absent(folder);
});

it("counts a linked attachment another folder of the Room wrote in place and uploaded as House's in a Run's copy, which reckoning downloads into first, so that copy goes once the Run is idle and its process has ended", async () => {
  const { hosted, rooms, notes } = await staged([{}]);
  notes.upload('table.csv', Buffer.from('a,b\n'));
  await rooms.download([notes], '--with-attachments');
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  await writeFile(join(notes.repository, 'table.csv'), 'a,b,c\n');
  expect(await house(hosted, notes.repository, 'upload')).toMatchObject({ status: 0, stderr: '' });
  expect(await readFile(join(imp, 'table.csv'), 'utf8')).toBe('a,b,c\n');
  const fetched = downloads(hosted);

  await turn(hosted, 1, '@say first');
  expect(await killed(hosted, 1)).toEqual({});
  await until(() => (existsSync(imp) ? undefined : true));

  expect(downloads(hosted)).toBeGreaterThan(fetched);
  expect(await readFile(join(notes.repository, 'table.csv'), 'utf8')).toBe('a,b,c\n');
});

it("brings a held attachment House changed into a Run's copy at its new revision through the bridge under the Run's label, reading that revision by its Room-scoped reference, rooms/<handle>/<reference>, with no ref", async () => {
  const { hosted, rooms, notes } = await staged([{}]);
  notes.upload('photo.jpg', Buffer.from('photo, first\n'));
  await rooms.download([notes], '--with-attachments');
  const imp = copyOf(hosted, 'notebook', 'imp-1');
  await session(hosted, 1, notes, 'imp-1', { kind: 'new' });
  notes.upload('photo.jpg', Buffer.from('photo, from House\n'));
  const asked = hosted.mcp.length;

  await turn(hosted, 1, '@sh house download');

  expect(await readFile(join(imp, 'photo.jpg'), 'utf8')).toBe('photo, from House\n');
  expect(fileReads(hosted, asked)).toEqual([['conversation-1', { path: `rooms/notebook/${notes.revision('photo.jpg')}`, long: true }]]);
});
