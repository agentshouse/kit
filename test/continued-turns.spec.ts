import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Part, Turn } from '@agentshouse/session-content';
import { expect, it, onTestFinished } from 'vitest';
import { idOf, settle, until, type Received } from './double.ts';
import { emit, hostKit, lastCall, textPart, type Hosted, type Hosting, type AgentOverrides } from './environment.ts';

const CONTINUE = 'The AI answered with an error. Continue where you stopped.';

const CLAUDE = 'claude-agent-acp';

const CODEX = 'codex-acp';

const GROK = 'grok-build';

const HELD_KILLS: Hosting = { node: ['--import', fileURLToPath(new URL('./held-kills.ts', import.meta.url))] };

async function opened(kind: string, route: AgentOverrides = {}, fields: Record<string, unknown> = {}, hosting: Hosting = {}): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind, ...route }], hosting);
  hosted.call({ kind: 'open', ...fields });
  await hosted.result(lastCall());
  return hosted;
}

function failing(hosted: Hosted, failure: string, left: number | null): Promise<void> {
  return writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left, failure }));
}

function held(hosted: Hosted, file: string, content = ''): Promise<void> {
  onTestFinished(() => rm(join(hosted.home, file), { force: true }));
  return writeFile(join(hosted.home, file), content);
}

function released(hosted: Hosted, file: string): Promise<void> {
  return rm(join(hosted.home, file));
}

function ended(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

function started(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
}

async function ends(hosted: Hosted, count: number): Promise<Received[]> {
  return until(() => (ended(hosted).length === count ? ended(hosted) : undefined));
}

async function turnId(hosted: Hosted): Promise<string> {
  return idOf(await until(() => started(hosted)[0]), 'turn');
}

async function logged(hosted: Hosted, found: (entry: Record<string, unknown>) => boolean): Promise<void> {
  await until(async () => (await hosted.adapterLog()).find(found));
}

async function prompts(hosted: Hosted): Promise<{ text: string; session: unknown }[]> {
  return (await hosted.adapterLog())
    .filter((entry) => entry.method === 'session/prompt')
    .map((entry) => ({ text: String(entry.text), session: (entry.params as { sessionId: unknown }).sessionId }));
}

function saved(received: Received): { parts: readonly Part[]; failed?: string } {
  const { content, failed } = received.body as { content: Turn; failed?: string };
  return { parts: content.parts, ...(failed === undefined ? {} : { failed }) };
}

function retry(text: string): Part {
  return { type: 'notice', kind: 'retry', text };
}

function error(text: string): Part {
  return { type: 'notice', kind: 'error', text };
}

function turnsReported(hosted: Hosted): unknown[] {
  const reported = hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'activity').map((oneWayCall) => oneWayCall.turn);
  return reported.slice(reported.indexOf('running')).filter((turn, index, all) => index === 0 || all[index - 1] !== turn);
}

function processEnds(hosted: Hosted): unknown[] {
  return hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false);
}

it.each([
  ['an overload Claude Code', CLAUDE, 'overloaded', 'Claude is temporarily overloaded.'],
  ['an overload Codex', CODEX, 'overloaded', 'Our servers are currently overloaded. Please try again later.'],
  ["the lost connection Codex's adapter answers when its own app server exits, which it", CODEX, 'transport_lost', 'Connection to Codex was lost.'],
])('continues a turn after %s names one to try again, inside that turn, which then ends once with no failure', async (_, kind, failure, title) => {
  const hosted = await opened(kind);
  await failing(hosted, `@sessionfailure ${failure} ${title}`, 1);

  hosted.call({ kind: 'message', text: '@say before', first: false });

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before'), retry(`${title} (try 1 of 3)`), textPart('ok')] });
  await settle();
  expect(ended(hosted)).toHaveLength(1);
  expect(started(hosted)).toHaveLength(1);
  expect(turnsReported(hosted)).toEqual(['running', 'ended']);
  const session = (await prompts(hosted))[0]!.session;
  expect(await prompts(hosted)).toEqual([
    { text: '@say before', session },
    { text: CONTINUE, session },
  ]);
});

