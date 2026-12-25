import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { emit, hostKit, lastCall, outcome, type Hosted } from './environment.ts';
import { next } from './holders.ts';
import { alive } from './kit.ts';

const SLOW = { node: ['--import', fileURLToPath(new URL('./slow-endings.ts', import.meta.url))] };

async function working(text: string, harness = 'claude-agent-acp'): Promise<{ hosted: Hosted; session: string }> {
  const hosted = await hostKit([{ harness }], SLOW);
  hosted.call({ kind: 'open' });
  const { harness_session_id: session } = (await hosted.result(lastCall())) as { harness_session_id: string };
  hosted.call({ kind: 'message', text, first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  return { hosted, session };
}

function ends(hosted: Hosted): unknown[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end').map((turn) => outcome(turn.body));
}

async function prompted(hosted: Hosted): Promise<number> {
  return (await until(async () => (await hosted.adapterLog()).findLast(({ method }) => method === 'session/prompt'))).pid as number;
}

function exitsTold(hosted: Hosted): unknown[] {
  return hosted.house.connections.at(-1)!.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false);
}

async function died(hosted: Hosted): Promise<void> {
  const harness = await prompted(hosted);
  process.kill(harness, 'SIGKILL');
  await until(() => !alive(harness));
  await settle();
}

it('tells the end of a turn whose process died once a message comes, and runs that message on a new process', async () => {
  const { hosted, session } = await working('@gate never');
  await died(hosted);
  expect(ends(hosted)).toEqual([]);

  hosted.call({ kind: 'message', text: '@say after', first: false, harness_session_id: session });

  await until(() => ends(hosted).length === 2);
  expect(ends(hosted)).toEqual([{ failed: 'exited' }, { text: 'after' }]);
});

it('tells the end of a turn whose process died once a Stop comes', async () => {
  const { hosted } = await working('@gate never');
  await died(hosted);
  expect(ends(hosted)).toEqual([]);
  const { turn } = hosted.turns.find((report) => report.path === '/kit/turns/start')!.body as { turn: string };

  hosted.call({ kind: 'interrupt', turn_id: turn });

  expect(await hosted.result(lastCall())).toEqual({});
  await until(() => ends(hosted).length === 1);
  expect(ends(hosted)).toEqual([{ failed: 'exited' }]);
});

it('tells the end of a turn whose process died once the answer to its question comes, and gives the answer to a new process', async () => {
  const { hosted, session } = await working('@ask');
  const question = (await until(() => hosted.interactions[0])).body as { interaction_id: string; request: unknown };
  await died(hosted);
  expect(ends(hosted)).toEqual([]);

  hosted.call({ kind: 'answer', harness_session_id: session, interaction_id: question.interaction_id, request: question.request, response: { outcome: { outcome: 'selected', optionId: 'allow' } } });

  await until(() => ends(hosted).length === 2);
  expect(ends(hosted)[0]).toEqual({ failed: 'exited' });
  const prompts = (await hosted.adapterLog()).filter(({ method }) => method === 'session/prompt');
  expect(prompts.at(-1)!.text).toContain('The User answered a question you asked earlier.');
});

it('tells the end of a turn whose process the Kit ends itself at once', async () => {
  const { hosted } = await working('@gate never');

  hosted.call({ kind: 'kill' });

  await hosted.result(lastCall());
  await until(() => ends(hosted).length === 1);
});

it('tells at once that a process ended whose turn had ended with its answer', async () => {
  const { hosted } = await working('@say done');
  await until(() => ends(hosted).length === 1);

  await died(hosted);

  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));
});

it('ends the command waiting on Runs of a turn whose process died under a change of the Engine before it tells that turn, its sub-agent left running', async () => {
  const started = emit('session/update', { update: { sessionUpdate: 'subagent_spawned', subagentSessionId: '$SESSION-child', name: 'Find the failing specs', task: 'Find the failing specs', capabilities: {} } });
  const command = { command: 'house agent run -' };
  const called = emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'call-wait', title: command.command, kind: 'execute', status: 'in_progress', rawInput: command } });
  const waiting = emit('session/update', { update: { sessionUpdate: 'async_task_spawned', asyncTaskId: 'wait', name: command.command, taskType: 'shell', toolCallId: 'call-wait' } });
  const { hosted } = await working(`${called}\n${waiting}\n${started}\n@say half\n@stall\n@gate never`, 'codex-acp');
  const harness = await prompted(hosted);
  await settle();
  hosted.call({ kind: 'change_engine' });
  const change = lastCall();
  await new Promise((resolve) => setTimeout(resolve, 200));

  process.kill(harness, 'SIGKILL');

  expect(await hosted.result(change)).toEqual({});
  const end = hosted.turns.find((turn) => turn.path === '/kit/turns/end')!.body as { content: { jobs: { state: string }[]; subagents: { state: string }[] } };
  expect(end.content.jobs.map(({ state }) => state)).toEqual(['ended']);
  expect(end.content.subagents.map(({ state }) => state)).toEqual(['running']);
});

it('tells at once that the process ended of a chat the next Kit took over with nothing to wait on', async () => {
  const { hosted } = await working('@say done');
  await until(() => ends(hosted).length === 1);
  await next(hosted);
  const told = exitsTold(hosted).length;

  process.kill(await prompted(hosted), 'SIGKILL');

  await until(() => exitsTold(hosted).length > told);
});

it('tells the end of a turn its AI had already called done, while its prompt is unanswered, no sooner than any other', async () => {
  const { hosted, session } = await working('@ended\n@gate never');
  await settle();
  await died(hosted);
  expect(ends(hosted)).toEqual([]);

  hosted.call({ kind: 'message', text: '@say after', first: false, harness_session_id: session });

  await until(() => ends(hosted).length === 2);
});

it('takes a waiting message out after the process of the turn before it died', async () => {
  const { hosted, session } = await working('@gate never');
  hosted.call({ kind: 'message', text: '/queued\n@say queued', first: false, harness_session_id: session, message_id: 'message-queued' });
  await settle();
  await died(hosted);

  hosted.call({ kind: 'take_out', message_id: 'message-queued' });

  expect(await hosted.result(lastCall())).toEqual({});
  await settle();
  expect((await hosted.adapterLog()).filter(({ method }) => method === 'session/prompt')).toHaveLength(1);
});
