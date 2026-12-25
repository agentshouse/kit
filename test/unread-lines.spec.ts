import type { Turn } from '@agentshouse/session-content';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { hostKit, lastCall, type Hosted } from './environment.ts';

async function opened(kind: string): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind }]);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  return hosted;
}

async function answered(hosted: Hosted, text: string, count: number): Promise<{ said: string; failed: unknown }> {
  hosted.call({ kind: 'message', text, first: false });
  const end = await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/end')[count - 1]);
  const { content, failed } = end.body as { content: Turn; failed?: string };
  return { said: content.parts.map((part) => (part.type === 'text' ? part.text : '')).join(''), failed };
}

async function processes(hosted: Hosted): Promise<number> {
  return new Set((await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid)).size;
}

function sent(method: string, params: Record<string, unknown>): string {
  return `@emit ${JSON.stringify({ method, params: { sessionId: '$SESSION', ...params } })}`;
}

function codexSent(method: string, params: Record<string, unknown>): string {
  return `@codex ${JSON.stringify({ messages: [{ method, params }] })}`;
}

it.each([
  ['claude-agent-acp', 'a task change with no patch', sent('_claude/sdkMessage', { message: { type: 'system', subtype: 'task_updated', task_id: 'private-words' } }), '_claude/sdkMessage task_updated'],
  ['claude-agent-acp', 'a context count with no categories', sent('_claude/sdkMessage', { message: { type: 'assistant', context_usage: { total_tokens: 1 } } }), '_claude/sdkMessage assistant'],
  [
    'claude-agent-acp',
    'a failure that names no actions',
    sent('session/update', { update: { sessionUpdate: 'session_info_update', _meta: { jetbrains: { air: { sessionFailure: { severity: 'error', title: 'private-words' } } } } } }),
    'session/update session_info_update',
  ],
  ['codex-acp', 'a thread status with no flags', codexSent('thread/status/changed', { threadId: 'private-words', status: { type: 'active' } }), 'thread/status/changed'],
  ['grok-build', 'a schedule with no next time', sent('_x.ai/scheduled_task_created', { update: { task_id: 'private-words' } }), '_x.ai/scheduled_task_created'],
  ['grok-build', 'a finished task with no snapshot', sent('_x.ai/task_completed', { update: {} }), '_x.ai/task_completed'],
])('keeps %s and its turn through %s, which it names in its log without what it holds', async (kind, _, line, named) => {
  const hosted = await opened(kind);

  expect(await answered(hosted, `@say before\n${line}\n@say after`, 1)).toEqual({ said: 'beforeafter', failed: undefined });
  expect(await answered(hosted, `${line}\n@say again`, 2)).toEqual({ said: 'again', failed: undefined });

  expect(await processes(hosted)).toBe(1);
  const skipped = hosted.kit.stderr().split('\n').filter((written) => written.includes('skipped a line'));
  expect(skipped).toHaveLength(1);
  expect(skipped[0]).toMatch(new RegExp(`of ${kind} \\d`));
  expect(skipped[0]).toContain(named);
  expect(skipped[0]).not.toContain('private-words');
});

it.each([
  ['a line that is no message of the protocol', '{"level":"info","text":"ready"}'],
  ['a number alone on a line', '42'],
  ['a form to fill that comes with no fields at all', '{"jsonrpc":"2.0","id":"odd","method":"elicitation/create"}'],
  ['a form to fill with an empty field', '{"jsonrpc":"2.0","id":"odd","method":"elicitation/create","params":{"mode":"form","requestedSchema":{"properties":{"a":null}}}}'],
])('keeps the AI and its turn through %s', async (_, line) => {
  const hosted = await opened('claude-agent-acp');

  expect(await answered(hosted, `@say before\n@line ${line}\n@say after`, 1)).toEqual({ said: 'beforeafter', failed: undefined });
  expect(await answered(hosted, '@say again', 2)).toEqual({ said: 'again', failed: undefined });

  expect(await processes(hosted)).toBe(1);
});

async function rests(hosted: Hosted, text: string): Promise<void> {
  const idles = hosted.idles.length;
  expect(await answered(hosted, `${text}\n@say ok`, 1)).toMatchObject({ failed: undefined });
  await until(() => hosted.idles[idles]);
}

