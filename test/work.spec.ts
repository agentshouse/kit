import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { clocked as shifting, emit, hostKit, lastCall, waitedInBackground, type Hosted, type Hosting } from './environment.ts';

type Recorded = { method: string; params: Record<string, any> };

const ended = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/end');

function fixture(name: string): string {
  return fileURLToPath(new URL(`./fixtures/work/${name}.jsonl`, import.meta.url));
}

function recorded(name: string): Recorded[] {
  return readFileSync(fixture(name), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Recorded);
}

async function written(hosted: Hosted, name: string, lines: Recorded[]): Promise<string> {
  const path = join(hosted.home, `${name}.jsonl`);
  await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return path;
}

function raw(line: Recorded): Record<string, any> {
  return line.params.message ?? {};
}

async function opened(kind: string, hosting: Hosting = {}): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind }], hosting);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  await until(() => hosted.idles[1]);
  return hosted;
}

async function stays(hosted: Hosted, text: string, idle: boolean): Promise<void> {
  const idles = hosted.idles.length;
  const turns = ended(hosted).length;
  hosted.call({ kind: 'message', text: `${text}\n@say ok`, first: false });
  await until(() => ended(hosted)[turns]);
  if (idle) {
    await until(() => hosted.idles[idles]);
  } else {
    await settle();
    expect(hosted.idles).toHaveLength(idles);
  }
}

it.each([
  ['a background shell', 'claude-shell'],
  ['a Monitor', 'claude-monitor'],
  ['a background sub-agent', 'claude-subagent'],
  ['a Workflow', 'claude-workflow'],
])('stays busy over Claude Code’s recorded %s until the level no longer lists it', async (_form, name) => {
  const hosted = await opened('claude-agent-acp');
  const end = recorded(name).findLastIndex((line) => raw(line).subtype === 'background_tasks_changed');

  await stays(hosted, `@play ${fixture(name)} 0 ${end}`, false);

  await stays(hosted, `@play ${fixture(name)} ${end}`, true);
});

it.each([
  ['a background shell', 'claude-shell'],
  ['a Monitor', 'claude-monitor'],
])('stays busy over Claude Code’s recorded %s from its notification until the turn that answers it runs', async (_form, name) => {
  const hosted = await opened('claude-agent-acp');
  const answers = recorded(name).findLastIndex((line) => raw(line).subtype === 'session_state_changed' && raw(line).state === 'running');

  await stays(hosted, `@play ${fixture(name)} 0 ${answers}`, false);

  await stays(hosted, `@play ${fixture(name)} ${answers}`, true);
});

it('stays busy while the level lists an ambient task', async () => {
  const hosted = await opened('claude-agent-acp');
  const levels = recorded('claude-monitor')
    .filter((line) => raw(line).subtype === 'background_tasks_changed')
    .map((line) => {
      const tasks = (raw(line).tasks as Record<string, unknown>[]).map((task) => ({ ...task, ambient: true }));
      return { ...line, params: { ...line.params, message: { ...raw(line), tasks } } };
    });
  const path = await written(hosted, 'ambient', levels);

  await stays(hosted, `@play ${path} 0 ${levels.length - 1}`, false);

  await stays(hosted, `@play ${path} ${levels.length - 1}`, true);
});

it('stays busy from a task’s start edge until its notification when no level lists it', async () => {
  const hosted = await opened('claude-agent-acp');
  const task = raw(recorded('claude-subagent').find((line) => raw(line).owned_by_subagent === true)!).task_id as string;
  const owned = recorded('claude-subagent').filter((line) => raw(line).task_id === task);
  const path = await written(hosted, 'owned', owned);

  await stays(hosted, `@play ${path} 0 1`, false);

  await stays(hosted, `@play ${path} 1`, true);
});

it('stays busy while a hook runs', async () => {
  const hosted = await opened('claude-agent-acp');
  const hooks = recorded('claude-shell').filter((line) => raw(line).hook_event === 'PostToolUse');
  const path = await written(hosted, 'hook', hooks);

  await stays(hosted, `@play ${path} 0 1`, false);

  await stays(hosted, `@play ${path} 1`, true);
});

it('stays busy from a CronCreate until its CronDelete', async () => {
  const hosted = await opened('claude-agent-acp');
  const wakeup = recorded('claude-cron').find((line) => line.params.update?._meta?.claudeCode?.toolName === 'ScheduleWakeup')!.params.update
    .toolCallId;
  const crons = await written(
    hosted,
    'crons',
    recorded('claude-cron').filter((line) => line.params.update?.toolCallId !== wakeup),
  );

  await stays(hosted, `@play ${crons}`, false);

  await stays(hosted, `@play ${fixture('claude-cron-delete')}`, true);
});

