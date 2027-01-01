import { isTurn, type Operation, type SessionState, type Turn } from '@agentshouse/session-content';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { KIT_RELEASE } from '../src/harnesses.ts';
import { processNaming } from '../src/kill.ts';
import type { HandedOver } from '../src/planned-restart.ts';
import { ATTACHMENTS, link } from './attachments.ts';
import { idOf, settle, until, without, type Received } from './double.ts';
import {
  answersEnds,
  appRemote,
  clocked,
  directed,
  emit,
  hostKit,
  lastCall,
  opened,
  outcome,
  restartReports,
  runs,
  steers,
  textPart,
  UNSTORED,
  type Hosted,
  type McpCall,
} from './environment.ts';
import { CLAUDE, claude, CODEX, ended, gate, GROK, held, hostedOn, holdersOf, killed, next, noneHeld, record, started, stopped, streamsOf } from './holders.ts';
import { accountOf, alive, runKit, temporaryDirectory } from './kit.ts';
import { serveRooms } from './rooms.ts';
import { callUpdate, deployed, PLACED, released, servedAgain, serveRelease } from './release.ts';

const FAST_PLACEMENTS = ['--import', fileURLToPath(new URL('./fast-placements.ts', import.meta.url))];
const FAST_STARTS = ['--import', fileURLToPath(new URL('./fast-starts.ts', import.meta.url))];
const FAST_ANSWERS = ['--import', fileURLToPath(new URL('./fast-answers.ts', import.meta.url))];
const IDLE_END_CLOCK = ['./moved-clock.ts', './fast-idle-ends.ts'].flatMap((module) => ['--import', fileURLToPath(new URL(module, import.meta.url))]);
const HOLDS_ANSWERS = ['--import', fileURLToPath(new URL('./held-answers.ts', import.meta.url))];
const TAKEN = { planned: true, taken_over: ['agent-session-1'] };
const COUNTED = { type: 'counts', commands: 0, edited: 0, other: 1, added: 0, removed: 0, failed: 0 };
const CUT = '@gate more\n@say more\n@wait';
const SMALL = { action: 'accept', content: { size: 'small' } };

async function pair(): Promise<Hosted> {
  const hosted = await hostKit([{ harness: CLAUDE }, { harness: CLAUDE }]);
  await opened(hosted);
  await opened(hosted, 'agent-session-2', 'agent-2');
  return hosted;
}

function starts(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
}

function parts(turn: Received): Turn['parts'] {
  return (turn.body as { content: Turn }).content.parts;
}

async function running(hosted: Hosted, text: string, agentSession = 'agent-session-1', agent = 'agent-1'): Promise<string> {
  directed(hosted, text, agentSession, agent);
  return idOf(await until(() => starts(hosted).find((turn) => idOf(turn, 'session') === agentSession)), 'turn');
}

async function saying(hosted: Hosted, text: string): Promise<void> {
  await until(async () => (await held(hosted)).entries.some((entry) => entry.startsWith('<') && entry.includes(`"text":${JSON.stringify(text)}`)));
}

function operations(hosted: Hosted): Operation[] {
  return hosted.house.connections.at(-1)!.oneWayCalls.filter(({ type }) => type === 'turn').map(({ operation }) => operation as Operation);
}

async function asked(hosted: Hosted): Promise<string[]> {
  return (await hosted.adapterLog()).filter(({ params }) => (params as { cwd?: string } | undefined)?.cwd !== hosted.home).map(({ method }) => String(method));
}

// What the Kit wrote to the harness, in its order, each message where it was written first.
async function handed(hosted: Hosted): Promise<string[]> {
  const written = (await held(hosted)).entries.filter((entry) => entry.startsWith('>')).map((entry) => JSON.parse(entry.slice(entry.indexOf('{'))) as { method?: string; params?: { prompt?: { text?: string }[] } });
  const texts = written.filter(({ method }) => method === 'session/prompt' || method === '_session/steering').map(({ params }) => params!.prompt!.map(({ text }) => text).join('\n'));
  return [...new Set(texts)];
}

async function prompts(hosted: Hosted): Promise<string[]> {
  return (await hosted.adapterLog()).filter(({ method }) => method === 'session/prompt').map(({ text }) => String(text));
}

function takenOver(hosted: Hosted, ...agentSessions: string[]): void {
  expect(restartReports(hosted.house).at(-1)).toEqual({ planned: true, ...(agentSessions.length === 0 ? {} : { taken_over: agentSessions }) });
}

it('hands a running Claude Code turn over the stop of its supervisor to the next Kit, which reports the Session taken over, sends House the whole turn and ends it once with every part once, its prompt written once', async () => {
  const hosted = await claude();
  const [holder] = holdersOf(hosted.home);
  const turn = await running(hosted, '@say one\n@tool Read it\n@gate two\n@say two\n@gate three\n@say three');
  await saying(hosted, 'one');
  const process = (await hosted.adapterLog()).findLast(({ method }) => method === 'session/prompt')!.pid as number;
  let handed: HandedOver[] = [];

  await next(hosted, async () => {
    handed = record(hosted.home);
    await gate(hosted, 'two');
    await saying(hosted, 'two');
    expect(alive(process)).toBe(true);
  });

  expect(handed).toEqual([
    {
      session: 'agent-session-1',
      socket: holder!.socket,
      interface: 1,
      release: KIT_RELEASE,
      bridge: expect.stringMatching(/\.sock$/),
      git_port: expect.any(Number),
      git_secret: expect.stringMatching(/^[0-9a-f]{64}$/),
      turns: [turn],
      acted: expect.any(Number),
      unconfirmed: [],
      harness_session: expect.stringMatching(/^session-/),
      directory: hosted.workingDirectory,
      route: expect.objectContaining({ agent_id: 'agent-1', harness: CLAUDE, model: 'session-model', effort: 'session-effort', afk: false }),
    },
  ]);
  expect(restartReports(hosted.house)).toEqual([{}, TAKEN]);
  await until(() => !existsSync(join(hosted.home, 'planned-restart')));
  hosted.watch(true);
  await until(() => operations(hosted).length === 3);
  expect(operations(hosted)).toEqual([
    { op: 'start', index: 0, part: textPart('one') },
    { op: 'start', index: 1, part: COUNTED },
    { op: 'start', index: 2, part: textPart('two') },
  ]);
  await gate(hosted, 'three');
  await until(() => ended(hosted)[0]);
  await settle();
  expect(ended(hosted).map((end) => idOf(end, 'turn'))).toEqual([turn]);
  expect(parts(ended(hosted)[0]!)).toEqual([textPart('one'), COUNTED, textPart('twothree')]);
  expect(starts(hosted)).toHaveLength(1);
  expect((await asked(hosted)).filter((method) => ['session/new', 'session/resume', 'session/prompt', 'session/cancel'].includes(method))).toEqual(['session/new', 'session/prompt']);
  expect(hosted.house.connections.at(-1)!.oneWayCalls).toContainEqual({ type: 'process', session_id: 'agent-session-1', running: true });
  expect(holdersOf(hosted.home).map(({ pid }) => pid)).toEqual([holder!.pid]);
  await killed(hosted);
  await until(() => !alive(process));
});

it('keeps the time each text of a turn first arrived through the takeover', async () => {
  const hosted = await claude();
  await running(hosted, '@say one\n@tool Read it\n@gate two\n@say two\n@gate three');
  await saying(hosted, 'one');
  const read = Date.now();

  await next(hosted, async () => {
    await gate(hosted, 'two');
    await saying(hosted, 'two');
  });
  const back = Date.now();
  await gate(hosted, 'three');

  const [one, , two] = parts(await until(() => ended(hosted)[0]));
  const [first, second] = [one, two].map((part) => Date.parse((part as { at: string }).at));
  expect(first).toBeLessThanOrEqual(read);
  expect(second).toBeGreaterThanOrEqual(read);
  expect(second).toBeLessThan(back);
  await killed(hosted);
});

it('shows the window Claude Code compacts at on through the takeover, which its adapter names no more', async () => {
  const usage = (used: number, size: number, more = {}) =>
    emit('session/update', { update: { sessionUpdate: 'usage_update', used, size, _meta: { '_claude/model': 'claude-opus-5-6' }, ...more } });
  const hosted = await claude();
  directed(hosted, `${usage(10, 600_000)}\n${usage(20, 1_000_000, { cost: { amount: 0.1, currency: 'USD' } })}`);
  await until(() => ended(hosted)[0]);
  await running(hosted, `@say one\n@gate two\n${usage(30, 1_000_000)}\n@gate three`);
  await saying(hosted, 'one');

  await next(hosted);
  await gate(hosted, 'two');

  const state = await until(() => hosted.house.connections.at(-1)!.oneWayCalls.findLast((call) => call.type === 'state' && (call.state as SessionState).context?.used === 30));
  expect((state.state as SessionState).context).toEqual({ used: 30, window: 600_000, breakdown: [] });
  await gate(hosted, 'three');
  await until(() => ended(hosted)[1]);
  await killed(hosted);
});

it('takes over a turn whose message and output hold the characters that end a line for some readers and not in the log', async () => {
  const hosted = await claude();
  const broken = 'one\u2028two\u2029three\rfour';
  await running(hosted, `@say ${broken}\n@gate go`);
  await saying(hosted, broken);

  await next(hosted);

  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'go');
  expect(parts(await until(() => ended(hosted)[0]))).toEqual([textPart(broken)]);
  await killed(hosted);
});

it('takes a turn over two planned restarts in a row, the second Kit handing over what the first left it', async () => {
  const hosted = await claude();
  const turn = await running(hosted, '@say one\n@gate two\n@say two\n@gate three\n@say three');
  await saying(hosted, 'one');

  await next(hosted);
  await gate(hosted, 'two');
  await saying(hosted, 'two');
  await next(hosted);
  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'three');

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'onetwothree' });
  expect(idOf(ended(hosted)[0]!, 'turn')).toBe(turn);
  expect(starts(hosted)).toHaveLength(1);
  expect(await prompts(hosted)).toHaveLength(1);
  directed(hosted, '@say after');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'after' });
  await killed(hosted);
});

it('starts and ends a turn the harness started and ended by itself while no Kit was attached, once', async () => {
  const hosted = await claude();
  directed(hosted, '@say one\n@unprompted 0 @gate itself; @started; @say itself; @ended');
  await until(() => ended(hosted)[0]);

  await next(hosted, async () => {
    await gate(hosted, 'itself');
    await saying(hosted, 'itself');
    await settle();
  });

  await until(() => ended(hosted)[1]);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'one' }, { text: 'itself' }]);
  expect(starts(hosted).map((start) => idOf(start, 'turn'))).toEqual(ended(hosted).map((end) => idOf(end, 'turn')));
  await killed(hosted);
});

it.each([
  ['@ask', SMALL],
  ['@question', { action: 'accept', content: { colour: 'green' } }],
])('answers after the restart the question %s raised before it, which reaches the same turn, House asked once', async (question, response) => {
  const hosted = await claude();
  const turn = await running(hosted, question);
  const { interaction_id } = (await until(() => hosted.interactions[0])).body as { interaction_id: string };

  await next(hosted);
  hosted.call({ kind: 'answer', interaction_id, response });

  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: JSON.stringify(response) });
  expect(idOf(end, 'turn')).toBe(turn);
  expect(hosted.interactions).toHaveLength(1);
  await killed(hosted);
});

it('asks House a question the harness raised while no Kit was attached, and takes a question answered before the restart as answered', async () => {
  const hosted = await claude();
  await running(hosted, '@ask\n@gate second\n@question');
  const answer = (at: number, response: unknown) => hosted.call({ kind: 'answer', interaction_id: idOf(hosted.interactions[at]!, 'interaction_id'), response });
  await until(() => hosted.interactions[0]);
  answer(0, SMALL);
  await saying(hosted, JSON.stringify(SMALL));

  await next(hosted, async () => {
    await gate(hosted, 'second');
    await until(async () => (await held(hosted)).entries.some((entry) => entry.includes('Which colour?')));
  });
  await until(() => hosted.interactions[1]);
  answer(1, { action: 'decline' });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: `${JSON.stringify(SMALL)}${JSON.stringify({ action: 'decline' })}` });
  expect(hosted.interactions).toHaveLength(2);
  await killed(hosted);
});

