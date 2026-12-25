import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { ATTACHMENTS, link } from './attachments.ts';
import { idOf, settle, until, without, type Received } from './double.ts';
import { answersEnds, headOf, hostKit, lastCall, lastMessage, outcome, signIn, textPart, UNSTORED, type Hosted, type Hosting } from './environment.ts';
import { CLAUDE, claude, CODEX, ended, gate, GROK, holdersOf, next, noneHeld } from './holders.ts';
import { accountOf, alive } from './kit.ts';

const KINDS = [CODEX, CLAUDE, GROK];
const PAIRS = KINDS.flatMap((from) => KINDS.filter((to) => to !== from).map((to) => [from, to] as const));
const SESSION = 'agent-session-1';
const RESULT = '/kit/kit-calls/results/return';
const STARTS = '/kit/turns/start';
const ENDS = '/kit/turns/end';

interface Opened {
  hosted: Hosted;
  pid: number;
}

type Entry = Record<string, unknown> & { kind: string; pid: number };

async function logged(hosted: Hosted, method: string): Promise<Entry[]> {
  const entries = (await hosted.adapterLog()) as Entry[];
  return entries.filter((entry) => entry.method === method && (entry.params as { cwd?: string }).cwd !== hosted.home);
}

async function opened(kind: string, hosting: Hosting = {}): Promise<Opened> {
  const hosted = await hostKit([{ harness: kind }], hosting);
  hosted.call({ kind: 'open' });
  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  return { hosted, pid: (await logged(hosted, 'session/new'))[0]!.pid };
}

async function says(hosted: Hosted, text: string): Promise<void> {
  const before = hosted.turns.filter(({ path }) => path === STARTS).length;
  hosted.call({ kind: 'message', text, first: false });
  await until(() => hosted.turns.filter(({ path }) => path === STARTS).length > before);
}

async function said(hosted: Hosted, text: string): Promise<void> {
  hosted.watch(true);
  await until(() =>
    hosted.house.connections
      .at(-1)!
      .oneWayCalls.some((call) => call.type === 'turn' && JSON.stringify(call.operation).includes(JSON.stringify(text).slice(1, -1))),
  );
}

function changes(hosted: Hosted): string {
  hosted.call({ kind: 'change_engine' });
  return lastCall();
}

function endOf(turn: Received): unknown {
  const { content, ...rest } = without(turn, 'session', 'turn') as { content: { parts: unknown[] } };
  return { parts: content.parts, ...rest };
}

function answered(hosted: Hosted, call: string): number {
  return hosted.house.requests.findIndex((request) => request.path === RESULT && idOf(request, 'call') === call);
}

function named(hosted: Hosted): unknown[] {
  return hosted.house.connections.flatMap(({ oneWayCalls }) => oneWayCalls.filter(({ session_id }) => session_id === SESSION));
}

async function silentSince(hosted: Hosted, change: string): Promise<void> {
  const told = named(hosted).length;
  const connections = hosted.house.connections.length;
  await settle();
  hosted.house.connections.at(-1)!.transport.terminate();
  await until(() => hosted.house.connections.length > connections);
  await settle();
  expect(named(hosted).slice(told)).toEqual([]);
  const reported = hosted.house.requests.slice(answered(hosted, change) + 1).filter(({ body }) => (body as { session?: unknown } | null)?.session === SESSION);
  expect(reported).toEqual([]);
}