const [ONCE, WEEK, MONTH] = ['claude-schedule-once', 'claude-schedule-fires', 'claude-schedule-last-firing'].map((name) => fileURLToPath(new URL(`./fixtures/events/${name}.jsonl`, import.meta.url))) as [string, string, string];
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function fires(hosted: Hosted, gate: string): Promise<void> {
  const turns = ended(hosted).length;
  await writeFile(join(hosted.home, gate), '');
  await until(() => ended(hosted)[turns]);
  await settle();
}

it('stays busy over Claude Code’s recorded schedule that runs once while it waits, through a turn that starts after its moment, and while its own turn runs, until that turn has ended', async () => {
  const hosted = await opened('claude-agent-acp');

  await stays(hosted, `@play ${ONCE} 0 20\n@unprompted 0 @gate fire;@play ${ONCE} 20 26;@gate end;@play ${ONCE} 26`, false);
  await stays(hosted, 'Go on', false);

  await writeFile(join(hosted.home, 'fire'), '');
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start')[2]);
  await settle();
  expect(hosted.idles).toHaveLength(2);

  await writeFile(join(hosted.home, 'end'), '');
  await until(() => hosted.idles[2]);
  expect(ended(hosted)).toHaveLength(3);
});

const FIRING = `@play ${ONCE} 20`;

