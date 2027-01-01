import type { Job, Subagent, TurnBackground } from '@agentshouse/session-content';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { idOf, until, type Received } from './double.ts';
import { emit, lastCall, textPart, type Hosted } from './environment.ts';
import { CLAUDE, CODEX, gate, GROK, hostedOn, killed, next } from './holders.ts';
import { contentOf, ends, everythingSent, grokNotified, jobsAfter, shell, spawned, update } from './jobs.ts';

const FAST_JOB_STOPS = ['--import', fileURLToPath(new URL('./fast-job-stops.ts', import.meta.url))];

const COMMAND = 'tail -f secrets-7f3a.log';
const UNKNOWN = { refused: 'the Agent’s server no longer knows it' };
const NOT_ALONE = { refused: 'the Agent’s AI cannot stop it alone' };
const NOT_STOPPED = { refused: 'the Agent’s AI did not stop it' };
const UNANSWERED = { refused: 'the Agent’s AI did not answer' };

const HELPER = 'call-helper';

type Start = (id: string) => string[];

const claudeCommand: Start = (id) => [shell(`call-${id}`, { command: COMMAND }), spawned(id, { name: COMMAND, description: COMMAND, toolCallId: `call-${id}` })];
const claudeMonitor: Start = (id) => [spawned(id, { taskType: 'monitor', canStop: false })];
const claudeWorkflow: Start = (id) => [spawned(id, { taskType: 'workflow', description: 'Review each file' })];
const claudeSchedule: Start = (id) => [
  update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'CronCreate', kind: 'other', status: 'pending', rawInput: { prompt: 'say hi' }, _meta: { claudeCode: { toolName: 'CronCreate' } } }),
  emit('_claude/sdkMessage', { message: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Scheduled' }] }, tool_use_result: { id: `cron-${id}`, recurring: true } } }),
  update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }),
];
const claudeSubagent: Start = (id) => [update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Read the specs', kind: 'think', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } })];
const codexCommand: Start = (id) => [shell(`call-${id}`, { command: COMMAND }), spawned(id, { name: COMMAND, toolCallId: `call-${id}` })];
const codexSubagent: Start = (id) => [update({ sessionUpdate: 'subagent_spawned', subagentSessionId: id, name: 'Read the specs', task: 'Read the specs', capabilities: {} })];
const grokTask = (task_id: string, fields: Record<string, unknown> = {}, session?: string) =>
  emit('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id, command: COMMAND, description: 'Watch the log', ...fields } }, session);
const grokCommand: Start = (id) => [grokTask(id)];
const grokMonitor: Start = (id) => [grokTask(id, { monitor_description: 'Watch the log' })];
const grokSchedule: Start = (id) => [emit('_x.ai/scheduled_task_created', { update: { sessionUpdate: 'scheduled_task_created', task_id: id, prompt: 'say hi', next_fire_at: '2200-01-01T00:00:00Z' } })];
const grokWorkflow: Start = (id) => [grokNotified({ sessionUpdate: 'workflow_updated', run_id: id, objective: 'Review each file', status: 'active' })];
const grokSubagent: Start = (id) => [
  update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Read the specs', status: 'pending', rawInput: { description: id }, _meta: { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } } }),
  grokNotified({ sessionUpdate: 'subagent_spawned', subagent_id: `agent-${id}`, child_session_id: `$SESSION-${id}`, description: id, subagent_type: 'general' }),
];
const grokWorkflowSubagent: Start = (id) => [
  grokNotified({ sessionUpdate: 'subagent_spawned', subagent_id: id, child_session_id: `$SESSION-${id}`, description: 'agent-1', subagent_type: 'general', workflow_run_id: 'wf-1' }),
];

async function running(hosted: Hosted, lines: string[]): Promise<string> {
  hosted.call({ kind: 'message', text: [...lines, '@say works', '@gate go', '@say on'].join('\n'), first: false });
  const start = await until(() => hosted.turns.at(-1));
  await until(async () => (await hosted.adapterLog()).some(({ method }) => method === 'session/prompt'));
  return idOf(start, 'turn');
}

function shown(hosted: Hosted, count: number): Promise<unknown> {
  return until(() => {
    const states = hosted.house.connections.at(-1)!.oneWayCalls.filter(({ type }) => type === 'state');
    const kinds = (states.at(-1)?.state as { running?: { count: number }[] } | undefined)?.running ?? [];
    return kinds.reduce((sum, kind) => sum + kind.count, 0) === count;
  });
}

async function stops(hosted: Hosted, turn_id: string, job: string): Promise<unknown> {
  hosted.call({ kind: 'stop_job', turn_id, job });
  return hosted.result(lastCall());
}

async function asked(hosted: Hosted): Promise<{ method: unknown; params: unknown }[]> {
  const methods = new Set(['_session/async_task/stop', '_x.ai/task/kill', '_x.ai/scheduler/delete', '_x.ai/subagent/cancel']);
  return (await hosted.adapterLog()).filter(({ method }) => methods.has(String(method))).map(({ method, params }) => ({ method, params }));
}

function standing(received: Received): Record<string, string> {
  const { jobs = [], subagents = [] } = contentOf(received);
  return Object.fromEntries([...jobs, ...subagents].map(({ key, state }: Job | Subagent) => [key, state]));
}

const sessionId = expect.any(String);

it.each([
  ['Claude Code command', CLAUDE, claudeCommand, '_session/async_task/stop', { sessionId, asyncTaskId: 'one' }],
  ['Claude Code workflow', CLAUDE, claudeWorkflow, '_session/async_task/stop', { sessionId, asyncTaskId: 'one' }],
  ['Codex command', CODEX, codexCommand, '_session/async_task/stop', { sessionId, asyncTaskId: 'one' }],
  ['Grok Build command', GROK, grokCommand, '_x.ai/task/kill', { sessionId, taskId: 'one' }],
  ['Grok Build monitor', GROK, grokMonitor, '_x.ai/task/kill', { sessionId, taskId: 'one' }],
  ['Grok Build schedule', GROK, grokSchedule, '_x.ai/scheduler/delete', { sessionId, taskId: 'one' }],
  ['Grok Build sub-agent', GROK, grokSubagent, '_x.ai/subagent/cancel', { sessionId, subagentId: 'agent-one' }],
  ['sub-agent of a Grok Build workflow', GROK, grokWorkflowSubagent, '_x.ai/subagent/cancel', { sessionId, subagentId: 'one' }],
] as [string, string, Start, string, object][])('stops one of two of a %s while the turn runs: that one reads stopped, the other and the turn go on, and no command goes to House', async (_what, kind, start, method, params) => {
  const hosted = await hostedOn(kind);
  hosted.watch(true);
  const turn = await running(hosted, [...start('one'), ...start('two')]);
  await shown(hosted, 2);

  expect(await stops(hosted, turn, 'one')).toEqual({});
  await shown(hosted, 1);
  expect(await asked(hosted)).toEqual([{ method, params }]);
  expect(await stops(hosted, turn, 'one')).toEqual({});
  expect(await asked(hosted)).toHaveLength(1);

  await gate(hosted, 'go');
  const [end] = await ends(hosted, 1);
  expect(end!.body).not.toHaveProperty('failed');
  expect(standing(end!)).toEqual({ one: 'stopped', two: 'running' });
  expect(contentOf(end!).parts.filter(({ type }) => type !== 'counts')).toEqual([textPart('workson')]);
  expect(everythingSent(hosted)).not.toContain('7f3a');
  expect(hosted.kit.stderr()).not.toContain('7f3a');
});

it('ends with a stopped Grok Build sub-agent the command it started, and stops one command of a sub-agent by itself', async () => {
  const hosted = await hostedOn(GROK);
  const child = `$SESSION-${HELPER}`;
  const turn = await running(hosted, [...grokSubagent(HELPER), grokTask('one', {}, child), grokTask('two', {}, child), ...grokCommand('own')]);
  await shown(hosted, 4);
  expect(await stops(hosted, turn, 'one')).toEqual({});
  await shown(hosted, 3);
  expect(await stops(hosted, turn, HELPER)).toEqual({});
  await gate(hosted, 'go');
  const [end] = await ends(hosted, 1);
  expect(standing(end!)).toEqual({ one: 'stopped', two: 'stopped', own: 'running', [HELPER]: 'stopped' });
});

it.each([
  ['Claude Code monitor', CLAUDE, claudeMonitor],
  ['Claude Code schedule', CLAUDE, claudeSchedule],
  ['Claude Code sub-agent', CLAUDE, claudeSubagent],
  ['Codex sub-agent', CODEX, codexSubagent],
  ['Grok Build workflow', GROK, grokWorkflow],
] as [string, string, Start][])('answers that a %s cannot be stopped alone, asking its harness nothing', async (_what, kind, start) => {
  const hosted = await hostedOn(kind);
  const turn = await running(hosted, start('one'));
  await shown(hosted, 1);
  expect(await stops(hosted, turn, 'one')).toEqual(NOT_ALONE);
  expect(await stops(hosted, turn, 'unknown')).toEqual(UNKNOWN);
  expect(await asked(hosted)).toEqual([]);
  await gate(hosted, 'go');
  expect(standing((await ends(hosted, 1))[0]!)).toEqual({ one: 'running' });
});

it.each([
  ['refuses', 'error'],
  ['says it stopped nothing', 'no'],
])('answers that a job was not stopped where its harness %s, and it runs on', async (_how, how) => {
  const hosted = await hostedOn(CLAUDE);
  const turn = await running(hosted, claudeCommand('one'));
  await shown(hosted, 1);
  await writeFile(join(hosted.home, 'refuse-job-stop'), how);
  expect(await stops(hosted, turn, 'one')).toEqual(NOT_STOPPED);
  await gate(hosted, 'go');
  expect(standing((await ends(hosted, 1))[0]!)).toEqual({ one: 'running' });
});

it('answers a stop of a Grok Build command that had ended by itself as done', async () => {
  const hosted = await hostedOn(GROK);
  const turn = await running(hosted, grokCommand('one'));
  await shown(hosted, 1);
  await writeFile(join(hosted.home, 'refuse-job-stop'), 'not_found');
  expect(await stops(hosted, turn, 'one')).toEqual(NOT_STOPPED);
  await writeFile(join(hosted.home, 'refuse-job-stop'), 'already_exited');
  expect(await stops(hosted, turn, 'one')).toEqual({});
  await gate(hosted, 'go');
  await ends(hosted, 1);
});

it('answers that the harness said nothing before House gives up, and shows the job stopped when it does stop', async () => {
  const hosted = await hostedOn(CODEX, { node: FAST_JOB_STOPS });
  const turn = await running(hosted, codexCommand('one'));
  await shown(hosted, 1);
  await gate(hosted, 'hold-job-stop');
  expect(await stops(hosted, turn, 'one')).toEqual(UNANSWERED);
  await rm(join(hosted.home, 'hold-job-stop'));
  await shown(hosted, 0);
  await gate(hosted, 'go');
  expect(standing((await ends(hosted, 1))[0]!)).toEqual({ one: 'stopped' });
});

it('answers a stop its process ended before as done, since the job ended with that process', async () => {
  const hosted = await hostedOn(CLAUDE);
  const turn = await running(hosted, claudeCommand('one'));
  await shown(hosted, 1);
  await gate(hosted, 'hold-job-stop');
  hosted.call({ kind: 'stop_job', turn_id: turn, job: 'one' });
  const stop = lastCall();
  await until(async () => (await asked(hosted)).length === 1);
  hosted.call({ kind: 'kill' });
  expect(await hosted.result(stop)).toEqual({});
  expect(standing((await ends(hosted, 1))[0]!)).toEqual({ one: 'stopped' });
});

it('stops a job at once while the harness has yet to answer another request of the chat', async () => {
  const hosted = await hostedOn(CODEX);
  const turn = await running(hosted, codexCommand('one'));
  await shown(hosted, 1);
  await writeFile(join(hosted.home, 'hold-option'), 'next-model');
  hosted.call({ kind: 'option', model: 'next-model' });
  const option = lastCall();
  await until(async () => (await hosted.adapterLog()).some(({ method, params }) => method === 'session/set_config_option' && (params as { value: string }).value === 'next-model'));
  expect(await stops(hosted, turn, 'one')).toEqual({});
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(option);
  await rm(join(hosted.home, 'hold-option'));
  await hosted.result(option);
  await gate(hosted, 'go');
  await ends(hosted, 1);
});

it.each([
  ['command', CLAUDE, claudeCommand],
  ['command', CODEX, codexCommand],
  ['sub-agent', GROK, grokSubagent],
] as [string, string, Start][])('stops a %s of %s that a chat started before a planned restart, once its turn has ended', async (_what, kind, start) => {
  const hosted = await hostedOn(kind);
  const turn = await running(hosted, start('one'));
  await gate(hosted, 'go');
  await ends(hosted, 1);
  await next(hosted);
  expect(await stops(hosted, turn, 'one')).toEqual({});
  const late = await until(() => hosted.background[0]);
  const { subagents = [] } = (late.body as { content: TurnBackground }).content;
  expect([...jobsAfter(late), ...subagents].map(({ key, state }) => [key, state])).toEqual([['one', 'stopped']]);
  expect(idOf(late, 'turn')).toBe(turn);
  await killed(hosted);
});

it('answers a stop of a schedule Grok Build told of as it opened the chat again as done where that opening failed', async () => {
  const hosted = await hostedOn(GROK);
  hosted.call({ kind: 'message', text: '@say made', first: false });
  const [first] = await ends(hosted, 1);
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());
  await writeFile(join(hosted.home, 'resume-tells'), grokSchedule('one')[0]!);
  await writeFile(join(hosted.home, 'refuse-model'), 'session-model');
  hosted.call({ kind: 'message', text: '@say on', first: false });
  expect(await hosted.result(lastCall())).toHaveProperty('refused');
  expect(await stops(hosted, idOf(first!, 'turn'), 'one')).toEqual({});
});