it('answers yes to the leave a harness asks before the restart, while no Kit is attached and after it, House asked nothing', async () => {
  const hosted = await claude();
  await writeFile(join(hosted.home, 'asks-anyway'), '');
  await running(hosted, '@asked claude-permission\n@gate second\n@asked claude-permission\n@gate third\n@asked claude-permission\n@say after');
  const answers = async () => (await hosted.adapterLog()).filter((entry) => 'replayed' in entry).map(({ answered }) => answered);
  await until(async () => (await answers()).length === 1);

  await next(hosted, async () => {
    await gate(hosted, 'second');
    await until(async () => (await held(hosted)).entries.filter((entry) => entry.startsWith('<') && entry.includes('session/request_permission')).length === 2);
  });
  await until(async () => (await answers()).length === 2);
  await gate(hosted, 'third');

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'after' });
  expect(await answers()).toEqual(Array(3).fill({ outcome: { outcome: 'selected', optionId: 'allow-once' } }));
  expect(starts(hosted)).toHaveLength(1);
  expect(hosted.interactions).toEqual([]);
  await killed(hosted);
});

it('goes on with a turn whose harness stopped waiting on its question while no Kit was attached, the question answered no more', async () => {
  const hosted = await claude();
  // The harness stops waiting a second and a half after it asks, once the Kit that heard the question has stopped.
  await running(hosted, '@abandon 1500\n@say after');
  await until(() => hosted.interactions[0]);

  await next(hosted, () => until(async () => (await held(hosted)).entries.some((entry) => entry.startsWith('<') && entry.includes('cancel'))));

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'after' });
  expect((await hosted.adapterLog()).filter((entry) => 'abandoned' in entry)).toMatchObject([{ abandoned: 'cancelled' }]);
  expect(hosted.interactions).toHaveLength(1);
  await killed(hosted);
});

const RESULTED = [
  emit('_claude/sdkMessage', { message: { type: 'result', origin: { kind: 'human' }, subtype: 'success', is_error: false, stop_reason: 'end_turn' } }),
  emit('session/update', { update: { sessionUpdate: 'usage_update', used: 3, size: 9, cost: { amount: 0.1, currency: 'USD' } } }),
];

function subagentStarts(id: string): string {
  return emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: id, title: 'Find the failing specs', kind: 'think', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } } });
}

it('takes over a Claude Code process whose adapter an earlier Kit had hold an ended answer open beside its sub-agent, and ends its turns at their results before and after', async () => {
  const hosted = await claude({ node: HOLDS_ANSWERS });
  directed(hosted, [subagentStarts('call-first'), '@say one', ...RESULTED, '@held', '@gate held'].join('\n'));
  await until(() => ended(hosted)[0]);

  await next(hosted, () => {
    hosted.node = undefined;
  });

  expect(restartReports(hosted.house)).toEqual([{}, TAKEN]);
  directed(hosted, [subagentStarts('call-second'), '@say two', ...RESULTED, '@held', '@gate held'].join('\n'));
  await until(() => ended(hosted)[1]);
  await settle();
  expect(ended(hosted).map(({ body }) => outcome(body))).toEqual([{ text: 'one' }, { text: 'two' }]);
  await killed(hosted);
});

it('steers the message House sends once the next Kit is connected into the turn that ran on', async () => {
  const hosted = await claude();
  await running(hosted, '@gate go\n@say first');

  await next(hosted);
  directed(hosted, '@say steered');

  expect(await hosted.result(lastCall())).toEqual({});
  await gate(hosted, 'go');
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'steeredfirst' });
  expect(await steers(hosted)).toEqual(['@say steered']);
  await killed(hosted);
});

it('writes a steer the harness had not answered at the restart no second time, and returns its result once House sends the message again', async () => {
  const hosted = await claude();
  await running(hosted, '@gate go\n@say first');
  await gate(hosted, 'hold-steering');
  directed(hosted, '@say steered');
  const steer = lastCall();
  await until(async () => (await steers(hosted))[0]);

  await next(hosted);
  hosted.call({ kind: 'message', input_id: steer, text: '@say steered', first: false });
  await settle();
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(steer);
  await rm(join(hosted.home, 'hold-steering'));

  expect(await hosted.result(steer)).toEqual({});
  await gate(hosted, 'go');
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'steeredfirst' });
  expect(await steers(hosted)).toEqual(['@say steered']);
  await killed(hosted);
});

it.each([
  ['at its next step', '; @step; @say after', [{ text: 'one' }, { text: 'steeredafter' }], [{}, {}]],
  ['as the next turn where that turn takes no further step', '', [{ text: 'one' }, { text: '' }, { text: 'steered' }], [{}, {}, { message_id: expect.any(String) }]],
])('takes over a message the harness had not begun at the restart, which goes into the turn Claude Code started by itself %s, written once', async (_where, rest, turns, started) => {
  const hosted = await claude();
  directed(hosted, `@say one\n@itself 0 @gate go${rest}`);
  await until(() => starts(hosted)[1]);
  directed(hosted, '@say steered');
  const message = lastCall();
  await until(async () => (await prompts(hosted)).includes('@say steered') || undefined);

  await next(hosted);
  hosted.call({ kind: 'message', input_id: message, text: '@say steered', first: false });
  await settle();
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(message);
  await gate(hosted, 'go');

  expect(await hosted.result(message)).toEqual({});
  await until(() => ended(hosted)[turns.length - 1]);
  await settle();
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual(turns);
  expect(starts(hosted).slice(1).map((start) => without(start, 'session', 'turn'))).toEqual(started.slice(1));
  expect((await prompts(hosted)).slice(1)).toEqual(['@say steered']);
  await killed(hosted);
});

it('takes over a message that went into a turn Claude Code started by itself while no Kit was attached', async () => {
  const hosted = await claude();
  directed(hosted, '@say one\n@itself 0 @gate go; @step; @gate over; @say after');
  await until(() => starts(hosted)[1]);
  directed(hosted, '@say steered');
  const message = lastCall();
  await until(async () => (await prompts(hosted)).includes('@say steered') || undefined);

  await next(hosted, async () => {
    await gate(hosted, 'go');
    await saying(hosted, 'steered');
  });
  hosted.call({ kind: 'message', input_id: message, text: '@say steered', first: false });

  expect(await hosted.result(message)).toEqual({});
  await gate(hosted, 'over');
  await until(() => ended(hosted)[1]);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'one' }, { text: 'steeredafter' }]);
  expect((await prompts(hosted)).slice(1)).toEqual(['@say steered']);
  await killed(hosted);
});

it('takes over a turn Claude Code started by itself that went on after an error with a message and the ask to continue, each written once', async () => {
  const hosted = await claude();
  directed(hosted, '@say one\n@itself 0 @say before; @gate erring; @erred overloaded Overloaded');
  await until(() => starts(hosted)[1]);
  const text = '@say steered\n@gate on';
  directed(hosted, text);
  const message = lastCall();
  await until(async () => (await prompts(hosted)).includes(text) || undefined);
  await gate(hosted, 'erring');
  await until(async () => (await steers(hosted)).length === 2 || undefined);

  await next(hosted);
  hosted.call({ kind: 'message', input_id: message, text, first: false });

  expect(await hosted.result(message)).toEqual({});
  await gate(hosted, 'on');
  await until(() => ended(hosted)[1]);
  await settle();
  expect(ended(hosted)).toHaveLength(2);
  expect((await prompts(hosted)).slice(1)).toEqual([text]);
  expect(await steers(hosted)).toEqual([text, 'The AI answered with an error. Continue where you stopped.']);
  await killed(hosted);
});

it.each(['other-model', 'other-effort'])("asks the harness for the model and the effort of one call of House once, with %s unanswered at the restart, and returns the call's result once House sends it again", async (unanswered) => {
  const hosted = await claude();
  const settings = async () =>
    (await hosted.adapterLog()).filter(({ method }) => method === 'session/set_config_option').flatMap(({ params }) => [(params as { value: string }).value].filter((value) => value.startsWith('other-')));
  const chosen = { kind: 'option', model: 'other-model', effort: 'other-effort' } as const;
  await writeFile(join(hosted.home, 'hold-option'), unanswered);
  hosted.call(chosen);
  const call = lastCall();
  await until(async () => (await settings()).includes(unanswered));

  await next(hosted);
  hosted.call({ ...chosen, input_id: call });
  await settle();
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(call);
  await rm(join(hosted.home, 'hold-option'));

  expect(await hosted.result(call)).toEqual({});
  expect(await settings()).toEqual(['other-model', 'other-effort']);
  await killed(hosted);
});

it('tells House that the harness refused a model where the refusal comes over the restart', async () => {
  const hosted = await claude();
  const asked = async () => (await hosted.adapterLog()).filter(({ method, params }) => method === 'session/set_config_option' && (params as { value: string }).value.startsWith('other-'));
  const chosen = { kind: 'option', model: 'other-model', effort: 'other-effort' } as const;
  await writeFile(join(hosted.home, 'refuse-model'), 'other-model');
  await writeFile(join(hosted.home, 'hold-option'), 'other-model');
  hosted.call(chosen);
  const call = lastCall();
  await until(async () => (await asked()).length === 1);

  await next(hosted);
  hosted.call({ ...chosen, input_id: call });
  await settle();
  await rm(join(hosted.home, 'hold-option'));

  expect(await hosted.result(call)).toEqual({
    refused: 'the Agent’s AI refused its model or effort. Update Claude Code on the Agent’s server, or pick another model.',
  });
  expect(await asked()).toHaveLength(1);
  await killed(hosted);
});

it.each([CLAUDE, CODEX])('lets a compact %s runs over the restart end by itself, holding a message that waited in the stopped Kit and one that comes to the next, and then sends them in their order', async (kind) => {
  const hosted = await hostedOn(kind);
  await writeFile(join(hosted.home, 'unscripted'), '@compact compacted');
  await running(hosted, '/compact');
  const [text, later] = ['@gate go\n@say second', '@say third'];
  directed(hosted, text);
  const waiting = lastCall();
  await settle();

  await next(hosted, () => {
    hosted.results.length = 0;
  });
  hosted.call({ kind: 'message', input_id: waiting, text, first: false });
  directed(hosted, later);
  await settle();
  expect(await prompts(hosted)).toEqual(['/compact']);
  expect(await steers(hosted)).toEqual([]);
  await gate(hosted, 'compacted');

  expect(await hosted.result(waiting)).toEqual({});
  expect(await hosted.result(lastCall())).toEqual({});
  await gate(hosted, 'go');
  await until(() => ended(hosted)[1]);
  expect(parts(ended(hosted)[0]!)).toEqual([{ type: 'notice', kind: 'compaction', text: '' }]);
  expect(outcome(ended(hosted)[1]!.body)).toEqual({ text: 'thirdsecond' });
  expect(await prompts(hosted)).toEqual(['/compact', text]);
  expect(await steers(hosted)).toEqual([later]);
  await killed(hosted);
});

it('writes a message that waited in the stopped Kit behind the running turn once, when House sends it again to the next one, after that turn', async () => {
  const hosted = await claude();
  await running(hosted, '@say first\n@gate go');
  directed(hosted, '/review\n@say second');
  const waiting = lastCall();
  await settle();

  await next(hosted);
  hosted.call({ kind: 'message', input_id: waiting, text: '/review\n@say second', first: false });
  await settle();
  expect(await prompts(hosted)).toHaveLength(1);
  await gate(hosted, 'go');

  await until(() => ended(hosted)[1]);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'first' }, { text: 'second' }]);
  expect(await prompts(hosted)).toEqual(['@say first\n@gate go', '/review\n@say second']);
  await killed(hosted);
});