async function goesOn(hosted: Hosted, to: string, opened: number, text = '@say whole'): Promise<void> {
  const before = ended(hosted).length;
  hosted.call({ kind: 'open', harness: to });
  const { harness_session_id: session } = (await hosted.result(lastCall())) as { harness_session_id: string };
  hosted.call({ kind: 'message', harness: to, text, first: true, head: headOf('Writer') });
  const taken = lastCall();

  const end = await until(() => ended(hosted)[before]);
  expect(endOf(end)).toEqual({ parts: [textPart('whole')] });
  expect(await hosted.result(taken)).toEqual({ harness_session_id: session });
  const sessions = await logged(hosted, 'session/new');
  expect(sessions).toHaveLength(opened + 1);
  expect(sessions.at(-1)).toMatchObject({ kind: to, sessionId: session, params: { cwd: hosted.workingDirectory } });
  expect(await logged(hosted, 'session/resume')).toEqual([]);
  const prompts = (await logged(hosted, 'session/prompt')).filter((prompt) => String(prompt.text).endsWith(text));
  expect(prompts.map(({ kind, pid }) => ({ kind, pid }))).toEqual([{ kind: to, pid: sessions.at(-1)!.pid }]);
  expect((await logged(hosted, '_session/steering')).filter((steer) => String(steer.text).endsWith(text))).toEqual([]);
}

async function endsAll(hosted: Hosted): Promise<void> {
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());
  await noneHeld(hosted.home);
}

it.each(PAIRS)('ends the running turn of a %s Session with what it said at a change of its Engine, and gives the next message to %s once, in the same folder', async (from, to) => {
  const { hosted, pid } = await opened(from);
  await says(hosted, '@say half\n@gate never');
  await said(hosted, 'half');

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  await until(() => !alive(pid));
  await noneHeld(hosted.home);
  expect(ended(hosted).map(endOf)).toEqual([{ parts: [textPart('half')], engine_changed: true }]);
  await silentSince(hosted, change);
  await goesOn(hosted, to, 1);
  await endsAll(hosted);
});

const TURNING = [
  [CODEX, CLAUDE],
  [CLAUDE, GROK],
  [GROK, CODEX],
] as const;

it.each(TURNING)('ends the turn of a %s Session that asks as a stopped one at a change of its Engine, asks nothing again, and goes on with %s', async (from, to) => {
  const { hosted, pid } = await opened(from);
  await says(hosted, '@say half\n@ask');
  await until(() => hosted.interactions[0]);

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  await until(() => !alive(pid));
  expect(ended(hosted).map(endOf)).toEqual([{ parts: [textPart('half')], engine_changed: true }]);
  await silentSince(hosted, change);
  await goesOn(hosted, to, 1);
  expect(hosted.interactions).toHaveLength(1);
  await endsAll(hosted);
});

it.each(TURNING)('ends the background command of a %s Session with its process at a change of its Engine, tells House nothing of either on its connection, reports no turn for it, and goes on with %s', async (from, to) => {
  const { hosted, pid } = await opened(from);
  await says(hosted, '@job job-1 sleep 607\n@background\n@say started');
  await until(() => ended(hosted)[0]);
  await until(() => hosted.connection.oneWayCalls.some(({ type, turn, background }) => type === 'activity' && turn === 'ended' && background === true));
  const command = (await hosted.adapterLog()).find((entry) => entry.background !== undefined)!.background as number;
  await settle();
  const told = named(hosted).length;

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  await settle();
  expect(named(hosted).slice(told)).toEqual([]);
  await until(() => !alive(pid));
  await until(() => !alive(command));
  expect(ended(hosted).map(endOf)).toEqual([{ parts: expect.arrayContaining([textPart('started')]) }]);
  await silentSince(hosted, change);
  await goesOn(hosted, to, 1);
  await endsAll(hosted);
});

it.each(TURNING)('answers a change of the Engine of a Session whose %s process had ended, resumes it no more, and goes on with %s', async (from, to) => {
  const { hosted, pid } = await opened(from);
  await says(hosted, '@say done');
  await until(() => ended(hosted)[0]);
  process.kill(pid, 'SIGKILL');
  await until(() => hosted.connection.oneWayCalls.some(({ type, running }) => type === 'process' && running === false));

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  await silentSince(hosted, change);
  await goesOn(hosted, to, 1);
  await endsAll(hosted);
});

