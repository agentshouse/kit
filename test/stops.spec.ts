import type { Turn, TurnBackground } from '@agentshouse/session-content';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { idOf, settle, until } from './double.ts';
import { emit, lastCall, type Hosted } from './environment.ts';
import { CLAUDE, CODEX, ended, gate, GROK, hostedOn, started, stopped } from './holders.ts';
import { contentOf, ends, grokNotified, update } from './jobs.ts';

const FAST_STOPS = ['--import', fileURLToPath(new URL('./fast-stops.ts', import.meta.url))];

async function turns(hosted: Hosted, count: number): Promise<{ said: string; failed: string | undefined }[]> {
  const ends = await until(() => (ended(hosted).length >= count ? ended(hosted) : undefined));
  return ends.map((end) => {
    const { content, failed } = end.body as { content: Turn; failed?: string };
    return { said: content.parts.map((part) => (part.type === 'text' ? part.text : '')).join(''), failed };
  });
}

async function prompted(hosted: Hosted): Promise<{ text: unknown; pid: unknown }[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt').map(({ text, pid }) => ({ text, pid }));
}

async function stopping(hosted: Hosted): Promise<void> {
  await gate(hosted, 'hold-stop');
  hosted.call({ kind: 'message', text: '@say before\n@wait', first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/cancel'));
}

it.each([CODEX, CLAUDE])('ends the process of a %s turn still open a minute after its Stop, as a stopped turn, and sends the waiting message to the resumed session', async (kind) => {
  const hosted = await hostedOn(kind, { node: FAST_STOPS });
  await stopping(hosted);

  hosted.call({ kind: 'message', text: '@say after', first: false });
  const after = lastCall();

  expect(await turns(hosted, 2)).toEqual([{ said: 'before', failed: undefined }, { said: 'after', failed: undefined }]);
  expect(await hosted.result(after)).toEqual({});
  const [first, second] = await prompted(hosted);
  expect([first!.text, second!.text]).toEqual(['@say before\n@wait', '@say after']);
  expect(second!.pid).not.toBe(first!.pid);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/resume' && entry.pid === second!.pid)).toHaveLength(1);
});

it.each([CODEX, CLAUDE])('gives a %s turn stopped before a restart the same minute from the next Kit', async (kind) => {
  const hosted = await hostedOn(kind);
  await stopping(hosted);

  await stopped(hosted);
  hosted.node = FAST_STOPS;
  await started(hosted);

  expect(await turns(hosted, 1)).toEqual([{ said: 'before', failed: undefined }]);
  hosted.call({ kind: 'message', text: '@say after', first: false });
  expect(await turns(hosted, 2)).toEqual([{ said: 'before', failed: undefined }, { said: 'after', failed: undefined }]);
});

it.each([CODEX, CLAUDE])('stops every turn %s holds open when a Stop names one of them, so that none goes on by itself', async (kind) => {
  const hosted = await hostedOn(kind);
  hosted.call({ kind: 'message', text: '@ended\n@started\n@gate go\n@ended\n@fail Overloaded', first: false });
  const second = await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start')[1]);

  hosted.call({ kind: 'interrupt', turn_id: idOf(second, 'turn') });
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/cancel'));
  await gate(hosted, 'go');

  expect((await turns(hosted, 2)).map(({ failed }) => failed)).toEqual([undefined, undefined]);
  await settle();
  expect((await prompted(hosted)).map(({ text }) => text)).toEqual(['@ended\n@started\n@gate go\n@ended\n@fail Overloaded']);
});

it.each([CODEX, CLAUDE])('leaves a stopped %s turn whose process ends by itself the failure it is', async (kind) => {
  const hosted = await hostedOn(kind);
  await stopping(hosted);
  const [first] = await prompted(hosted);

  process.kill(first!.pid as number, 'SIGKILL');

  expect(await turns(hosted, 1)).toEqual([{ said: 'before', failed: 'exited' }]);
});

const FIND = 'Find the failing specs';
const GROK_CHILD = { subagent_id: 'subagent-1', child_session_id: '$SESSION-child' };

const SUBAGENTS: Record<string, { starts: string[]; reports: string }> = {
  [CLAUDE]: {
    starts: [update({ sessionUpdate: 'tool_call', toolCallId: 'call-helper', title: FIND, kind: 'think', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } })],
    reports: emit('_claude/sdkMessage', { message: { type: 'system', subtype: 'task_notification', tool_use_id: 'call-helper', status: 'completed', summary: 'Two specs fail' } }),
  },
  [GROK]: {
    starts: [
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-helper', title: FIND, status: 'pending', rawInput: { description: FIND }, _meta: { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } } }),
      grokNotified({ sessionUpdate: 'subagent_spawned', ...GROK_CHILD, description: FIND, subagent_type: 'general' }),
    ],
    reports: grokNotified({ sessionUpdate: 'subagent_finished', ...GROK_CHILD, status: 'completed', output: 'Two specs fail' }),
  },
};

it.each([CLAUDE, GROK])('ends the answer %s is giving at a Stop, and leaves the sub-agent it runs in the background, which ends by itself later', async (kind) => {
  const hosted = await hostedOn(kind);
  const { starts, reports } = SUBAGENTS[kind]!;
  hosted.call({ kind: 'message', text: [...starts, '@say before', '@wait'].join('\n'), first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await settle();

  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });

  const [stopped] = await ends(hosted, 1);
  expect(contentOf(stopped!).subagents).toEqual([expect.objectContaining({ state: 'running' })]);
  hosted.call({ kind: 'message', text: `${reports}\n@say after`, first: false });
  expect(await turns(hosted, 2)).toEqual([{ said: 'before', failed: undefined }, { said: 'after', failed: undefined }]);
  const told = () => hosted.background.flatMap(({ body }) => (body as { content: TurnBackground }).content.subagents ?? []);
  await until(() => told().find(({ state }) => state !== 'running'));
  expect(told().at(-1)).toMatchObject({ state: 'ended' });
  const pids = new Set((await prompted(hosted)).map(({ pid }) => pid));
  expect(pids.size).toBe(1);
});

it('leaves the process of a stopped turn that does not end while a command runs on in the background, and ends it once that command has ended', async () => {
  const hosted = await hostedOn(CLAUDE, { node: FAST_STOPS });
  await gate(hosted, 'hold-stop');
  hosted.call({ kind: 'message', text: '@job shell-1\n@unprompted 10 @gate over; @jobdone shell-1\n@say before\n@wait', first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await settle();
  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });

  // Half a second past the two this Kit gives a stopped turn shows that it did not end the process.
  await delay(2_500);
  expect(ended(hosted)).toEqual([]);
  await gate(hosted, 'over');

  expect(await turns(hosted, 1)).toEqual([{ said: 'before', failed: undefined }]);
});

it('sends Codex nothing for a Stop once Codex has ended the answer its adapter still holds, and leaves its process', async () => {
  const hosted = await hostedOn(CODEX, { node: FAST_STOPS });
  hosted.call({ kind: 'message', text: '@say before\n@ended\n@gate reported', first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await settle();

  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });

  expect(await hosted.result(lastCall())).toEqual({});
  // Half a second past the two this Kit gives a stopped turn shows that it did not end the process.
  await delay(2_500);
  expect(ended(hosted)).toEqual([]);
  await gate(hosted, 'reported');
  expect(await turns(hosted, 1)).toEqual([{ said: 'before', failed: undefined }]);
  hosted.call({ kind: 'message', text: '@say after', first: false });
  expect(await turns(hosted, 2)).toEqual([{ said: 'before', failed: undefined }, { said: 'after', failed: undefined }]);
  const [first, second] = await prompted(hosted);
  expect(second!.pid).toBe(first!.pid);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
});

it('leaves the process of a stopped Codex turn whose answer Codex ended by itself as the Stop came, while its adapter still holds the turn', async () => {
  const hosted = await hostedOn(CODEX, { node: FAST_STOPS });
  hosted.call({ kind: 'message', text: '@say before\n@gate finish\n@ended\n@gate reported', first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await settle();
  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });
  expect(await hosted.result(lastCall())).toEqual({});
  await until(async () => (await hosted.adapterLog()).some((entry) => entry.method === 'session/cancel'));
  await gate(hosted, 'finish');

  // Half a second past the two this Kit gives a stopped turn shows that it did not end the process.
  await delay(2_500);
  expect(ended(hosted)).toEqual([]);
  await gate(hosted, 'reported');
  await turns(hosted, 1);
  hosted.call({ kind: 'message', text: '@say after', first: false });
  await turns(hosted, 2);
  const [first, second] = await prompted(hosted);
  expect(second!.pid).toBe(first!.pid);
});