it.each([
  ['whose AI rests', true],
  ['whose AI does not run', false],
])('gives House back a message that comes as it stops for a chat %s, and carries it once in the next Kit', async (_rests, runs) => {
  const hosted = await hostKit([{ harness: CLAUDE }, { harness: CLAUDE }], { node: FAST_ANSWERS });
  await opened(hosted);
  if (runs) await opened(hosted, 'agent-session-2', 'agent-2');
  await running(hosted, '@say first\n@gate go');
  directed(hosted, '/review\n@say second');
  const waiting = lastCall();
  await settle();
  const heldBack = Promise.withResolvers<void>();
  const leaving = new Promise<void>((resolve) =>
    hosted.house.route('POST', '/kit/kit-calls/results/return', async (request) => {
      if (idOf(request, 'call') === waiting) {
        resolve();
        await heldBack.promise;
      }
      hosted.results.push(request);
      return { body: {} };
    }),
  );
  const message = { kind: 'message', session_id: 'agent-session-2', agent_id: 'agent-2', text: '@say heard', first: !runs };

  process.kill(hosted.kit.pid, 'SIGTERM');
  await leaving;
  hosted.call(message);
  const call = lastCall();
  expect(await hosted.result(call)).toEqual({ untaken: true });
  heldBack.resolve();
  await hosted.kit.exited;
  await started(hosted);
  hosted.results.length = 0;
  hosted.call({ ...message, input_id: call });

  expect(await hosted.result(call)).not.toHaveProperty('untaken');
  const end = await until(() => ended(hosted).find((turn) => idOf(turn, 'session') === 'agent-session-2'));
  expect(outcome(end.body)).toEqual({ text: 'heard' });
  expect((await prompts(hosted)).filter((text) => text.endsWith('@say heard'))).toHaveLength(1);
  await killed(hosted, 'agent-session-1', 'agent-session-2');
});

it('gives House back the message a chat was still starting for as it stops, and carries it once in the next Kit', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }], { node: FAST_ANSWERS });
  await gate(hosted, 'hold-resume');
  const message = { kind: 'message', text: '@say heard', first: false, harness_session_id: 'session-held' };
  hosted.call(message);
  const call = lastCall();
  await until(async () => (await asked(hosted)).includes('session/resume'));

  await next(hosted, async () => {
    expect(await hosted.result(call)).toEqual({ untaken: true });
    await rm(join(hosted.home, 'hold-resume'));
    hosted.results.length = 0;
  });
  hosted.call({ ...message, input_id: call });

  expect(await hosted.result(call)).not.toHaveProperty('untaken');
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'heard' });
  expect(await prompts(hosted)).toEqual(['@say heard']);
  await killed(hosted);
});

it('gives House back as it stops a message whose voice file has no text yet and the one behind it, and carries each once in the next Kit', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }], { node: FAST_ANSWERS });
  await opened(hosted);
  hosted.transcribed = () => new Promise(() => undefined);
  const messages = [`@say heard\n${link(`${ATTACHMENTS}/note.ogg?key=k_1`)}`, '@say behind'].map((text) => {
    directed(hosted, text);
    return { kind: 'message', text, first: false, input_id: lastCall() };
  });
  await until(() => hosted.transcripts[0]);

  await next(hosted, async () => {
    for (const { input_id } of messages) expect(await hosted.result(input_id)).toEqual({ untaken: true });
    hosted.transcribed = () => ({ body: { outcome: 'none' } });
    hosted.results.length = 0;
  });
  for (const message of messages) hosted.call(message);

  for (const { input_id } of messages) expect(await hosted.result(input_id)).not.toHaveProperty('untaken');
  const said = () => ended(hosted).map((end) => (outcome(end.body) as { text: string }).text).join('');
  await until(() => said().includes('heard') && said().includes('behind'));
  await settle();
  expect(said()).toHaveLength('heardbehind'.length);
  expect((await handed(hosted)).slice(-2)).toEqual(messages.map(({ text }) => text));
  await killed(hosted);
});

it.each([
  ['its voice file has its text before the chat resumes', ['transcript', 'resume']],
  ['the chat resumes before its voice file has its text', ['resume', 'transcript']],
])('hands a resumed chat a message and the one behind it in their order where %s', async (_first, order) => {
  const hosted = await claude();
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail The connection was lost' }));
  await writeFile(join(hosted.home, 'unscripted'), '@say resumed\n@gate go');
  await gate(hosted, 'hold-resume');
  await running(hosted, '@say partial');
  await until(async () => (await asked(hosted)).includes('session/resume'));
  const transcript = Promise.withResolvers<void>();
  hosted.transcribed = async () => {
    await transcript.promise;
    return { body: { outcome: 'none' } };
  };
  const texts = [`@say heard\n${link(`${ATTACHMENTS}/note.ogg?key=k_1`)}`, '@say behind'];
  for (const text of texts) directed(hosted, text);
  const last = lastCall();
  await until(() => hosted.transcripts[0]);

  for (const release of order) {
    if (release === 'transcript') transcript.resolve();
    else {
      await rm(join(hosted.home, 'hold-resume'));
      await saying(hosted, 'resumed');
    }
    await settle();
    if (release !== order.at(-1)) for (const text of texts) expect(await handed(hosted)).not.toContain(text);
  }

  expect(await hosted.result(last)).toEqual({});
  expect((await handed(hosted)).slice(-2)).toEqual(texts);
  await killed(hosted);
});

it('hands a chat it resumes for them a message whose voice file waited for its text and the one behind it in their order', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }]);
  const transcript = Promise.withResolvers<void>();
  hosted.transcribed = async () => {
    await transcript.promise;
    return { body: { outcome: 'none' } };
  };
  await gate(hosted, 'hold-resume');
  const texts = [`@say heard\n${link(`${ATTACHMENTS}/note.ogg?key=k_1`)}`, '@say behind'];
  for (const text of texts) hosted.call({ kind: 'message', text, first: false, harness_session_id: 'session-held' });
  const last = lastCall();
  await until(() => hosted.transcripts[0]);
  await settle();
  expect(await asked(hosted)).not.toContain('session/resume');
  transcript.resolve();
  await until(async () => (await asked(hosted)).includes('session/resume'));
  await rm(join(hosted.home, 'hold-resume'));

  expect(await hosted.result(last)).toEqual({});
  expect(await handed(hosted)).toEqual(texts);
  await killed(hosted);
});

it('gives House back as it stops a message its harness ended before it took it in and the one behind it, and carries each once in the next Kit', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }], { node: FAST_ANSWERS });
  await opened(hosted);
  await running(hosted, '@gate never');
  await gate(hosted, 'hold-steering');
  const messages = ['@say heard', '@say behind'].map((text) => {
    directed(hosted, text);
    return { kind: 'message', text, first: false, input_id: lastCall() };
  });
  await until(async () => (await steers(hosted))[0]);
  await gate(hosted, 'hold-resume');
  process.kill((await hosted.adapterLog()).findLast(({ method }) => method === '_session/steering')!.pid as number, 'SIGKILL');
  await until(async () => (await asked(hosted)).includes('session/resume'));

  await next(hosted, async () => {
    for (const { input_id } of messages) expect(await hosted.result(input_id)).toEqual({ untaken: true });
    await rm(join(hosted.home, 'hold-steering'));
    await rm(join(hosted.home, 'hold-resume'));
    hosted.results.length = 0;
    hosted.turns.length = 0;
  });
  for (const message of messages) hosted.call(message);

  const said = () => ended(hosted).map((end) => (outcome(end.body) as { text: string }).text).join('');
  await until(() => said().includes('heard') && said().includes('behind'));
  await settle();
  expect(said()).toHaveLength('heardbehind'.length);
  expect((await handed(hosted)).slice(-2)).toEqual(messages.map(({ text }) => text));
  await killed(hosted);
});

it('leaves unanswered a message the Kit before it wrote into the running turn, which House sends again as it stops too', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }, { harness: CLAUDE }], { node: FAST_ANSWERS });
  await opened(hosted);
  await opened(hosted, 'agent-session-2', 'agent-2');
  await running(hosted, '@gate go\n@say first');
  await running(hosted, '@gate never', 'agent-session-2', 'agent-2');
  await gate(hosted, 'hold-steering');
  directed(hosted, '@say steered');
  const message = { kind: 'message', text: '@say steered', first: false, input_id: lastCall() };
  await until(async () => (await steers(hosted))[0]);
  await next(hosted);
  directed(hosted, '/review', 'agent-session-2', 'agent-2');
  const waiting = lastCall();
  await settle();
  const heldBack = Promise.withResolvers<void>();
  const leaving = new Promise<void>((resolve) =>
    hosted.house.route('POST', '/kit/kit-calls/results/return', async (request) => {
      if (idOf(request, 'call') === waiting) {
        resolve();
        await heldBack.promise;
      }
      hosted.results.push(request);
      return { body: {} };
    }),
  );

  await Promise.all([
    next(hosted),
    leaving.then(async () => {
      hosted.call(message);
      directed(hosted, '@say late', 'agent-session-2', 'agent-2');
      expect(await hosted.result(lastCall())).toEqual({ untaken: true });
      heldBack.resolve();
    }),
  ]);
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(message.input_id);
  hosted.call(message);
  await rm(join(hosted.home, 'hold-steering'));

  expect(await hosted.result(message.input_id)).toEqual({});
  await gate(hosted, 'go');
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'steeredfirst' });
  expect(await steers(hosted)).toEqual(['@say steered']);
  await killed(hosted, 'agent-session-1', 'agent-session-2');
});

it('carries a message it gave House back unheard as it stopped once House sends it to the next Kit', async () => {
  const hosted = await claude();
  await running(hosted, '@say first\n@gate go');
  directed(hosted, '/review\n@say second');
  const waiting = lastCall();
  await settle();
  const given: unknown[] = [];
  hosted.house.route('POST', '/kit/kit-calls/results/return', ({ body }) => {
    given.push(body);
    return { drop: true };
  });

  await next(hosted, () => {
    hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
      hosted.results.push(request);
      return { body: {} };
    });
  });
  expect(given).toContainEqual({ call: waiting, untaken: true });
  hosted.call({ kind: 'message', input_id: waiting, text: '/review\n@say second', first: false });
  await gate(hosted, 'go');

  await until(() => ended(hosted)[1]);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'first' }, { text: 'second' }]);
  expect(await hosted.result(waiting)).toEqual({});
  await killed(hosted);
});

it.each([
  ['a new process after the one it began in failed', '@fail The connection was lost'],
  ['its process after its first prompt failed', '@sessionfailure overloaded The connection was lost'],
])('takes over a turn that went on in %s, with what was said of it before', async (_where, failure) => {
  const hosted = await claude();
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure }));
  await writeFile(join(hosted.home, 'unscripted'), '@say again\n@gate go\n@say  on');
  const turn = await running(hosted, '@say partial');
  await until(async () => (await prompts(hosted))[1]);
  await saying(hosted, 'again');

  await next(hosted);
  await gate(hosted, 'go');

  const end = await until(() => ended(hosted)[0]);
  expect(parts(end)).toEqual([textPart('partial'), { type: 'notice', kind: 'retry', text: 'The connection was lost (try 1 of 3)' }, textPart('again on')]);
  expect(idOf(end, 'turn')).toBe(turn);
  expect(starts(hosted)).toHaveLength(1);
  expect(await prompts(hosted)).toHaveLength(2);
  await killed(hosted);
});

it('interrupts after the restart the turn that ran on, and carries the message that waited behind it', async () => {
  const hosted = await claude();
  const turn = await running(hosted, '@say one\n@wait');
  await saying(hosted, 'one');

  await next(hosted);
  hosted.call({ kind: 'interrupt', turn_id: turn });

  await until(() => ended(hosted)[0]);
  expect(outcome(ended(hosted)[0]!.body)).toEqual({ text: 'one' });
  directed(hosted, '@say after');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'after' });
  expect((await asked(hosted)).filter((method) => method === 'session/cancel')).toHaveLength(1);
  await killed(hosted);
});