it.each(KINDS)('answers a change of the Engine of a Session it never started, starts nothing for it, and opens %s at the next message', async (to) => {
  const hosted = await hostKit([{ harness: KINDS.find((kind) => kind !== to)! }]);

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  await silentSince(hosted, change);
  expect(await logged(hosted, 'session/new')).toEqual([]);
  await goesOn(hosted, to, 0);
  await endsAll(hosted);
});

it.each(KINDS)('gives each message it held behind the running turn of a %s Session back at a change of its Engine, saying no harness took it, and starts none', async (from) => {
  const { hosted } = await opened(from);
  await says(hosted, '@gate never');
  hosted.call({ kind: 'message', text: '/review\n@say held', first: false });
  const held = [lastCall()];
  const transcript = Promise.withResolvers<{ body: unknown }>();
  onTestFinished(() => transcript.resolve({ body: { outcome: 'none' } }));
  hosted.transcribed = () => transcript.promise;
  hosted.call({ kind: 'message', text: `/review\n@say ${link(`${ATTACHMENTS}/note.ogg?key=k_1`)}`, first: false });
  held.push(lastCall());
  await until(() => hosted.transcripts[0]);

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  for (const call of held) {
    expect(await hosted.result(call)).toEqual({ untaken: true });
    expect(answered(hosted, call)).toBeLessThan(answered(hosted, change));
  }
  await settle();
  expect((await logged(hosted, 'session/prompt')).map(({ text }) => text)).toEqual(['@gate never']);
  expect(await logged(hosted, '_session/steering')).toEqual([]);
  await noneHeld(hosted.home);
});

it('answers that a message its owner took out stays out, where a change of the Engine gives it back while House still writes its audio out', async () => {
  const { hosted } = await opened(CODEX);
  const transcript = Promise.withResolvers<{ body: unknown }>();
  onTestFinished(() => transcript.resolve({ body: { outcome: 'none' } }));
  hosted.transcribed = () => transcript.promise;
  hosted.call({ kind: 'message', text: `@say ${link(`${ATTACHMENTS}/note.ogg?key=k_1`)}`, first: false });
  const message = lastCall();
  await until(() => hosted.transcripts[0]);
  hosted.call({ kind: 'take_out', message_id: lastMessage() });
  const takeOut = lastCall();

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  expect(await hosted.result(message)).toEqual({ untaken: true });
  expect(await hosted.result(takeOut)).toEqual({});
  expect(answered(hosted, takeOut)).toBeLessThan(answered(hosted, change));
  expect(await logged(hosted, 'session/prompt')).toEqual([]);
});

it('gives back a message its harness had not answered whether it took into the running turn', async () => {
  const { hosted } = await opened(CLAUDE);
  await says(hosted, '@gate never');
  await gate(hosted, 'hold-steering');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const steered = lastCall();
  await until(async () => (await logged(hosted, '_session/steering'))[0]);

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  expect(await hosted.result(steered)).toEqual({ untaken: true });
  await noneHeld(hosted.home);
});

it.each(KINDS)('ends a %s process that still starts at a change of its Engine, and gives its first message back', async (from) => {
  const hosted = await hostKit([{ harness: from }]);
  await gate(hosted, 'hold-new');
  hosted.call({ kind: 'open' });
  const open = lastCall();
  hosted.call({ kind: 'message', text: '@say first', first: true });
  const first = lastCall();
  const { pid } = await until(async () => (await logged(hosted, 'session/new'))[0]);

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  await until(() => !alive(pid));
  expect(await hosted.result(open)).toEqual({ refused: expect.any(String) });
  expect(await hosted.result(first)).toEqual({ untaken: true });
  await rm(join(hosted.home, 'hold-new'));
  await silentSince(hosted, change);
  await goesOn(hosted, KINDS.find((kind) => kind !== from)!, 1);
  await endsAll(hosted);
});