it.each([
  ['answers with a failure it names as one to try again', '@sessionfailure overloaded Claude is temporarily overloaded.', 'Claude is temporarily overloaded.'],
  ['rejects the prompt', '@fail Overloaded', 'Overloaded'],
])('asks three times in one turn when the harness %s four times, then ends that turn failed as an error with its error notice', async (_, failure, said) => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, failure, 4);

  hosted.call({ kind: 'message', text: '@say before', first: false });

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({
    parts: [textPart('before'), retry(`${said} (try 1 of 3)`), retry(`${said} (try 2 of 3)`), retry(`${said} (try 3 of 3)`), error(said)],
    failed: 'error',
  });
  await settle();
  expect(ended(hosted)).toHaveLength(1);
  expect(turnsReported(hosted)).toEqual(['running', 'ended']);
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before', CONTINUE, CONTINUE, CONTINUE]);
});

it.each([CLAUDE, CODEX, GROK])('continues a turn whose prompt %s rejects naming no kind in a process it starts again on the same harness session, reporting no end of the process', async (kind) => {
  const hosted = await opened(kind);
  await failing(hosted, '@fail Overloaded', 1);

  hosted.call({ kind: 'message', text: '@say before', first: false });

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before'), retry('Overloaded (try 1 of 3)'), textPart('ok')] });
  await settle();
  expect(ended(hosted)).toHaveLength(1);
  expect(processEnds(hosted)).toEqual([]);
  expect(turnsReported(hosted)).toEqual(['running', 'ended']);
  const log = await hosted.adapterLog();
  const asked = log.filter((entry) => entry.method === 'session/prompt');
  expect(asked.map((entry) => entry.text)).toEqual(['@say before', CONTINUE]);
  expect(asked[1]!.pid).not.toBe(asked[0]!.pid);
  const session = (asked[0]!.params as { sessionId: string }).sessionId;
  expect(log.filter((entry) => entry.method === 'session/resume' && entry.pid === asked[1]!.pid).map((entry) => (entry.params as { sessionId: string }).sessionId)).toEqual([session]);
});

it.each([
  ['after a turn that ended well', '@drop-session\n@say first', undefined, 'Resource not found'],
  ['inside a turn it failed', '@say first\n@drop-session\n@sessionfailure transport_lost Connection to Claude was lost.', 'error', 'Resource not found'],
  ['with its stream to Claude', '@drop-session ended\n@say first', undefined, 'Internal error: The Claude Agent session has ended. Please start a new session.'],
])('sends a message its harness refused, having lost the session %s, to a process it starts again, and not an order to continue', async (_, first, failed, said) => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: first, first: false });
  const [before] = await ends(hosted, 1);
  expect(saved(before!).failed).toBe(failed);

  hosted.call({ kind: 'message', text: '@say second', first: false });

  const [, end] = await ends(hosted, 2);
  expect(saved(end!)).toEqual({ parts: [retry(`${said} (try 1 of 3)`), textPart('second')] });
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual([first, '@say second']);
});

it.each([
  ['Claude Code exited', '@fail Internal error: The Claude Agent process exited unexpectedly. Please start a new session.', 'Internal error: The Claude Agent process exited unexpectedly. Please start a new session.'],
  ['its connection to Claude was lost', '@fail-kind transport_lost', 'Internal error'],
])('sends a message again, not an order to continue, where its harness refuses it unheard because %s just after taking it', async (_, failure, said) => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, failure, 1);

  hosted.call({ kind: 'message', text: 'do the other thing', first: false });

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [retry(`${said} (try 1 of 3)`), textPart('ok')] });
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['do the other thing', 'do the other thing']);
});

it('orders a harness that refused a message for what it says, with nothing heard, to continue, and does not send that message again', async () => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, '@fail Overloaded', 1);

  hosted.call({ kind: 'message', text: 'no script', first: false });

  await ends(hosted, 1);
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['no script', CONTINUE]);
});

it('ends a turn whose rejected prompt it cannot continue, since the harness refuses to resume the session, failed as an error with that prompt\'s error notice', async () => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, '@fail Overloaded', 1);
  await held(hosted, 'refuse-resume');

  hosted.call({ kind: 'message', text: '@say before', first: false });

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before'), error('Overloaded')], failed: 'error' });
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before']);
  await until(() => processEnds(hosted)[0]);
});