it.each([
  ['start', '/kit/turns/start', '@gate go\n@say done', async (hosted: Hosted) => gate(hosted, 'go')],
  ['end', '/kit/turns/end', '@say done', async () => {}],
])('tells House the %s of a turn it had not confirmed at the restart in the next Kit, with the turn whole', async (_act, path, text, rest) => {
  const hosted = await claude();
  const unconfirmed: Received[] = [];
  hosted.house.route('POST', path, (request) => {
    unconfirmed.push(request);
    return { drop: true };
  });
  directed(hosted, text);
  await until(() => unconfirmed[0]);

  await next(hosted, () => {
    expect(record(hosted.home)[0]!.unconfirmed).toEqual([`${path.slice('/kit/'.length)} ${idOf(unconfirmed[0]!, 'turn')}`]);
    hosted.house.route('POST', path, (request) => {
      hosted.turns.push(request);
      return { body: {} };
    });
  });
  await rest(hosted);

  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'done' });
  expect(starts(hosted).map((start) => idOf(start, 'turn'))).toEqual([idOf(end, 'turn')]);
  expect(idOf(unconfirmed[0]!, 'turn')).toBe(idOf(end, 'turn'));
  const order = hosted.house.requests.map(({ path: requested }) => requested);
  expect(order.lastIndexOf('/kit/kits/report-restart')).toBeLessThan(order.lastIndexOf(path));
  await killed(hosted);
});

it("tells House in the next Kit what followed a turn's end House had not confirmed at the restart, though House fails on that end each time", async () => {
  const hosted = await claude();
  let stores = false;
  let asked = 0;
  hosted.house.route('POST', '/kit/turns/end', () => ({ drop: true }));
  directed(hosted, '@say one');
  await until(() => hosted.house.requests.find((request) => request.path === '/kit/turns/end'));
  directed(hosted, '@say two');
  await until(async () => (await prompts(hosted)).length === 2);
  await settle();

  await next(hosted, () => {
    expect(record(hosted.home)[0]!.unconfirmed.map((name) => name.split(' ')[0])).toEqual(['turns/end', 'turns/start', 'turns/end']);
    answersEnds(hosted, (request) => {
      if (stores || !isDeepStrictEqual(outcome(request.body), { text: 'one' })) return undefined;
      asked++;
      return UNSTORED;
    });
  });

  await until(() => ended(hosted).length === 1);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'two' }]);
  expect(starts(hosted)).toHaveLength(2);
  expect(asked).toBeGreaterThanOrEqual(10);
  stores = true;
  await until(() => ended(hosted).length === 2);
  expect(outcome(ended(hosted)[1]!.body)).toEqual({ text: 'one' });
  await killed(hosted);
});

it('returns the result of a message House had not confirmed at the restart once House sends the call again, writing the message no second time', async () => {
  const hosted = await claude();
  let dropped = 0;
  hosted.house.route('POST', '/kit/kit-calls/results/return', () => {
    dropped++;
    return { drop: true };
  });
  directed(hosted, '@say done');
  const message = lastCall();
  await until(() => ended(hosted)[0] ?? (dropped > 0 ? true : undefined));
  await until(() => dropped > 0);

  await next(hosted, () => {
    hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
      hosted.results.push(request);
      return { body: {} };
    });
  });
  hosted.call({ kind: 'message', input_id: message, text: '@say done', first: false });

  expect(await hosted.result(message)).toEqual({});
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'done' });
  expect(await prompts(hosted)).toEqual(['@say done']);
  await killed(hosted);
});

it('puts an image whose upload the restart cut into the turn once, saved by the next Kit, and one saved before it no second time', async () => {
  const hosted = await claude();
  const image = emit('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: Buffer.from('slept').toString('base64') } } });
  let cut = false;
  hosted.house.route('POST', '/kit/turns/images/declare', (request) => {
    hosted.images.push(request);
    const { bytes, sha256 } = request.body as { bytes: number; sha256: string };
    if (cut) return { drop: true };
    return { body: hosted.store.declare({ bytes, sha256, path: `version-${idOf(request, 'name')}` }, 32) };
  });
  await running(hosted, `${image}\n@gate second\n${image}\n@gate go`);
  await until(() => hosted.finishes[0]);
  await until(async () => (await held(hosted)).entries.some((entry) => entry.startsWith('n') && entry.includes('"arrived"')));
  cut = true;
  await gate(hosted, 'second');
  await until(() => hosted.images[1]);

  await next(hosted, () => {
    cut = false;
  });
  await gate(hosted, 'go');

  const names = parts(await until(() => ended(hosted)[0])).map((part) => (part as { name?: string }).name);
  expect(names).toEqual(['image-1.png', 'image-2.png']);
  // The first Kit may ask for the second image again before it stops, so only the one saved before the restart is counted.
  expect(hosted.images.map((request) => idOf(request, 'name')).filter((name) => name === 'image-1.png')).toHaveLength(1);
  await killed(hosted);
});

it("keeps the bridge and the Git remote of the process it takes over at the path and port they had, so its house and git calls go on as its Session's", async () => {
  const hosted = await claude();
  const presented = appRemote(hosted.house, 'a'.repeat(40));
  await running(hosted, '@gate go\n@house search {"query":"after"}\n@git ls-remote ' + `${hosted.house.origin}/app/a_app.git`);

  await next(hosted);
  await gate(hosted, 'go');

  const [house, git] = await runs(hosted, 2);
  expect(house).toMatchObject({ status: 0, stdout: 'search answered\n', stderr: '' });
  expect(git).toMatchObject({ status: 0, stdout: expect.stringContaining('refs/heads/main') });
  expect(presented.at(-1)).toEqual({ credential: 'ahk_held', agentSession: 'agent-session-1' });
  await killed(hosted);
});

it('keeps an idle Claude Code process through the restart into a placed release, counts its idle time from the takeover, and ends it once the window passed since', async () => {
  const clock = await clocked();
  const hosted = await claude({ environment: clock.hosting.environment!, node: IDLE_END_CLOCK });
  await serveRelease(hosted, await released(PLACED));
  hosted.idleEnd(3_600);
  directed(hosted, '@say one');
  await until(() => ended(hosted)[0]);
  const [holder] = holdersOf(hosted.home);

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.kit.exited).toBe(1);
  expect(record(hosted.home)[0]).toMatchObject({ session: 'agent-session-1', turns: [], unconfirmed: [] });
  await clock.shift(50 * 60_000);
  await started(hosted);
  takenOver(hosted, 'agent-session-1');
  hosted.idleEnd(3_600);
  await clock.shift(100 * 60_000);
  // In a second the test-only Kit reads its moved clock ten times during an idle end's wait, so a process an idle end would end has ended by then.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(holdersOf(hosted.home).map(({ pid }) => pid)).toEqual([holder!.pid]);
  directed(hosted, '@say two');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'two' });
  expect((await asked(hosted)).filter((method) => method === 'session/resume')).toEqual([]);

  await clock.shift(170 * 60_000);

  await until(() => hosted.processEnds[0]);
  await noneHeld(hosted.home);
});

it('hands a running turn of a Kit to the next one at once for the release an update call placed, and the turn ends once and whole in the process it began in', async () => {
  const hosted = await claude();
  const [holder] = holdersOf(hosted.home);
  await serveRelease(hosted, await released(PLACED));
  const turn = await running(hosted, '@say one\n@gate two\n@say two\n@gate three\n@say three');
  await saying(hosted, 'one');

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.kit.exited).toBe(1);
  expect(await hosted.result('update-1')).toEqual({});
  await gate(hosted, 'two');
  await saying(hosted, 'two');
  await started(hosted);

  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'three');
  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'onetwothree' });
  expect(idOf(end, 'turn')).toBe(turn);
  expect(starts(hosted)).toHaveLength(1);
  expect(await prompts(hosted)).toHaveLength(1);
  expect(holdersOf(hosted.home).map(({ pid }) => pid)).toEqual([holder!.pid]);
  await killed(hosted);
});

it('ends for the release an update call placed only once a chat that was starting took the message that waited for it, and the next Kit goes on with its turn, the message written once', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }, { harness: CLAUDE }]);
  await opened(hosted);
  await serveRelease(hosted, await released(PLACED));
  const turn = await running(hosted, '@say one\n@gate go\n@say two');
  await saying(hosted, 'one');
  await gate(hosted, 'hold-new');
  hosted.call({ kind: 'open', session_id: 'agent-session-2', agent_id: 'agent-2' });
  const opening = lastCall();
  const hello = '@gate hi\n@say hello';
  directed(hosted, hello, 'agent-session-2', 'agent-2');
  const waiting = lastCall();
  await until(async () => (await asked(hosted)).filter((method) => method === 'session/new').length === 2);

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await rm(join(hosted.home, 'hold-new'));
  expect(await hosted.kit.exited).toBe(1);
  expect(record(hosted.home).map(({ session, turns }) => [session, turns.length])).toEqual([['agent-session-1', 1], ['agent-session-2', 1]]);
  await started(hosted);

  takenOver(hosted, 'agent-session-1', 'agent-session-2');
  const unreturned = (call: string) => !hosted.results.some((result) => idOf(result, 'call') === call);
  if (unreturned(opening)) hosted.call({ kind: 'open', input_id: opening, session_id: 'agent-session-2', agent_id: 'agent-2' });
  if (unreturned(waiting)) hosted.call({ kind: 'message', input_id: waiting, session_id: 'agent-session-2', agent_id: 'agent-2', text: hello, first: false });
  expect(await hosted.result(opening)).toEqual({ harness_session_id: expect.any(String) });
  await hosted.result(waiting);
  await gate(hosted, 'hi');
  const greeted = await until(() => ended(hosted)[0]);
  expect([idOf(greeted, 'session'), outcome(greeted.body)]).toEqual(['agent-session-2', { text: 'hello' }]);
  await gate(hosted, 'go');
  const end = await until(() => ended(hosted)[1]);
  expect([idOf(end, 'turn'), outcome(end.body)]).toEqual([turn, { text: 'onetwo' }]);
  expect(await prompts(hosted)).toEqual(['@say one\n@gate go\n@say two', hello]);
  expect(await steers(hosted)).toEqual([]);
  expect((await asked(hosted)).filter((method) => method === 'session/new')).toHaveLength(2);
  await killed(hosted, 'agent-session-1', 'agent-session-2');
});

it('leaves a chat to the next Kit with the message it wrote last, though the harness spoke by itself just before', async () => {
  const hosted = await claude();
  const [holder] = holdersOf(hosted.home);
  directed(hosted, '@later 1500 by itself\n@say first');
  await until(() => ended(hosted)[0]);
  process.kill(holder!.pid, 'SIGSTOP');
  // Two seconds let the harness speak by itself while its process holder reads nothing.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  directed(hosted, '@say hello');
  await until(() => starts(hosted)[1]);

  process.kill(hosted.kit.pid, 'SIGTERM');
  // A Kit that waits for nothing has left within a second.
  await Promise.race([hosted.kit.exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
  process.kill(holder!.pid, 'SIGCONT');
  await hosted.kit.exited;
  await started(hosted);

  takenOver(hosted, 'agent-session-1');
  await until(() => ended(hosted)[2]);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'first' }, { text: 'hello' }, { text: 'by itself' }]);
  expect(await prompts(hosted)).toEqual(['@later 1500 by itself\n@say first', '@say hello']);
  await killed(hosted);
});

it('leaves well inside twenty seconds though a process holder reads nothing', async () => {
  const hosted = await claude();
  const [holder] = holdersOf(hosted.home);
  directed(hosted, '@say first');
  await until(() => ended(hosted)[0]);
  process.kill(holder!.pid, 'SIGSTOP');

  process.kill(hosted.kit.pid, 'SIGTERM');
  const left = await Promise.race([hosted.kit.exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000))]);
  process.kill(holder!.pid, 'SIGCONT');

  expect(left).toBe(true);
  await started(hosted);
  takenOver(hosted, 'agent-session-1');
  await killed(hosted);
});

it('connects to House though a process holder still reads nothing, that chat alone not taken over', async () => {
  const hosted = await claude({ node: ['--import', fileURLToPath(new URL('./short-holder-bound.ts', import.meta.url))] });
  const [holder] = holdersOf(hosted.home);
  directed(hosted, '@say first');
  await until(() => ended(hosted)[0]);
  const harness = (await until(async () => (await hosted.adapterLog()).find(({ method }) => method === 'session/prompt'))).pid as number;
  process.kill(holder!.pid, 'SIGSTOP');

  await next(hosted);

  takenOver(hosted);
  expect(hosted.kit.stderr()).toContain('kit: Session agent-session-1 was not taken over: its process holder did not answer');
  await noneHeld(hosted.home);
  await until(() => !alive(harness));
  directed(hosted, '@say resumed');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'resumed' });
  await killed(hosted);
});

