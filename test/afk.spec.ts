import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { hostKit, lastCall, outcome, type Hosted, type Hosting } from './environment.ts';

const ended = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/end');

const CLAUDE = 'claude-agent-acp';

const CODEX = 'codex-acp';

const GROK = 'grok-build';

const UNABLE = { claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'] } } };

const KIT_FEATURE = { features: { shell_zsh_fork: true } };

const NO_QUESTION_TOOL = { tools: { experimental_request_user_input: { enabled: false } } };

const NO_PLAN = 'an AFK chat never asks, so it has no Plan mode';

const ASKS_ANYWAY: Hosting = { prepare: (home) => writeFile(join(home, 'asks-anyway'), '') };

async function opened(kind: string, afk = true, hosting: Hosting = {}): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind }], hosting);
  hosted.call({ kind: 'open', ...(afk ? { afk: true } : {}) });
  await hosted.result(lastCall());
  return hosted;
}

async function answersOf(hosted: Hosted): Promise<unknown[]> {
  return (await hosted.adapterLog()).flatMap((entry) => ('replayed' in entry ? [entry.answered] : []));
}

async function asked(kind: string, fixture: string, afk = true, hosting: Hosting = {}): Promise<{ hosted: Hosted; answer: unknown }> {
  const hosted = await opened(kind, afk, hosting);
  hosted.call({ kind: 'message', text: `@asked ${fixture}\n@say went on`, first: true, ...(afk ? { afk: true } : {}) });
  const turn = await until(() => ended(hosted)[0]);
  expect(outcome(turn.body)).toEqual({ text: 'went on' });
  return { hosted, answer: (await answersOf(hosted))[0] };
}

function reachedHouse(hosted: Hosted): string[] {
  return hosted.house.requests.flatMap((request) => (/\/kit\/agent_update\.session_ask$|\/kit\/secret-inputs\/await$/.test(request.path) ? [request.path] : []));
}

function launch(
  log: Record<string, unknown>[],
  method: string,
): { _meta: unknown; capabilities: Record<string, unknown>; config: unknown } {
  const started = log.find((entry) => entry.method === method)!;
  const initialized = log.find((entry) => entry.method === 'initialize' && entry.pid === started.pid)!;
  const config = (initialized.env as Record<string, string | undefined>).CODEX_CONFIG;
  return {
    _meta: (started.params as { _meta: unknown })._meta,
    capabilities: (initialized.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities,
    config: config === undefined ? undefined : JSON.parse(config),
  };
}

function turnSettings(log: Record<string, unknown>[]): Record<string, unknown>[] {
  return log.flatMap((entry) => (entry.settingsUpdated === undefined ? [] : [(entry.settingsUpdated as { threadSettings: Record<string, unknown> }).threadSettings]));
}

function unasked(log: Record<string, unknown>[]): unknown[] {
  return log.flatMap((entry) => ('unasked' in entry ? [entry.unasked] : []));
}

it.each([
  ['opens', { kind: 'open', afk: true }, 'session/new'],
  ['resumes', { kind: 'message', harness_session_id: 'session-stored', text: '@say ok', first: false, afk: true }, 'session/resume'],
])('%s an AFK Claude Code session unable to ask, its adapter told the client shows no form', async (_, call, method) => {
  const hosted = await hostKit([{ harness: CLAUDE }]);

  hosted.call(call);

  await hosted.result(lastCall());
  const { _meta, capabilities } = launch(await hosted.adapterLog(), method);
  expect(_meta).toMatchObject(UNABLE);
  expect(capabilities).not.toHaveProperty('elicitation');
});

it('starts a Claude Code session that is not AFK with none of it, its adapter told the client shows forms', async () => {
  const hosted = await opened(CLAUDE, false);

  const { _meta, capabilities } = launch(await hosted.adapterLog(), 'session/new');
  expect(JSON.stringify(_meta)).not.toMatch(/AskUserQuestion|EnterPlanMode|ExitPlanMode/);
  expect(capabilities).toMatchObject({ elicitation: { form: {} } });
});

it.each([
  ['Claude Code', CLAUDE, 'claude'],
  ['Codex', CODEX, 'codex'],
])('runs an AFK %s turn to its end with nothing asked, since its harness starts unable to ask', async (_, kind, prefix) => {
  const hosted = await opened(kind);
  hosted.call({ kind: 'message', text: `@asked ${prefix}-permission\n@asked ${prefix}-question\n@asked ${prefix}-mcp-form\n@say went on`, first: true, afk: true });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'went on' });
  expect(unasked(await hosted.adapterLog())).toEqual(['session/request_permission', 'elicitation/create', 'elicitation/create']);
  expect(await answersOf(hosted)).toEqual([]);
  expect(reachedHouse(hosted)).toEqual([]);
  expect(hosted.kit.stderr()).not.toContain('AFK session');
});