it('ends a turn its person stops while the process starts again after a rejected prompt as a stopped turn, and asks nothing', async () => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, '@fail Overloaded', 1);
  await held(hosted, 'hold-resume');
  hosted.call({ kind: 'message', text: '@say before', first: false });
  const turn = await turnId(hosted);
  await logged(hosted, (entry) => entry.method === 'session/resume');

  hosted.call({ kind: 'interrupt', turn_id: turn });
  await settle();
  await released(hosted, 'hold-resume');

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before')] });
  await settle();
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before']);
});

it('ends a turn whose Session is killed while the process starts again after a rejected prompt as killed, and asks nothing', async () => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, '@fail Overloaded', 1);
  await held(hosted, 'hold-resume');
  hosted.call({ kind: 'message', text: '@say before', first: false });
  await logged(hosted, (entry) => entry.method === 'session/resume');

  hosted.call({ kind: 'kill' });

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before')], failed: 'killed' });
  await released(hosted, 'hold-resume');
  await settle();
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before']);
});

it('ends a turn whose Session is killed while the harness still holds the answer that fails its prompt as killed once that answer comes, and asks nothing', async () => {
  const hosted = await opened(CLAUDE, {}, {}, HELD_KILLS);
  await failing(hosted, '@sessionfailure overloaded Claude is temporarily overloaded.', 1);
  await held(hosted, 'hold-failure');
  await held(hosted, 'held-kills');
  hosted.call({ kind: 'message', text: '@say before', first: false });
  await logged(hosted, (entry) => entry.failing !== undefined);

  hosted.call({ kind: 'kill' });
  await settle();
  await released(hosted, 'hold-failure');

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before')], failed: 'killed' });
  await released(hosted, 'held-kills');
  await settle();
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before']);
});

it.each([
  ['answers with a failure', '@sessionfailure overloaded Claude is temporarily overloaded.'],
  ['rejects the prompt', '@fail Overloaded'],
])('ends a turn its person stops while the harness that %s holds its answer as a stopped turn, and asks nothing', async (_, failure) => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, failure, 1);
  await held(hosted, 'hold-failure');
  hosted.call({ kind: 'message', text: '@say before', first: false });
  const turn = await turnId(hosted);
  await logged(hosted, (entry) => entry.failing !== undefined);

  hosted.call({ kind: 'interrupt', turn_id: turn });
  await settle();
  await released(hosted, 'hold-failure');

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before')] });
  await settle();
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before']);
});

it.each([
  ['while the process starts again after a rejected prompt', '@fail Overloaded', 'hold-resume', 'Overloaded'],
  ["while the harness holds its failure's answer", '@sessionfailure overloaded Claude is temporarily overloaded.', 'hold-failure', 'Claude is temporarily overloaded.'],
])('steers a message that arrives %s into the turn once it has asked', async (_, failure, hold, said) => {
  const hosted = await opened(CLAUDE);
  hosted.watch(true);
  await failing(hosted, failure, 1);
  await held(hosted, hold);
  await held(hosted, 'unscripted', '@gate steered\n@hidden\n@say after');
  hosted.call({ kind: 'message', text: '@say before', first: false });
  await logged(hosted, (entry) => entry.method === 'session/resume' || entry.failing !== undefined);

  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const message = lastCall();
  await settle();
  await released(hosted, hold);
  await until(() => hosted.connection.oneWayCalls.some((oneWayCall) => JSON.stringify(oneWayCall.operation ?? {}).includes('"text":"steered"')));
  await writeFile(join(hosted.home, 'steered'), '');

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before'), retry(`${said} (try 1 of 3)`), textPart('steered'), textPart('after')] });
  expect(await hosted.result(message)).toEqual({});
  await settle();
  expect(ended(hosted)).toHaveLength(1);
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before', CONTINUE]);
});