it('takes a chat over from a process holder that answers only after some seconds', async () => {
  const hosted = await claude();
  const [holder] = holdersOf(hosted.home);
  directed(hosted, '@say first');
  await until(() => ended(hosted)[0]);
  process.kill(holder!.pid, 'SIGSTOP');

  // Seven seconds stand for a process holder a loaded server keeps from running long after the next Kit reached it.
  await next(hosted, () => void setTimeout(() => process.kill(holder!.pid, 'SIGCONT'), 7_000));

  takenOver(hosted, 'agent-session-1');
  expect(holdersOf(hosted.home).map(({ pid }) => pid)).toEqual([holder!.pid]);
  directed(hosted, '@say resumed');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'resumed' });
  await killed(hosted);
});

it('ends for the release an update call placed, though a chat it waited for could not start', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }]);
  await serveRelease(hosted, await released(PLACED));
  await gate(hosted, 'hold-new');
  hosted.call({ kind: 'open' });
  const { pid } = (await until(async () => (await hosted.adapterLog()).find(({ method }) => method === 'session/new'))) as { pid: number };

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  process.kill(pid, 'SIGKILL');

  expect(await hosted.kit.exited).toBe(1);
  expect(record(hosted.home)).toEqual([]);
  await noneHeld(hosted.home);
});

it.each([
  ['hold-new', { kind: 'open' }, 'session/new'],
  ['hold-resume', { kind: 'message', text: '@say hello', first: false, harness_session_id: 'session-earlier' }, 'session/resume'],
])('ends a start whose harness never answers and that %s holds, refuses its call in words of its own, and ends for the release an update call placed', async (hold, call, method) => {
  const hosted = await hostKit([{ harness: CLAUDE }], { node: FAST_STARTS });
  await serveRelease(hosted, await released(PLACED));
  await gate(hosted, hold);
  hosted.call(call);
  const waiting = lastCall();
  await until(async () => (await asked(hosted)).includes(method));

  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.result(waiting)).toEqual({ refused: 'the Agent’s AI did not start' });
  expect(await hosted.kit.exited).toBe(1);
  expect(record(hosted.home)).toEqual([]);
  await noneHeld(hosted.home);
});

it('ends for the release an update call placed only once the harness of a failed prompt that was starting anew goes on with its turn, and hands that turn over', async () => {
  const hosted = await claude();
  await serveRelease(hosted, await released(PLACED));
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail The connection was lost' }));
  await writeFile(join(hosted.home, 'unscripted'), '@say again\n@gate go\n@say  on');
  await gate(hosted, 'hold-resume');
  const turn = await running(hosted, '@say partial');
  await until(async () => (await asked(hosted)).includes('session/resume'));

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await rm(join(hosted.home, 'hold-resume'));
  expect(await hosted.kit.exited).toBe(1);
  await started(hosted);

  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'go');
  const end = await until(() => ended(hosted)[0]);
  expect(parts(end)).toEqual([textPart('partial'), { type: 'notice', kind: 'retry', text: 'The connection was lost (try 1 of 3)' }, textPart('again on')]);
  expect(idOf(end, 'turn')).toBe(turn);
  expect(await prompts(hosted)).toHaveLength(2);
  await killed(hosted);
});

it('lets go of a running turn as House first refuses the wire of a Kit, its record written and its bridge and Git proxy closed before its placement starts, and the next one sends House whole what the harness wrote meanwhile', async () => {
  const hosted = await claude();
  const [holder] = holdersOf(hosted.home);
  const turn = await running(hosted, '@say one\n@gate two\n@say two\n@gate three\n@say three');
  await saying(hosted, 'one');

  const { left, place } = await deployed(hosted);
  await gate(hosted, 'two');
  await saying(hosted, 'two');
  place();
  await servedAgain(hosted);

  expect(left).toEqual({ handed: [expect.objectContaining({ session: 'agent-session-1', socket: holder!.socket, turns: [turn] })], connected: false, bridges: [false], remotes: [false] });
  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'three');
  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'onetwothree' });
  expect(idOf(end, 'turn')).toBe(turn);
  expect(starts(hosted)).toHaveLength(1);
  expect(await prompts(hosted)).toHaveLength(1);
  expect(holdersOf(hosted.home).map(({ pid }) => pid)).toEqual([holder!.pid]);
  await killed(hosted);
});

it('closes its Kit connection too as it lets go where House first refuses an act for its wire, before its placement starts, and the next Kit tells House the act', async () => {
  const hosted = await claude();
  const turn = await running(hosted, '@say one\n@gate two\n@say two');

  const { left, place } = await deployed(hosted, () => gate(hosted, 'two'));
  place();
  await servedAgain(hosted);

  expect(left).toMatchObject({ handed: [{ session: 'agent-session-1', turns: [], unconfirmed: [`turns/end ${turn}`] }], connected: false, bridges: [false] });
  takenOver(hosted, 'agent-session-1');
  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'onetwo' });
  expect(idOf(end, 'turn')).toBe(turn);
  await killed(hosted);
});

it('starts its placement only once it has let go, where House leaves the close of its Kit connection unanswered too', async () => {
  const hosted = await claude();
  await running(hosted, '@gate ends\n@say done');
  hosted.connection.transport.pause();
  let refusing = Infinity;

  const { left, place } = await deployed(hosted, () => {
    refusing = Date.now();
    return gate(hosted, 'ends');
  });
  const waited = Date.now() - refusing;
  place();
  await servedAgain(hosted);

  expect(left).toMatchObject({ handed: [{ session: 'agent-session-1' }], bridges: [false] });
  // The Kit waits two seconds for House to answer its close.
  expect(waited).toBeGreaterThanOrEqual(2_000);
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'done' });
  await killed(hosted);
});

it('asks House in the next Kit the question a harness raised while a refused Kit placed its release, and the answer reaches the same turn', async () => {
  const hosted = await claude();
  const turn = await running(hosted, '@gate asks\n@ask');

  const { place } = await deployed(hosted);
  await gate(hosted, 'asks');
  await until(async () => (await held(hosted)).entries.some((entry) => entry.includes('elicitation/create')));
  place();
  await servedAgain(hosted);

  const { interaction_id } = (await until(() => hosted.interactions[0])).body as { interaction_id: string };
  hosted.call({ kind: 'answer', interaction_id, response: SMALL });
  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: JSON.stringify(SMALL) });
  expect(idOf(end, 'turn')).toBe(turn);
  expect(hosted.interactions).toHaveLength(1);
  await killed(hosted);
});

it("holds a Session's house call made while a refused Kit placed its release, and answers it through the next Kit", async () => {
  const hosted = await claude();
  const query = '{"query":"meanwhile"}';
  await running(hosted, `@gate calls\n@house search ${query}\n@say after`);

  const { place } = await deployed(hosted);
  await gate(hosted, 'calls');
  await until(() => processNaming(query) !== null);
  await settle();
  expect(processNaming(query)).not.toBeNull();
  expect(hosted.mcp.filter(({ body }) => JSON.stringify(body).includes('meanwhile'))).toEqual([]);
  place();
  await servedAgain(hosted);

  expect((await runs(hosted, 1))[0]).toMatchObject({ status: 0, stdout: 'search answered\n', stderr: '' });
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'after' });
  await killed(hosted);
});

it.each([
  ['records_append', '{"body":"hello"}'],
  ['update', '{"changes":[{"op":"write","path":"rooms/garden/plan.md","content":"# Plan"}]}'],
])("sends a Session's house %s its Kit had under way as it stopped again through the next Kit, as the same operation", async (tool, args) => {
  const hosted = await claude();
  let calls = 0;
  const answer = { content: [{ type: 'text' as const, text: 'settled' }] };
  hosted.tools[tool] = () => (++calls === 1 ? new Promise<never>(() => undefined) : answer);
  await running(hosted, `@house ${tool} ${args}\n@say after`);
  const sent = () => hosted.mcp.map(({ body }) => body as McpCall).filter(({ params }) => params.name === tool);
  await until(() => sent().length === 1);

  await next(hosted);

  expect((await runs(hosted, 1))[0]).toMatchObject({ status: 0, stdout: 'settled\n', stderr: '' });
  const operations = sent().map(({ params }) => params._meta['agents.house/agent-operation']);
  expect(operations).toEqual([expect.any(String), operations[0]]);
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'after' });
  await killed(hosted);
});

it('sends a write its Kit had under way as it stopped again from the version it began with, though another came meanwhile', async () => {
  const hosted = await claude();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  expect((await rooms.download([notes])).status).toBe(0);
  const base = notes.revision('a.md');
  const update = hosted.tools.update!;
  let calls = 0;
  hosted.tools.update = (args, request) => (++calls === 1 ? new Promise<never>(() => undefined) : update(args, request));
  const change = { op: 'write', path: `${notes.root}/a.md`, content: 'a, written here\n' };
  await running(hosted, `@house update ${JSON.stringify({ changes: [change] })}`);
  const sent = () => hosted.mcp.map(({ body }) => body as McpCall).filter(({ params }) => params.name === 'update');
  await until(() => sent().length === 1);

  await next(hosted, () => void notes.put('a.md', 'a, from another\n'));
  await runs(hosted, 1);

  const bases = sent().map(({ params }) => (params.arguments!.changes as { base?: string }[])[0]!.base);
  expect(bases).toEqual([base, base]);
  await killed(hosted);
});

it('leaves its Session processes running and stays offline while its placement fails, writing its record no second time, and hands over once it places the release', async () => {
  const hosted = await claude({ node: FAST_PLACEMENTS });
  const turn = await running(hosted, '@say one\n@gate two\n@say two\n@gate three\n@say three');
  await saying(hosted, 'one');
  const openings = () => hosted.house.requests.filter(({ method }) => method === 'UPGRADE').length;
  const offline = () => hosted.kit.stderr().split(' stays offline and tries again').length - 1;

  const { building, left, place } = await deployed(hosted, undefined, false);
  const refused = openings();
  place();
  await until(() => offline() > 0);
  await gate(hosted, 'two');
  await saying(hosted, 'two');
  const tried = offline();
  await until(() => offline() > tried);
  expect(record(hosted.home)).toEqual(left.handed);
  expect(openings()).toBe(refused);
  expect(holdersOf(hosted.home)).toHaveLength(1);
  building.answers = true;
  await servedAgain(hosted);

  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'three');
  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'onetwothree' });
  expect(idOf(end, 'turn')).toBe(turn);
  await killed(hosted);
});

it('prompts no harness again where House refused the wire of its Kit while the process of a failed prompt was starting anew, and hands that turn to no next Kit', async () => {
  const hosted = await claude();
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail The connection was lost' }));
  await gate(hosted, 'hold-resume');
  await running(hosted, '@say partial');
  await until(async () => (await asked(hosted)).includes('session/resume'));

  const { left, place } = await deployed(hosted);
  await rm(join(hosted.home, 'hold-resume'));
  await settle();
  place();
  await servedAgain(hosted);

  expect(left.handed).toEqual([]);
  expect(await prompts(hosted)).toEqual(['@say partial']);
  takenOver(hosted);
  expect(ended(hosted)).toEqual([]);
  await noneHeld(hosted.home);
});

it('hands a running turn on where its supervisor stops an offline Kit and starts the same release again, which House refuses too', async () => {
  const hosted = await claude();
  const turn = await running(hosted, '@say one\n@gate two\n@say two\n@gate three\n@say three');
  await saying(hosted, 'one');
  const { building, left, place } = await deployed(hosted, undefined, false);
  place();
  await until(() => hosted.kit.stderr().includes(' stays offline and tries again'));
  await stopped(hosted);
  expect(record(hosted.home)).toEqual(left.handed);
  await gate(hosted, 'two');
  await saying(hosted, 'two');
  building.answers = true;

  hosted.kit = runKit(['resident'], hosted.environment, hosted.node);
  await servedAgain(hosted);

  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'three');
  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'onetwothree' });
  expect(idOf(end, 'turn')).toBe(turn);
  expect(starts(hosted)).toHaveLength(1);
  await killed(hosted);
});