it.each([
  ['Claude Code', CLAUDE, 'claude-question', 'elicitation/create'],
  ['Claude Code', CLAUDE, 'claude-mcp-form', 'elicitation/create'],
  ['Codex', CODEX, 'codex-mcp-question', 'session/request_permission'],
  ['Codex', CODEX, 'codex-question', 'elicitation/create'],
  ['Codex', CODEX, 'codex-secret', 'elicitation/create'],
  ['Codex', CODEX, 'codex-mcp-form', 'elicitation/create'],
  ['Grok Build', GROK, 'grok-question', '_x.ai/ask_user_question'],
  ['Grok Build', GROK, 'codex-mcp-form', 'elicitation/create'],
  ['Grok Build', GROK, 'grok-mcp-form', '_x.ai/mcp/elicit'],
])('fails what still reaches an AFK %s session from %s as a Fault naming the Session, the harness and %s, and tells House nothing', async (name, kind, fixture, method) => {
  const { hosted, answer } = await asked(kind, fixture, true, ASKS_ANYWAY);

  expect(answer).toEqual({ code: -32603 });
  expect(hosted.kit.stderr()).toContain(`kit: Session agent-session-1: ${name} sent ${method} from an AFK session, which starts unable to ask\n`);
  expect(reachedHouse(hosted)).toEqual([]);
  expect(hosted.interactions).toEqual([]);
});

it.each([
  ['Claude Code', CLAUDE, 'claude-question', { code: -32603 }],
  ['Codex', CODEX, 'codex-question', { code: -32603 }],
  ['Grok Build', GROK, 'grok-question', { code: -32603 }],
])('holds AFK for a %s session from the call that launched it, so a later message without it asks House nothing', async (_, kind, fixture, answer) => {
  const hosted = await opened(kind, true, ASKS_ANYWAY);

  hosted.call({ kind: 'message', text: `@asked ${fixture}\n@say went on`, first: true });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'went on' });
  expect(await answersOf(hosted)).toEqual([answer]);
  expect(reachedHouse(hosted)).toEqual([]);
});

it.each([
  ['Claude Code', CLAUDE],
  ['Codex', CODEX],
  ['Grok Build', 'grok-build'],
])('holds a %s session launched without AFK able to ask, so a later message marking it still asks and waits', async (_, kind) => {
  const hosted = await opened(kind, false);

  hosted.call({ kind: 'message', text: '@ask', first: true, afk: true });

  const question = await until(() => hosted.interactions[0]);
  expect(question.body).toMatchObject({ request: { method: 'elicitation/create' } });
  expect(ended(hosted)).toEqual([]);
});

it.each([
  ['opens', { kind: 'open', afk: true }, 'session/new'],
  ['resumes', { kind: 'message', harness_session_id: 'session-stored', text: '@say ok', first: false, afk: true }, 'session/resume'],
])('%s an AFK Grok Build session with its question tool off, its process told the client shows no form', async (_, call, method) => {
  const hosted = await hostKit([{ harness: GROK }]);

  hosted.call(call);

  await hosted.result(lastCall());
  const { _meta, capabilities } = launch(await hosted.adapterLog(), method);
  expect(_meta).toEqual({ askUserQuestion: false });
  expect(capabilities).not.toHaveProperty('elicitation');
});

it('starts a Grok Build session that is not AFK with none of it, its process told the client shows forms', async () => {
  const hosted = await opened(GROK, false);

  const { _meta, capabilities } = launch(await hosted.adapterLog(), 'session/new');
  expect(JSON.stringify(_meta)).not.toMatch(/askUserQuestion/);
  expect(capabilities).toMatchObject({ elicitation: { form: {} } });
});

it('runs an AFK Grok Build turn to its end with no question asked, since its question tool is off', async () => {
  const hosted = await opened(GROK);
  hosted.call({ kind: 'message', text: '@asked grok-question\n@say went on', first: true, afk: true });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'went on' });
  expect(unasked(await hosted.adapterLog())).toEqual(['_x.ai/ask_user_question']);
  expect(await answersOf(hosted)).toEqual([]);
  expect(reachedHouse(hosted)).toEqual([]);
  expect(hosted.kit.stderr()).not.toContain('AFK session');
});

it.each([
  ['opens', { kind: 'open', afk: true }, 'session/new'],
  ['resumes', { kind: 'message', harness_session_id: 'session-stored', text: '@say ok', first: false, afk: true }, 'session/resume'],
])('%s an AFK Codex session with its question tool off beside the Kit’s own feature and its adapter told the client shows no form', async (_, call, method) => {
  const hosted = await hostKit([{ harness: CODEX }]);

  hosted.call(call);

  await hosted.result(lastCall());
  const { config, capabilities } = launch(await hosted.adapterLog(), method);
  expect(config).toEqual({ ...KIT_FEATURE, ...NO_QUESTION_TOOL });
  expect(capabilities).not.toHaveProperty('elicitation');
});