it.each([
  ['while the process starts again after a rejected prompt', '@fail Overloaded', 'hold-resume'],
  ["while the harness holds its rejection's answer", '@fail Overloaded', 'hold-failure'],
])('asks the turn of a harness that cannot steer to continue when a message sent at once arrives %s, and the message waits for that turn to end and goes next', async (_, failure, hold) => {
  const hosted = await opened(GROK);
  await failing(hosted, failure, 1);
  await held(hosted, hold);
  hosted.call({ kind: 'message', text: '@say before', first: false });
  await logged(hosted, (entry) => entry.method === 'session/resume' || entry.failing !== undefined);

  hosted.call({ kind: 'message', text: '@say at once', first: false, at_once: true });
  const message = lastCall();
  await settle();
  await released(hosted, hold);

  const [first, second] = await ends(hosted, 2);
  expect(saved(first!)).toEqual({ parts: [textPart('before'), retry('Overloaded (try 1 of 3)'), textPart('ok')] });
  expect(saved(second!)).toEqual({ parts: [textPart('at once')] });
  expect(await hosted.result(message)).toEqual({});
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before', CONTINUE, '@say at once']);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
});

it("starts the process of a Session that cannot ask again after a rejected prompt unable to ask, with the model, the effort and the compaction the ended process ran with", async () => {
  const hosted = await opened(CLAUDE, { model: 'default', effort: 'high', auto_compact: 150_000 }, { afk: true });
  await failing(hosted, '@fail Overloaded', 1);

  hosted.call({ kind: 'message', text: '@say before', first: false, afk: true });

  await ends(hosted, 1);
  const log = await hosted.adapterLog();
  const [, again] = log.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid);
  const initialized = log.find((entry) => entry.method === 'initialize' && entry.pid === again)!;
  const resumed = log.find((entry) => entry.method === 'session/resume' && entry.pid === again)!;
  const chosen = log.filter((entry) => entry.method === 'session/set_config_option' && entry.pid === again).map((entry) => entry.params);
  expect((initialized.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities.elicitation).toBeUndefined();
  expect((resumed.params as { _meta: unknown })._meta).toMatchObject({
    claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'], permissionPrompts: 'none' } },
  });
  expect((initialized.env as Record<string, string>).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('150000');
  expect(chosen).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'default' }), expect.objectContaining({ value: 'high' })]));
});

it('starts the process again after a rejected prompt with the effort its harness reported after a command typed into the Session, not the one it launched with', async () => {
  const hosted = await opened(CLAUDE, { effort: 'high' });
  await failing(hosted, '@fail Overloaded', 1);

  hosted.call({ kind: 'message', text: '@config\n@say before', first: false });

  await ends(hosted, 1);
  const log = await hosted.adapterLog();
  const [, again] = log.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid);
  const chosen = log.filter((entry) => entry.method === 'session/set_config_option' && entry.pid === again).map((entry) => (entry.params as { value: string }).value);
  expect(chosen).toContain('from-harness');
  expect(chosen).not.toContain('high');
});

it.each([
  ['a usage limit', '@sessionfailure quota_exhausted You have hit your usage limit.', 'limit'],
  ['a rate limit its harness names as one to try again', '@sessionfailure rate_limited Claude is temporarily rate limited.', 'limit'],
  ["a request's error", '@sessionfailure bad_request Claude could not process this request.', 'error'],
  ['a failure of access', '@sessionfailure auth_required Sign in to continue using Claude.', 'error'],
  ['a lost connection Claude Code names as none to try again', '@sessionfailure transport_lost The connection to Claude was lost.', 'error'],
  ['a signed-out harness', '@signedout', 'signed_out'],
  ['a refusal', '@refusal', 'refused'],
  ['a process that exited', '@exit 3', 'exited'],
])('ends a turn after %s as before, with no prompt of its own', async (_, failure, cause) => {
  const hosted = await opened(CLAUDE);
  await failing(hosted, failure, 1);

  hosted.call({ kind: 'message', text: '@say before', first: false });

  const [end] = await ends(hosted, 1);
  expect(saved(end!).failed).toBe(cause);
  expect(saved(end!).parts.some((part) => part.type === 'notice' && part.kind === 'retry')).toBe(false);
  await settle();
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before']);
});