it('leaves no process and no process holder of a Session whose Engine changes at any moment of its start', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }]);
  const changed: string[] = [];
  // Each Session's Engine changes fifteen milliseconds later into its start than the one before it, so the changes land before, during and after its process holder's start.
  for (let at = 0; at < 12; at++) {
    hosted.call({ kind: 'open', session_id: `agent-session-${at}` });
    await new Promise((resolve) => setTimeout(resolve, at * 15));
    hosted.call({ kind: 'change_engine', session_id: `agent-session-${at}` });
    changed.push(lastCall());
  }

  for (const change of changed) expect(await hosted.result(change)).toEqual({});
  await settle();
  await noneHeld(hosted.home);
  for (const { pid } of await logged(hosted, 'initialize')) await until(() => !alive(pid));
});

it.each([
  ['with no failure', '', {}],
  ['at a usage limit', '\n@sessionfailure quota_exhausted You have hit your limit', { failed: 'limit' }],
])('reports a turn that had ended by itself %s as the change of its Engine arrived as any turn, without the word that the change ended it', async (_how, ending, failed) => {
  const { hosted } = await opened(CODEX);
  await says(hosted, `@say whole\n@stall${ending}`);
  const stalled = (await hosted.adapterLog()).findLast((entry) => entry.appServer !== undefined)!.appServer as number;
  await settle();
  expect(ended(hosted)).toEqual([]);

  const change = changes(hosted);
  // A fifth of a second has the change arrive while the Kit still holds the answer that ends the turn.
  await new Promise((resolve) => setTimeout(resolve, 200));
  process.kill(stalled, 'SIGCONT');

  expect(await hosted.result(change)).toEqual({});
  const [end] = ended(hosted);
  expect(ended(hosted)).toHaveLength(1);
  expect(without(end!, 'session', 'turn', 'content')).toEqual(failed);
});

it('ends the process of a harness that hangs at a change of its Engine all the same', async () => {
  const { hosted, pid } = await opened(CODEX);
  await says(hosted, '@say half\n@stall\n@gate never');
  await said(hosted, 'half');

  expect(await hosted.result(changes(hosted))).toEqual({});

  await until(() => !alive(pid));
  expect(ended(hosted).map(endOf)).toEqual([{ parts: [textPart('half')], engine_changed: true }]);
});

it('answers a change made while House was out of reach only after the end of the turn that ran, the start of the one a held message opened and that one’s end, which the change made', async () => {
  const { hosted } = await opened(GROK);
  await says(hosted, '@gate go\n@say one');
  hosted.call({ kind: 'message', text: '@say two\n@gate never', first: false });
  const [held, second] = [lastCall(), lastMessage()];
  await settle();
  const connections = hosted.house.connections.length;
  const back = await hosted.house.leave();
  await gate(hosted, 'go');
  await until(async () => (await logged(hosted, 'session/prompt'))[1]);
  await settle();
  const release = Promise.withResolvers<void>();
  hosted.house.route('POST', ENDS, async (request) => {
    hosted.turns.push(request);
    await release.promise;
    return { body: {} };
  });
  await back();
  await until(() => hosted.house.connections.length > connections, 45_000);

  const change = changes(hosted);
  await until(() => ended(hosted)[0], 45_000);
  await settle();
  expect(answered(hosted, change)).toBe(-1);
  release.resolve();

  expect(await hosted.result(change)).toEqual({});
  const before = hosted.house.requests.slice(0, answered(hosted, change)).map((request) => ({ path: request.path, body: request.body as Record<string, unknown> }));
  const reports = before.filter(({ path }) => path === STARTS || path === ENDS).slice(1);
  const confirmed = reports.filter(({ path, body }, index) => reports.findLastIndex((later) => later.path === path && later.body.turn === body.turn) === index);
  expect(confirmed.map(({ path, body }) => [path, body.message_id, body.engine_changed, (body.content as { parts: unknown[] } | undefined)?.parts])).toEqual([
    [ENDS, undefined, undefined, [textPart('one')]],
    [STARTS, second, undefined, undefined],
    [ENDS, undefined, true, [textPart('two')]],
  ]);
  expect(await hosted.result(held)).toEqual({});
  expect(answered(hosted, held)).toBeLessThan(answered(hosted, change));
  await silentSince(hosted, change);
}, 90_000);

