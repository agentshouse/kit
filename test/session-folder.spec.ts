import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentInstructions } from '@agentshouse/skills';
import { expect, it, onTestFinished } from 'vitest';
import { settle, until } from './double.ts';
import { clocked, headOf, hostKit, lastCall, roleOf, shelled, type Hosted, type Hosting, type McpCall, type AgentOverrides } from './environment.ts';
import { cleared, temporaryDirectory } from './kit.ts';
import { serveRooms, type Room, type Rooms } from './rooms.ts';

const INSTRUCTIONS = 'Write dates as YYYY-MM-DD.\n';
const ENUMERATE = '/kit/door/changes/enumerate';
const CHUNKS = '/kit/door/room-chunks/list';
// Longer than the first two waits of the Kit's jittered curve together, so an ask made without a notice would show.
const UNASKED_MS = 3_500;
const OWN_RULES = 'Keep the work in its Room.\n';
const HOUR = 60 * 60 * 1000;
const FAST_FOLDER_WAIT = ['--import', fileURLToPath(new URL('./fast-folder-wait.ts', import.meta.url))];

async function staged(agents: AgentOverrides[], hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; notes: Room }> {
  const hosted = await hostKit(agents, hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'Plant beans\n');
  rooms.answered = [notes];
  expect((await rooms.download([notes])).status).toBe(0);
  return { hosted, rooms, notes };
}

async function unarrived(agents: AgentOverrides[], hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; notes: Room; garden: Room }> {
  const { hosted, rooms, notes } = await staged(agents, hosting);
  const garden = rooms.room('garden');
  garden.put('beds.md', 'Two beds\n');
  rooms.answered = [notes, garden];
  return { hosted, rooms, notes, garden };
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

function asked(hosted: Hosted, path: string): number {
  return hosted.house.requests.filter((request) => request.path === path).length;
}

function opens(hosted: Hosted, index: number, room: Room | null, run = false, name = `chat-${index}`): string {
  hosted.call({ kind: 'open', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, room_ref: room?.ref ?? null, name, ...(run ? { run: { name, repository: null } } : {}) });
  return lastCall();
}

async function opened(hosted: Hosted, index: number, room: Room | null, run = false, name = `chat-${index}`): Promise<string> {
  const answer = (await hosted.result(opens(hosted, index, room, run, name))) as { harness_session_id?: string; refused?: string };
  if (answer.harness_session_id === undefined) throw new Error(`the open was refused: ${answer.refused}`);
  return answer.harness_session_id;
}

function ended(hosted: Hosted): number {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end').length;
}

async function turn(hosted: Hosted, index: number, text: string, fields: Record<string, unknown> = {}): Promise<void> {
  const before = ended(hosted);
  hosted.call({ kind: 'message', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, text, first: false, ...fields });
  await until(() => (ended(hosted) > before ? true : undefined));
}

async function logged(hosted: Hosted, method: string): Promise<Record<string, unknown>[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === method && (entry.params as { cwd?: string } | undefined)?.cwd !== hosted.home);
}