it('ends a turn its person stopped as before, with no prompt of its own', async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: '@say before\n@wait', first: false });
  const turn = await turnId(hosted);
  await settle();

  hosted.call({ kind: 'interrupt', turn_id: turn });

  const [end] = await ends(hosted, 1);
  expect(saved(end!)).toEqual({ parts: [textPart('before')] });
  await settle();
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say before\n@wait']);
});

it('prompts a message that waits in the queue of a harness that cannot steer while it asks only once the turn ends, and starts the next turn at no tries', async () => {
  const hosted = await opened(GROK);
  await failing(hosted, '@fail Overloaded', 5);
  await held(hosted, 'hold-resume');
  hosted.call({ kind: 'message', text: '@say first', first: false });
  await logged(hosted, (entry) => entry.method === 'session/resume');
  hosted.call({ kind: 'message', text: '@say second', first: false });
  await settle();
  await released(hosted, 'hold-resume');

  const [first, second] = await ends(hosted, 2);

  expect(saved(first!).failed).toBe('error');
  expect(saved(second!)).toEqual({ parts: [textPart('second'), retry('Overloaded (try 1 of 3)'), textPart('ok')] });
  expect((await prompts(hosted)).map(({ text }) => text)).toEqual(['@say first', CONTINUE, CONTINUE, CONTINUE, '@say second', CONTINUE]);
});

const SAID = 'API Error: 529 Overloaded';

const OVERLOADED = 'Claude is temporarily overloaded.';

const RUNNING = emit('_claude/sdkMessage', { message: { type: 'system', subtype: 'session_state_changed', state: 'running' } });

function itself(script: string): string {
  // The harness starts its own turn a tenth of a second after the prompted one ends, so the two stay apart.
  return `@itself 100 ${script}`;
}

function worked(received: Received): { parts: readonly Part[]; failed?: string } {
  const { parts, ...failed } = saved(received);
  return { parts: parts.filter((part) => part.type !== 'counts'), ...failed };
}

async function asked(hosted: Hosted): Promise<string[]> {
  return (await prompts(hosted)).slice(1).map(({ text }) => text);
}

it.each([
  ['Claude Code', CLAUDE, 'overloaded', SAID],
  ['Codex', CODEX, 'overloaded', 'Our servers are currently overloaded. Please try again later.'],
])('continues a turn %s started by itself that ends in an error, inside that turn, which then ends once with no failure', async (_, kind, failure, title) => {
  const hosted = await opened(kind);

  hosted.call({ kind: 'message', text: itself(`@say before; @erred ${failure} ${title}`), first: false });

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before'), retry(`${title} (try 1 of 3)`), textPart('ok')] });
  await settle();
  expect(ended(hosted)).toHaveLength(2);
  expect(started(hosted)).toHaveLength(2);
  expect(turnsReported(hosted)).toEqual(['running', 'ended', 'running', 'ended']);
  const [first, ...rest] = await prompts(hosted);
  expect(rest).toEqual([{ text: CONTINUE, session: first!.session }]);
});

it("asks a turn Claude Code started by itself three times when the harness answers each prompt of its own with a failure named as one to try again, then ends it failed as an error with the harness's error notice", async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: itself(`@gate erring; @say before; @erred overloaded ${SAID}`), first: false });
  await ends(hosted, 1);
  await failing(hosted, `@sessionfailure overloaded ${OVERLOADED}`, null);

  await held(hosted, 'erring');

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({
    parts: [textPart('before'), retry(`${SAID} (try 1 of 3)`), retry(`${OVERLOADED} (try 2 of 3)`), retry(`${OVERLOADED} (try 3 of 3)`), error(OVERLOADED)],
    failed: 'error',
  });
  await settle();
  expect(ended(hosted)).toHaveLength(2);
  expect(await asked(hosted)).toEqual([CONTINUE, CONTINUE, CONTINUE]);
});