it('starts a Codex session that is not AFK with none of it, its adapter told the client shows forms', async () => {
  const hosted = await opened(CODEX, false);

  const { config, capabilities } = launch(await hosted.adapterLog(), 'session/new');
  expect(config).toEqual(KIT_FEATURE);
  expect(capabilities).toMatchObject({ elicitation: { form: {} } });
});

it.each([
  ['an AFK', true],
  ['a', false],
])('runs %s Codex Session’s turn in full access', async (_, afk) => {
  const hosted = await opened(CODEX, afk);

  hosted.call({ kind: 'message', text: '@say went on', first: true, ...(afk ? { afk: true } : {}) });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'went on' });
  expect(turnSettings(await hosted.adapterLog())).toEqual([{ approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } }]);
});

async function planned(afk: boolean): Promise<{ hosted: Hosted; turn: { body: unknown } }> {
  const hosted = await opened(CODEX, afk);
  hosted.call({ kind: 'message', text: '@say ok', first: true, ...(afk ? { afk: true } : {}) });
  await until(() => ended(hosted)[0]);

  hosted.call({ kind: 'message', text: '/plan', first: false, ...(afk ? { afk: true } : {}) });

  return { hosted, turn: await until(() => ended(hosted)[1]) };
}

it('refuses an AFK Codex Session’s switch into Plan mode, so nothing reaches Codex and the turn shows the refusal as the error it continues after', async () => {
  const { hosted, turn } = await planned(true);

  expect(outcome(turn.body)).toEqual({ text: 'ok' });
  expect(JSON.stringify(turn.body)).toContain(NO_PLAN);
  expect(turnSettings(await hosted.adapterLog()).filter((settings) => 'collaborationMode' in settings)).toEqual([]);
});

it('passes a Codex Session’s switch into Plan mode while it is not AFK', async () => {
  const { hosted, turn } = await planned(false);

  expect(outcome(turn.body)).toEqual({ text: '' });
  expect(turnSettings(await hosted.adapterLog()).filter((settings) => 'collaborationMode' in settings)).toEqual([{ collaborationMode: expect.objectContaining({ mode: 'plan' }) }]);
});

it.each(['claude-agent-acp', 'codex-acp', 'grok-build'])('asks and waits on %s while no call marks the Session', async (kind) => {
  const hosted = await opened(kind, false);
  hosted.call({ kind: 'message', text: '@ask', first: true });

  const question = await until(() => hosted.interactions[0]);
  expect(ended(hosted)).toEqual([]);
  expect(question.body).toMatchObject({ request: { method: 'elicitation/create' }, secret: false });
  const response = { action: 'accept', content: { size: 'small' } };

  hosted.call({ kind: 'answer', interaction_id: (question.body as { interaction_id: string }).interaction_id, response });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: JSON.stringify(response) });
});

async function answeredByOwner(fixture: string, response: object): Promise<{ question: unknown; answer: unknown }> {
  const hosted = await opened('grok-build', false);
  hosted.call({ kind: 'message', text: `@asked ${fixture}\n@say went on`, first: true });
  const { body } = await until(() => hosted.interactions[0]);
  expect(ended(hosted)).toEqual([]);
  hosted.call({ kind: 'answer', interaction_id: (body as { interaction_id: string }).interaction_id, response });
  await until(() => ended(hosted)[0]);
  return { question: body, answer: (await answersOf(hosted))[0] };
}

it.each([
  [
    'an answer',
    { action: 'accept', content: { 'Which colour?': 'Red', 'Which size?': ['S', 'L'] } },
    { outcome: 'accepted', answers: { 'Which colour?': 'Red', 'Which size?': 'S, L' } },
  ],
  ['a decline', { action: 'decline' }, { outcome: 'cancelled' }],
])("asks a Grok question in a form with the harness's own options while no call marks the Session, and gives Grok %s in its own words", async (_, response, told) => {
  const { question, answer } = await answeredByOwner('grok-question', response);

  expect(question).toMatchObject({
    secret: false,
    request: {
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: 'Which colour?\n\nWhich size?',
        requestedSchema: {
          properties: {
            'Which colour?': {
              type: 'string',
              title: 'Which colour?',
              oneOf: [
                { const: 'Red', title: 'Red', description: 'The red one' },
                { const: 'Blue', title: 'Blue', description: 'The blue one' },
              ],
            },
            'Which size?': {
              type: 'array',
              title: 'Which size?',
              items: {
                anyOf: [
                  { const: 'S', title: 'S', description: 'small' },
                  { const: 'L', title: 'L', description: 'large' },
                ],
              },
            },
          },
        },
      },
    },
  });
  expect(answer).toEqual(told);
});