async function cwds(hosted: Hosted, method: 'session/new' | 'session/resume'): Promise<unknown[]> {
  return (await logged(hosted, method)).map((entry) => (entry.params as { cwd: unknown }).cwd);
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

async function killed(hosted: Hosted, index: number): Promise<unknown> {
  hosted.call({ kind: 'kill', session_id: `agent-session-${index}`, agent_id: `agent-${index}` });
  return hosted.result(lastCall());
}

async function placeOf(hosted: Hosted, index: number): Promise<unknown> {
  return JSON.parse(await readFile(join(hosted.home, 'local-copies', 'places', `agent-session-${index}.json`), 'utf8')) as unknown;
}

it("starts two Sessions and a Run of one Room in the Room's folder, and resumes each there after Kit's restart", async () => {
  const { hosted, notes } = await staged([{}, {}, {}]);
  const sessions = [await opened(hosted, 1, notes), await opened(hosted, 2, notes), await opened(hosted, 3, notes, true)];
  for (const index of [1, 2, 3]) await turn(hosted, index, '@say first');

  expect(await cwds(hosted, 'session/new')).toEqual([notes.repository, notes.repository, notes.repository]);

  await hosted.restart();
  for (const [index, session] of sessions.entries()) await turn(hosted, index + 1, '@say again', { harness_session_id: session });

  expect(await cwds(hosted, 'session/resume')).toEqual([notes.repository, notes.repository, notes.repository]);
});

it("writes a Room's AGENTS.md opening with House's lines above the Room's instructions, House's lines alone where the Room has none, and CLAUDE.md importing it", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  const plain = rooms.room('plain');
  notes.instructions = INSTRUCTIONS;
  rooms.answered = [notes, plain];
  expect((await rooms.download([notes, plain])).status).toBe(0);
  const lines = agentInstructions().join('\n');

  expect(await readFile(join(notes.repository, 'AGENTS.md'), 'utf8')).toBe(`${lines}\n\n${INSTRUCTIONS}`);
  expect(await readFile(join(plain.repository, 'AGENTS.md'), 'utf8')).toBe(`${lines}\n`);
  for (const room of [notes, plain]) expect(await readFile(join(room.repository, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
});

it("sends House no change of a Room's folder made past its refusal while a Session works there, an hour of Kit's clock later", async () => {
  const clock = await clocked();
  const { hosted, rooms, notes } = await staged([{}], clock.hosting);
  await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  await chmod(notes.repository, 0o755);
  await chmod(join(notes.repository, 'plan.md'), 0o644);
  await writeFile(join(notes.repository, 'plan.md'), 'Plant peas past the mark\n');
  await writeFile(join(notes.repository, 'added.md'), 'added past the mark\n');

  await clock.shift(HOUR + 60_000);
  await turn(hosted, 1, '@say later');
  await settle();

  expect(rooms.edits()).toEqual([]);
  const sent = hosted.house.requests.map((request) => JSON.stringify(request.body ?? null)).join('\n');
  expect(sent).not.toContain('past the mark');
});

it("renames a Room's folder with its new handle while a Session works there, with Kit's record and the Session's place, and resumes the Session in the renamed folder", async () => {
  const { hosted, rooms, notes } = await staged([{}]);
  const session = await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  const renamed = join(hosted.workspace, 'rooms', 'renamed-notes');

  notes.rehandle('renamed-notes');
  expect((await rooms.download([notes])).status).toBe(0);

  expect((await readdir(join(hosted.workspace, 'rooms'))).sort()).toEqual(['renamed-notes']);
  expect(await readFile(join(renamed, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  const record = JSON.parse(await readFile(join(hosted.home, 'local-copies', 'rooms', `${notes.ref}.json`), 'utf8')) as { repository: string };
  expect(record.repository).toBe(renamed);
  expect(await placeOf(hosted, 1)).toEqual({ session: renamed, room: notes.ref });
  hosted.call({ kind: 'kill', session_id: 'agent-session-1', agent_id: 'agent-1' });
  await hosted.result(lastCall());
  await turn(hosted, 1, '@say again', { harness_session_id: session });

  expect(await cwds(hosted, 'session/resume')).toEqual([renamed]);
});

it("opens every Claude Code session, a Run's and its owner's alike, with the name its open carries, names each Grok Build session it opens with that name once it opens, resumes either naming none, names none for a session a first message opens in place of one Claude Code does not hold, and names no Codex session", async () => {
  const { hosted, notes } = await staged([{}, { harness: 'claude-agent-acp' }, { harness: 'claude-agent-acp' }, { harness: 'grok-build' }]);
  await opened(hosted, 1, notes, true, 'rev-1');
  const named = await opened(hosted, 2, notes, true, 'rev-2');
  const unprompted = await opened(hosted, 3, notes, false, 'studio-3');
  const scouted = await opened(hosted, 4, notes, false, 'scout-4');
  await turn(hosted, 2, '@say first');
  await turn(hosted, 4, '@say first');
  expect(await killed(hosted, 2)).toEqual({});
  expect(await killed(hosted, 4)).toEqual({});

  await turn(hosted, 2, '@say again', { harness_session_id: named });
  await turn(hosted, 4, '@say again', { harness_session_id: scouted });
  expect(await killed(hosted, 3)).toEqual({});
  await turn(hosted, 3, '@say started', { harness_session_id: unprompted, first: true });

  const options = (open: { _meta: Record<string, unknown> }) => (open._meta.claudeCode as { options: Record<string, unknown> } | undefined)?.options;
  expect((await opening(hosted, 'session/new', 0))._meta).toEqual({});
  expect(options(await opening(hosted, 'session/new', 1))).toMatchObject({ extraArgs: { name: 'rev-2' } });
  expect(options(await opening(hosted, 'session/new', 2))).toMatchObject({ extraArgs: { name: 'studio-3' } });
  expect((await opening(hosted, 'session/new', 3))._meta).toEqual({});
  expect(options(await opening(hosted, 'session/new', 4))).not.toHaveProperty('extraArgs');
  expect(options(await opening(hosted, 'session/resume', 0))).not.toHaveProperty('extraArgs');
  expect((await opening(hosted, 'session/resume', 1))._meta).toEqual({});
  expect((await logged(hosted, '_x.ai/session/rename')).map((entry) => entry.params)).toEqual([{ sessionId: scouted, title: 'scout-4' }]);
});

it("opens the first prompt of each Agent's Session in one Room's folder with what House sent for it, and for a harness that reads neither file with the folder's AGENTS.md whole before it, House's lines standing at its top alone, with no read of owner-rules.md", async () => {
  const grok = { harness: 'grok-build' };
  const hosted = await hostKit([{}, { harness: 'claude-agent-acp' }, grok, grok, grok, grok, grok]);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.instructions = `These instructions come after House’s; where two disagree, the later holds.\n\n${INSTRUCTIONS}`;
  const plain = rooms.room('plain');
  rooms.answered = [notes, plain];
  expect((await rooms.download([notes, plain])).status).toBe(0);
  hosted.tools.shell = () => shelled(OWN_RULES);
  const lines = agentInstructions().join('\n');
  const named = agentInstructions(hosted.workspace).join('\n');
  const folder = `${lines}\n\n${notes.instructions.trimEnd()}`;
  const asked: [Room, string | null][] = [
    [notes, headOf('Agent 1', hosted.workspace)],
    [notes, headOf('Agent 2', hosted.workspace)],
    [notes, headOf('Agent 3', hosted.workspace)],
    [notes, headOf('Agent 4')],
    [notes, named],
    [plain, headOf('Agent 6', hosted.workspace)],
    [notes, null],
  ];

  for (const [at, [room, head]] of asked.entries()) {
    await opened(hosted, at + 1, room);
    await turn(hosted, at + 1, '@say hello', { first: true, head });
  }

  const prompts = await Promise.all(asked.map((_, at) => prompt(hosted, at)));
  expect(named).not.toBe(lines);
  expect(prompts).toEqual(
    [headOf('Agent 1', hosted.workspace), headOf('Agent 2', hosted.workspace), `${folder}\n\n${roleOf('Agent 3')}`, `${folder}\n\n${roleOf('Agent 4')}`, folder, `${lines}\n\n${roleOf('Agent 6')}`]
      .map((opening) => `${opening}\n@say hello`)
      .concat('@say hello'),
  );
  expect(hosted.mcp.filter((received) => JSON.stringify((received.body as McpCall).params).includes('owner-rules.md'))).toEqual([]);
});

it("reads the folder's AGENTS.md for a harness that reads neither file where a rename of the Room moved it while the Session runs", async () => {
  const { hosted, rooms, notes } = await staged([{ harness: 'grok-build' }]);
  notes.instructions = INSTRUCTIONS;
  await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first', { first: true, head: null });

  notes.rehandle('renamed-notes');
  expect((await rooms.download([notes])).status).toBe(0);
  await turn(hosted, 1, '@say again', { head: headOf('Agent 1', hosted.workspace) });

  expect(await cwds(hosted, 'session/resume')).toEqual([]);
  expect(await prompt(hosted, 1)).toBe(`${agentInstructions().join('\n')}\n\n${INSTRUCTIONS.trimEnd()}\n\n${roleOf('Agent 1')}\n@say again`);
});

it("runs a Session in a Room held at the Open level in its folder holding the two files alone, one with no Room in sessions/<its name> holding the two files alone, and starts none in a Room no longer reached, saying why", async () => {
  const hosted = await hostKit([{}, {}, {}]);
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.put('beds.md', 'Two beds\n');
  garden.instructions = INSTRUCTIONS;
  const elsewhere = rooms.room('elsewhere');
  rooms.open = [garden];
  expect((await rooms.download([])).status).toBe(0);

  await opened(hosted, 1, garden);
  await opened(hosted, 2, null);
  hosted.call({ kind: 'open', session_id: 'agent-session-3', agent_id: 'agent-3', room_ref: elsewhere.ref, name: 'chat-3' });
  expect(await hosted.result(lastCall())).toMatchObject({ refused: "this Environment does not reach the chat's Room, so Kit has no folder to start it in" });
  await turn(hosted, 2, '@say hello', { first: true, head: headOf('Agent 2') });

  const own = join(hosted.workspace, 'sessions', 'chat-2');
  expect(await cwds(hosted, 'session/new')).toEqual([garden.repository, own]);
  expect((await readdir(garden.repository)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  expect((await readdir(own)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  await expect(readdir(join(hosted.workspace, 'sessions', 'chat-3'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await prompt(hosted, 0)).toBe(`${headOf('Agent 2')}\n@say hello`);
});

it("refuses a Session's opening when House answers the selection it reads for the Room with a 5xx, as a chat whose Room could not be copied, asking it once", async () => {
  const { hosted, rooms, notes } = await staged([{}]);
  const selections = () => hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
  const asked = selections();
  rooms.refusesSelections = [{ status: 500, body: { error: { code: 'internal', message: 'internal', retryable: false } } }];

  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', room_ref: notes.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s server could not copy this chat’s Room; try again' });
  expect(selections() - asked).toBe(1);
});

it("starts no harness of a chat or a Run while its Room's download waits behind another Room's, and starts both in the Room's folder once that download has made it", async () => {
  const { hosted, rooms, notes, garden } = await unarrived([{}, {}]);
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  onTestFinished(() => release());
  const before = asked(hosted, ENUMERATE);
  rooms.beforeEnumerate = () => held;
  notes.put('plan.md', 'Plant peas\n');
  noticed(hosted, notes);
  await until(() => asked(hosted, ENUMERATE) > before);

  noticed(hosted, garden);
  const calls = [opens(hosted, 1, garden), opens(hosted, 2, garden, true)];
  await settle();
  expect(await logged(hosted, 'session/new')).toEqual([]);
  expect(hosted.results).toEqual([]);
  release();

  for (const call of calls) expect(await hosted.result(call)).toEqual({ harness_session_id: expect.any(String) });
  expect(await cwds(hosted, 'session/new')).toEqual([garden.repository, garden.repository]);
  expect(await readFile(join(garden.repository, 'beds.md'), 'utf8')).toBe('Two beds\n');
});

it("starts two Sessions whose Room House has not built yet once House's notice brings the folder, each asking House for the Room once before that notice", async () => {
  const { hosted, rooms, garden } = await unarrived([{}, {}]);
  rooms.carriedDocuments = 0;
  rooms.notReady.set(garden.ref, Number.MAX_SAFE_INTEGER);

  const calls = [opens(hosted, 1, garden)];
  await until(() => asked(hosted, CHUNKS) === 1);
  calls.push(opens(hosted, 2, garden, true));
  await until(() => asked(hosted, CHUNKS) >= 2);
  await new Promise((resolve) => setTimeout(resolve, UNASKED_MS));
  expect(asked(hosted, CHUNKS)).toBe(2);
  expect(hosted.results).toEqual([]);
  rooms.notReady.delete(garden.ref);
  noticed(hosted, garden);

  for (const call of calls) expect(await hosted.result(call)).toEqual({ harness_session_id: expect.any(String) });
  expect(await cwds(hosted, 'session/new')).toEqual([garden.repository, garden.repository]);
  expect(asked(hosted, CHUNKS)).toBe(3);
});

it("asks House again for a Session's Room whose read it refused, with no notice, and starts the Session in the folder", async () => {
  const { hosted, rooms, garden } = await unarrived([{}]);
  rooms.reads = [false];

  await opened(hosted, 1, garden);

  expect(await cwds(hosted, 'session/new')).toEqual([garden.repository]);
  expect(rooms.reads).toEqual([]);
});

it("refuses a Session whose Room's folder does not come before the wait ends, naming the folder, and starts no harness", async () => {
  const { hosted, rooms, garden } = await unarrived([{}], { node: FAST_FOLDER_WAIT });
  rooms.carriedDocuments = 0;
  rooms.notReady.set(garden.ref, Number.MAX_SAFE_INTEGER);

  expect(await hosted.result(opens(hosted, 1, garden))).toEqual({
    refused: `the Room’s folder ${garden.repository} did not reach the Agent’s server within 5 minutes; try again`,
  });
  expect(await logged(hosted, 'session/new')).toEqual([]);
});

it("ends a Session's wait for its Room's folder at a kill, starting no harness when the folder comes", async () => {
  const { hosted, rooms, garden } = await unarrived([{}]);
  rooms.carriedDocuments = 0;
  rooms.notReady.set(garden.ref, 1);
  const call = opens(hosted, 1, garden);
  await until(() => asked(hosted, CHUNKS) === 1);

  expect(await killed(hosted, 1)).toEqual({});
  expect(await hosted.result(call)).toEqual({ refused: 'the chat was killed' });
  noticed(hosted, garden);
  await until(() => readFile(join(garden.repository, 'beds.md'), 'utf8').then(() => true, () => false));
  await settle();

  expect(await logged(hosted, 'session/new')).toEqual([]);
});

it("resumes a Session whose Room's folder was taken off the computer only once Kit has copied the Room back", async () => {
  const { hosted, notes } = await staged([{}]);
  const session = await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  expect(await killed(hosted, 1)).toEqual({});
  await cleared(notes.repository);

  await turn(hosted, 1, '@say again', { harness_session_id: session });

  expect(await cwds(hosted, 'session/resume')).toEqual([notes.repository]);
  expect(await readFile(join(notes.repository, 'plan.md'), 'utf8')).toBe('Plant beans\n');
});

it("resumes a Session whose Room was renamed and its folder taken off the computer in the folder Kit copies back under the new handle, its place moved with it", async () => {
  const { hosted, notes } = await staged([{}]);
  const session = await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  expect(await killed(hosted, 1)).toEqual({});
  await cleared(notes.repository);
  notes.rehandle('renamed-notes');
  const renamed = join(hosted.workspace, 'rooms', 'renamed-notes');

  await turn(hosted, 1, '@say again', { harness_session_id: session });

  expect(await cwds(hosted, 'session/resume')).toEqual([renamed]);
  expect(await placeOf(hosted, 1)).toEqual({ session: renamed, room: notes.ref });
});

it("starts and resumes Sessions in the folder of a Room lowered to the Open level, then renamed after its folder was taken off the computer", async () => {
  const { hosted, rooms, notes } = await staged([{}, {}]);
  const session = await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  expect(await killed(hosted, 1)).toEqual({});
  rooms.open = [notes];
  expect((await rooms.download([])).status).toBe(0);
  await cleared(notes.repository);
  notes.rehandle('renamed-notes');
  const renamed = join(hosted.workspace, 'rooms', 'renamed-notes');

  await opened(hosted, 2, notes);
  await turn(hosted, 1, '@say again', { harness_session_id: session });

  expect((await cwds(hosted, 'session/new')).at(-1)).toBe(renamed);
  expect(await cwds(hosted, 'session/resume')).toEqual([renamed]);
  expect((await readdir(renamed)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
});

it.each(['keep', 'open'] as const)("resumes a Session in its own Room's folder where, its folder taken off the computer, another Room took the name it had, a Room at the %s level, and leaves that Room its documents", async (level) => {
  const { hosted, rooms, notes, garden } = await unarrived([{}]);
  expect((await rooms.download([garden, notes])).status).toBe(0);
  const session = await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  expect(await killed(hosted, 1)).toEqual({});
  if (level === 'open') {
    rooms.open = [notes];
    expect((await rooms.download([garden])).status).toBe(0);
  }
  const taken = notes.handle;
  await cleared(notes.repository);
  notes.rehandle('renamed-notes');
  garden.rehandle(taken);
  noticed(hosted, garden);
  await until(() => readFile(join(garden.repository, 'beds.md'), 'utf8').then(() => true, () => false));

  await turn(hosted, 1, '@say again', { harness_session_id: session });

  expect(await cwds(hosted, 'session/resume')).toEqual([notes.repository]);
  expect(await placeOf(hosted, 1)).toEqual({ session: notes.repository, room: notes.ref });
  expect((await readdir(notes.repository)).includes('plan.md')).toBe(level === 'keep');
  expect((await rooms.download(level === 'keep' ? [garden, notes] : [garden])).status).toBe(0);
  expect(await readFile(join(garden.repository, 'beds.md'), 'utf8')).toBe('Two beds\n');
});

it("refuses at once to resume a Session whose Room's folder is gone and whose Room is no longer reached, saying why", async () => {
  const { hosted, rooms, notes } = await staged([{}]);
  const session = await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  expect(await killed(hosted, 1)).toEqual({});
  await cleared(notes.repository);
  rooms.answered = [];

  hosted.call({ kind: 'message', session_id: 'agent-session-1', agent_id: 'agent-1', text: '@say again', first: false, harness_session_id: session });

  expect(await hosted.result(lastCall())).toMatchObject({ refused: "this Environment does not reach the chat's Room, so Kit has no folder to start it in" });
  expect(await logged(hosted, 'session/resume')).toEqual([]);
});

it("resumes a Session in the Room's folder at the workspace's new root after a change of the workspace, its place moved with it", async () => {
  const { hosted, notes } = await staged([{}]);
  const session = await opened(hosted, 1, notes);
  await turn(hosted, 1, '@say first');
  const workspace = join(await temporaryDirectory(), 'workspace');
  onTestFinished(() => cleared(workspace));

  hosted.call({ input_id: 'settings-move', session_id: null, agent_id: null, harness_session_id: null, kind: 'settings', workspace });
  expect(await hosted.kit.exited).toBe(1);
  await hosted.restart();
  await turn(hosted, 1, '@say moved', { harness_session_id: session });

  const moved = join(workspace, 'rooms', 'notebook');
  expect(await cwds(hosted, 'session/resume')).toEqual([moved]);
  expect(await placeOf(hosted, 1)).toEqual({ session: moved, room: notes.ref });
  expect(await readFile(join(moved, 'plan.md'), 'utf8')).toBe('Plant beans\n');
});
