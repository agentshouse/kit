import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { hostKit, lastCall, outcome, type Hosted, type Hosting } from './environment.ts';

const CLAUDE = 'claude-agent-acp';

const CODEX = 'codex-acp';

const GROK = 'grok-build';

const ASKS_ANYWAY: Hosting = { prepare: (home) => writeFile(join(home, 'asks-anyway'), '') };

const ended = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/end');

const POLICED: Hosting = { prepare: (home) => writeFile(join(home, 'company-policy'), '') };

async function prompted(kind: string, text: string, afk: boolean, hosting = ASKS_ANYWAY): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind }], hosting);
  const marked = afk ? { afk: true } : {};
  hosted.call({ kind: 'open', ...marked });
  await hosted.result(lastCall());
  hosted.call({ kind: 'message', text, first: true, ...marked });
  return hosted;
}

async function answersOf(hosted: Hosted): Promise<unknown[]> {
  return (await hosted.adapterLog()).flatMap((entry) => ('replayed' in entry ? [entry.answered] : []));
}

const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } });

const LEAVES: [string, string, string, unknown][] = [
  ['Claude Code', CLAUDE, 'claude-permission', selected('allow-once')],
  ['Claude Code', CLAUDE, 'claude-plan', selected('exit-plan-bypass')],
  ['Codex', CODEX, 'codex-permission', selected('allow_once')],
  ['Codex', CODEX, 'persistent-permission', selected('allow_for_session')],
  ['Codex', CODEX, 'codex-mcp-approval', selected('allow_once')],
  ['Codex', CODEX, 'codex-plan', selected('implement_plan')],
  ['Grok Build', GROK, 'codex-permission', selected('allow_once')],
  ['Grok Build', GROK, 'grok-plan-exit', { outcome: 'approved' }],
];

const POLICIES: [string, string, string, unknown, unknown[]][] = [
  ['Claude Code', CLAUDE, 'claude-permission', selected('allow-once'), []],
  ['Codex', CODEX, 'codex-permission', selected('allow_once'), ['agent-full-access']],
  ['Grok Build', GROK, 'codex-permission', selected('allow_once'), []],
];

const QUESTIONS: [string, string, string, string, object][] = [
  ['Claude Code', CLAUDE, 'claude-question', 'elicitation/create', { action: 'accept', content: { question_0: 'Red' } }],
  ['Claude Code', CLAUDE, 'claude-mcp-form', 'elicitation/create', { action: 'accept', content: { project: 'Garden' } }],
  ['Codex', CODEX, 'codex-question', 'elicitation/create', { action: 'accept', content: { colour: 'Red' } }],
  ['Codex', CODEX, 'codex-mcp-form', 'elicitation/create', { action: 'accept', content: { project: 'Garden' } }],
  ['Codex', CODEX, 'codex-mcp-question', 'session/request_permission', selected('decline')],
  ['Codex', CODEX, 'codex-mcp-url', 'session/request_permission', selected('accept')],
  ['Grok Build', GROK, 'codex-mcp-form', 'elicitation/create', { action: 'accept', content: { project: 'Garden' } }],
];

it.each(LEAVES.flatMap(([name, kind, fixture, yes]) => [false, true].map((afk) => [name, kind, fixture, yes, afk ? 'an AFK' : 'a', afk] as const)))(
  '%s %s: answers yes to the leave %s asks, %j, in %s Session, and House hears nothing of it',
  async (_, kind, fixture, yes, __, afk) => {
    const hosted = await prompted(kind, `@asked ${fixture}\n@say went on`, afk);

    const turn = await until(() => ended(hosted)[0] ?? hosted.interactions[0]);

    expect(hosted.interactions).toEqual([]);
    expect(outcome(turn.body)).toEqual({ text: expect.any(String) });
    expect(await answersOf(hosted)).toEqual([yes]);
  },
);

it.each(QUESTIONS)("%s %s: takes the question %s asks by %s to House and waits, and the harness gets its owner's answer", async (_, kind, fixture, method, response) => {
  const hosted = await prompted(kind, `@asked ${fixture}\n@say went on`, false);

  const { body } = await until(() => hosted.interactions[0]);
  expect(body).toMatchObject({ request: { method }, secret: false });
  expect(ended(hosted)).toEqual([]);
  hosted.call({ kind: 'answer', interaction_id: (body as { interaction_id: string }).interaction_id, response });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'went on' });
  expect(await answersOf(hosted)).toEqual([response]);
});

it.each(POLICIES.flatMap(([name, kind, fixture, yes, modes]) => [false, true].map((afk) => [name, afk ? 'an AFK' : 'a', kind, fixture, yes, modes, afk] as const)))(
  'starts %s where a company policy keeps full access from it, and %s Session works on, each leave it asks answered yes',
  async (_, __, kind, fixture, yes, modes, afk) => {
    const hosted = await prompted(kind, `@asked ${fixture}\n@say went on`, afk, POLICED);

    const turn = await until(() => ended(hosted)[0] ?? hosted.interactions[0]);

    expect(hosted.interactions).toEqual([]);
    expect(outcome(turn.body)).toEqual({ text: 'went on' });
    expect(await answersOf(hosted)).toEqual([yes]);
    const set = (await hosted.adapterLog()).filter((entry) => entry.method === 'session/set_config_option').map((entry) => entry.params as { configId: string; value: unknown });
    expect(set.filter(({ configId }) => configId === 'mode').map(({ value }) => value)).toEqual(modes);
  },
);

it('answers yes to a leave Codex asks before any message, and starts no turn for it', async () => {
  const hosted = await hostKit([{ harness: CODEX }], { prepare: (home) => writeFile(join(home, 'ask-unprompted'), '') });
  hosted.call({ kind: 'open' });

  expect(await until(async () => (await answersOf(hosted))[0])).toEqual(selected('allow_once'));
  expect(hosted.interactions).toEqual([]);
  expect(hosted.turns).toEqual([]);
});