it.each([
  ['a failure of the limit kind', '@sessionfailure quota_exhausted You have hit your usage limit.', 'limit'],
  ['a rejection that it is signed out', '@signedout', 'signed_out'],
])('ends a turn Claude Code started by itself whose harness answers the prompt of its own with %s by that answer, after that one prompt', async (_, answer, cause) => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: itself(`@gate erring; @say before; @erred overloaded ${SAID}`), first: false });
  await ends(hosted, 1);
  await failing(hosted, answer, null);

  await held(hosted, 'erring');

  const [, end] = await ends(hosted, 2);
  expect(worked(end!).failed).toBe(cause);
  expect(worked(end!).parts.slice(0, 2)).toEqual([textPart('before'), retry(`${SAID} (try 1 of 3)`)]);
  await settle();
  expect(await asked(hosted)).toEqual([CONTINUE]);
});

it.each([
  ['the limit kind', 'quota_exhausted', 'You have hit your usage limit.', 'limit'],
  ['a kind it names as none to try again', 'bad_request', 'The request was rejected.', 'error'],
])('ends a turn Codex started by itself that fails with %s failed by that kind, with its error notice and no prompt of its own', async (_, failure, title, cause) => {
  const hosted = await opened(CODEX);

  hosted.call({ kind: 'message', text: itself(`@say before; @erred ${failure} ${title}`), first: false });

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before'), error(title)], failed: cause });
  await settle();
  expect(await asked(hosted)).toEqual([]);
});

it('ends a turn Claude Code started by itself that its person stops, whose result then reads as an error, as a stopped turn, and asks nothing', async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: itself(`${RUNNING}; @say before; @gate stopped; @erred overloaded Request was aborted.`), first: false });
  const turn = idOf(await until(() => started(hosted)[1]), 'turn');
  await settle();

  hosted.call({ kind: 'interrupt', turn_id: turn });
  await settle();
  expect(ended(hosted)).toHaveLength(1);
  await held(hosted, 'stopped');

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before')] });
  await settle();
  expect(await asked(hosted)).toEqual([]);
});

it('ends a turn Claude Code started by itself whose Session is killed as killed, and asks nothing', async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: itself(`${RUNNING}; @say before; @gate killed; @erred overloaded ${SAID}`), first: false });
  await until(() => started(hosted)[1]);
  await settle();

  hosted.call({ kind: 'kill' });

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before')], failed: 'killed' });
  await settle();
  expect(await asked(hosted)).toEqual([]);
});

it('ends a turn Claude Code started by itself whose error comes after its Session is killed as killed, and asks nothing', async () => {
  const hosted = await opened(CLAUDE, {}, {}, HELD_KILLS);
  await held(hosted, 'held-kills');
  hosted.call({ kind: 'message', text: itself(`${RUNNING}; @say before; @gate erring; @erred overloaded ${SAID}`), first: false });
  await until(() => started(hosted)[1]);
  await settle();

  hosted.call({ kind: 'kill' });
  await settle();
  await held(hosted, 'erring');

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before')], failed: 'killed' });
  await released(hosted, 'held-kills');
  await settle();
  expect(await asked(hosted)).toEqual([]);
});

it('steers a message that waits while the harness holds the failure of a turn Claude Code started by itself into that turn once the Kit has asked it to continue again, and the turn ends once', async () => {
  const hosted = await opened(CLAUDE);
  hosted.watch(true);
  hosted.call({ kind: 'message', text: itself(`@gate erring; @say before; @erred overloaded ${SAID}`), first: false });
  await ends(hosted, 1);
  await failing(hosted, `@sessionfailure overloaded ${OVERLOADED}`, 1);
  await held(hosted, 'hold-failure');
  await held(hosted, 'unscripted', '@gate steered\n@hidden\n@say ok');
  await held(hosted, 'erring');
  await logged(hosted, (entry) => entry.failing !== undefined);

  hosted.call({ kind: 'message', text: '@say second', first: false });
  const message = lastCall();
  await settle();
  await released(hosted, 'hold-failure');
  await until(() => hosted.connection.oneWayCalls.some((oneWayCall) => JSON.stringify(oneWayCall.operation ?? {}).includes('"text":"second"')));
  await held(hosted, 'steered');

  const [, own] = await ends(hosted, 2);
  expect(worked(own!)).toEqual({ parts: [textPart('before'), retry(`${SAID} (try 1 of 3)`), retry(`${OVERLOADED} (try 2 of 3)`), textPart('second'), textPart('ok')] });
  expect(await hosted.result(message)).toEqual({});
  await settle();
  expect(ended(hosted)).toHaveLength(2);
  expect(await asked(hosted)).toEqual([CONTINUE, CONTINUE]);
});