it.each([
  ['the last its chat ran', []],
  ['followed by another', ['later']],
])('answers a change of the Engine only once House has stored the end it failed on, of a turn that was %s', async (_which, followed) => {
  const { hosted } = await opened(CLAUDE);
  let stores = false;
  let asked = 0;
  answersEnds(hosted, (request) => {
    if (stores || !isDeepStrictEqual(outcome(request.body), { text: 'whole' })) return undefined;
    asked++;
    return UNSTORED;
  });
  await says(hosted, '@say whole');
  await until(() => asked > 10);
  for (const text of followed) await says(hosted, `@say ${text}`);
  await until(() => ended(hosted).length === followed.length);

  const change = changes(hosted);

  await noneHeld(hosted.home);
  await settle();
  expect(answered(hosted, change)).toBe(-1);
  stores = true;
  expect(await hosted.result(change)).toEqual({});
  expect(ended(hosted).map(({ body }) => outcome(body))).toEqual([...followed, 'whole'].map((text) => ({ text })));
  await silentSince(hosted, change);
  await endsAll(hosted);
});

it('ends a turn it is about to ask again after an error as one the change ended, and asks nothing again', async () => {
  const { hosted } = await opened(CLAUDE);
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  await gate(hosted, 'hold-resume');
  await says(hosted, '@say half');
  await until(async () => (await logged(hosted, 'session/resume'))[0]);

  expect(await hosted.result(changes(hosted))).toEqual({});

  expect(ended(hosted).map(endOf)).toEqual([{ parts: [textPart('half')], engine_changed: true }]);
  await rm(join(hosted.home, 'hold-resume'));
  await settle();
  expect(await logged(hosted, 'session/prompt')).toHaveLength(1);
  await noneHeld(hosted.home);
});

it('ends a turn its person had stopped, which its harness still runs, as a stopped one without the word that the change ended it', async () => {
  const { hosted } = await opened(GROK);
  await says(hosted, '@say half\n@gate never');
  await said(hosted, 'half');
  hosted.call({ kind: 'interrupt', turn_id: idOf(hosted.turns[0]!, 'turn') });
  expect(await hosted.result(lastCall())).toEqual({});

  expect(await hosted.result(changes(hosted))).toEqual({});

  expect(ended(hosted).map(endOf)).toEqual([{ parts: [textPart('half')] }]);
});

it('answers a kill that comes behind a change House has not taken every report of, and ends the turn once', async () => {
  const { hosted } = await opened(CLAUDE);
  await says(hosted, '@gate never');
  const release = Promise.withResolvers<void>();
  hosted.house.route('POST', ENDS, async (request) => {
    hosted.turns.push(request);
    await release.promise;
    return { body: {} };
  });

  const change = changes(hosted);
  await until(() => ended(hosted)[0]);
  hosted.call({ kind: 'kill' });
  expect(await hosted.result(lastCall())).toEqual({});
  release.resolve();

  expect(await hosted.result(change)).toEqual({});
  expect(ended(hosted)).toHaveLength(1);
  await noneHeld(hosted.home);
});

it.each([
  ['the kill, where the kill came first', ['kill', 'change_engine'], { failed: 'killed' }],
  ['the change, where the change came first', ['change_engine', 'kill'], { engine_changed: true }],
])('says of a turn a kill and a change of the Engine reach together that it was ended by %s', async (_by, kinds, how) => {
  const { hosted } = await opened(GROK);
  await says(hosted, '@say half\n@gate never');
  await said(hosted, 'half');

  const calls = kinds.map((kind) => {
    hosted.call({ kind });
    return lastCall();
  });

  for (const call of calls) expect(await hosted.result(call)).toEqual({});
  expect(ended(hosted).map(endOf)).toEqual([{ parts: [textPart('half')], ...how }]);
});