async function moveWorkspace(hosted: Hosted): Promise<{ status: number | null; refusal: string }> {
  const moving = runKit(['settings', 'workspace', join(await temporaryDirectory(), 'workspace')], { HOME: accountOf(hosted.home) });
  const status = await moving.exited;
  return { status, refusal: moving.stderr() };
}

it('ends the idle Session process a refused Kit let go where its credential is gone, handing none over', async () => {
  const hosted = await claude();
  await until(() => hosted.idles.length > 1);
  const { left, place } = await deployed(hosted, undefined, false);
  expect(left.handed).toHaveLength(1);
  place();
  await until(() => hosted.kit.stderr().includes(' stays offline and tries again'));
  expect(holdersOf(hosted.home)).toHaveLength(1);

  await rm(join(hosted.home, 'credential.json'));

  expect(await hosted.kit.exited).toBe(1);
  await noneHeld(hosted.home);
  expect(await readFile(join(hosted.home, 'planned-restart'), 'utf8')).toBe('');
});

it('refuses to move the workspace while an idle Session process a refused Kit let go is out, since its harness may start a turn no Kit reads, and hands it over', async () => {
  const hosted = await claude({ node: FAST_PLACEMENTS });
  await until(() => hosted.idles.length > 1);
  const { building, left, place } = await deployed(hosted, undefined, false);
  place();
  await until(() => hosted.kit.stderr().includes(' stays offline and tries again'));

  const moving = await moveWorkspace(hosted);

  expect(moving).toEqual({ status: 1, refusal: expect.stringContaining('an Agent is working; change the workspace once its turn ends') });
  expect(record(hosted.home)).toEqual(left.handed);
  expect(holdersOf(hosted.home)).toHaveLength(1);
  building.answers = true;
  await servedAgain(hosted);
  takenOver(hosted, 'agent-session-1');
  await killed(hosted);
});

it('moves the workspace of an offline refused Kit that let no Session process go, though a turn was open as House refused it', async () => {
  const hosted = await claude();
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail The connection was lost' }));
  await gate(hosted, 'hold-resume');
  await running(hosted, '@say partial');
  await until(async () => (await asked(hosted)).includes('session/resume'));
  const { left, place } = await deployed(hosted, undefined, false);
  expect(left.handed).toEqual([]);
  place();
  await until(() => hosted.kit.stderr().includes(' stays offline and tries again'));

  expect(await moveWorkspace(hosted)).toEqual({ status: 0, refusal: '' });

  expect(await hosted.kit.exited).toBe(1);
  await noneHeld(hosted.home);
});

it.each([
  ['a credential House rejects', async (hosted: Hosted) => hosted.connection.close(1008, 'credential_rejected')],
  [
    'house logout',
    async (hosted: Hosted) => {
      hosted.house.route('POST', '/kit/kits/log-out', () => ({ body: {} }));
      await runKit(['logout'], { HOME: accountOf(hosted.home) }).exited;
    },
  ],
  [
    'a workspace move',
    async (hosted: Hosted) => {
      await until(() => hosted.idles.length > 1);
      await moveWorkspace(hosted);
    },
  ],
])('ends every Session process at %s, handing none over', async (_end, end) => {
  const hosted = await claude();
  const [{ pid }] = [await held(hosted)];
  expect(alive(pid)).toBe(true);

  await end(hosted);

  expect(await hosted.kit.exited).toBe(1);
  await noneHeld(hosted.home);
  expect(await readFile(join(hosted.home, 'planned-restart'), 'utf8')).toBe('');
});

it('ends at its next start the process a crash left under a holder no record names, whose turn it leaves House to fail', async () => {
  const hosted = await claude();
  await running(hosted, '@gate go');
  const [{ pid }] = [await held(hosted)];

  await hosted.restart(async () => expect(alive(pid)).toBe(true));

  expect(restartReports(hosted.house)).toEqual([{}, {}]);
  expect(ended(hosted)).toEqual([]);
  await noneHeld(hosted.home);
});

async function listening(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  onTestFinished(() => void server.close());
}

async function rewritten(hosted: Hosted, change: (handed: HandedOver) => Partial<HandedOver>): Promise<void> {
  const handed = record(hosted.home).map((one) => (one.session === 'agent-session-1' ? { ...one, ...change(one) } : one));
  await writeFile(join(hosted.home, 'planned-restart'), JSON.stringify(handed));
}

function logOf(hosted: Hosted, handed: HandedOver): string {
  return holdersOf(hosted.home).find(({ socket }) => socket === handed.socket)!.log;
}

it.each<[string, (hosted: Hosted, handed: HandedOver) => Promise<void>, string]>([
  ['a process holder that is gone', async (hosted, { socket }) => process.kill(holdersOf(hosted.home).find((holder) => holder.socket === socket)!.pid, 'SIGKILL') && undefined, 'was not taken over'],
  ['a process holder of another interface version', (hosted) => rewritten(hosted, () => ({ interface: 2 })), 'its process holder speaks interface 2, and this Kit 1'],
  ['a log the Kit cannot open', (hosted, handed) => chmod(logOf(hosted, handed), 0o000), 'EACCES'],
  ['a process holder that ends as its log is read', dying, 'the process that held the harness ended'],
  ['a log with a line that is no entry', (hosted, handed) => brokenLine(logOf(hosted, handed), (text) => text.indexOf('\n<')), 'its process holder’s log holds a line that is no entry'],
  ['a log with a line that is no entry past what the earlier Kit read of it', saidMore, 'its process holder’s log holds a line that is no entry'],
  ['a log that ends before what the earlier Kit read of it', (hosted) => rewritten(hosted, ({ acted }) => ({ acted: acted + 10_000 })), 'its process holder’s log ends before what the earlier Kit read of it'],
  ['a bridge path something else holds', (_hosted, { bridge }) => mkdir(bridge), 'EISDIR'],
  ['a Git port another process listens at', (_hosted, { git_port }) => listening(git_port), 'EADDRINUSE'],
])('ends the process and its holder at %s, that Session alone, and takes the other over', async (_failure, failing, cause) => {
  const hosted = await pair();
  await running(hosted, CUT);
  const turn = await running(hosted, '@say one\n@gate go\n@say two', 'agent-session-2', 'agent-2');
  const harness = (await until(async () => (await hosted.adapterLog()).find(({ text }) => text === CUT))).pid as number;

  await next(hosted, () => failing(hosted, record(hosted.home).find(({ session }) => session === 'agent-session-1')!));

  takenOver(hosted, 'agent-session-2');
  expect(hosted.kit.stderr()).toContain('kit: Session agent-session-1 was not taken over: ');
  expect(hosted.kit.stderr()).toContain(cause);
  await until(() => holdersOf(hosted.home).length === 1);
  await until(() => !alive(harness));
  await gate(hosted, 'go');
  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'onetwo' });
  expect(idOf(end, 'turn')).toBe(turn);
  directed(hosted, '@say resumed');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'resumed' });
  await killed(hosted, 'agent-session-1', 'agent-session-2');
});

async function brokenLine(log: string, found: (text: string) => number): Promise<void> {
  const text = await readFile(log, 'utf8');
  const at = found(text) + 1;
  await writeFile(log, `${text.slice(0, at)}?${text.slice(at + 1)}`);
}

async function saidMore(hosted: Hosted, handed: HandedOver): Promise<void> {
  const log = logOf(hosted, handed);
  await gate(hosted, 'more');
  await until(async () => (await readFile(log, 'utf8')).includes('"text":"more"'));
  await brokenLine(log, (text) => text.lastIndexOf('\n<'));
}

async function dying(hosted: Hosted, handed: HandedOver): Promise<void> {
  const { pid, log } = holdersOf(hosted.home).find(({ socket }) => socket === handed.socket)!;
  process.kill(pid, 'SIGKILL');
  await until(() => !alive(pid));
  const holder = spawn(process.execPath, [fileURLToPath(new URL('./dying-holder.ts', import.meta.url)), handed.socket, log], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(holder.stdout, 'data');
}

it('times what a Session says after its takeover failed half way by the clock, not by the log it was reading', async () => {
  const hosted = await claude();
  await running(hosted, '@say one\n@wait');
  await saying(hosted, 'one');

  await next(hosted, async () => {
    const { log } = await held(hosted);
    await writeFile(log, (await readFile(log, 'utf8')).replace('{"turn":', '{"TURN":'));
  });
  const back = Date.now();
  directed(hosted, '@say resumed');

  const [resumed] = parts(await until(() => ended(hosted)[0]));
  expect(hosted.kit.stderr()).toContain('kit: Session agent-session-1 was not taken over: ');
  expect(resumed).toEqual(textPart('resumed'));
  expect(Date.parse((resumed as { at: string }).at)).toBeGreaterThanOrEqual(back);
  await killed(hosted);
});

const OTHERS = [CODEX, GROK];

function call(update: Record<string, unknown>): string {
  return emit('session/update', { update: { toolCallId: 'call-tests', ...update } });
}

const TOOL_CALL = [
  '@say Running the tests.',
  call({ sessionUpdate: 'tool_call', title: 'npm test', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' }, _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute' } } }),
  '@gate tests-end',
  call({ sessionUpdate: 'tool_call_update', status: 'completed' }),
  '@note They pass.',
  '@gate turn-ends',
  '@note Done.',
].join('\n');

it.each(OTHERS)('hands a running %s turn over the stop of its supervisor in the middle of a tool call to the next Kit, and again to the one after, its whole content in House once, its prompt written once', async (kind) => {
  const hosted = await hostedOn(kind);
  const [holder] = holdersOf(hosted.home);
  const turn = await running(hosted, TOOL_CALL);
  await saying(hosted, 'Running the tests.');
  const process = (await hosted.adapterLog()).findLast(({ method }) => method === 'session/prompt')!.pid as number;

  await next(hosted, async () => {
    expect(record(hosted.home)).toMatchObject([{ session: 'agent-session-1', turns: [turn], route: { harness: kind } }]);
    await gate(hosted, 'tests-end');
    await saying(hosted, 'pass.');
    expect(alive(process)).toBe(true);
  });
  takenOver(hosted, 'agent-session-1');
  await next(hosted);
  takenOver(hosted, 'agent-session-1');
  hosted.watch(true);
  await until(() => operations(hosted).length === 3);
  await gate(hosted, 'turn-ends');

  await until(() => ended(hosted)[0]);
  await settle();
  expect(ended(hosted).map((end) => idOf(end, 'turn'))).toEqual([turn]);
  const [said, counted, rest] = parts(ended(hosted)[0]!);
  expect([said, counted]).toEqual([textPart('Running the tests.'), { ...COUNTED, commands: 1, other: 0 }]);
  expect(parts(ended(hosted)[0]!).slice(2).map((part) => (part as { text: string }).text).join('').replace(/\s/gu, '')).toBe('Theypass.Done.');
  expect(rest).toMatchObject({ type: 'text' });
  expect(starts(hosted)).toHaveLength(1);
  expect((await asked(hosted)).filter((method) => ['session/new', 'session/resume', 'session/prompt', 'session/cancel'].includes(method))).toEqual(['session/new', 'session/prompt']);
  expect(holdersOf(hosted.home).map(({ pid }) => pid)).toEqual([holder!.pid]);
  await killed(hosted);
  await until(() => !alive(process));
});

it.each([
  [CODEX, '@ask', SMALL],
  [CODEX, '@question', { action: 'accept', content: { colour: 'green' } }],
  [GROK, '@ask', SMALL],
])('answers after the restart what a %s turn asked with %s before it, which reaches the same turn, House asked once', async (kind, question, response) => {
  const hosted = await hostedOn(kind);
  const turn = await running(hosted, `@say one\n${question}`);
  const { interaction_id } = (await until(() => hosted.interactions[0])).body as { interaction_id: string };

  await next(hosted);
  takenOver(hosted, 'agent-session-1');
  hosted.call({ kind: 'answer', interaction_id, response });

  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: `one${JSON.stringify(response)}` });
  expect(idOf(end, 'turn')).toBe(turn);
  expect(hosted.interactions).toHaveLength(1);
  await killed(hosted);
});