const CARRIES = '@say steered\n@gate on';

it('goes on after the error of a turn Claude Code started by itself with the message that waited for its next step, and asks it to continue beside it', async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: itself(`@gate erring; @say before; @erred overloaded ${SAID}`), first: false });
  await until(() => started(hosted)[1]);
  await settle();
  hosted.call({ kind: 'message', text: CARRIES, first: false });
  const message = lastCall();
  await logged(hosted, (entry) => entry.method === 'session/prompt' && entry.text === CARRIES);

  await held(hosted, 'erring');
  await logged(hosted, (entry) => entry.method === '_session/steering' && entry.text === CONTINUE);
  await held(hosted, 'on');

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before'), retry(`${SAID} (try 1 of 3)`), textPart('steered')] });
  expect(await hosted.result(message)).toEqual({});
  await settle();
  expect(ended(hosted)).toHaveLength(2);
  expect(started(hosted)).toHaveLength(2);
  expect(await asked(hosted)).toEqual([CARRIES]);
  expect((await hosted.adapterLog()).filter(({ method }) => method === '_session/steering').map(({ text }) => text)).toEqual([CARRIES, CONTINUE]);
});

it('asks a turn Claude Code started by itself to continue after its error before it takes in a message that comes once it has asked', async () => {
  const hosted = await opened(CLAUDE);
  await held(hosted, 'unscripted', '@gate steered\n@hidden\n@say after');
  hosted.call({ kind: 'message', text: itself(`@say before; @erred overloaded ${SAID}`), first: false });
  await logged(hosted, (entry) => entry.method === 'session/prompt' && entry.text === CONTINUE);

  hosted.call({ kind: 'message', text: '@say steered', first: false });
  expect(await hosted.result(lastCall())).toEqual({});
  await held(hosted, 'steered');

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before'), retry(`${SAID} (try 1 of 3)`), textPart('steered'), textPart('after')] });
  expect(await asked(hosted)).toEqual([CONTINUE]);
});

it('starts the process of a Session that cannot ask again unable to ask, with the model, the effort and the compaction the ended process ran with, when the prompt of its own after the error of a turn Claude Code started by itself is rejected', async () => {
  const hosted = await opened(CLAUDE, { model: 'default', effort: 'high', auto_compact: 150_000 }, { afk: true });
  hosted.call({ kind: 'message', text: itself(`@gate erring; @say before; @erred overloaded ${SAID}`), first: false, afk: true });
  await ends(hosted, 1);
  await failing(hosted, '@fail Overloaded', 1);

  await held(hosted, 'erring');

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('before'), retry(`${SAID} (try 1 of 3)`), retry('Overloaded (try 2 of 3)'), textPart('ok')] });
  const log = await hosted.adapterLog();
  const [first, , again] = log.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid);
  expect(again).not.toBe(first);
  const initialized = log.find((entry) => entry.method === 'initialize' && entry.pid === again)!;
  const resumed = log.find((entry) => entry.method === 'session/resume' && entry.pid === again)!;
  const chosen = log.filter((entry) => entry.method === 'session/set_config_option' && entry.pid === again).map((entry) => entry.params);
  expect((initialized.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities.elicitation).toBeUndefined();
  expect((resumed.params as { _meta: unknown })._meta).toMatchObject({
    claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'], permissionPrompts: 'none' } },
  });
  expect((initialized.env as Record<string, string>).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('150000');
  expect(chosen).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'default' }), expect.objectContaining({ value: 'high' })]));
});

it.each([CLAUDE, CODEX, GROK])('ends a turn %s started by itself that ends with no error as before, with no failure and no prompt of its own', async (kind) => {
  const hosted = await opened(kind);

  hosted.call({ kind: 'message', text: itself('@say by itself'), first: false });

  const [, end] = await ends(hosted, 2);
  expect(worked(end!)).toEqual({ parts: [textPart('by itself')] });
  await settle();
  expect(ended(hosted)).toHaveLength(2);
  expect(await asked(hosted)).toEqual([]);
});