it.each(TURNING)('opens the Session of a %s harness on the next one after a Kit that restarted since the change, in the folder it had', async (from, to) => {
  const { hosted } = await opened(from);
  await says(hosted, '@gate never');
  expect(await hosted.result(changes(hosted))).toEqual({});

  await hosted.restart();

  await goesOn(hosted, to, 1);
  await endsAll(hosted);
});

it('ends the process it took over from the Kit before it at a change of its Engine, with its holder, and reports its turn with what it said before the restart', async () => {
  const hosted = await claude();
  const [{ pid }] = (await logged(hosted, 'session/new')) as [Entry];
  await says(hosted, '@say half\n@gate go\n@say more\n@gate never');
  await said(hosted, 'half');
  await next(hosted);
  expect(holdersOf(hosted.home)).toHaveLength(1);
  await gate(hosted, 'go');
  await said(hosted, 'more');

  const change = changes(hosted);

  expect(await hosted.result(change)).toEqual({});
  await until(() => !alive(pid));
  await noneHeld(hosted.home);
  expect(ended(hosted).map(endOf)).toEqual([{ parts: [textPart('halfmore')], engine_changed: true }]);
  await silentSince(hosted, change);
  await goesOn(hosted, CODEX, 1);
  await endsAll(hosted);
});

it('answers a change the Kit before it had carried out and not returned, finding no process', async () => {
  const { hosted } = await opened(CLAUDE);
  await says(hosted, '@gate never');
  let dropped = false;
  hosted.house.route('POST', RESULT, () => {
    dropped = true;
    return { drop: true };
  });
  const change = changes(hosted);
  await until(() => dropped);

  await next(hosted, () => {
    hosted.house.route('POST', RESULT, (request) => {
      hosted.results.push(request);
      return { body: {} };
    });
  });
  hosted.call({ kind: 'change_engine', input_id: change });

  expect(await hosted.result(change)).toEqual({});
  await noneHeld(hosted.home);
  await goesOn(hosted, GROK, 1);
});

it('starts the next harness in the launch directory an earlier Kit opened a Session with no Room in', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }], {
    prepare: async (home) => {
      await mkdir(join(accountOf(home), 'shop'), { recursive: true });
      await mkdir(join(home, 'local-copies', 'places'), { recursive: true });
      await writeFile(join(home, 'local-copies', 'places', `${SESSION}.json`), JSON.stringify({ session: join(accountOf(home), 'shop') }));
    },
  });
  expect(await hosted.result(changes(hosted))).toEqual({});

  hosted.call({ kind: 'open', harness: CODEX });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect((await logged(hosted, 'session/new')).map(({ params }) => (params as { cwd: string }).cwd)).toEqual([join(accountOf(hosted.home), 'shop')]);
});

async function opensIn(hosted: Hosted, folder: string): Promise<void> {
  expect(await hosted.result(changes(hosted))).toEqual({});

  hosted.call({ kind: 'open', harness: GROK });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect((await logged(hosted, 'session/new')).map(({ kind, params }) => [kind, (params as { cwd: string }).cwd])).toEqual([[GROK, folder]]);
}

async function resumedUnrecorded(kind: string): Promise<Opened> {
  const hosted = await hostKit([{ harness: kind }]);
  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: '@say resumed', first: false });
  await until(() => ended(hosted)[0]);
  const [resumed] = await logged(hosted, 'session/resume');
  expect(resumed!.params).toMatchObject({ cwd: hosted.agentFolder });
  return { hosted, pid: resumed!.pid };
}

