import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { settle, until, type Received } from './double.ts';
import { clocked, hostKit, lastCall, outcome, type Hosted, type Hosting } from './environment.ts';
import { alive, stop } from './kit.ts';
import { serveRooms } from './rooms.ts';

const IDLE_END_CLOCK = ['./moved-clock.ts', './fast-idle-ends.ts'].flatMap((module) => ['--import', fileURLToPath(new URL(module, import.meta.url))]);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const WINDOW_SECONDS = 3_600;
// Five minutes before its end a process is inside its window, and the wait left is one the test-only Kit reads its moved clock during.
const INSIDE = 5 * MINUTE;
// A save goes three seconds after the last change, so twenty seconds see it on a loaded runner.
const SAVED_MS = 20_000;

interface Staged {
  hosted: Hosted;
  shift(by: number): Promise<void>;
}

interface Session {
  pid: number;
  method: string;
  sessionId?: string;
  params: { cwd: string; sessionId?: string };
}

async function staged(hosting: Hosting = {}): Promise<Staged> {
  const clock = await clocked();
  const hosted = await hostKit([{ kind: 'claude-agent-acp' }], {
    ...hosting,
    environment: { ...clock.hosting.environment, ...hosting.environment },
    node: IDLE_END_CLOCK,
  });
  return { hosted, shift: clock.shift };
}

// In a second the test-only Kit reads its moved clock ten times during an idle end's wait, so a process an idle end would end has ended by then.
async function wakes(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, SECOND));
}