it("answers in Grok Build's own form after the restart the question it asked in that form before it, and takes one answered before it as answered", async () => {
  const hosted = await hostedOn(GROK);
  await running(hosted, '@asked grok-question\n@gate second\n@asked grok-question\n@say after');
  const [question] = Object.keys(((await until(() => hosted.interactions[0])).body as { request: { params: { requestedSchema: { properties: object } } } }).request.params.requestedSchema.properties);
  const answer = (at: number, value: string) =>
    hosted.call({ kind: 'answer', interaction_id: idOf(hosted.interactions[at]!, 'interaction_id'), response: { action: 'accept', content: { [question!]: value } } });
  const answers = async () => (await hosted.adapterLog()).filter((entry) => 'replayed' in entry).map(({ answered }) => answered);
  answer(0, 'first');
  await until(async () => (await answers())[0]);
  await gate(hosted, 'second');
  await until(() => hosted.interactions[1]);

  await next(hosted);
  takenOver(hosted, 'agent-session-1');
  answer(1, 'second');

  await until(() => ended(hosted)[0]);
  expect(await answers()).toEqual(['first', 'second'].map((value) => ({ outcome: 'accepted', answers: { [question!]: value } })));
  expect(hosted.interactions).toHaveLength(2);
  await killed(hosted);
});

it.each([CLAUDE, ...OTHERS])('takes over a %s Session whose harness had asked, in no turn, what the Kit does not serve, and starts no turn for it', async (kind) => {
  const hosted = await hostedOn(kind);
  directed(hosted, '@say one\n@unprompted 100 @ping');
  await until(async () => (await hosted.adapterLog()).find((entry) => 'pinged' in entry));

  await next(hosted);

  takenOver(hosted, 'agent-session-1');
  directed(hosted, '@say two');
  await until(() => ended(hosted)[1]);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'one' }, { text: 'two' }]);
  expect(starts(hosted)).toHaveLength(2);
  await killed(hosted);
});

const TERMINAL = fileURLToPath(new URL('./fixtures/work/codex-terminal.jsonl', import.meta.url));
const TERMINAL_LINES = readFileSync(TERMINAL, 'utf8').trim().split('\n');
const TERMINAL_END = TERMINAL_LINES.findLastIndex((line) => line.includes('"item/completed"'));

function lastActivity(hosted: Hosted): unknown {
  const activity = hosted.house.connections.at(-1)!.oneWayCalls.filter(({ type }) => type === 'activity').at(-1);
  return activity === undefined ? undefined : { turn: activity.turn, background: activity.background };
}

const WORKING = { turn: 'ended', background: true };
const RESTING = { turn: 'ended', background: false };

const LEFT_RUNNING: Record<string, { opens: string; closes: string; closed: string }> = {
  [CODEX]: { opens: `@stream ${TERMINAL} 0 ${TERMINAL_END}`, closes: `@stream ${TERMINAL} ${TERMINAL_END}`, closed: TERMINAL_LINES.at(-1)! },
  [GROK]: { opens: '@job task-1', closes: '@jobdone task-1', closed: '"_x.ai/task_completed"' },
};

it.each([
  [CODEX, 'after the next Kit started', async (hosted: Hosted, ends: () => Promise<void>) => next(hosted).then(() => until(() => isDeepStrictEqual(lastActivity(hosted), WORKING))).then(ends)],
  [CODEX, 'while no Kit was attached', next],
  [GROK, 'after the next Kit started', async (hosted: Hosted, ends: () => Promise<void>) => next(hosted).then(() => until(() => isDeepStrictEqual(lastActivity(hosted), WORKING))).then(ends)],
  [GROK, 'while no Kit was attached', next],
])('reads a command a %s process left running before the restart, and ended %s, as work until it ended', async (kind, _when, restarted) => {
  const { opens, closes, closed } = LEFT_RUNNING[kind]!;
  const hosted = await hostedOn(kind);
  directed(hosted, `${opens}\n@say one\n@unprompted 100 @gate go;${closes}`);
  await until(() => ended(hosted)[0]);
  await until(() => isDeepStrictEqual(lastActivity(hosted), WORKING));

  await restarted(hosted, async () => {
    await gate(hosted, 'go');
    await until(async () => (await held(hosted)).entries.some((entry) => /^[(<]/u.test(entry) && entry.includes(closed)));
  });

  takenOver(hosted, 'agent-session-1');
  await until(() => isDeepStrictEqual(lastActivity(hosted), RESTING));
  expect(ended(hosted)).toHaveLength(1);
  expect(starts(hosted)).toHaveLength(1);
  await killed(hosted);
});

it('reads a Codex process whose turn ended before the restart as one that rests, and its next turn as one of the same process', async () => {
  const hosted = await hostedOn(CODEX);
  directed(hosted, '@say one');
  await until(() => ended(hosted)[0]);
  await until(() => isDeepStrictEqual(lastActivity(hosted), RESTING));

  await next(hosted);

  takenOver(hosted, 'agent-session-1');
  await until(() => isDeepStrictEqual(lastActivity(hosted), RESTING));
  directed(hosted, '@say two');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'two' });
  expect((await asked(hosted)).filter((method) => method === 'session/resume')).toEqual([]);
  await killed(hosted);
});

it.each([
  ['after', async (hosted: Hosted, answers: () => Promise<void>) => next(hosted).then(answers)],
  ['before', async (hosted: Hosted, answers: () => Promise<void>) => next(hosted, answers)],
])("takes the answer to a request the earlier Kit had open on Codex's stream, given %s the next Kit starts, and asks it no second time", async (_when, restarted) => {
  const hosted = await hostedOn(CODEX);
  await gate(hosted, 'hold-queue');
  const queue = fileURLToPath(new URL('./fixtures/work/codex-queue.jsonl', import.meta.url));
  const changed = readFileSync(queue, 'utf8').trim().split('\n').findIndex((line) => line.includes('"thread/queue/changed"'));
  directed(hosted, `@stream ${queue} ${changed} ${changed + 1}\n@say one`);
  await until(() => ended(hosted)[0]);
  const lists = async () => (await held(hosted)).entries.filter((entry) => entry.startsWith(')') && entry.includes('thread/queue/list'));
  expect(await lists()).toHaveLength(1);
  await until(() => isDeepStrictEqual(lastActivity(hosted), WORKING));

  await restarted(hosted, async () => {
    await rm(join(hosted.home, 'hold-queue'));
    await until(async () => (await held(hosted)).entries.some((entry) => entry.startsWith('(') && entry.includes('"nextCursor"')));
  });

  takenOver(hosted, 'agent-session-1');
  await until(() => isDeepStrictEqual(lastActivity(hosted), RESTING));
  expect(await lists()).toHaveLength(1);
  await killed(hosted);
});

it("ends once, after the restart, a Codex turn whose end the earlier Kit had heard and still held for what Codex's stream was to say before it", async () => {
  const hosted = await hostedOn(CODEX);
  const turn = await running(hosted, '@say whole\n@stall');
  await saying(hosted, 'whole');
  const stalled = (await hosted.adapterLog()).findLast((entry) => entry.appServer !== undefined)!.appServer as number;
  await until(async () => (await held(hosted)).entries.some((entry) => entry.startsWith('<') && entry.includes('"stopReason"')));
  await settle();
  expect(ended(hosted)).toEqual([]);

  await next(hosted);
  takenOver(hosted, 'agent-session-1');
  await settle();
  expect(ended(hosted)).toEqual([]);
  process.kill(stalled, 'SIGCONT');

  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'whole' });
  expect(idOf(end, 'turn')).toBe(turn);
  await until(() => isDeepStrictEqual(lastActivity(hosted), RESTING));
  expect(ended(hosted)).toHaveLength(1);
  await killed(hosted);
});

it('ends as it ended a Codex turn that ended while no Kit was attached, its process gone since', async () => {
  const hosted = await hostedOn(CODEX);
  const turn = await running(hosted, '@say one\n@gate go\n@say two\n@unprompted 100 @exit 3');
  await saying(hosted, 'one');

  await next(hosted, async () => {
    await gate(hosted, 'go');
    await until(async () => (await held(hosted)).entries.at(-1)!.startsWith('x') || undefined);
  });

  const end = await until(() => ended(hosted)[0]);
  expect(outcome(end.body)).toEqual({ text: 'onetwo' });
  expect(idOf(end, 'turn')).toBe(turn);
  await noneHeld(hosted.home);
  directed(hosted, '@say again');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'again' });
  await killed(hosted);
});

it('takes over the turn a Codex steer started, once, with the message that started it', async () => {
  const hosted = await hostedOn(CODEX);
  await running(hosted, '@gate go\n@say first');
  await gate(hosted, 'hold-steering');
  directed(hosted, '@say steered\n@gate on');
  await until(async () => (await steers(hosted))[0]);
  await gate(hosted, 'go');
  await until(() => ended(hosted)[0]);
  await rm(join(hosted.home, 'hold-steering'));
  await until(() => starts(hosted)[1]);
  await saying(hosted, 'steered');

  await next(hosted);
  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'on');

  await until(() => ended(hosted)[1]);
  expect(ended(hosted).map((end) => outcome(end.body))).toEqual([{ text: 'first' }, { text: 'steered' }]);
  expect(starts(hosted).map((start) => idOf(start, 'turn'))).toEqual(ended(hosted).map((end) => idOf(end, 'turn')));
  expect(await steers(hosted)).toHaveLength(1);
  await killed(hosted);
});

it.each<[string, string, (hosted: Hosted, handed: HandedOver) => Promise<void>]>([
  [CODEX, 'process holder is gone', async (hosted, { socket }) => process.kill(holdersOf(hosted.home).find((holder) => holder.socket === socket)!.pid, 'SIGKILL') && undefined],
  [CODEX, 'log the Kit cannot open', (hosted, handed) => chmod(logOf(hosted, handed), 0o000)],
  [GROK, 'log the Kit cannot open', (hosted, handed) => chmod(logOf(hosted, handed), 0o000)],
])('ends a %s process whose %s, with all it started, takes the other Session over, and resumes at the next message', async (kind, _failure, failing) => {
  const hosted = await hostKit([{ harness: kind }, { harness: CLAUDE }]);
  await opened(hosted);
  await opened(hosted, 'agent-session-2', 'agent-2');
  await running(hosted, CUT);
  await running(hosted, '@gate go\n@say on', 'agent-session-2', 'agent-2');
  const harness = (await until(async () => (await hosted.adapterLog()).find(({ text }) => text === CUT))).pid as number;

  await next(hosted, () => failing(hosted, record(hosted.home).find(({ session }) => session === 'agent-session-1')!));

  takenOver(hosted, 'agent-session-2');
  await until(() => holdersOf(hosted.home).length === 1);
  await until(() => !alive(harness));
  expect(await streamsOf(hosted.home)).toEqual([]);
  await gate(hosted, 'go');
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'on' });
  directed(hosted, '@say resumed');
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'resumed' });
  await killed(hosted, 'agent-session-1', 'agent-session-2');
  expect(await streamsOf(hosted.home)).toEqual([]);
});

function sessionUpdate(update: Record<string, unknown>): string {
  return emit('session/update', { update });
}

const EARLIER_JOB = sessionUpdate({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'job-1', name: 'job-1', taskType: 'shell', canStop: true });
const EARLIER_HELPER = sessionUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-helper', title: 'Look', kind: 'think', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } });

// What House has answered of the Session's turns, in the order it came, each turn by the order its start or end first came.
function answered(hosted: Hosted): string[] {
  const turns: string[] = [];
  return hosted.turns.flatMap((received) => {
    if (received.path !== '/kit/turns/start' && received.path !== '/kit/turns/end') return [];
    const turn = idOf(received, 'turn');
    if (!turns.includes(turn)) turns.push(turn);
    return [`${received.path.slice('/kit/turns/'.length)} ${turns.indexOf(turn) + 1}`];
  });
}

// House leaves the named request on this path without an answer, and answers every other.
function leftUnanswered(hosted: Hosted, path: 'turns/start' | 'turns/end' | 'agent_update.session_ask', nth: number): Received[] {
  let asked = 0;
  const left: Received[] = [];
  hosted.house.route('POST', `/kit/${path}`, (request) => {
    if (++asked === nth) {
      left.push(request);
      return new Promise<never>(() => undefined);
    }
    (path === 'agent_update.session_ask' ? hosted.interactions : hosted.turns).push(request);
    return { body: {} };
  });
  return left;
}