it('starts the next harness in agents/<agent id> for a Session whose folder an earlier Kit recorded nothing of and which it resumed there, its process ended by then', async () => {
  const { hosted, pid } = await resumedUnrecorded(CODEX);
  process.kill(pid, 'SIGKILL');
  await until(() => hosted.connection.oneWayCalls.some(({ type, running }) => type === 'process' && running === false));

  await opensIn(hosted, hosted.agentFolder);
});

it('starts the next harness in agents/<agent id> where a message that came with no open had the one before start its session', async () => {
  const hosted = await hostKit([{ harness: CODEX }]);
  hosted.call({ kind: 'message', text: '@say begun', first: true });
  await until(() => ended(hosted)[0]);
  const [begun] = await logged(hosted, 'session/new');
  expect(begun!.params).toMatchObject({ cwd: hosted.agentFolder });

  expect(await hosted.result(changes(hosted))).toEqual({});
  hosted.call({ kind: 'open', harness: GROK });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect((await logged(hosted, 'session/new'))[1]).toMatchObject({ kind: GROK, params: { cwd: hosted.agentFolder } });
});

it('starts the next harness in the folder of a process it took over from a Kit that recorded nothing of that folder', async () => {
  const { hosted } = await resumedUnrecorded(CLAUDE);
  await next(hosted, () => rm(join(hosted.home, 'local-copies', 'places', `${SESSION}.json`)));
  expect(holdersOf(hosted.home)).toHaveLength(1);

  await opensIn(hosted, hosted.agentFolder);
  await endsAll(hosted);
});

it.each([
  ['its AI is signed out', { signedIn: false }, async (hosted: Hosted) => signIn(hosted.home, GROK)],
  ['its AI resumes it no more', {}, async (hosted: Hosted) => gate(hosted, 'refuse-resume')],
])('starts the next harness in agents/<agent id> for a Session whose folder an earlier Kit recorded nothing of and which this one never resumed, since %s', async (_why, hosting, meets) => {
  const hosted = await hostKit([{ harness: CODEX }], hosting);
  await meets(hosted);
  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: 'hello', first: false });
  expect(await hosted.result(lastCall())).toMatchObject({ refused: expect.any(String) });

  await opensIn(hosted, hosted.agentFolder);
});

it.each([
  ['named no harness session', null],
  ['named a harness session', 'session-stored'],
])('starts the next harness in a folder of the Session’s own where no agents/<agent id> is there, and refused a message that %s before', async (_what, stored) => {
  const hosted = await hostKit([{ harness: CODEX }]);
  await rm(hosted.agentFolder, { recursive: true });
  hosted.call({ kind: 'message', harness_session_id: stored, text: 'hello', first: stored === null });
  expect(await hosted.result(lastCall())).toEqual({ refused: expect.any(String) });

  await opensIn(hosted, hosted.workingDirectory);
});

const KEPT: Record<string, string> = { [CODEX]: '.codex/sessions', [CLAUDE]: '.claude/projects', [GROK]: '.grok/sessions' };

it.each(TURNING)('leaves what %s keeps of its session as it was, byte for byte, through a change of the Engine and the next turn on %s', async (from, to) => {
  const { hosted } = await opened(from);
  const folder = join(accountOf(hosted.home), KEPT[from]!);
  await says(hosted, `@sh mkdir -p "$HOME/${KEPT[from]}" && printf 'one\\ntwo' > "$HOME/${KEPT[from]}/kept.jsonl"\n@say written\n@gate never`);
  await said(hosted, 'written');
  const files = async () => Promise.all((await readdir(folder)).sort().map(async (name) => [name, await readFile(join(folder, name), 'hex')]));
  const kept = await files();
  expect(kept).toEqual([['kept.jsonl', Buffer.from('one\ntwo').toString('hex')]]);

  expect(await hosted.result(changes(hosted))).toEqual({});
  await goesOn(hosted, to, 1);

  expect(await files()).toEqual(kept);
  await endsAll(hosted);
});
