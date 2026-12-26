import type { SessionState } from '@agentshouse/session-content';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { emit, hostKit, lastCall, type Hosted } from './environment.ts';
import { ended } from './holders.ts';

const OPUS = 'claude-opus-5-6';
const HAIKU = 'claude-haiku-5-5';
const WHOLE = 1_000_000;
const COMPACTS = 600_000;
const RUNNING = emit('_claude/sdkMessage', { message: { type: 'system', subtype: 'session_state_changed', state: 'running' } });

let told = 100;

function usage(size: number, model = OPUS, more: Record<string, unknown> = {}): string {
  return emit('session/update', { update: { sessionUpdate: 'usage_update', used: ++told, size, _meta: { '_claude/model': model }, ...more } });
}

function result(size: number, model = OPUS): string {
  return usage(size, model, { cost: { amount: 0.1, currency: 'USD' } });
}

function report(size: number, model: string): string {
  return emit('_claude/sdkMessage', {
    message: { type: 'assistant', message: { model: '<synthetic>', content: [] }, context_usage: { model, total_tokens: ++told, raw_max_tokens: size, categories: [] } },
  });
}

function shown(hosted: Hosted, from: number): number[] {
  const windows = new Map<number, number>();
  for (const call of hosted.connection.oneWayCalls) {
    if (call.type !== 'state') continue;
    const { context } = call.state as SessionState;
    if (context !== null && context.used > from) windows.set(context.used, context.window);
  }
  return [...windows.values()];
}

async function claude(): Promise<Hosted> {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  return hosted;
}

async function turns(hosted: Hosted, ...scripts: string[][]): Promise<void> {
  for (const script of scripts) {
    const before = ended(hosted).length;
    hosted.call({ kind: 'message', text: script.join('\n'), first: false });
    await until(() => ended(hosted)[before]);
  }
}

it.each<[string, () => string[][], number[]]>([
  [
    'a turn’s result that names the whole window after it',
    () => [
      [usage(COMPACTS), usage(COMPACTS), result(WHOLE)],
      [usage(WHOLE), result(WHOLE)],
    ],
    [COMPACTS, COMPACTS, COMPACTS, COMPACTS, COMPACTS],
  ],
  [
    'a turn’s result that names it after the whole window',
    () => [
      [usage(WHOLE), result(COMPACTS)],
      [usage(COMPACTS), result(COMPACTS)],
    ],
    [WHOLE, COMPACTS, COMPACTS, COMPACTS],
  ],
  [
    'a guess of the adapter before it',
    () => [
      [usage(200_000), usage(COMPACTS), result(WHOLE)],
      [usage(WHOLE), result(WHOLE)],
    ],
    [200_000, COMPACTS, COMPACTS, COMPACTS, COMPACTS],
  ],
  [
    'another model’s turn, and back',
    () => [
      [usage(COMPACTS), result(WHOLE)],
      [usage(100_000, HAIKU), result(WHOLE, HAIKU)],
      [usage(WHOLE), result(WHOLE)],
    ],
    [COMPACTS, COMPACTS, 100_000, 100_000, COMPACTS, COMPACTS],
  ],
  ['Claude Code’s own context report after a result', () => [[usage(WHOLE), result(WHOLE)], [report(COMPACTS, OPUS)], [usage(WHOLE), result(WHOLE)]], [WHOLE, WHOLE, COMPACTS, COMPACTS, COMPACTS]],
  [
    'its own context report that names a larger one than before',
    () => [[usage(COMPACTS), result(WHOLE)], [report(800_000, OPUS)], [usage(WHOLE), result(WHOLE)]],
    [COMPACTS, COMPACTS, 800_000, 800_000, 800_000],
  ],
  [
    'its own context report of a 1M version, which its other frames name without that',
    () => [[usage(WHOLE), result(WHOLE)], [report(COMPACTS, `${OPUS}[1m]`)], [usage(WHOLE), result(WHOLE)]],
    [WHOLE, WHOLE, COMPACTS, COMPACTS, COMPACTS],
  ],
  [
    'a change to the 1M version of a model, which bears the same name, and back',
    () => [
      [usage(200_000), result(200_000)],
      [usage(WHOLE), usage(COMPACTS), result(WHOLE)],
      [usage(200_000), result(200_000)],
      [usage(WHOLE), result(WHOLE)],
    ],
    [200_000, 200_000, WHOLE, COMPACTS, COMPACTS, 200_000, 200_000, COMPACTS, COMPACTS],
  ],
])('shows the window Claude Code compacts at through %s', async (_through, scripts, windows) => {
  const hosted = await claude();
  const from = told;

  await turns(hosted, ...scripts());

  expect(shown(hosted, from)).toEqual(windows);
});

it('shows the window Claude Code compacts at through a turn it starts by itself', async () => {
  const hosted = await claude();
  const from = told;
  await turns(hosted, [usage(COMPACTS), result(WHOLE)]);

  // The harness starts its own turn a third of a second after the prompted one ends, so the two stay apart.
  hosted.call({ kind: 'message', text: `@unprompted 300 ${RUNNING}; @say by itself; ${usage(WHOLE)}; ${result(WHOLE)}`, first: false });
  await until(() => ended(hosted)[2]);

  expect(shown(hosted, from)).toEqual([COMPACTS, COMPACTS, COMPACTS, COMPACTS]);
});

it('shows the window Claude Code compacts at from the first update of the process that resumes a chat', async () => {
  const hosted = await claude();
  const from = told;
  await turns(hosted, [usage(COMPACTS), result(WHOLE)]);
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));

  await turns(hosted, [usage(COMPACTS), result(WHOLE)], [usage(WHOLE), result(WHOLE)]);

  expect(shown(hosted, from)).toEqual([COMPACTS, COMPACTS, COMPACTS, COMPACTS, COMPACTS, COMPACTS]);
});