async function retriedOnANewProcess(hosted: Hosted, first: string): Promise<void> {
  const before = (await prompts(hosted)).length;
  hosted.call({ kind: 'message', text: first, first: false });
  await until(async () => (await prompts(hosted)).length === before + 1);
  await until(async () => (await held(hosted)).entries.some((entry) => entry.includes('"stopReason"')));
  await settle();
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  await writeFile(join(hosted.home, 'unscripted'), '@say going on\n@gate restarted\n@say done');
  hosted.call({ kind: 'message', text: '@say again', first: false });
  await until(async () => (await prompts(hosted)).length === before + 3);
  await settle();
}

async function takenOverAndEnded(hosted: Hosted): Promise<void> {
  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'restarted');
  await until(() => new Set(answered(hosted).filter((one) => one.startsWith('end'))).size === 2);
  await settle();
}

it.each([
  ['a background job', EARLIER_JOB, (turn: Received) => (turn.body as { content: Turn }).content.jobs?.map(({ key, state }) => [key, state]), [['job-1', 'ended']]],
  ['a sub-agent', EARLIER_HELPER, (turn: Received) => (turn.body as { content: Turn }).content.subagents?.map(({ key, state }) => [key, state]), [['call-helper', 'ended']]],
])('takes over a turn retried on a new process where House had not answered that %s of the process before it ended, and tells House that end', async (_what, begins, told, expected) => {
  const hosted = await claude();
  hosted.backgroundKept = () => new Promise<never>(() => undefined);
  await retriedOnANewProcess(hosted, `${begins}\n@say launched`);
  await until(() => hosted.background.length === 1);

  await next(hosted, () => (hosted.backgroundKept = () => ({ body: {} })));
  await takenOverAndEnded(hosted);

  expect(hosted.background.map((sent) => [idOf(sent, 'turn'), told(sent)])).toEqual(Array(2).fill([idOf(ended(hosted)[0]!, 'turn'), expected]));
  expect(answered(hosted)).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  await killed(hosted);
});

it('takes over the turn after one whose failed prompt was tried again on a new process and stopped before it went on there', async () => {
  const hosted = await claude();
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail The connection was lost' }));
  await gate(hosted, 'hold-resume');
  const stopping = await running(hosted, '@say before');
  await until(async () => (await asked(hosted)).includes('session/resume'));
  hosted.call({ kind: 'interrupt', turn_id: stopping });
  await rm(join(hosted.home, 'hold-resume'));
  await until(() => ended(hosted).length === 1);
  directed(hosted, '@say one\n@gate go\n@say  two');
  await saying(hosted, 'one');
  expect((await held(hosted)).entries.some((entry) => entry.includes(JSON.stringify({ stopped: stopping })))).toBe(true);

  await next(hosted);

  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'go');
  await until(() => ended(hosted).length === 2);
  expect(parts(ended(hosted)[1]!)).toEqual([textPart('one two')]);
  await killed(hosted);
});

it('takes over a turn retried on a new process where House had not answered its start, and tells House the start before its end', async () => {
  const hosted = await claude();
  const left = leftUnanswered(hosted, 'turns/start', 2);
  await retriedOnANewProcess(hosted, '@say launched');
  expect(left).toHaveLength(1);

  await next(hosted);
  await takenOverAndEnded(hosted);

  expect(answered(hosted)).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  expect(idOf(ended(hosted)[1]!, 'turn')).toBe(idOf(left[0]!, 'turn'));
  expect(outcome(ended(hosted)[1]!.body)).toEqual({ text: 'againgoing ondone' });
  await killed(hosted);
});

it('takes over a turn retried on a new process where House had answered nothing since the start of the turn before it, and tells House both turns and the job of the earlier one, in their order', async () => {
  const hosted = await claude();
  const left = leftUnanswered(hosted, 'turns/start', 1);
  await retriedOnANewProcess(hosted, `${EARLIER_JOB}\n@say launched`);
  expect(left).toHaveLength(1);
  expect(ended(hosted)).toEqual([]);

  await next(hosted);
  await takenOverAndEnded(hosted);
  await until(() => hosted.background.length > 0);

  expect(answered(hosted)).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  expect(idOf(ended(hosted)[0]!, 'turn')).toBe(idOf(left[0]!, 'turn'));
  expect(outcome(ended(hosted)[0]!.body)).toEqual({ text: 'launched' });
  expect((hosted.background.at(-1)!.body as { content: Turn }).content.jobs?.map(({ key, state }) => [key, state])).toEqual([['job-1', 'ended']]);
  await killed(hosted);
});

it('takes over a turn retried on a new process where House had not answered a question of the process before it, which it asks no second time', async () => {
  const hosted = await claude();
  const left = leftUnanswered(hosted, 'agent_update.session_ask', 1);
  await retriedOnANewProcess(hosted, '@abandon 100\n@say launched');
  expect(left).toHaveLength(1);

  await next(hosted);
  await takenOverAndEnded(hosted);

  expect(hosted.interactions).toEqual([]);
  expect(answered(hosted)).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  await killed(hosted);
});

const SLEPT = sessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: Buffer.from('slept').toString('base64') } });

function declared(hosted: Hosted, request: Received): { body: unknown } {
  const { bytes, sha256 } = request.body as { bytes: number; sha256: string };
  return { body: hosted.store.declare({ bytes, sha256, path: `version-${idOf(request, 'name')}` }, 32) };
}

async function noted(hosted: Hosted, key: string): Promise<void> {
  await until(async () => (await held(hosted)).entries.some((entry) => entry.startsWith('n') && entry.includes(`"${key}"`)));
}

it.each<[string, 'turns/start' | 'turns/end', number]>([
  ['the end of the turn before it', 'turns/end', 1],
  ['its start', 'turns/start', 2],
])('takes over no turn retried on a new process where House had not answered %s and the record of an earlier Kit does not say what it was', async (_what, path, nth) => {
  const hosted = await claude();
  const left = leftUnanswered(hosted, path, nth);
  await retriedOnANewProcess(hosted, '@say launched');
  expect(left).toHaveLength(1);

  await next(hosted, () => rewritten(hosted, () => ({ unanswered: undefined })));
  await until(() => restartReports(hosted.house)[0]);

  takenOver(hosted);
  await noneHeld(hosted.home);
});

it('takes over a turn where the record of an earlier Kit names an unanswered question the log does not lead to', async () => {
  const hosted = await claude();
  const turn = await running(hosted, '@gate restarted\n@say done');

  await next(hosted, () => rewritten(hosted, () => ({ unconfirmed: ['agent_update.session_ask gone'] })));
  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'restarted');

  expect(idOf(await until(() => ended(hosted)[0]), 'turn')).toBe(turn);
  await killed(hosted);
});

function notedEarlier(line: string): string {
  if (!line.startsWith('n')) return line;
  const at = line.indexOf('{');
  const note = JSON.parse(line.slice(at)) as { state?: Record<string, unknown>; continues?: string; parts?: { type: string }[] };
  if (note.state !== undefined) note.state = { ...note.state, suggestion: undefined, mode: 'plan' };
  if (note.continues !== undefined) {
    const spoken = note.parts!.map((part) => (part.type === 'text' ? { ...part, text: 'partial' } : part));
    note.parts = [{ type: 'notice', kind: 'mode', text: 'plan' }, ...spoken] as { type: string }[];
  }
  return `${line.slice(0, at)}${JSON.stringify(note)}`.padEnd(line.length);
}

it("reads each whole line of a harness double's log while the double writes the next one", async () => {
  const hosted = await claude();
  await running(hosted, '@wait');
  const written = await hosted.adapterLog();

  await appendFile(join(hosted.home, 'adapter.log'), '{"kind":"claude-agent-acp","method":"session/pro');

  expect(written.length).toBeGreaterThan(0);
  expect(await hosted.adapterLog()).toEqual(written);
});

it('takes over a turn an earlier Kit noted with a mode, and reports none', async () => {
  const hosted = await claude();
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail The connection was lost' }));
  await writeFile(join(hosted.home, 'unscripted'), '@say again\n@gate go\n@say  on');
  await running(hosted, `@say partial${' and more'.repeat(10)}`);
  await until(async () => (await prompts(hosted))[1]);
  await saying(hosted, 'again');

  await next(hosted, async () => {
    const { log } = await held(hosted);
    const before = await readFile(log, 'utf8');
    const earlier = before.split('\n').map(notedEarlier).join('\n');
    expect(earlier).toContain('"mode":"plan"');
    expect(earlier).toContain('"kind":"mode"');
    expect(Buffer.byteLength(earlier)).toBe(Buffer.byteLength(before));
    await writeFile(log, earlier);
  });
  await gate(hosted, 'go');

  const end = await until(() => ended(hosted)[0]);
  expect(parts(end)).toEqual([textPart('partial'), { type: 'notice', kind: 'retry', text: 'The connection was lost (try 1 of 3)' }, textPart('again on')]);
  expect(isTurn((end.body as { content: unknown }).content)).toBe(true);
  await killed(hosted);
});

it('takes over a turn retried on a new process where House answered only then that the turn before it is a Run’s', async () => {
  const hosted = await claude();
  const answer = Promise.withResolvers<void>();
  let asked = 0;
  hosted.house.route('POST', '/kit/turns/start', async (request) => {
    hosted.turns.push(request);
    if (++asked > 1) return { body: {} };
    await answer.promise;
    return { body: { run: true } };
  });
  await retriedOnANewProcess(hosted, '@say launched');
  answer.resolve();
  await noted(hosted, 'run');

  await next(hosted);
  await takenOverAndEnded(hosted);

  await killed(hosted);
});

it('takes over a turn retried on a new process where an image of the turn before it was saved only then', async () => {
  const hosted = await claude();
  const answer = Promise.withResolvers<void>();
  hosted.house.route('POST', '/kit/turns/images/declare', async (request) => {
    await answer.promise;
    return declared(hosted, request);
  });
  await retriedOnANewProcess(hosted, `${SLEPT}\n@say launched`);
  answer.resolve();
  await noted(hosted, 'arrived');
  await until(() => answered(hosted).includes('end 1'));

  await next(hosted);
  await takenOverAndEnded(hosted);

  await killed(hosted);
});

it.each<[string, string]>([
  ['the declaration of an image', 'turns/images/declare'],
  ['the end of an image’s upload', 'uploads/finish'],
])('tells House that an image of the turn before a retried one was not saved, where House had not answered %s at the restart', async (_what, path) => {
  const hosted = await claude();
  let left = 0;
  hosted.house.route('POST', '/kit/turns/images/declare', (request) => declared(hosted, request));
  hosted.house.route('POST', `/kit/${path}`, () => {
    left++;
    return new Promise<never>(() => undefined);
  });
  await retriedOnANewProcess(hosted, `${SLEPT}\n@say launched`);
  expect(left).toBe(1);
  expect(ended(hosted)).toEqual([]);

  await next(hosted);
  await takenOverAndEnded(hosted);

  expect(parts(ended(hosted)[0]!).at(-1)).toEqual({ type: 'notice', kind: 'error', text: 'image-1.png was not saved: Kit restarted before House took it' });
  await killed(hosted);
});

it('tells House the start of a turn a Codex steer began with the message that started it, where House had not answered it before a later turn was retried on a new process', async () => {
  const hosted = await hostedOn(CODEX);
  const left = leftUnanswered(hosted, 'turns/start', 2);
  await running(hosted, '@gate go\n@say first');
  await gate(hosted, 'hold-steering');
  directed(hosted, '@say steered');
  await until(async () => (await steers(hosted))[0]);
  await gate(hosted, 'go');
  await until(() => ended(hosted)[0]);
  await rm(join(hosted.home, 'hold-steering'));
  await until(() => left[0]);
  await retriedOnANewProcess(hosted, '@say later');

  await next(hosted);
  takenOver(hosted, 'agent-session-1');
  await gate(hosted, 'restarted');
  await until(() => ended(hosted).length === 4);

  expect(left[0]!.body).toHaveProperty('message_id');
  expect(starts(hosted).find((start) => idOf(start, 'turn') === idOf(left[0]!, 'turn'))!.body).toEqual(left[0]!.body);
  await killed(hosted);
});