it('rests a Codex chat after an item’s end that its reader cannot read', async () => {
  const hosted = await hostKit([{ harness: 'codex-acp' }]);
  hosted.call({ kind: 'open' });
  const { harness_session_id: threadId } = (await hosted.result(lastCall())) as { harness_session_id: string };
  await until(() => hosted.idles[1]);
  const item = (method: string, changes: unknown[]) => ({ method, params: { threadId, item: { id: 'edit-1', type: 'fileChange', changes } } });
  const call = sent('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'Edit', kind: 'edit', status: 'in_progress' } });

  await rests(hosted, `${call}\n@codex ${JSON.stringify({ messages: [item('item/started', []), item('item/completed', [{ path: 'a.md' }])] })}`);
});

it('rests a Grok Build chat after the end of a task that does not say which task ended', async () => {
  const hosted = await hostKit([{ harness: 'grok-build' }]);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  await until(() => hosted.idles[1]);
  const backgrounded = sent('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: 'task-1', command: 'sleep 9' } });

  await rests(hosted, `${backgrounded}\n${sent('_x.ai/task_completed', { update: {} })}`);
});

async function grok(tasks: string[]): Promise<{ hosted: Hosted; say(lines: string[], count: number): Promise<void> }> {
  const hosted = await hostKit([{ harness: 'grok-build' }]);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  await until(() => hosted.idles[1]);
  const backgrounded = tasks.map((task) => sent('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: task, command: 'sleep 9' } }));
  const say = async (lines: string[], count: number) => void expect(await answered(hosted, [...(count === 1 ? backgrounded : []), ...lines, '@say ok'].join('\n'), count)).toMatchObject({ failed: undefined });
  return { hosted, say };
}

const UNSAID_END = sent('_x.ai/task_completed', { update: {} });

it.each([
  ['the end of the other', sent('_x.ai/task_completed', { update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: 'task-2' } } })],
  ['a second end that says no task', UNSAID_END],
])('keeps a Grok Build chat at work after one end that says no task while two tasks are open, until %s', async (_, second) => {
  const { hosted, say } = await grok(['task-1', 'task-2']);
  const idles = hosted.idles.length;

  await say([UNSAID_END], 1);
  await settle();
  expect(hosted.idles).toHaveLength(idles);

  await say([second], 2);
  await until(() => hosted.idles[idles]);
});

function task(subtype: string, id: string): string {
  return sent('_claude/sdkMessage', { message: { type: 'system', subtype, task_id: id, task_type: 'local_bash' } });
}

it('rests a Claude Code chat once every task it has open had a change that cannot be read, and not before', async () => {
  const hosted = await opened('claude-agent-acp');
  await until(() => hosted.idles[1]);
  const idles = hosted.idles.length;

  expect(await answered(hosted, `${task('task_started', 'task-1')}\n${task('task_started', 'task-2')}\n${task('task_updated', 'task-1')}\n@say ok`, 1)).toMatchObject({ failed: undefined });
  await settle();
  expect(hosted.idles).toHaveLength(idles);

  expect(await answered(hosted, `${task('task_updated', 'task-2')}\n@say ok`, 2)).toMatchObject({ failed: undefined });
  await until(() => hosted.idles[idles]);
});

it.each([
  ['a change that ends it', [sent('_claude/sdkMessage', { message: { type: 'system', subtype: 'task_updated', task_id: 'task-2', patch: { status: 'completed' } } })]],
  [
    'the list of what runs taking it over, which then ends it',
    ['task-2', null].map((id) => sent('_claude/sdkMessage', { message: { type: 'system', subtype: 'background_tasks_changed', tasks: id === null ? [] : [{ task_id: id, task_type: 'local_bash' }] } })),
  ],
])('rests a Claude Code chat after a change it cannot read, once the other task leaves through %s', async (_, lines) => {
  const hosted = await opened('claude-agent-acp');
  await until(() => hosted.idles[1]);
  const idles = hosted.idles.length;
  expect(await answered(hosted, `${task('task_started', 'task-1')}\n${task('task_started', 'task-2')}\n${task('task_updated', 'task-1')}\n@say ok`, 1)).toMatchObject({ failed: undefined });

  expect(await answered(hosted, `${lines.join('\n')}\n@say ok`, 2)).toMatchObject({ failed: undefined });

  await until(() => hosted.idles[idles]);
});