function set(id: string, cron: string, next: number | undefined, recurring = true): string {
  const _meta = { claudeCode: { toolName: 'CronCreate' } };
  const answer = { id, recurring, nextFireAt: next, ...(recurring ? { maxAgeMs: 30 * DAY } : {}) };
  return [
    emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: `call-${id}`, title: 'CronCreate', kind: 'other', status: 'pending', rawInput: { cron, prompt: id, recurring }, _meta } }),
    emit('_claude/sdkMessage', { message: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${id}`, content: 'Scheduled' }] }, tool_use_result: answer } }),
    emit('session/update', { update: { sessionUpdate: 'tool_call_update', toolCallId: `call-${id}`, status: 'completed' } }),
  ].join('\n');
}

it('stays busy over a daily schedule past its age until it has run for the last time, while one that runs each minute runs for its last beside it', async () => {
  const { shift, hosting } = await shifting();
  const hosted = await opened('claude-agent-acp', hosting);
  const now = Date.now();
  const daily = new Date(now + 2 * HOUR);
  daily.setSeconds(0, 0);
  const first = daily.getTime() - now;
  const minutely = set('00000001', '* * * * *', now + 60_000 - (now % 60_000));

  await stays(hosted, `${minutely}\n${set('00000002', `${daily.getMinutes()} ${daily.getHours()} * * *`, daily.getTime())}\n@unprompted 0 @gate both;${FIRING};@gate again;${FIRING};@gate last;${FIRING};@gate over;${FIRING}`, false);
  await shift(29 * DAY + first + 90_000);
  await fires(hosted, 'both');
  await fires(hosted, 'again');

  await shift(30 * DAY + HOUR);
  await fires(hosted, 'last');
  expect(hosted.idles).toHaveLength(2);

  await shift(30 * DAY + first + 90_000);
  await fires(hosted, 'over');
  expect(hosted.idles).toHaveLength(3);
});

it.each([
  ['due half a minute later', 30_000],
  ['whose moment its answer does not name', undefined],
])('stays busy over a schedule that runs once, %s, while Claude Code tells twice of the last firing of one beside it, until its own turn has ended', async (_when, after) => {
  const { shift, hosting } = await shifting();
  const hosted = await opened('claude-agent-acp', hosting);
  const once = set('once', '* * * * *', after === undefined ? undefined : Date.now() + 31 * DAY + after, false);

  await stays(hosted, `@play ${MONTH} 0 20\n${once}\n@unprompted 0 @gate last;@play ${MONTH} 33;@gate own;${FIRING}`, false);
  await shift(31 * DAY);
  await fires(hosted, 'last');
  expect(hosted.idles).toHaveLength(2);

  await shift(31 * DAY + 60_000);
  await fires(hosted, 'own');
  expect(hosted.idles).toHaveLength(3);
});

it('stays busy over a schedule whose moment its answer does not name while Claude Code tells in one turn of the last firing of one beside it, twice, and of the firing of another', async () => {
  const { shift, hosting } = await shifting();
  const hosted = await opened('claude-agent-acp', hosting);
  const lines = readFileSync(MONTH, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Recorded);
  const both = await written(hosted, 'both', [...lines.slice(33, 39), lines[38]!, ...lines.slice(39)]);
  const beside = `${set('once', '* * * * *', Date.now() + DAY, false)}\n${set('unnamed', '* * * * *', undefined, false)}`;

  await stays(hosted, `@play ${MONTH} 0 20\n${beside}\n@unprompted 0 @gate last;@play ${both};@gate own;${FIRING}`, false);
  await shift(31 * DAY);
  await fires(hosted, 'last');
  expect(hosted.idles).toHaveLength(2);

  await fires(hosted, 'own');
  expect(hosted.idles).toHaveLength(3);
});

it('stays busy over a schedule whose minutes stand unevenly apart until it has fired at its age, half a minute after the first of them and half an hour after the second', async () => {
  const { shift, hosting } = await shifting();
  const start = Date.now();
  const made = new Date(start + DAY);
  made.setHours(10, 10, 10, 0);
  const ahead = made.getTime() - start;
  await shift(ahead);
  const hosted = await opened('claude-agent-acp', hosting);
  const second = new Date(made).setHours(10, 41, 0, 0);

  await stays(hosted, `${set('ccaa2990', '10,11 10 * * *', second)}\n@unprompted 0 @gate second;${FIRING};@gate first;${FIRING}`, false);
  await shift(ahead + 29 * DAY + 31 * 60_000);
  await fires(hosted, 'second');
  expect(hosted.idles).toHaveLength(2);

  await shift(ahead + 30 * DAY + 15_000);
  await fires(hosted, 'first');
  expect(hosted.idles).toHaveLength(3);
});

it('ends a schedule that runs once as it fires between two firings of one of every five minutes, which Claude Code runs 285 seconds after it last did', async () => {
  const { shift, hosting } = await shifting();
  const hosted = await opened('claude-agent-acp', hosting);
  const now = Date.now();
  const five = set('7ca442a3', '*/5 * * * *', now + 285_000);

  await stays(hosted, `${five}\n${set('once', '* * * * *', now + 600_000, false)}\n@unprompted 0 @gate one;${FIRING};@gate two;${FIRING};@gate once;${FIRING}`, false);
  for (const [gate, by] of [['one', 287_000], ['two', 575_000], ['once', 602_000]] as const) {
    await shift(by);
    await fires(hosted, gate);
  }
  expect(hosted.idles).toHaveLength(2);

  await stays(hosted, `@play ${fixture('claude-cron-delete')}`, true);
});

it.each([
  ['two of seven days', WEEK, 7, [25, 38], ['age']],
  ['one of thirty days', MONTH, 30, [20, 33], []],
] as [string, string, number, [number, number], string[]][])('stays busy over Claude Code’s recorded schedules that repeat until each has fired at the age its answer names, %s', async (_age, path, days, [made, fired], others) => {
  const { shift, hosting } = await shifting();
  const hosted = await opened('claude-agent-acp', hosting);
  const firing = `@play ${path} ${made} ${fired}`;

  const lasts = [...others, 'last'].map((gate) => `@gate ${gate};@play ${path} ${fired}`);
  await stays(hosted, `@play ${path} 0 ${made}\n@unprompted 0 @gate hour;${firing};@gate before;${firing};${lasts.join(';')}`, false);
  await shift(HOUR);
  await fires(hosted, 'hour');
  await shift(days * DAY - HOUR);
  await fires(hosted, 'before');
  await shift(days * DAY + HOUR);
  await stays(hosted, 'Go on', false);
  for (const other of others) await fires(hosted, other);
  expect(hosted.idles).toHaveLength(2);

  await fires(hosted, 'last');
  expect(hosted.idles).toHaveLength(3);
});

it('stays busy over a schedule that repeats and whose answer names no age, however old it fires', async () => {
  const { shift, hosting } = await shifting();
  const hosted = await opened('claude-agent-acp', hosting);
  const lines = readFileSync(MONTH, 'utf8').replaceAll('Auto-expires after 30 days. ', '').replace(',"maxAgeMs":2592000000', '').trim().split('\n');
  const path = await written(hosted, 'ageless', lines.map((line) => JSON.parse(line) as Recorded));

  await stays(hosted, `@play ${path} 0 20`, false);
  await shift(400 * DAY);

  await stays(hosted, `@play ${path} 33`, false);
});

const cron = (id: string, fields: Record<string, unknown>) =>
  emit('session/update', { update: { toolCallId: id, _meta: { claudeCode: { toolName: 'CronCreate', parentToolUseId: 'call-helper' } }, ...fields } });

it('stays busy from a schedule a Claude Code sub-agent sets while the turn that started it ends, until that schedule is deleted', async () => {
  const hosted = await opened('claude-agent-acp');
  const helper = emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'call-helper', title: 'Watch', kind: 'think', status: 'in_progress', _meta: { claudeCode: { toolName: 'Agent' } } } });
  const sets = cron('cron-1', { sessionUpdate: 'tool_call', title: 'CronCreate', kind: 'other', status: 'pending', rawInput: { cron: '0 3 1 1 *', prompt: 'say hi', recurring: true } });
  const set = cron('cron-1', { sessionUpdate: 'tool_call_update', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Scheduled recurring job 7ca442a3 (0 3 1 1 *).' } }] });

  await stays(hosted, `${helper}\n${sets}`, true);
  await stays(hosted, set, false);

  await stays(hosted, `@play ${fixture('claude-cron-delete')}`, true);
});

it('stays busy over a schedule whose answer names no id when another is deleted', async () => {
  const hosted = await opened('claude-agent-acp');
  const sets = cron('cron-1', { sessionUpdate: 'tool_call', title: 'CronCreate', kind: 'other', status: 'pending', rawInput: { cron: '0 3 1 1 *', prompt: 'say hi', recurring: true } });

  await stays(hosted, `${sets}\n${cron('cron-1', { sessionUpdate: 'tool_call_update', status: 'completed', content: [] })}`, false);

  await stays(hosted, `@play ${fixture('claude-cron-delete')}`, false);
});

async function wakeup(hosted: Hosted, reported: string): Promise<{ path: string; runs: number[] }> {
  const lines = recorded('claude-wakeup').map((line) => JSON.parse(JSON.stringify(line).replace('16:36:00 (in 82s)', reported)) as Recorded);
  const runs = lines.flatMap((line, index) => (raw(line).state === 'running' ? [index] : []));
  return { path: await written(hosted, 'wakeup', lines), runs };
}

function clocked(at: string): Hosting {
  return {
    environment: { TZ: 'UTC', KIT_CLOCK: at, NODE_OPTIONS: `--import=${fileURLToPath(new URL('./clock.ts', import.meta.url))}` },
  };
}

it.each([
  ['as recorded', '2026-11-04T16:34:38Z', '16:36:00 (in 82s)'],
  ['past midnight', '2026-10-10T23:59:00Z', '00:00:42 (in 102s)'],
  ['more than half a day ahead', '2026-10-10T17:00:00Z', '07:00:00 (in 50400s)'],
])('stays busy from a ScheduleWakeup through turns that start before the time it reports, %s', async (_, clock, reported) => {
  const hosted = await opened('claude-agent-acp', clocked(clock));
  const { path, runs } = await wakeup(hosted, reported);

  await stays(hosted, `@play ${path} 0 ${runs[1]}`, false);

  await stays(hosted, `@play ${path} ${runs[1]}`, false);
});

it.each([
  ['as reported', '2026-10-10T16:29:00Z', '16:29:00 (in 0s)'],
  ['across midnight', '2026-10-10T23:59:59.500Z', '23:59:59 (in 1s)'],
])('ends a ScheduleWakeup at the first turn that starts at or after the time it reports, %s', async (_, clock, reported) => {
  const hosted = await opened('claude-agent-acp', clocked(clock));
  const { path, runs } = await wakeup(hosted, reported);

  await stays(hosted, `@play ${path} 0 ${runs[1]}`, false);

  await stays(hosted, `@play ${path} ${runs[1]} ${runs[2]}`, true);
});

it('stays busy from a ScheduleWakeup whose time it cannot read until a turn Claude Code started by itself has ended', async () => {
  const hosted = await opened('claude-agent-acp');
  const { path, runs } = await wakeup(hosted, 'soon');

  await stays(hosted, `@play ${path} 0 ${runs[1]}`, false);
  await stays(hosted, `@play ${path} ${runs[1]} ${runs[2]}\n@unprompted 0 @gate wake;@play ${ONCE} 20`, false);

  await fires(hosted, 'wake');
  expect(hosted.idles).toHaveLength(3);
});

it('stays busy while the working directory holds a durable schedule when a session resumes', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  await until(() => hosted.idles[0]);
  await mkdir(join(hosted.agentFolder, '.claude'));
  const tasks = join(hosted.agentFolder, '.claude', 'scheduled_tasks.json');
  await writeFile(tasks, JSON.stringify({ tasks: [{ id: '7b99af94', cron: '0 3 1 1 *', prompt: 'say hi', createdAt: 1791648534000, recurring: true }] }));

  hosted.call({ kind: 'message', text: '@say resumed', first: false, harness_session_id: 'session-earlier' });
  await until(() => ended(hosted)[0]);
  await settle();
  expect(hosted.idles).toHaveLength(1);
  expect((await hosted.adapterLog()).some((entry) => entry.method === 'session/resume')).toBe(true);

  await rm(tasks);
  await until(() => hosted.idles[1]);
});

it('stays busy while a goal is active', async () => {
  const hosted = await opened('claude-agent-acp');
  const cleared = { sessionUpdate: 'session_info_update', _meta: { jetbrains: { air: { version: 1, goal: null } } } };

  await stays(hosted, `@play ${fixture('claude-goal')}`, false);

  await stays(hosted, emit('session/update', { update: cleared }), true);
});

it('stays busy while a Codex background terminal is open after its turn ends', async () => {
  const hosted = await opened('codex-acp');
  const end = recorded('codex-terminal').findLastIndex((line) => line.method === 'item/completed');

  await stays(hosted, `@stream ${fixture('codex-terminal')} 0 ${end}`, false);

  await stays(hosted, `@stream ${fixture('codex-terminal')} ${end}`, true);
});

function lastBackground(hosted: Hosted): unknown {
  return hosted.connection.oneWayCalls.filter(({ type }) => type === 'activity').at(-1)?.background;
}

it('waits on Runs over Claude Code’s recorded background shell whose command runs house agent run, until it ends', async () => {
  const hosted = await opened('claude-agent-acp');
  const lines = readFileSync(fileURLToPath(new URL('./fixtures/events/claude-background.jsonl', import.meta.url)), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line.replaceAll('"command":"sleep 8"', '"command":"house agent run -"')) as Recorded);
  const end = lines.findIndex((line) => line.params?.message?.subtype === 'task_updated');
  const played = await written(hosted, 'claude-background', lines);

  const tell = await waitedInBackground(hosted, (text) => stays(hosted, text, false), `@play ${played} 0 ${end}\n@runs`);
  tell('working', true);
  await until(() => lastBackground(hosted) === 'runs');

  await stays(hosted, `@play ${played} ${end}`, true);
});

it('waits on Runs over a Codex background terminal whose command runs house agent run, until it ends', async () => {
  const hosted = await opened('codex-acp');
  const terminal = 'exec-57554527-d25b-409a-aa06-8f7e0beea8d1';
  const update = (fields: Record<string, unknown>) => `@emit ${JSON.stringify({ method: 'session/update', params: { sessionId: '$SESSION', update: fields } })}`;
  const started = [
    update({ sessionUpdate: 'tool_call', toolCallId: terminal, title: 'house agent run -', kind: 'execute', status: 'in_progress', rawInput: { command: 'house agent run -' } }),
    update({ sessionUpdate: 'async_task_spawned', asyncTaskId: terminal, name: 'house agent run -', taskType: 'shell', toolCallId: terminal }),
  ];
  const end = recorded('codex-terminal').findLastIndex((line) => line.method === 'item/completed');

  const tell = await waitedInBackground(hosted, (text) => stays(hosted, text, false), [...started, `@stream ${fixture('codex-terminal')} 0 ${end}`, '@runs'].join('\n'));
  tell('working', true);
  await until(() => lastBackground(hosted) === 'runs');

  await stays(hosted, [`@stream ${fixture('codex-terminal')} ${end}`, update({ sessionUpdate: 'async_task_state_update', asyncTaskId: terminal, state: 'completed' })].join('\n'), true);
});

it('stays busy while a Codex sub-agent’s thread runs, also after the adapter reports the sub-agent failed', async () => {
  const hosted = await opened('codex-acp');
  const lines = recorded('codex-subagent');
  const child = lines.find((line) => line.params.item?.type === 'subAgentActivity')!.params.item.agentThreadId as string;
  const childIdle = lines.findLastIndex((line) => line.params.threadId === child && line.params.status?.type === 'idle');
  const failed = { sessionUpdate: 'subagent_state_update', subagentSessionId: child, state: 'failed' };

  await stays(hosted, `@stream ${fixture('codex-subagent')} 0 ${childIdle}`, false);
  await stays(hosted, emit('session/update', { update: failed }), false);

  await stays(hosted, `@stream ${fixture('codex-subagent')} ${childIdle}`, true);
});

it('stays busy while Codex runs an internal thread of its own', async () => {
  const hosted = await opened('codex-acp');
  const titling = recorded('codex-subagent').find((line) => JSON.stringify(line.params.item?.content ?? '').includes('generate a very short title'))!;
  const lines = recorded('codex-subagent').filter((line) => line.params.threadId === titling.params.threadId);
  const own = await written(hosted, 'internal', lines);
  const idle = lines.findIndex((line) => line.params.status?.type === 'idle');

  await stays(hosted, `@stream ${own} 0 ${idle}`, false);

  await stays(hosted, `@stream ${own} ${idle}`, true);
});

it('stays busy while a Codex thread’s queue holds an entry', async () => {
  const hosted = await opened('codex-acp');
  const thread = recorded('codex-queue')[0]!.params.threadId as string;
  const changed = recorded('codex-queue').findIndex((line) => line.method === 'thread/queue/changed');
  const idle = recorded('codex-queue').findIndex((line) => line.params.status?.type === 'idle');

  await stays(hosted, `@codex ${JSON.stringify({ queue: { [thread]: 1 } })}\n@stream ${fixture('codex-queue')} 0 ${changed + 1}`, false);
  await stays(hosted, `@stream ${fixture('codex-queue')} ${changed + 1} ${idle + 1}`, false);

  await stays(hosted, `@codex ${JSON.stringify({ queue: { [thread]: 0 } })}\n@stream ${fixture('codex-queue')} ${idle + 1}`, true);
});

it('stays busy while a Codex goal is active', async () => {
  const hosted = await opened('codex-acp');
  const complete = recorded('codex-goal').findIndex((line) => line.params.goal?.status === 'complete');

  await stays(hosted, `@stream ${fixture('codex-goal')} 0 ${complete}`, false);

  await stays(hosted, `@stream ${fixture('codex-goal')} ${complete}`, true);
});

it('keeps a Codex Session busy once its stream is lost', async () => {
  const hosted = await opened('codex-acp');

  await stays(hosted, '@lose', false);

  hosted.call({ kind: 'kill' });
  await until(() => hosted.idles[2]);
});

it('keeps a Codex Session busy and its turn open once its stream stalls, until the Session process exits', async () => {
  const hosted = await opened('codex-acp');
  hosted.watch(true);

  hosted.call({ kind: 'message', text: '@stall\n@say ok', first: false });
  await until(() => hosted.connection.oneWayCalls.some((oneWayCall) => JSON.stringify(oneWayCall.operation ?? {}).includes('"text":"ok"')));
  await settle();
  expect(ended(hosted)).toHaveLength(0);
  expect(hosted.idles).toHaveLength(2);

  hosted.call({ kind: 'kill' });
  await until(() => ended(hosted)[0]);
  await until(() => hosted.idles[2]);
});

it('reports a Codex Session idle once its turn ends, even with its memory feature on', async () => {
  const hosted = await opened('codex-acp', { prepare: (home) => writeFile(join(home, 'codex-memories'), '') });

  await stays(hosted, 'hello', true);
});

const IDLE = { turn: 'ended', secret: false, background: false };

function activities(hosted: Hosted): unknown[] {
  return hosted.connection.oneWayCalls.filter(({ type }) => type === 'activity').map(({ turn, secret, background }) => ({ turn, secret, background }));
}

function turnEnd(lines: Recorded[]): number {
  const prompt = lines.find((line) => line.method === '_x.ai/queue/changed' && line.params.runningPromptId)!.params.runningPromptId as string;
  const end = lines.findIndex((line) => line.params.update?.sessionUpdate === 'turn_completed' && line.params.update.prompt_id === prompt) + 1;
  return lines[end]?.method === '_x.ai/session/prompt_complete' ? end + 1 : end;
}

async function reportedAfterTurn(hosted: Hosted, path: string, lines: Recorded[], background: unknown): Promise<void> {
  const idles = hosted.idles.length;
  const turns = ended(hosted).length;
  const end = turnEnd(lines);
  const from = activities(hosted).length;
  hosted.call({ kind: 'message', text: `@play ${path} 0 ${end}\n@unprompted 0 @gate go;@play ${path} ${end}`, first: false });
  await until(() => ended(hosted)[turns]);
  await settle();
  expect(hosted.idles).toHaveLength(idles);
  expect(activities(hosted).at(-1)).toEqual({ turn: 'ended', secret: false, background });

  await writeFile(join(hosted.home, 'go'), '');

  await until(() => hosted.idles[idles]);
  expect(ended(hosted)).toHaveLength(turns + 2);
  const reported = activities(hosted).slice(from);
  expect(reported.at(-1)).toEqual(IDLE);
  expect(reported.slice(0, -1)).not.toContainEqual(IDLE);
}

it.each([
  ['background command', 'grok-shell'],
  ['background sub-agent', 'grok-subagent'],
  ['background command that ends during the turn', 'grok-shell-in-turn'],
])('keeps a Grok Build Session working over its recorded %s until the turn its report starts has ended', async (_form, name) => {
  const hosted = await opened('grok-build');

  await reportedAfterTurn(hosted, fixture(name), recorded(name), true);
});

it('waits on Runs over Grok Build’s recorded background command whose command runs house agent run, until the turn its end starts has ended', async () => {
  const hosted = await opened('grok-build');
  const lines = recorded('grok-shell').map((line) => JSON.parse(JSON.stringify(line).replaceAll('"command":"sleep 6"', '"command":"house agent run -"')) as Recorded);

  const tell = await waitedInBackground(hosted, (text) => stays(hosted, text, true), '@runs');
  tell('working', true);

  await reportedAfterTurn(hosted, await written(hosted, 'grok-runs', lines), lines, 'runs');
});

it('keeps a Grok Build Session working over a background command that ends during the turn its harness started to report another, until the turn that reports it has ended', async () => {
  const hosted = await opened('grok-build');
  const idles = hosted.idles.length;
  const lines = recorded('grok-shell');
  const first = lines.find((line) => line.method === '_x.ai/task_backgrounded')!.params.update.task_id as string;
  const backgrounded = emit('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: 'task-2', command: 'sleep 9' } });
  const completed = (task: string) => emit('_x.ai/task_completed', { update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: task }, will_wake: true } });
  const turn = (prompt: string) => [queue([], prompt), notification({ sessionUpdate: 'turn_completed', prompt_id: prompt, stop_reason: 'end_turn' })];
  const [startFirst, endFirst] = turn(`task-completed-${first}`);
  const later = ['@gate go', startFirst!, completed(first), completed('task-2'), endFirst!, ...turn('task-completed-task-2'), '@ping'].join(';');
  const from = activities(hosted).length;
  hosted.call({ kind: 'message', text: `@play ${fixture('grok-shell')} 0 ${turnEnd(lines)}\n${backgrounded}\n@unprompted 0 ${later}`, first: false });
  await until(() => ended(hosted)[0]);

  await writeFile(join(hosted.home, 'go'), '');

  await until(() => hosted.idles[idles]);
  expect(ended(hosted)).toHaveLength(3);
  const reported = activities(hosted).slice(from);
  expect(reported.at(-1)).toEqual(IDLE);
  expect(reported.slice(0, -1)).not.toContainEqual(IDLE);
});

function grokPrompt(lines: Recorded[]): string {
  return lines.find((line) => line.method === '_x.ai/queue/changed' && line.params.runningPromptId)!.params.runningPromptId as string;
}

function queue(entries: string[], running: string | null): string {
  return emit('_x.ai/queue/changed', { entries: entries.map((id) => ({ id, version: 0, kind: 'prompt' })), ...(running === null ? {} : { runningPromptId: running }) });
}

function notification(update: Record<string, unknown>): string {
  return emit('_x.ai/session_notification', { update });
}

it('reports a Grok Build turn that waits on a question as asking with no background work while nothing else runs', async () => {
  const hosted = await opened('grok-build');
  const prompt = grokPrompt(recorded('grok-shell'));

  hosted.call({ kind: 'message', text: `${queue([prompt], null)}\n${queue([], prompt)}\n@ask`, first: false });

  const question = await until(() => hosted.interactions[0]);
  await settle();
  expect(activities(hosted).at(-1)).toEqual({ turn: 'asking', secret: false, background: false });
  const response = { action: 'accept', content: { size: 'small' } };
  hosted.call({ kind: 'answer', interaction_id: (question.body as { interaction_id: string }).interaction_id, response });
  await until(() => ended(hosted)[0]);
});

async function subagentLeftRunning(hosted: Hosted, after: string[]): Promise<void> {
  const lines = recorded('grok-subagent');
  const subagent = lines.find((line) => line.params.update?.sessionUpdate === 'subagent_spawned')!.params.update.subagent_id as string;
  const finished = notification({ sessionUpdate: 'subagent_finished', subagent_id: subagent, status: 'completed', will_wake: true });
  const later = ['@gate go', finished, ...after, '@ping'].join(';');
  hosted.call({ kind: 'message', text: `@play ${fixture('grok-subagent')} 0 ${turnEnd(lines)}\n@unprompted 0 ${later}`, first: false });
  await until(() => ended(hosted)[0]);
  await settle();
  expect(activities(hosted).at(-1)).toEqual({ turn: 'ended', secret: false, background: true });
  await writeFile(join(hosted.home, 'go'), '');
  await until(async () => (await hosted.adapterLog()).some((entry) => entry.pinged === true));
}

it('takes a Grok Build sub-agent’s report as reaching the Agent in the turn Grok Build starts by itself while it ends, once that turn has ended', async () => {
  const hosted = await opened('grok-build');
  const idles = hosted.idles.length;

  await subagentLeftRunning(hosted, [queue([], 'scheduled-1'), notification({ sessionUpdate: 'turn_completed', prompt_id: 'scheduled-1', stop_reason: 'end_turn' })]);

  await until(() => hosted.idles[idles]);
  expect(activities(hosted).at(-1)).toEqual(IDLE);
});

it('takes a Grok Build sub-agent’s report that ended between turns as reaching the Agent in the next prompt Kit sends, once that turn has ended', async () => {
  const hosted = await opened('grok-build');
  const idles = hosted.idles.length;
  await subagentLeftRunning(hosted, []);
  await settle();
  expect(hosted.idles).toHaveLength(idles);
  expect(activities(hosted).at(-1)).toEqual({ turn: 'ended', secret: false, background: true });

  const end = [queue([], null), notification({ sessionUpdate: 'turn_completed', prompt_id: 'prompt-2', stop_reason: 'end_turn' })];
  const complete = emit('_x.ai/session/prompt_complete', { promptId: 'prompt-2', stopReason: 'end_turn' });
  hosted.call({ kind: 'message', text: [queue(['prompt-2'], null), queue([], 'prompt-2'), ...end, complete].join('\n'), first: false });

  await until(() => hosted.idles[idles]);
  expect(activities(hosted).at(-1)).toEqual(IDLE);
});

it.each([
  ['sub-agent whose report it took into the turn', 'grok-subagent-in-turn'],
  ['sub-agent it waited for', 'grok-subagent-foreground'],
  ['background command it killed', 'grok-shell-killed'],
])('reports a Grok Build Session idle once its turn ends over its recorded %s', async (_form, name) => {
  const hosted = await opened('grok-build');
  const idles = hosted.idles.length;

  hosted.call({ kind: 'message', text: `@play ${fixture(name)}`, first: false });

  await until(() => hosted.idles[idles]);
  expect(ended(hosted)).toHaveLength(1);
  expect(activities(hosted).at(-1)).toEqual(IDLE);
});

it('keeps work whose end never arrives busy until the Session process exits', async () => {
  const hosted = await opened('claude-agent-acp');
  const start = recorded('claude-shell').findIndex((line) => raw(line).subtype === 'task_started');
  await stays(hosted, `@play ${fixture('claude-shell')} 0 ${start + 1}`, false);

  hosted.call({ kind: 'kill' });

  await until(() => hosted.idles[2]);
});

it('leaves a new Claude Code session to generate its own title and passes the harness’s background reports through', async () => {
  const hosted = await opened('claude-agent-acp');

  const created = (await hosted.adapterLog()).find((entry) => entry.method === 'session/new')!;
  expect((created.params as { _meta: { claudeCode: { options: object } } })._meta.claudeCode.options).not.toHaveProperty('title');
  expect(created.params).toMatchObject({
    _meta: {
      claudeCode: {
        options: { includeHookEvents: true },
        emitRawSDKMessages: [
          ...[
            'background_tasks_changed',
            'task_started',
            'task_updated',
            'task_notification',
            'task_progress',
            'session_state_changed',
            'hook_started',
            'hook_response',
          ].map((subtype) => ({ type: 'system', subtype })),
          { type: 'result' },
          { type: 'user' },
          { type: 'assistant' },
          { type: 'rate_limit_event' },
          { type: 'prompt_suggestion' },
          { type: 'command_lifecycle' },
        ],
      },
    },
  });
});

it.each(['codex-acp', 'claude-agent-acp'])('sends a new %s session no prompt but the one its message carries, so the harness names the session itself', async (kind) => {
  const hosted = await opened(kind);

  hosted.call({ kind: 'message', text: '@say first', first: false });
  await until(() => ended(hosted)[0]);

  const prompts = (await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt');
  expect(prompts.map((entry) => entry.text)).toEqual(['@say first']);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toHaveLength(1);
});