function ended(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

async function said(hosted: Hosted, text: string): Promise<void> {
  const turns = ended(hosted).length;
  hosted.call({ kind: 'message', text, first: turns === 0 });
  await until(() => ended(hosted)[turns]);
}

async function sessions(hosted: Hosted): Promise<Session[]> {
  const log = (await hosted.adapterLog()) as unknown as Session[];
  return log.filter((entry) => ['session/new', 'session/resume'].includes(entry.method) && entry.params.cwd !== hosted.home);
}

async function processOf(hosted: Hosted): Promise<number> {
  return (await sessions(hosted)).at(-1)!.pid;
}

function runs(hosted: Hosted): unknown[] {
  return hosted.house.connections
    .at(-1)!
    .oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process')
    .map((oneWayCall) => oneWayCall.running);
}

async function open(hosted: Hosted, gate: string): Promise<void> {
  await writeFile(join(hosted.home, gate), '');
}

async function logged(hosted: Hosted, field: string): Promise<number> {
  return Number((await until(async () => (await hosted.adapterLog()).findLast((entry) => entry[field] !== undefined)))![field]);
}

it.each([
  ['a Sandbox', { HOUSE_KIT_SANDBOX: '1' }],
  ["a VPS or a person's computer", {}],
])(
  "on %s keeps a process idle inside the window House handed, ends it once the window has passed since its conversation's last turn ended, tells House, and resumes its provider session at the next message",
  async (_environment, environment) => {
    const { hosted, shift } = await staged({ environment: environment as Record<string, string> });
    hosted.idleEnd(WINDOW_SECONDS);
    await said(hosted, '@say done');
    const pid = await processOf(hosted);
    const { sessionId } = (await sessions(hosted))[0]!;

    await shift(HOUR - INSIDE);
    await wakes();
    expect(alive(pid)).toBe(true);
    expect(runs(hosted)).toEqual([true]);

    expect(hosted.processEnds).toEqual([]);

    await shift(HOUR + MINUTE);
    await until(() => !alive(pid));
    await until(() => runs(hosted).at(-1) === false);
    const conversation = (ended(hosted)[0]!.body as { conversation: string }).conversation;
    expect((await until(() => hosted.processEnds[0])).body).toEqual({ conversation });

    await said(hosted, '@say again');
    expect((await sessions(hosted)).slice(1)).toEqual([expect.objectContaining({ method: 'session/resume', params: expect.objectContaining({ sessionId }) })]);
    expect(outcome(ended(hosted).at(-1)!.body)).toEqual({ text: 'again' });
    expect(hosted.processEnds).toHaveLength(1);
  },
);

it('starts no process for the next message before House has answered the report of the end', async () => {
  const { hosted, shift } = await staged();
  hosted.idleEnd(WINDOW_SECONDS);
  await said(hosted, '@say done');
  const pid = await processOf(hosted);
  const release = Promise.withResolvers<void>();
  hosted.processEnded = async () => {
    await release.promise;
    return { body: {} };
  };

  await shift(HOUR + MINUTE);
  await until(() => hosted.processEnds[0]);
  expect(alive(pid)).toBe(false);
  hosted.call({ kind: 'message', text: '@say again', first: false });
  await wakes();
  expect(await sessions(hosted)).toHaveLength(1);

  release.resolve();

  await until(() => ended(hosted)[1]);
  expect(outcome(ended(hosted)[1]!.body)).toEqual({ text: 'again' });
  expect(await sessions(hosted)).toHaveLength(2);
});

it('ends a process whose turn ended while its CLI still held a steer it then refused', async () => {
  const { hosted, shift } = await staged();
  hosted.idleEnd(WINDOW_SECONDS);
  hosted.call({ kind: 'message', text: '@gate go\n@say done', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  const pid = await processOf(hosted);
  await open(hosted, 'refuse-steering');
  await open(hosted, 'hold-steering');
  hosted.call({ kind: 'message', text: '@say steered', first: false, at_once: true });
  const steer = lastCall();
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === '_session/steering'));
  await open(hosted, 'go');
  await until(() => ended(hosted)[0]);

  await rm(join(hosted.home, 'hold-steering'));
  expect(await hosted.result(steer)).toHaveProperty('refused');
  await shift(HOUR + MINUTE);

  await until(() => !alive(pid));
});

it.each<[string, string, (hosted: Hosted) => Promise<void>]>([
  ['running', '@gate go\n@say done', (hosted) => open(hosted, 'go')],
  [
    'asking',
    '@ask',
    async (hosted) => {
      const { interaction_id } = (await until(() => hosted.interactions[0])).body as { interaction_id: string };
      hosted.call({ kind: 'answer', interaction_id, response: { outcome: { outcome: 'cancelled' } } });
    },
  ],
])('keeps a process %s past the window and ends it once the window has passed since that turn ended', async (_turn, text, finish) => {
  const { hosted, shift } = await staged();
  hosted.idleEnd(WINDOW_SECONDS);
  hosted.call({ kind: 'message', text, first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  const pid = await processOf(hosted);

  await shift(2 * HOUR);
  await wakes();
  expect(alive(pid)).toBe(true);

  await finish(hosted);
  await until(() => ended(hosted)[0]);
  await wakes();
  expect(alive(pid)).toBe(true);
  expect(outcome(ended(hosted)[0]!.body)).not.toHaveProperty('failed');

  await shift(3 * HOUR + MINUTE);
  await until(() => !alive(pid));
});

it('keeps a process with background work past the window and ends it once that work ended, waiting for no further window', async () => {
  const { hosted, shift } = await staged();
  hosted.idleEnd(WINDOW_SECONDS);
  await said(hosted, '@job job-1\n@unprompted 0 @gate go;@jobdone job-1\n@say started');
  const pid = await processOf(hosted);

  await shift(2 * HOUR);
  await wakes();
  expect(alive(pid)).toBe(true);

  await open(hosted, 'go');
  await wakes();
  await shift(2 * HOUR + MINUTE);

  await until(() => !alive(pid));
  expect(ended(hosted)).toHaveLength(1);
});

it('keeps a process whose background work ended past the window for the turn its CLI then starts to answer that work', async () => {
  const { hosted, shift } = await staged();
  hosted.idleEnd(WINDOW_SECONDS);
  // The CLI reads idle for a second and a half between its job's end and its turn, fifteen reads of the moved clock during an idle end's wait.
  await said(hosted, '@job job-1\n@unprompted 0 @gate go;@jobdone job-1;@hold 1500;@started;@say answered;@ended\n@say started');
  const pid = await processOf(hosted);
  await shift(2 * HOUR);
  await wakes();

  await open(hosted, 'go');

  await until(() => ended(hosted)[1]);
  expect(outcome(ended(hosted)[1]!.body)).toEqual({ text: 'answered' });
  await wakes();
  expect(alive(pid)).toBe(true);
  expect(runs(hosted)).toEqual([true]);
});

it('ends no process while House has handed no window, and takes each window House hands in place of the one before', async () => {
  const { hosted, shift } = await staged();
  await said(hosted, '@say done');
  const pid = await processOf(hosted);

  await shift(24 * HOUR);
  await wakes();
  expect(alive(pid)).toBe(true);

  hosted.idleEnd(25 * WINDOW_SECONDS);
  await wakes();
  expect(alive(pid)).toBe(true);

  hosted.idleEnd(WINDOW_SECONDS);
  await until(() => !alive(pid));
});

it('ends a process no message reached once the window has passed since it started', async () => {
  const { hosted, shift } = await staged();
  hosted.idleEnd(WINDOW_SECONDS);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  const pid = await processOf(hosted);

  await shift(HOUR - INSIDE);
  await wakes();
  expect(alive(pid)).toBe(true);

  await shift(HOUR + MINUTE);
  await until(() => !alive(pid));
});

it('keeps a process for a message whose links the Kit still reads when the window passes, and the message reaches it', async () => {
  const { hosted, shift } = await staged();
  hosted.idleEnd(WINDOW_SECONDS);
  await said(hosted, '@say done');
  const pid = await processOf(hosted);
  const release = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  hosted.tools.info = async () => {
    asked.resolve();
    await release.promise;
    return { content: [{ type: 'text', text: 'media_type: text/markdown' }] };
  };

  hosted.call({ kind: 'message', text: '@say heard\n[plan](rooms/notebook/plan.md)', first: false });
  const message = lastCall();
  await asked.promise;
  await shift(HOUR + MINUTE);
  await wakes();
  expect(alive(pid)).toBe(true);
  release.resolve();

  expect(await hosted.result(message)).toEqual({});
  await until(() => ended(hosted)[1]);
  expect(outcome(ended(hosted)[1]!.body)).toEqual({ text: 'heard' });
  expect(alive(pid)).toBe(true);
  expect(await sessions(hosted)).toHaveLength(1);
});

it('ends with the process every process still descending from it and leaves a server its Agent left running', async () => {
  const { hosted, shift } = await staged({ prepare: (home) => writeFile(join(home, 'start-server'), '') });
  hosted.idleEnd(WINDOW_SECONDS);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  const mcp = await logged(hosted, 'server');
  await said(hosted, '@server\n@sh sleep 608 > /dev/null 2>&1 & echo $!');
  const [language, left] = [await logged(hosted, 'server'), await logged(hosted, 'stdout')];
  onTestFinished(() => stop(left));
  const pid = await processOf(hosted);
  expect(new Set([pid, mcp, language, left]).size).toBe(4);

  await shift(HOUR + MINUTE);

  await until(() => [pid, mcp, language].every((ended) => !alive(ended)));
  await wakes();
  expect(alive(left)).toBe(true);
});

it("waits while a save of the process's copy is due or runs, ends it once that save ended, and waits for no refused file waiting for its next change", { timeout: 60_000 }, async () => {
  const { hosted, shift } = await staged();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'Plant beans\n');
  rooms.answered = [notes];
  await rooms.download([notes]);
  hosted.idleEnd(WINDOW_SECONDS);
  hosted.call({ kind: 'open', room_ref: notes.ref, name: 'Plan' });
  await hosted.result(lastCall());
  await said(hosted, '@sh mkdir -p capture && echo held > capture/x.md');
  await until(() => hosted.unsaved.find((received) => received.path === '/kit/turns/not-saved/report'), SAVED_MS);
  const { pid, params } = (await sessions(hosted)).at(-1)!;
  const release = Promise.withResolvers<void>();
  const update = hosted.tools.update!;
  hosted.tools.update = async (args, request) => {
    await release.promise;
    return update(args, request);
  };
  const saves = rooms.edits().length;

  await writeFile(join(params.cwd, 'plan.md'), 'Plant beans\nagain\n');
  await settle();
  await shift(HOUR + MINUTE);
  await wakes();
  expect(alive(pid)).toBe(true);
  await until(() => rooms.edits().length > saves, SAVED_MS);
  await wakes();
  expect(alive(pid)).toBe(true);

  release.resolve();

  await until(() => !alive(pid));
  expect(notes.files.get('plan.md')!.content).toBe('Plant beans\nagain\n');
  expect(notes.files.has('capture/x.md')).toBe(false);
});

it("removes a Run's copy once the idle end ends its idle process, and the Run's next message resumes its session in the copy made again", { timeout: 60_000 }, async () => {
  const { hosted, shift } = await staged();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'Plant beans\n');
  rooms.answered = [notes];
  await rooms.download([notes]);
  hosted.idleEnd(WINDOW_SECONDS);
  hosted.call({ kind: 'open', room_ref: notes.ref, name: 'imp-1', run: { name: 'imp-1', copy: { kind: 'new' }, repository: null } });
  await hosted.result(lastCall());
  await said(hosted, '@sh echo mine >> plan.md');
  await until(() => notes.files.get('plan.md')!.content === 'Plant beans\nmine\n', SAVED_MS);
  const { pid, params, sessionId } = (await sessions(hosted)).at(-1)!;
  await wakes();
  expect(existsSync(params.cwd)).toBe(true);

  await shift(HOUR + MINUTE);

  await until(() => !alive(pid));
  await until(() => !existsSync(params.cwd));
  await said(hosted, '@say again');
  expect((await sessions(hosted)).at(-1)).toMatchObject({ method: 'session/resume', params: { cwd: params.cwd, sessionId } });
  expect(await readFile(join(params.cwd, 'plan.md'), 'utf8')).toBe('Plant beans\nmine\n');
});
