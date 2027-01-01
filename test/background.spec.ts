import {
  appliedBackground,
  isBackgroundOperation,
  isOperation,
  isTurnBackground,
  NO_BACKGROUND,
  withJobs,
  withSubagents,
  type Background,
  type BackgroundOperation,
  type Job,
  type Operation,
  type Subagent,
  type Turn,
  type TurnBackground,
} from '@agentshouse/session-content';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { idOf, settle, until, type Answer, type Received } from './double.ts';
import { answersEnds, clocked, emit, hostKit, lastCall, outcome, textPart, UNSTORED, type Hosted, type Hosting } from './environment.ts';
import { ended, gate, held, killed, next } from './holders.ts';
import { ALONE, AT, contentOf, ends, everythingSent, grokNotified, job, jobEnds, jobsAfter, shell, spawned, update } from './jobs.ts';

const CLAUDE = 'claude-agent-acp';
const CODEX = 'codex-acp';
const GROK = 'grok-build';

const CHILD = '$SESSION-child';
const HELPER = 'call-helper';
const TASK = 'task-helper';

async function opened(kind: string, hosting: Hosting = {}): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind }], hosting);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  return hosted;
}

function after(received: Received): readonly Subagent[] {
  return (received.body as { content: TurnBackground }).content.subagents ?? [];
}

type Named = Pick<Subagent, 'label' | 'stop' | 'task'>;

function running(key: string, said: string[] = [], named: Named = {}, parent: string | null = null): unknown {
  return { key, parent, started: AT, ...named, state: 'running', parts: said.map((text) => textPart(text)) };
}

function over(key: string, said: string[] = [], named: Named = {}, state = 'ended', parent: string | null = null): unknown {
  return { key, parent, started: AT, ...named, state, ended: AT, parts: said.map((text) => textPart(text)) };
}

function operations(hosted: Hosted, turn: string): BackgroundOperation[] {
  return hosted.connection.oneWayCalls
    .filter((oneWayCall) => oneWayCall.type === 'turn' && oneWayCall.turn_id === turn)
    .map((oneWayCall) => oneWayCall.operation as Operation)
    .filter(isOperation)
    .filter(isBackgroundOperation);
}

function folded(hosted: Hosted, turn: string): Background {
  return operations(hosted, turn).reduce<Background>((held, operation) => appliedBackground(held, operation)!, NO_BACKGROUND);
}

function raw(message: Record<string, unknown>): string {
  return emit('_claude/sdkMessage', { message });
}

const FIND = 'Find the failing specs';

const READS = { label: 'Read one spec', task: 'Read one spec' };

const NAMED: Record<string, Named> = { [CLAUDE]: {}, [CODEX]: { label: FIND, task: FIND }, [GROK]: { label: FIND } };

const GROK_TASK = { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } };

const STARTS: Record<string, string[]> = {
  [CLAUDE]: [
    update({ sessionUpdate: 'tool_call', toolCallId: HELPER, title: 'Find the failing specs', kind: 'think', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } }),
  ],
  [CODEX]: [update({ sessionUpdate: 'subagent_spawned', subagentSessionId: CHILD, name: FIND, task: FIND, capabilities: {} })],
  [GROK]: [
    update({ sessionUpdate: 'tool_call', toolCallId: HELPER, title: 'Find the failing specs', status: 'pending', rawInput: { description: 'Find the failing specs' }, _meta: GROK_TASK }),
    grokNotified({ sessionUpdate: 'subagent_spawned', child_session_id: CHILD, description: 'Find the failing specs', subagent_type: 'general' }),
  ],
};

function ending(kind: string, status: string): string {
  if (kind === CLAUDE) return raw({ type: 'system', subtype: 'task_notification', tool_use_id: HELPER, status, summary: 'Agent "Find the failing specs" did not finish' });
  if (kind === CODEX) return update({ sessionUpdate: 'subagent_state_update', subagentSessionId: CHILD, state: status });
  return grokNotified({ sessionUpdate: 'subagent_finished', child_session_id: CHILD, status, output: 'Two specs fail' });
}

function chunk(text: string, messageId = 'item-child'): string {
  return update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId }, CHILD);
}

function words(text: string): string {
  return raw({ type: 'assistant', parent_tool_use_id: HELPER, agent_id: TASK, message: { role: 'assistant', content: [{ type: 'text', text }] } });
}

function calling(id: string, name: string): string {
  return raw({ type: 'assistant', parent_tool_use_id: HELPER, agent_id: TASK, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } });
}

async function keyOf(hosted: Hosted, kind: string): Promise<string> {
  if (kind !== CODEX) return HELPER;
  const opened = (await hosted.adapterLog()).find((entry) => entry.method === 'session/new')!;
  return `${opened.sessionId as string}-child`;
}

const COUNTS = { label: 'Count files', task: 'Run `ls` with the Bash tool and report how many files there are.' };
const SLEEPS = { label: 'Sleep and list', task: 'Run `sleep 5; ls` with the Bash tool and report what it lists.' };
const COUNTS_ALL = {
  label: 'Count files',
  task: 'Run `ls -la` with the Bash tool in the current working directory and report how many regular files there are (exclude directories, ., and ..).',
};
const TWO_COMMANDS = { label: 'Run two commands', task: 'Run `echo one`, then `echo two`.' };
const LISTS = { ...ALONE, label: 'Sleep then list files', task: 'Run `sleep 5; ls` in the current working directory and report what it lists.' };
const SCHEDULED = '01a2a8d3-0457-77c2-a01d-9fa0485e5886';
const SCHEDULED_TOLD = { ...ALONE, label: 'loop: say hi (every 10 minutes)', task: 'say hi' };
const OF_WORKFLOW = '01a2a8d3-1b0d-7260-96d4-ca50d3202292';
const OF_STOPPED_WORKFLOW = '01a2a8d3-1b6d-7fc2-97f2-846cb60f4a1c';
const OF_WORKFLOW_TOLD = { ...ALONE, label: 'agent-1' };

it.each([
  [
    'claude-subagents',
    CLAUDE,
    2,
    [over('toolu_019yYPH6RK3faC7jLfGYPa2D', ['There is 1 file in the directory: `notes.txt`.'], COUNTS), running('toolu_01UjsC5mZvcJEBnPxRbAr43P', [], SLEEPS)],
    [over('toolu_01UjsC5mZvcJEBnPxRbAr43P', ['`sleep 5; ls` listed one file: `notes.txt`.'], SLEEPS)],
  ],
  [
    'claude-tools',
    CLAUDE,
    2,
    [running('toolu_01KqeunMkNmhaKrWCufXqDeq', [], COUNTS_ALL)],
    [over('toolu_01KqeunMkNmhaKrWCufXqDeq', ['There is 1 regular file in the current directory: `notes.txt`.'], COUNTS_ALL)],
  ],
  [
    'claude-notes-helper',
    CLAUDE,
    2,
    [running('toolu_1', ['The first note of the helper.'], TWO_COMMANDS)],
    [over('toolu_1', ['The first note of the helper.', 'The second note of the helper.', 'helped'], TWO_COMMANDS)],
  ],
  ['codex-tools', CODEX, 1, [over('01a1a788-516f-74c0-ab55-1ae4a5691aa7', ['`ls` returned one file: `notes.txt`.'], { label: 'Count files' })], []],
  [
    'grok-subagent',
    GROK,
    2,
    [running('call-d6f91b2e-1e7e-4db1-a335-6fb65c2b55f6-0', [], LISTS)],
    [over('call-d6f91b2e-1e7e-4db1-a335-6fb65c2b55f6-0', ['`sleep 5; ls` finished successfully in the current working directory and listed one entry: **notes.txt**.'], LISTS)],
  ],
  ['grok-schedule-changed', GROK, 2, [running(SCHEDULED, [], SCHEDULED_TOLD)], [over(SCHEDULED, ['ok'], SCHEDULED_TOLD)]],
  ['grok-workflow', GROK, 2, [running(OF_WORKFLOW, ['ok'], OF_WORKFLOW_TOLD)], [over(OF_WORKFLOW, ['ok'], OF_WORKFLOW_TOLD)]],
  ['grok-workflow-stopped', GROK, 1, [over(OF_STOPPED_WORKFLOW, [], OF_WORKFLOW_TOLD, 'stopped')], []],
] as [string, string, number, unknown[], unknown[]][])(
  "sends each sub-agent recorded in %s under its key with the turn that started it, its label and the task it was given where its harness words them, what it said and how it stands, and what it says and its end after that turn closed under the same key and turn",
  async (fixture, kind, count, inTurn, afterTurn) => {
    const hosted = await opened(kind);
    hosted.watch(true);
    hosted.call({ kind: 'message', text: `@replay ${fixture}`, first: false });

    const turns = await ends(hosted, count);
    const first = idOf(hosted.turns.find((turn) => turn.path === '/kit/turns/start')!, 'turn');
    const started = turns.find((turn) => idOf(turn, 'turn') === first)!;
    expect(contentOf(started).subagents).toEqual(inTurn);
    for (const other of turns.filter((turn) => turn !== started)) expect(contentOf(other)).not.toHaveProperty('subagents');
    expect(folded(hosted, first).subagents).toEqual(contentOf(started).subagents);
    const late = () => hosted.background.map(after).reduce(withSubagents, []);
    await until(() => late().length === afterTurn.length && late().every(({ state }) => state !== 'running'));
    expect(hosted.background.map((sent) => idOf(sent, 'turn'))).toEqual(hosted.background.map(() => first));
    expect(late()).toEqual(afterTurn);
  },
);

function schedule(method: string, told: Record<string, unknown> = {}): string {
  return emit(`_x.ai/${method}`, { update: { sessionUpdate: method, task_id: 'task-1', prompt: 'say hi', next_fire_at: '2200-01-01T00:00:00.563565570+00:00', ...told } });
}

const FIRED = { ...ALONE, label: 'loop: say hi', task: 'say hi' };
const FIRING = [
  schedule('scheduled_task_fired', { subagent_id: 'run-1' }),
  grokNotified({ sessionUpdate: 'subagent_spawned', subagent_id: 'run-1', child_session_id: CHILD, description: 'loop: say hi', subagent_type: 'general-purpose' }),
];
const FIRED_ENDS = grokNotified({ sessionUpdate: 'subagent_finished', subagent_id: 'run-1', child_session_id: CHILD, status: 'completed', output: 'Hi.', will_wake: false });
const FIRED_RUNS = update({ sessionUpdate: 'tool_call', toolCallId: 'call-run', title: 'List', status: 'completed', rawInput: { command: 'ls' }, _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute' } } }, CHILD);
const FIRED_COUNTS = { type: 'counts', commands: 1, edited: 0, other: 1, added: 0, removed: 0, failed: 0 };

it('counts a sub-agent a Grok Build schedule starts while a message is written, and its work, beside that message and leaves the message whole', async () => {
  const hosted = await opened(GROK);
  const says = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId: 'item-main' });
  hosted.call({ kind: 'message', text: [says('One '), ...FIRING, FIRED_RUNS, says('message.'), chunk('Hi.'), FIRED_ENDS].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).parts).toEqual([textPart('One message.'), FIRED_COUNTS]);
  expect(contentOf(end!).subagents).toEqual([over('run-1', ['Hi.'], FIRED)]);
});

it('keeps a sub-agent a Grok Build schedule starts as a chat opens again, with its words and its work, with the turn that opens it', async () => {
  const hosted = await opened(GROK);
  hosted.call({ kind: 'message', text: '@say made', first: false });
  await ends(hosted, 1);
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());
  await writeFile(join(hosted.home, 'resume-tells'), [...FIRING, FIRED_RUNS, chunk('Hi.'), FIRED_ENDS].join('\n'));

  const { sessionId } = (await hosted.adapterLog()).find(({ method }) => method === 'session/new')!;
  hosted.call({ kind: 'message', text: '@say on', first: false, harness_session_id: sessionId });
  const [, on] = await ends(hosted, 2);
  expect(contentOf(on!).subagents).toEqual([over('run-1', ['Hi.'], FIRED)]);
  expect(contentOf(on!).parts).toEqual([FIRED_COUNTS, textPart('on')]);
});

it('keeps a sub-agent a Grok Build schedule starts between turns with the latest turn, starting no turn for it', async () => {
  const hosted = await opened(GROK);
  const run = ['@gate fires', ...FIRING, chunk('Hi.'), FIRED_ENDS];
  hosted.call({ kind: 'message', text: [schedule('scheduled_task_created'), '@say set', `@unprompted 0 ${run.join(';')}`].join('\n'), first: false });
  const [turn] = await ends(hosted, 1);
  await writeFile(join(hosted.home, 'fires'), '');

  const late = () => hosted.background.map(after).reduce(withSubagents, []);
  await until(() => late().some(({ state }) => state === 'ended'));
  expect(late()).toEqual([over('run-1', ['Hi.'], FIRED)]);
  expect(new Set(hosted.background.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(turn!, 'turn')]));
  await settle();
  expect(hosted.turns.filter(({ path }) => path === '/kit/turns/start')).toHaveLength(1);
});

it.each([
  [CLAUDE, 'completed', 'ended'],
  [CLAUDE, 'stopped', 'stopped'],
  [CLAUDE, 'failed', 'failed'],
  [CODEX, 'completed', 'ended'],
  [CODEX, 'cancelled', 'stopped'],
  [CODEX, 'failed', 'failed'],
  [CODEX, 'disconnected', 'failed'],
  [GROK, 'completed', 'ended'],
  [GROK, 'cancelled', 'stopped'],
  [GROK, 'failed', 'failed'],
])("shows a %s sub-agent running from its start and, once its harness reports it %s, %s", async (kind, status, state) => {
  const hosted = await opened(kind);
  hosted.watch(true);
  hosted.call({ kind: 'message', text: [...STARTS[kind]!, ending(kind, status), '@say done'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over(await keyOf(hosted, kind), kind === CLAUDE && status === 'completed' ? ['Agent "Find the failing specs" did not finish'] : [], NAMED[kind], state)]);
  const shown = operations(hosted, idOf(end!, 'turn')).flatMap((operation) => (operation.op === 'subagent' ? [operation.subagent.state] : []));
  expect(shown).toEqual(['running', state]);
});

// Codex's adapter tells that the chat's thread rests before it reports the chat's sub-agents.
const STOPPED_ANSWER = [update({ sessionUpdate: 'session_info_update', _meta: { codex: { threadStatus: { type: 'idle' } } } }), ending(CODEX, 'cancelled')].join('; ');

function codexSays(...messages: [method: string, params: Record<string, unknown>][]): string {
  return `@codex ${JSON.stringify({ messages: messages.map(([method, params]) => ({ jsonrpc: '2.0', method, params })) })}`;
}

function wrote(threadId: string, id: string, text: string): [string, Record<string, unknown>] {
  return ['item/completed', { threadId, item: { type: 'agentMessage', id, text } }];
}

async function stoppedBeside(hosted: Hosted, child: string, later: string[], heard: (entry: string) => boolean = (entry) => entry.includes('"state":"cancelled"')): Promise<Received> {
  const begun = codexSays(['turn/started', { threadId: child, turn: { id: 'turn-child', status: 'inProgress' } }]);
  const text = [...STARTS[CODEX]!, begun, chunk('Reading '), `@unprompted 0 ${later.join('; ')}`, '@wait'].join('\n');
  await gate(hosted, 'hold-stop');
  hosted.call({ kind: 'message', text, first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await until(async () => (await hosted.adapterLog()).some(({ method }) => method === 'session/prompt'));
  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });
  await gate(hosted, 'stopped');
  await until(async () => (await held(hosted)).entries.some(heard));
  await rm(join(hosted.home, 'hold-stop'));
  return (await ends(hosted, 1))[0]!;
}

it.each([
  ['completed', 'ended'],
  ['interrupted', 'stopped'],
  ['failed', 'failed'],
])('shows a Codex sub-agent that works on after a Stop running with what it says, until Codex itself reports its turn %s', async (status, state) => {
  const hosted = await opened(CODEX);
  const child = await keyOf(hosted, CODEX);
  const end = await stoppedBeside(hosted, child, [
    '@gate stopped',
    STOPPED_ANSWER,
    '@gate on',
    codexSays(wrote(child, 'item-child', 'Reading the specs.'), wrote(child, 'item-last', 'Two specs fail.'), ['turn/completed', { threadId: child, turn: { id: 'turn-child', status } }]),
  ]);

  expect(contentOf(end).subagents).toEqual([running(child, ['Reading '], NAMED[CODEX])]);
  expect(contentOf(end).state.running).toEqual([{ kind: 'subagent', count: 1 }]);
  await settle();
  expect(hosted.background).toEqual([]);
  await gate(hosted, 'on');
  await until(() => hosted.background.some((sent) => after(sent).some((subagent) => subagent.state !== 'running')));
  expect(hosted.background.map(after).reduce(withSubagents, contentOf(end).subagents!)).toEqual([over(child, ['Reading the specs.', 'Two specs fail.'], NAMED[CODEX], state)]);
});

it('shows whole a message a Codex sub-agent ended between the Stop and the word of its adapter', async () => {
  const hosted = await opened(CODEX);
  const child = await keyOf(hosted, CODEX);
  const end = await stoppedBeside(hosted, child, ['@gate stopped', codexSays(wrote(child, 'item-child', 'Reading the specs.')), STOPPED_ANSWER]);

  expect(contentOf(end).subagents).toEqual([running(child, ['Reading the specs.'], NAMED[CODEX])]);
});

it('shows the last words of a Codex sub-agent and the end Codex reports where both come between the Stop and the word of its adapter', async () => {
  const hosted = await opened(CODEX);
  const child = await keyOf(hosted, CODEX);
  const ending = codexSays(wrote(child, 'item-child', 'Reading the specs.'), ['turn/completed', { threadId: child, turn: { id: 'turn-child', status: 'completed' } }]);
  const end = await stoppedBeside(hosted, child, ['@gate stopped', ending, STOPPED_ANSWER]);

  expect(contentOf(end).subagents).toEqual([over(child, ['Reading the specs.'], NAMED[CODEX])]);
});

it.each([
  ['before', ['@gate stopped', '@lose', STOPPED_ANSWER], undefined],
  ['after', ['@gate stopped', STOPPED_ANSWER, '@lose'], (entry: string) => entry.startsWith('c')],
])("shows a Codex sub-agent stopped as its adapter reports it where Codex's own stream is lost %s that", async (_when, later, heard) => {
  const hosted = await opened(CODEX);
  const child = await keyOf(hosted, CODEX);
  const end = await stoppedBeside(hosted, child, later, heard);

  expect(contentOf(end).subagents).toEqual([over(child, ['Reading '], NAMED[CODEX], 'stopped')]);
});

it.each(['stopped', 'failed'])("sends no summary Claude Code writes of a sub-agent that %s as that sub-agent's own words", async (status) => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [...STARTS[CLAUDE]!, words('Reading the specs.'), ending(CLAUDE, status), '@say done'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over(HELPER, ['Reading the specs.'], {}, status)]);
});

it("sends of a Claude Code sub-agent's thinking the block Claude Code marks as a note, and nothing of the one beside it", async () => {
  const hosted = await opened(CLAUDE);
  const thoughts = ['Private reasoning.', 'Reading the specs.'].map((thinking) => ({ type: 'thinking', thinking }));
  const message = raw({ type: 'assistant', parent_tool_use_id: HELPER, agent_id: TASK, narration_block_indexes: [1], message: { role: 'assistant', content: thoughts } });
  hosted.call({ kind: 'message', text: [...STARTS[CLAUDE]!, message, ending(CLAUDE, 'completed'), '@say done'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over(HELPER, ['Reading the specs.'])]);
});

it.each([CLAUDE, GROK])("sends the start and the end alone of a %s sub-agent whose harness reports no message of it", async (kind) => {
  const hosted = await opened(kind);
  hosted.call({ kind: 'message', text: '@subagent Find the failing specs\n@say done', first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over('call-1', [], kind === CLAUDE ? { label: FIND, task: FIND } : { label: FIND })]);
});

function task(subtype: string, run: number, call: string, fields: Record<string, unknown> = {}): string {
  return raw({ type: 'system', subtype, task_id: TASK, run_id: `run-${run}`, tool_use_id: call, ...fields });
}

function launched(status: string): string[] {
  return [...STARTS[CLAUDE]!, task('task_started', 1, HELPER, { subagent_type: 'general-purpose' }), words('First answer.'), task('task_notification', 1, HELPER, { status, summary: 'First answer.' })];
}

const AGAIN = 'call-again';
const AGAIN_TOLD = { description: FIND, prompt: 'Look again.' };
const AGAIN_NAMED = { label: FIND, task: 'Look again.' };

const RESUMED = [
  update({ sessionUpdate: 'tool_call', toolCallId: AGAIN, title: 'Ask it again', kind: 'other', status: 'completed', _meta: { claudeCode: { toolName: 'SendMessage' } } }),
  task('task_started', 2, AGAIN, { subagent_type: 'general-purpose', is_backgrounded: true, ...AGAIN_TOLD }),
];

function runningCounts(hosted: Hosted): number[] {
  return hosted.connection.oneWayCalls
    .filter((oneWayCall) => oneWayCall.type === 'state')
    .map((oneWayCall) => (oneWayCall.state as Turn['state']).running.find(({ kind }) => kind === 'subagent')?.count ?? 0)
    .filter((now, index, all) => index === 0 || now !== all[index - 1]);
}

it.each([
  ['completed', 'ended', ['First answer.', 'Looking again.', 'Second answer.']],
  ['failed', 'failed', ['First answer.', 'Looking again.']],
])('shows a Claude Code sub-agent its Agent resumes after its turn closed running again, and then %s as %s, under its key with the turn that started it', async (status, state, said) => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [...launched('completed'), '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  const [before] = contentOf(first!).subagents!;
  expect(before).toEqual(over(HELPER, ['First answer.']));

  const late = task('task_notification', 1, HELPER, { status: 'completed', summary: 'First answer.' });
  hosted.call({ kind: 'message', text: [...RESUMED, late, '@say resumed', '@gate answered'].join('\n'), first: false });
  await until(() => hosted.background[0]);
  await settle();
  expect(hosted.background.map(after)).toEqual([[{ ...(running(HELPER, ['First answer.']) as object), started: before!.started }]]);
  await writeFile(join(hosted.home, 'answered'), '');
  await ends(hosted, 2);
  hosted.call({ kind: 'message', text: [words('Looking again.'), calling('call-read', 'Read'), task('task_notification', 2, AGAIN, { status, summary: 'Second answer.' }), '@say done'].join('\n'), first: false });

  const [, second, third] = await ends(hosted, 3);
  await until(() => hosted.background.some((sent) => after(sent).some((subagent) => subagent.state === state)));
  expect(hosted.background.map(after).reduce(withSubagents, [])).toEqual([{ ...(over(HELPER, said, {}, state) as object), started: before!.started }]);
  expect(new Set(hosted.background.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(first!, 'turn')]));
  for (const later of [second!, third!]) expect(contentOf(later)).not.toHaveProperty('subagents');
  expect(contentOf(second!).parts[0]).toEqual({ type: 'counts', commands: 0, edited: 0, other: 1, added: 0, removed: 0, failed: 0 });
  expect(runningCounts(hosted)).toEqual([0, 1, 0, 1, 0]);
});

const SECOND = 'call-second';

function begins(key: string): string {
  return update({ sessionUpdate: 'tool_call', toolCallId: key, title: 'Find the failing specs', kind: 'think', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } });
}

function finishes(key: string): string {
  return raw({ type: 'system', subtype: 'task_notification', tool_use_id: key, status: 'completed', summary: 'Two specs fail' });
}

it.each([
  ['had confirmed', true],
  ['had not confirmed', false],
])("tells House after a planned restart what the sub-agents of an ended turn go on to say and their end, where House %s what they said before it", async (_had, confirms) => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [begins(HELPER), begins(SECOND), '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  const answers = hosted.backgroundKept;
  if (!confirms) hosted.backgroundKept = () => new Promise(() => undefined);
  hosted.call({ kind: 'message', text: [words('One found.'), '@say one'].join('\n'), first: false });
  await until(() => hosted.background[0]);
  hosted.call({ kind: 'message', text: [finishes(HELPER), '@say two'].join('\n'), first: false });
  if (confirms) await until(() => hosted.background[1]);
  await settle();

  await next(hosted, () => {
    hosted.backgroundKept = answers;
  });
  hosted.call({ kind: 'message', text: [finishes(SECOND), '@say three'].join('\n'), first: false });

  const said = () => hosted.background.map(after).reduce(withSubagents, []);
  await until(() => said().length === 2 && said().every(({ state }) => state === 'ended'));
  expect(said()).toEqual([over(HELPER, ['One found.']), over(SECOND, ['Two specs fail'])]);
  expect(new Set(hosted.background.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(first!, 'turn')]));
  await killed(hosted);
});

it("tells House what a sub-agent went on to say after its turn only once House has stored that turn's end, though the chat's later reports go before it", async () => {
  const hosted = await opened(CLAUDE);
  let first: string | null = null;
  let stores = false;
  let asked = 0;
  answersEnds(hosted, (request) => {
    first ??= idOf(request, 'turn');
    if (stores || idOf(request, 'turn') !== first || isTurnBackground((request.body as { content: unknown }).content)) return undefined;
    asked++;
    return UNSTORED;
  });
  hosted.call({ kind: 'message', text: [begins(HELPER), '@say launched'].join('\n'), first: false });
  await until(() => asked > 0);
  hosted.call({ kind: 'message', text: [words('One found.'), '@say one'].join('\n'), first: false });
  await until(() => ended(hosted).length === 1);
  hosted.call({ kind: 'message', text: [finishes(HELPER), '@say two'].join('\n'), first: false });

  await until(() => ended(hosted).length === 2);
  await settle();
  expect(ended(hosted).map(({ body }) => outcome(body))).toEqual([{ text: 'one' }, { text: 'two' }]);
  expect(hosted.background).toEqual([]);
  stores = true;
  await until(() => hosted.background.flatMap(after).some(({ state }) => state === 'ended'));
  const [stored, ...told] = hosted.house.requests.filter((request) => request.path === '/kit/turns/end' && idOf(request, 'turn') === first).slice(asked);
  expect(contentOf(stored!).subagents).toEqual([running(HELPER)]);
  expect(told.map(after).reduce(withSubagents, [])).toEqual([over(HELPER, ['One found.'])]);
});

it("keeps a turn's count of a failed Claude Code sub-agent when its Agent resumes it in that turn and it completes", async () => {
  const hosted = await opened(CLAUDE);
  const script = [...launched('failed'), ...RESUMED, words('Second answer.'), task('task_notification', 2, AGAIN, { status: 'completed', summary: 'Second answer.' }), '@say done'];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).parts).toEqual([{ type: 'counts', commands: 0, edited: 0, other: 2, added: 0, removed: 0, failed: 1 }, textPart('done')]);
  expect(contentOf(end!).subagents).toEqual([over(HELPER, ['First answer.', 'Second answer.'])]);
});

function ofHelper(id: string, toolName: string): string[] {
  const called = update({ sessionUpdate: 'tool_call', toolCallId: id, title: id, kind: 'other', status: 'completed', _meta: { claudeCode: { toolName, parentToolUseId: HELPER } } });
  return [calling(id, toolName), called];
}

it.each([
  ['its process ended', async (hosted: Hosted) => {
    hosted.call({ kind: 'message', text: '@exit 1', first: false });
    await ends(hosted, 2);
  }],
  ['its Kit restarted', async (hosted: Hosted) => {
    await hosted.restart();
  }],
] as [string, (hosted: Hosted) => Promise<void>][])('sends what a Claude Code sub-agent its Agent resumes after %s says and how it stands under the call that resumed it, with that turn', async (_lost, lose) => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [...launched('completed'), '@say launched'].join('\n'), first: false });
  await ends(hosted, 1);
  await lose(hosted);
  const before = ended(hosted).length;

  const asked = raw({ type: 'user', parent_tool_use_id: HELPER, agent_id: TASK, message: { role: 'user', content: [{ type: 'text', text: 'Look again.' }] } });
  const script = [...RESUMED, asked, words('Looking again.'), ...ofHelper('call-run', 'Bash'), ...ofHelper('call-nested', 'Agent'), '@say resumed'];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });
  const resumed = (await ends(hosted, before + 1)).at(-1)!;
  expect(contentOf(resumed).subagents).toEqual([running(AGAIN, ['Looking again.'], AGAIN_NAMED), over('call-nested', [], {}, 'ended', AGAIN)]);
  expect(contentOf(resumed).parts).toEqual([{ type: 'counts', commands: 1, edited: 0, other: 2, added: 0, removed: 0, failed: 0 }, textPart('resumed')]);

  const third = [task('task_notification', 2, AGAIN, { status: 'completed', summary: 'Second answer.' }), task('task_started', 3, 'call-third', { subagent_type: 'general-purpose' }), words('Third answer.')];
  hosted.call({ kind: 'message', text: [...third, task('task_notification', 3, 'call-third', { status: 'failed', summary: 'It failed.' }), '@say done'].join('\n'), first: false });
  await ends(hosted, before + 2);
  await until(() => hosted.background.some((sent) => after(sent).some(({ state }) => state === 'failed')));
  expect(hosted.background.map(after).reduce(withSubagents, [])).toEqual([over(AGAIN, ['Looking again.', 'Second answer.', 'Third answer.'], AGAIN_NAMED, 'failed')]);
  expect(new Set(hosted.background.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(resumed, 'turn')]));
});

it('keeps each message a sub-agent streams apart, a call of its own between two of no id as well, and drops its images', async () => {
  const hosted = await opened(GROK);
  const said = (content: Record<string, unknown>) => update({ sessionUpdate: 'agent_message_chunk', content }, CHILD);
  const script = [
    ...STARTS[GROK]!,
    said({ type: 'text', text: 'Reading ' }),
    said({ type: 'text', text: 'the specs.' }),
    update({ sessionUpdate: 'tool_call', toolCallId: 'call-step', title: 'Read the specs', kind: 'read', status: 'pending' }, CHILD),
    said({ type: 'image', data: Buffer.from('specs').toString('base64'), mimeType: 'image/png' }),
    said({ type: 'text', text: 'Two specs fail.' }),
    ending(GROK, 'completed'),
    '@say done',
  ];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over(HELPER, ['Reading the specs.', 'Two specs fail.'], NAMED[GROK])]);
  expect(hosted.images).toEqual([]);
});

it('sends what a sub-agent streams after its turn closed once each message is whole, never by its pieces', async () => {
  const hosted = await opened(CODEX);
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, chunk('Reading '), '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  const key = await keyOf(hosted, CODEX);
  expect(contentOf(first!).subagents).toEqual([running(key, ['Reading '], NAMED[CODEX])]);

  hosted.call({ kind: 'message', text: [chunk('the '), chunk('specs.'), '@say next'].join('\n'), first: false });
  await ends(hosted, 2);
  await settle();
  expect(hosted.background).toEqual([]);

  hosted.call({ kind: 'message', text: [chunk('Two ', 'item-last'), chunk('specs fail.', 'item-last'), '@say again'].join('\n'), first: false });
  await ends(hosted, 3);
  await until(() => hosted.background[0]);
  hosted.call({ kind: 'message', text: [ending(CODEX, 'completed'), '@say done'].join('\n'), first: false });
  await ends(hosted, 4);
  await until(() => hosted.background[1]);
  await settle();

  expect(hosted.background).toHaveLength(2);
  expect(after(hosted.background[0]!)[0]!.parts[0]).toEqual(textPart('Reading the specs.'));
  expect(after(hosted.background[1]!)).toEqual([over(key, ['Reading the specs.', 'Two specs fail.'], NAMED[CODEX])]);
  for (const sent of hosted.background) expect(idOf(sent, 'turn')).toBe(idOf(first!, 'turn'));
});

it('sends in one request what a sub-agent said and how it ended while House held the request before it', async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [...STARTS[CLAUDE]!, '@say launched'].join('\n'), first: false });
  await ends(hosted, 1);
  const { promise, resolve: release } = Promise.withResolvers<Answer>();
  hosted.backgroundKept = () => promise;

  hosted.call({ kind: 'message', text: [words('First.'), '@say next'].join('\n'), first: false });
  await until(() => hosted.background[0]);
  hosted.call({ kind: 'message', text: [words('Second.'), words('Third.'), ending(CLAUDE, 'completed'), '@gate released'].join('\n'), first: false });
  await settle();
  expect(hosted.background).toHaveLength(1);
  release({ body: {} });
  await until(() => hosted.background[1]);
  await writeFile(join(hosted.home, 'released'), '');
  await ends(hosted, 3);
  await settle();

  expect(hosted.background.map(after)).toEqual([[running(HELPER, ['First.'])], [over(HELPER, ['First.', 'Second.', 'Third.'])]]);
});

const SPAWNS = update({
  sessionUpdate: 'tool_call',
  toolCallId: HELPER,
  kind: 'other',
  title: 'spawnAgent',
  status: 'in_progress',
  rawInput: { prompt: FIND, senderThreadId: '$SESSION', receiverThreadIds: [], agentsStates: {}, model: '', reasoningEffort: 'medium' },
  _meta: { jetbrains: { air: { version: 1, subagent: true } } },
});

it.each([
  ['completed', 'ended'],
  ['interrupted', 'stopped'],
  ['failed', 'failed'],
])('lists a sub-agent Codex tells of by the call that starts it alone, with what it says, until Codex reports its turn %s', async (status, state) => {
  const hosted = await opened(CODEX);
  const child = await keyOf(hosted, CODEX);
  const session = child.slice(0, -'-child'.length);
  const starts = codexSays(['item/completed', { threadId: session, item: { type: 'collabAgentToolCall', id: HELPER, tool: 'spawnAgent', status: 'completed', senderThreadId: session, receiverThreadIds: [child], prompt: FIND } }]);
  hosted.call({ kind: 'message', text: [SPAWNS, starts, '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  expect(contentOf(first!).subagents).toEqual([running(HELPER, [], { task: FIND })]);

  const ending = codexSays(wrote(child, 'item-child', 'Two specs fail.'), ['turn/completed', { threadId: child, turn: { id: 'turn-child', status } }]);
  hosted.call({ kind: 'message', text: [ending, '@say next'].join('\n'), first: false });
  await until(() => hosted.background.some((sent) => after(sent).some((subagent) => subagent.state !== 'running')));
  expect(hosted.background.map(after).reduce(withSubagents, contentOf(first!).subagents!)).toEqual([over(HELPER, ['Two specs fail.'], { task: FIND }, state)]);
});

it.each([
  ['', []],
  [" and keeps it so once Codex's own stream is lost", ['@lose']],
])('lists a sub-agent Codex could not start as failed%s', async (_kept, later) => {
  const hosted = await opened(CODEX);
  hosted.call({ kind: 'message', text: [SPAWNS, update({ sessionUpdate: 'tool_call_update', toolCallId: HELPER, status: 'failed' }), ...later, '@say done'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over(HELPER, [], { task: FIND }, 'failed')]);
});

it('keeps a sub-agent a sub-agent started after the turn closed with the turn of the sub-agent that started it, under that parent', async () => {
  const hosted = await opened(CODEX);
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  const nested = `${CHILD}-nested`;
  const script = [
    update({ sessionUpdate: 'subagent_spawned', subagentSessionId: nested, name: 'Read one spec', task: 'Read one spec', capabilities: {} }, CHILD),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'It fails.' }, messageId: 'item-nested' }, nested),
    update({ sessionUpdate: 'subagent_state_update', subagentSessionId: nested, state: 'completed' }, CHILD),
    '@say next',
  ];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });

  const [, second] = await ends(hosted, 2);
  const key = await keyOf(hosted, CODEX);
  await until(() => hosted.background.some((sent) => after(sent).some(({ state }) => state === 'ended')));
  expect(contentOf(second!)).not.toHaveProperty('subagents');
  expect(hosted.background.map((sent) => idOf(sent, 'turn'))).toEqual(hosted.background.map(() => idOf(first!, 'turn')));
  expect(hosted.background.map(after).reduce(withSubagents, [])).toEqual([over(`${key}-nested`, ['It fails.'], READS, 'ended', key)]);
});

it('ends a sub-agent its process takes with it, in the turn that runs and in one that closed before, with what it had said', async () => {
  const hosted = await opened(CODEX);
  hosted.watch(true);
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  const other = '$SESSION-other';
  const script = [
    chunk('Reading the sp'),
    update({ sessionUpdate: 'subagent_spawned', subagentSessionId: other, name: 'Read one spec', task: 'Read one spec', capabilities: {} }),
    '@say begun',
    '@exit 1',
  ];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });

  const [, second] = await ends(hosted, 2);
  const key = await keyOf(hosted, CODEX);
  expect(second!.body).toMatchObject({ failed: 'exited' });
  expect(contentOf(second!).subagents).toEqual([over(key.replace(/child$/u, 'other'), [], READS)]);
  await until(() => hosted.background[0]);
  expect(hosted.background.map(after)).toEqual([[over(key, ['Reading the sp'], NAMED[CODEX])]]);
  expect(idOf(hosted.background[0]!, 'turn')).toBe(idOf(first!, 'turn'));
});

it('ends the sub-agents and jobs of the process an error ended inside a turn that goes on', async () => {
  const hosted = await opened(CODEX);
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, spawned('job-1'), '@say launched'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(end!.body).not.toHaveProperty('failed');
  expect(contentOf(end!).parts.at(-1)).toEqual(textPart('ok'));
  expect(contentOf(end!).subagents).toEqual([over(await keyOf(hosted, CODEX), [], NAMED[CODEX])]);
  expect(contentOf(end!).jobs).toEqual([job('job-1', 'shell', 'ended', ALONE)]);
});

it('keeps a job its harness tells of after a turn that went on past an error with that turn', async () => {
  const hosted = await opened(CODEX);
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  await writeFile(join(hosted.home, 'unscripted'), `@say went on\n@unprompted 100 ${spawned('job-late')}`);
  hosted.call({ kind: 'message', text: '@say launched', first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!)).not.toHaveProperty('jobs');
  await until(() => hosted.background[0]);
  expect(hosted.background.map((sent) => [idOf(sent, 'turn'), jobsAfter(sent)])).toEqual([[idOf(end!, 'turn'), [job('job-late', 'shell', 'running', ALONE)]]]);
});

it("writes a running turn's sub-agents, what they said so far and its jobs once the owner becomes watched", async () => {
  const hosted = await opened(CODEX);
  const told = update({ sessionUpdate: 'usage_update', used: 7, size: 9 });
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, spawned('job-1'), chunk('Two '), chunk('specs fail.'), told, '@gate watched', '@say done'].join('\n'), first: false });
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => (oneWayCall.state as { context?: { used: number } } | undefined)?.context?.used === 7));
  const turn = idOf(await until(() => hosted.turns[0]), 'turn');
  expect(operations(hosted, turn)).toEqual([]);

  hosted.watch(true);
  await until(() => operations(hosted, turn)[2]);
  const key = await keyOf(hosted, CODEX);
  expect(operations(hosted, turn)).toEqual([
    { op: 'subagent', subagent: { key, parent: null, started: AT, ...NAMED[CODEX], state: 'running' } },
    { op: 'subagent_said', key, operation: { op: 'start', index: 0, part: textPart('Two specs fail.') } },
    { op: 'job', job: job('job-1', 'shell', 'running', ALONE) },
  ]);
  await writeFile(join(hosted.home, 'watched'), '');
  await ends(hosted, 1);
});

const LABELLED = { label: 'Sleep for 8 seconds in background', ...ALONE };
const TICKS = { label: 'Watch the ticks' };
const SLEEPING = { label: 'Run sleep 8 without waiting', ...ALONE };
const TINY = { label: 'One tiny agent' };
const HELD_COMMAND = 'exec-04988e30-2e21-4685-ba19-efdf0faefca6';
const GROK_COMMAND = 'da213ba7-dfab-4221-8bd1-ed90e83bc0f6';
const GROK_SCHEDULE = '01a12695-3630-7f63-9d9c-f9180af1cc14';
const GROK_TICKS = 'a0b3df8b-d753-49cf-8bbb-981f2067d110';
const GROK_ONCE = 'ed784ae8-8316-4b5e-b51c-8a1133d489a0';
const GROK_HELPED = '313cd86a-9b16-4294-a8ac-8dacf334b9be';
const GROK_TINY = 'wf_01a2a8d31b0871c189348872ea3a2131';
const GROK_BROKEN = 'wf_01a2a8d31b0a77c09599b509cfa26d5a';

function reported(count: number): Record<string, unknown> {
  return { ...TICKS, ...ALONE, reports: { count, last: AT } };
}

it.each([
  ['claude-background', CLAUDE, [job('b5nhookyu', 'shell', 'running', LABELLED)], [job('b5nhookyu', 'shell', 'ended', LABELLED)], null],
  [
    'claude-jobs',
    CLAUDE,
    [
      job('beup0ynzw', 'shell', 'running', ALONE),
      job('bl8546sur', 'shell', 'running', { label: 'Fail on purpose', ...ALONE }),
      job('w9t8u1huw', 'task', 'ended', { ...TINY, ...ALONE }),
      job('btb7ktc3e', 'shell', 'stopped', { label: 'Wait five minutes', ...ALONE }),
    ],
    [job('bl8546sur', 'shell', 'failed', { label: 'Fail on purpose', ...ALONE }), job('beup0ynzw', 'shell', 'ended', ALONE)],
    'sleep 2; echo a',
  ],
  ['claude-monitor', CLAUDE, [job('b2wsd4l3d', 'monitor', 'running', TICKS)], [job('b2wsd4l3d', 'monitor', 'ended', TICKS)], null],
  ['claude-schedule', CLAUDE, [job('toolu_01WQJbqWn69mdzyaC7y7Mu5F', 'schedule', 'stopped', { next: '2027-01-01T03:30:00.000Z', asks: 'say hi' })], [], null],
  ['claude-wakeup', CLAUDE, [job('toolu_1_0', 'schedule', 'running', { next: '2026-12-24T16:08:00.000Z', asks: 'check the build', label: 'Waiting for the build' })], [], null],
  ['codex-terminal', CODEX, [job(HELD_COMMAND, 'shell', 'running', ALONE)], [job(HELD_COMMAND, 'shell', 'ended', ALONE)], 'sleep 25'],
  [
    'grok-background',
    GROK,
    [job(GROK_COMMAND, 'shell', 'running', SLEEPING)],
    [job(GROK_COMMAND, 'shell', 'ended', SLEEPING)],
    null,
  ],
  [
    'grok-monitor',
    GROK,
    [job(GROK_TICKS, 'monitor', 'running', reported(1)), job(GROK_ONCE, 'monitor', 'failed', ALONE)],
    [job(GROK_ONCE, 'monitor', 'failed', { ...ALONE, reports: { count: 1, last: AT } }), job(GROK_TICKS, 'monitor', 'ended', reported(2))],
    'echo once; exit 3',
  ],
  ['grok-schedule', GROK, [job(GROK_SCHEDULE, 'schedule', 'stopped', { ...ALONE, next: '2026-10-10T16:41:15.376Z', asks: 'say hi' })], [], null],
  [
    'grok-schedule-changed',
    GROK,
    [job('01a2a8d3-0456-7353-8723-29cd8bb4492d', 'schedule', 'stopped', { ...ALONE, next: '2026-12-24T16:32:11.223Z', asks: 'say hello' })],
    [],
    null,
  ],
  ['grok-workflow', GROK, [job(GROK_TINY, 'task', 'running', TINY), job(GROK_BROKEN, 'task', 'failed', { label: 'One that breaks' })], [job(GROK_TINY, 'task', 'ended', TINY)], null],
  ['grok-workflow-stopped', GROK, [job('wf_01a2a8d31b6a7a82baab7e019d92bf94', 'task', 'stopped', TINY)], [], null],
  ['grok-helper-command', GROK, [job(GROK_HELPED, 'shell', 'running', { label: 'Sleep a little', ...ALONE })], [job(GROK_HELPED, 'shell', 'ended', { label: 'Sleep a little', ...ALONE })], null],
] as [string, string, Job[], Job[], string | null][])(
  "sends each background job recorded in %s under its key with the turn that started it, with its harness's label, how it stands and whether that harness can stop it alone, and its end after that turn under the same key and turn, and never a command's own text",
  async (fixture, kind, inTurn, afterTurn, command) => {
    const hosted = await opened(kind);
    hosted.watch(true);
    hosted.call({ kind: 'message', text: `@replay ${fixture}`, first: false });

    const late = () => hosted.background.map(jobsAfter).reduce(withJobs, []);
    await until(() => ended(hosted)[0]);
    await until(() => afterTurn.every(({ key, state }) => late().some((sent) => sent.key === key && sent.state === state)));
    const first = idOf(hosted.turns.find((turn) => turn.path === '/kit/turns/start')!, 'turn');
    const started = contentOf(ended(hosted).find((turn) => idOf(turn, 'turn') === first)!);
    expect(started.jobs).toEqual(inTurn);
    expect(folded(hosted, first).jobs).toEqual(started.jobs);
    const helpers = (started.subagents ?? []).filter(({ state }) => state === 'running').length;
    expect(started.state.running).toEqual([...countsOf(inTurn), ...(helpers === 0 ? [] : [{ kind: 'subagent', count: helpers }])]);
    await settle();
    expect(byKey(late())).toEqual(byKey(afterTurn));
    expect(new Set(hosted.background.filter((sent) => jobsAfter(sent).length > 0).map((sent) => idOf(sent, 'turn')))).toEqual(new Set(afterTurn.length === 0 ? [] : [first]));
    for (const other of ended(hosted).filter((turn) => idOf(turn, 'turn') !== first)) expect(contentOf(other)).not.toHaveProperty('jobs');
    if (command !== null) expect(everythingSent(hosted)).not.toContain(command);
  },
);

const KEPT = emit('_x.ai/scheduled_task_created', { update: { sessionUpdate: 'scheduled_task_created', task_id: 'task-kept', prompt: 'say hi', human_schedule: 'every 10 minutes', next_fire_at: '2200-01-01T00:00:00.563565570+00:00' } });
const GOES_ON = [job('task-kept', 'schedule', 'running', { ...ALONE, next: '2200-01-01T00:00:00.563Z', asks: 'say hi' })];
const EXPIRED = [job('01a2a902-b15c-70e2-aa40-1261868057df', 'schedule', 'ended', { ...ALONE, next: '2026-12-16T17:14:15.708Z', asks: 'say hi' })];

it.each([
  ['a schedule that goes on', 'its Kit restarted', KEPT, GOES_ON],
  ['a schedule that goes on', 'a Kill', KEPT, GOES_ON],
  ['a schedule that expired', 'its Kit restarted', '@replay grok-schedule-expired', EXPIRED],
  ['no workflow its end interrupted', 'a Kill', '@replay grok-workflow-interrupted', []],
] as [string, string, string, Job[]][])('sends %s, which Grok Build tells of as a chat opens again after %s, with the turn that opens it', async (_what, by, told, jobs) => {
  const hosted = await opened(GROK);
  expect(await jobsIn(hosted, ['@say made'])).toBeUndefined();
  if (by === 'a Kill') {
    hosted.call({ kind: 'kill' });
    await hosted.result(lastCall());
  } else await hosted.restart();
  await writeFile(join(hosted.home, 'resume-tells'), told);

  const { sessionId } = (await hosted.adapterLog()).find(({ method }) => method === 'session/new')!;
  hosted.call({ kind: 'message', text: '@say on', first: false, harness_session_id: sessionId });
  const [, on] = await ends(hosted, 2);
  expect(contentOf(on!).jobs ?? []).toEqual(jobs);
  expect(contentOf(on!).state.running).toEqual(countsOf(jobs));
  expect((await hosted.adapterLog()).filter(({ method }) => method === 'session/resume')).toHaveLength(1);
  await settle();
  expect(hosted.background).toEqual([]);
});

it('sends a schedule Grok Build tells of as it opens again for a turn that goes on past an error with that turn, and with no later one', async () => {
  const hosted = await opened(GROK);
  const deleted = emit('_x.ai/scheduled_task_deleted', { update: { sessionUpdate: 'scheduled_task_deleted', task_id: 'task-kept', reason: 'deleted' } });
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  await writeFile(join(hosted.home, 'resume-tells'), KEPT);
  await writeFile(join(hosted.home, 'unscripted'), `${deleted}\n@say went on`);
  hosted.call({ kind: 'message', text: '@say launched\n@completed {}', first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).jobs).toEqual([{ ...GOES_ON[0], state: 'stopped', ended: AT }]);
  expect(contentOf(end!).state.running).toEqual([]);
  expect(await jobsIn(hosted, ['@say next'])).toBeUndefined();
  expect(hosted.background).toEqual([]);
});

it.each([
  ['running', '@say done', GOES_ON],
  ['stopped as it is deleted after the takeover', `${emit('_x.ai/scheduled_task_deleted', { update: { sessionUpdate: 'scheduled_task_deleted', task_id: 'task-kept', reason: 'deleted' } })}\n@say done`, [{ ...GOES_ON[0]!, state: 'stopped', ended: AT }]],
])('keeps with a Grok Build turn that goes on past an error, through a planned restart, the schedule told of as it opened again, %s', async (_state, rest, jobs) => {
  const hosted = await opened(GROK);
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  await writeFile(join(hosted.home, 'resume-tells'), KEPT);
  await writeFile(join(hosted.home, 'unscripted'), `@say going on\n@gate restarted\n${rest}`);
  hosted.call({ kind: 'message', text: '@say launched\n@completed {}', first: false });
  await until(async () => (await hosted.adapterLog()).filter(({ method }) => method === 'session/prompt').length === 2);
  await until(async () => (await held(hosted)).entries.some((entry) => entry.includes('"text":"going on"')));

  await next(hosted);
  await gate(hosted, 'restarted');

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).parts.at(-1)).toEqual(textPart('going ondone'));
  expect(contentOf(end!).jobs).toEqual(jobs);
  expect(contentOf(end!).state.running).toEqual(countsOf(jobs as Job[]));
  await killed(hosted);
});

function byKey(jobs: readonly Job[]): Record<string, Job> {
  return Object.fromEntries(jobs.map((one) => [one.key, one]));
}

function countsOf(jobs: readonly Job[]): Turn['state']['running'] {
  const kinds = jobs.filter(({ state }) => state === 'running').map(({ kind }) => kind);
  return [...new Set(kinds)].map((kind) => ({ kind, count: kinds.filter((one) => one === kind).length }));
}

async function jobsIn(hosted: Hosted, script: string[]): Promise<readonly Job[] | undefined> {
  const before = ended(hosted).length;
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });
  return contentOf((await ends(hosted, before + 1)).at(-1)!).jobs;
}

const FETCHES = 'curl  -H "Token: 7f3a" https://builds.example';

it.each([
  ['no description', {}, FETCHES],
  ['a blank description', { description: ' ' }, FETCHES],
  ['its own text on one line as its description', { description: FETCHES.replace('  ', ' ') }, FETCHES.replace('  ', ' ')],
])("sends no label of a Claude Code command whose call gave %s, whatever its adapter names it, and its text nowhere", async (_given, given, description) => {
  const hosted = await opened(CLAUDE);
  hosted.watch(true);

  expect(await jobsIn(hosted, [shell('call-build', { command: FETCHES, ...given }), spawned('job-1', { name: description, description, toolCallId: 'call-build' }), '@say done'])).toEqual([
    job('job-1', 'shell', 'running', ALONE),
  ]);
  expect(await jobsIn(hosted, [spawned('job-2', { name: description, description }), '@say done'])).toEqual([job('job-2', 'shell', 'running', ALONE)]);
  expect(everythingSent(hosted)).not.toContain('7f3a');
});

it('says of a job its harness cannot stop alone nothing of a stop', async () => {
  const hosted = await opened(CLAUDE);

  expect(await jobsIn(hosted, [spawned('job-1', { canStop: false }), spawned('job-2', { taskType: 'dream', description: 'Tidy the memory', canStop: false }), '@say done'])).toEqual([
    job('job-1', 'shell', 'running'),
    job('job-2', 'task', 'running', { label: 'Tidy the memory' }),
  ]);
});

it("corrects a stop Claude Code's adapter guessed once the job's own end arrives, at the time it first ended", async () => {
  const hosted = await opened(CLAUDE);
  await jobsIn(hosted, [spawned('job-1'), '@say started']);
  await jobsIn(hosted, [jobEnds('job-1', 'stopped'), '@say stopped']);
  await until(() => hosted.background[0]);
  await jobsIn(hosted, [jobEnds('job-1', 'completed'), jobEnds('job-1', 'stopped'), '@say ended']);
  await until(() => hosted.background[1]);
  await settle();

  const [[guessed], [corrected]] = hosted.background.map(jobsAfter) as [Job[], Job[]];
  expect(guessed).toEqual(job('job-1', 'shell', 'stopped', ALONE));
  expect(corrected).toEqual({ ...guessed, state: 'ended' });
  expect(hosted.background).toHaveLength(2);
});

it("keeps a job a sub-agent started with the turn of that sub-agent, and one its harness tells of after its turn ended with that turn", async () => {
  const hosted = await opened(CODEX);
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  hosted.call({ kind: 'message', text: [spawned('job-child', {}, CHILD), '@say next', `@unprompted 100 ${spawned('job-late')}`].join('\n'), first: false });
  const [, second] = await ends(hosted, 2);

  await until(() => hosted.background.flatMap(jobsAfter).some(({ key }) => key === 'job-late'));
  expect(contentOf(second!)).not.toHaveProperty('jobs');
  expect(hosted.background.map((sent) => [idOf(sent, 'turn'), jobsAfter(sent)])).toEqual([
    [idOf(first!, 'turn'), [job('job-child', 'shell', 'running', ALONE)]],
    [idOf(second!, 'turn'), [job('job-late', 'shell', 'running', ALONE)]],
  ]);
});

function scheduled(id: string, answer: Record<string, unknown>): string[] {
  const _meta = { claudeCode: { toolName: 'CronCreate' } };
  return [
    update({ sessionUpdate: 'tool_call', toolCallId: `call-${id}`, title: 'CronCreate', kind: 'other', status: 'pending', rawInput: { prompt: `Check ${id}` }, _meta }),
    raw({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${id}`, content: 'Scheduled' }] }, tool_use_result: { id, ...answer } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: `call-${id}`, status: 'completed' }),
  ];
}

const fires = (source: string) => raw({ type: 'command_lifecycle', state: 'started', wakeup_source: source });

it('ends a schedule that runs once as it fires, not with a turn that starts between its moment and that, and names no next moment of one that repeats from then on', async () => {
  const hosted = await opened(CLAUDE);
  const due = { nextFireAt: 1_760_000_000_000 };
  const next = '2025-10-09T08:53:20.000Z';
  const later = { nextFireAt: 7_258_118_400_000 };

  expect(await jobsIn(hosted, [...scheduled('once', { recurring: false, ...due }), ...scheduled('hourly', { recurring: true, ...due }), ...scheduled('later', { recurring: false, ...later }), '@say made'])).toEqual([
    job('call-once', 'schedule', 'running', { next, asks: 'Check once' }),
    job('call-hourly', 'schedule', 'running', { next, asks: 'Check hourly' }),
    job('call-later', 'schedule', 'running', { next: '2200-01-01T00:00:00.000Z', asks: 'Check later' }),
  ]);
  await jobsIn(hosted, ['@say on']);
  await until(() => hosted.background[0]);
  await settle();
  const passed = job('call-hourly', 'schedule', 'running', { next: null, asks: 'Check hourly' });
  expect(hosted.background.flatMap(jobsAfter)).toEqual([passed]);

  await jobsIn(hosted, [fires('schedule_wakeup'), '@say fired']);
  await until(() => hosted.background[1]);
  await settle();
  expect(hosted.background.flatMap(jobsAfter)).toEqual([passed, job('call-once', 'schedule', 'ended', { next, asks: 'Check once' })]);
});

const FIRES = fileURLToPath(new URL('./fixtures/events/claude-schedule-fires.jsonl', import.meta.url));
const MADE = `@play ${FIRES} 0 25`;
const FIRST_FIRING = `@play ${FIRES} 25 38`;
const SECOND_FIRING = `@play ${FIRES} 38 51`;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

it('ends each schedule that repeats as it fires for the last time, the first time seven days or more after Claude Code made it, and at no turn before', async () => {
  const { shift, hosting } = await clocked();
  const hosted = await opened(CLAUDE, hosting);
  const minutely = (states: [Job['state'], Job['state']], one: string | null, two: string | null) => [
    job('toolu_1_0', 'schedule', states[0], { next: one, asks: 'say one' }),
    job('toolu_1_1', 'schedule', states[1], { next: two, asks: 'say two' }),
  ];
  const told = () => byKey(hosted.background.flatMap(jobsAfter));
  const later = job('call-later', 'schedule', 'running', { next: '2200-01-01T00:00:00.000Z', asks: 'Check later' });

  const made = [MADE, ...scheduled('later', { recurring: true, nextFireAt: 7_258_118_400_000 }), `@unprompted 0 @gate before;${FIRST_FIRING};@gate week;${SECOND_FIRING};@gate other;${SECOND_FIRING}`];
  expect(await jobsIn(hosted, made)).toEqual([...minutely(['running', 'running'], '2026-12-24T18:29:14.295Z', '2026-12-24T18:29:18.480Z'), later]);
  await shift(7 * DAY - HOUR);
  await gate(hosted, 'before');
  await ends(hosted, 2);
  await until(() => hosted.background[0]);
  await shift(7 * DAY);
  await jobsIn(hosted, ['@say on']);
  await settle();
  expect(told()).toEqual(byKey(minutely(['running', 'running'], null, null)));

  await gate(hosted, 'week');
  await ends(hosted, 4);
  await until(() => told().toolu_1_1?.state === 'ended');
  await settle();
  expect(told()).toEqual(byKey(minutely(['running', 'ended'], null, null)));

  await gate(hosted, 'other');
  const turns = await ends(hosted, 5);
  await until(() => told().toolu_1_0?.state === 'ended');
  expect(told()).toEqual(byKey(minutely(['ended', 'ended'], null, null)));
  expect(new Set(hosted.background.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(turns[0]!, 'turn')]));
  await until(() => hosted.connection.oneWayCalls.some(({ state }) => (state as Turn['state'] | undefined)?.running.some(({ kind, count }) => kind === 'schedule' && count === 1)));
});

it('keeps a schedule that repeats running past seven days where Claude Code says it drops it after thirty', async () => {
  const lasts = fileURLToPath(new URL('./fixtures/events/claude-schedule-last-firing.jsonl', import.meta.url));
  const { shift, hosting } = await clocked();
  const hosted = await opened(CLAUDE, hosting);
  const minutely = (state: Job['state'], next: string | null) => job('toolu_1_0', 'schedule', state, { next, asks: 'say one' });

  expect(await jobsIn(hosted, [`@play ${lasts} 0 20`, `@unprompted 0 @gate week;@play ${lasts} 20 33;@gate month;@play ${lasts} 33`])).toEqual([minutely('running', '2026-12-28T18:32:21.810Z')]);
  await shift(8 * DAY);
  await gate(hosted, 'week');
  await ends(hosted, 2);
  await settle();
  expect(hosted.background.flatMap(jobsAfter)).toEqual([minutely('running', null)]);

  await shift(31 * DAY);
  await gate(hosted, 'month');
  await until(() => hosted.background.flatMap(jobsAfter).length === 2);
  expect(hosted.background.flatMap(jobsAfter).at(-1)).toEqual(minutely('ended', null));
});

const FIRES_BESIDE = fileURLToPath(new URL('./fixtures/events/claude-schedule-fires-beside-helper.jsonl', import.meta.url));

it.each([
  ['inside a prompt that waits for its answer', true, 36, 45],
  ['as it opens a turn of its own', false, 45, 54],
  ['in the turn a firing before it opened', false, 54, 62],
])('ends a schedule as it fires for the last time beside a sub-agent that works, %s', async (_at, prompted, from, to) => {
  const { shift, hosting } = await clocked();
  const hosted = await opened(CLAUDE, hosting);
  const minutely = (state: Job['state'], next: string | null) => job('toolu_1_0', 'schedule', state, { next, asks: 'say one' });
  const once = (state: Job['state']) => job('toolu_1_1', 'schedule', state, { next: '2026-12-24T18:29:00.000Z', asks: 'say once' });
  const last = `@gate week;@play ${FIRES_BESIDE} ${from} ${to}`;

  expect(await jobsIn(hosted, [`@play ${FIRES_BESIDE} 0 36`, ...(prompted ? [] : [`@unprompted 0 ${last}`])])).toEqual([minutely('running', '2026-12-24T18:29:05.253Z'), once('running')]);
  await jobsIn(hosted, [fires('schedule_wakeup'), '@say on']);
  await until(() => hosted.background.flatMap(jobsAfter)[1]);
  await settle();
  expect(hosted.background.flatMap(jobsAfter)).toEqual([minutely('running', null), once('ended')]);

  if (prompted) hosted.call({ kind: 'message', text: last.replace(';', '\n'), first: false });
  await shift(7 * DAY);
  await gate(hosted, 'week');
  await until(() => hosted.background.flatMap(jobsAfter).length === 3);
  expect(hosted.background.flatMap(jobsAfter).at(-1)).toEqual(minutely('ended', null));
});

it('ends each turn a schedule opened at its own result, while a sub-agent works on', async () => {
  const hosted = await opened(CLAUDE);

  hosted.call({ kind: 'message', text: `@play ${FIRES_BESIDE} 0 36\n@unprompted 0 @play ${FIRES_BESIDE} 45 70`, first: false });

  const [, ...fired] = await ends(hosted, 4);
  expect(fired.map((end) => contentOf(end).parts)).toEqual([[textPart('d')], [textPart('f')], [textPart('h')]]);
});

function wakes(id: string, input: Record<string, unknown>, answer: Record<string, unknown>): string[] {
  const _meta = { claudeCode: { toolName: 'ScheduleWakeup' } };
  return [
    update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'ScheduleWakeup', kind: 'other', status: 'pending', rawInput: { prompt: 'Check the build', ...input }, _meta }),
    raw({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Scheduled' }] }, tool_use_result: answer }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }),
  ];
}

it('ends what runs once as it fires inside a prompt that waits for its answer', async () => {
  const hosted = await opened(CLAUDE);
  const next = '2025-10-09T08:53:20.000Z';

  expect(await jobsIn(hosted, [...wakes('call-wake', {}, { scheduledFor: 1_760_000_000_000 }), fires('loop_wakeup'), ...scheduled('once', { recurring: false, nextFireAt: 1_760_000_000_000 }), fires('schedule_wakeup'), '@say fired'])).toEqual([
    job('call-wake', 'schedule', 'ended', { next, asks: 'Check the build' }),
    job('call-once', 'schedule', 'ended', { next, asks: 'Check once' }),
  ]);
});

it.each([
  ['the next one it sets', { reason: 'Still building' }, { scheduledFor: 7_258_118_460_000 }, [job('call-next', 'schedule', 'running', { next: '2200-01-01T00:01:00.000Z', asks: 'Check the build', label: 'Still building' })]],
  ['a loop that reached its longest time', {}, { scheduledFor: 0 }, []],
  ['a loop its Agent stops', { stop: true }, { scheduledFor: 0 }, []],
] as [string, Record<string, unknown>, Record<string, unknown>, Job[]][])('reads the wake-up Claude Code waits for stopped at %s, since it waits for one at a time', async (_by, input, answer, after) => {
  const hosted = await opened(CLAUDE);

  expect(await jobsIn(hosted, [...wakes('call-first', {}, { scheduledFor: 7_258_118_400_000 }), ...wakes('call-next', input, answer), '@say done'])).toEqual([
    job('call-first', 'schedule', 'stopped', { next: '2200-01-01T00:00:00.000Z', asks: 'Check the build' }),
    ...after,
  ]);
  expect(contentOf(ended(hosted)[0]!).state.running).toEqual(countsOf(after));
});

it.each([
  ['a Kill', { kind: 'kill' }, 'stopped'],
  ['its own exit', { kind: 'message', text: '@exit 1', first: false }, 'ended'],
])('reports the jobs and sub-agents that ran as %s ended their process, in the turn that ran and in one that closed before', async (_by, call, state) => {
  const hosted = await opened(CODEX);
  expect(await jobsIn(hosted, [...STARTS[CODEX]!, spawned('job-1'), '@say launched'])).toEqual([job('job-1', 'shell', 'running', ALONE)]);
  if (call.kind !== 'message') {
    hosted.call({ kind: 'message', text: [spawned('job-2'), '@wait'].join('\n'), first: false });
    await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => (oneWayCall.state as Turn['state'] | undefined)?.running.some(({ kind, count }) => kind === 'shell' && count === 2)));
  }
  hosted.call(call);

  const [first, second] = await ends(hosted, 2);
  await until(() => hosted.background[0]);
  expect(contentOf(second!).jobs).toEqual(call.kind === 'message' ? undefined : [job('job-2', 'shell', state as Job['state'], ALONE)]);
  expect(contentOf(second!).state.running).toEqual([]);
  const late = hosted.background.filter((sent) => idOf(sent, 'turn') === idOf(first!, 'turn'));
  expect(late).toHaveLength(hosted.background.length);
  expect(late.map(jobsAfter).reduce(withJobs, [])).toEqual([job('job-1', 'shell', state as Job['state'], ALONE)]);
  expect(late.map(after).reduce(withSubagents, [])).toEqual([over(await keyOf(hosted, CODEX), [], NAMED[CODEX], state)]);
});

it.each([CLAUDE, CODEX, GROK])("leaves the jobs and sub-agents that ran as a change of %s’s Engine cut them as running in the turn that ran, and says nothing of one in a turn that closed before", async (kind) => {
  const hosted = await opened(kind);
  await jobsIn(hosted, [spawned('job-1'), '@say launched']);
  hosted.call({ kind: 'message', text: [...STARTS[kind]!, spawned('job-2'), '@wait'].join('\n'), first: false });
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => (oneWayCall.state as Turn['state'] | undefined)?.running.some(({ kind, count }) => kind === 'shell' && count === 2)));
  hosted.call({ kind: 'change_engine' });
  const changed = lastCall();

  const [, cut] = await ends(hosted, 2);
  expect(await hosted.result(changed)).toEqual({});
  await settle();

  expect(cut!.body).toMatchObject({ engine_changed: true });
  expect(contentOf(cut!).jobs).toEqual([job('job-2', 'shell', 'running', ALONE)]);
  expect(contentOf(cut!).subagents?.map(({ state }) => state)).toEqual(['running']);
  expect(hosted.background).toEqual([]);
});

function commanded(id: string, command: string): string[] {
  return [
    update({ sessionUpdate: 'tool_call', toolCallId: `call-${id}`, title: command, kind: 'execute', status: 'in_progress', rawInput: { command } }),
    spawned(id, { toolCallId: `call-${id}` }),
  ];
}

function backgrounded(id: string, command: string): string {
  return emit('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: id, tool_call_id: `call-${id}`, command } });
}

it.each<[string, (id: string, command: string) => string[]]>([
  [CLAUDE, commanded],
  [CODEX, commanded],
  [GROK, (id, command) => [backgrounded(id, command)]],
])("reports the command that runs house agent run ended as a change of %s’s Engine cuts it, in the turn that ran and in one that closed before", async (kind, starts) => {
  const hosted = await opened(kind);
  const states = (jobs: readonly Job[] | undefined) => jobs?.map(({ key, state }) => [key, state]);
  await jobsIn(hosted, [...starts('waited-before', 'house agent run -'), ...starts('other-before', 'sleep 600'), '@say launched']);
  hosted.call({ kind: 'message', text: [...starts('waited', 'house agent run -'), ...starts('other', 'sleep 600'), '@say waiting', '@wait'].join('\n'), first: false });
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start').length === 2);
  await settle();
  hosted.call({ kind: 'change_engine' });

  const [first, cut] = await ends(hosted, 2);
  await until(() => hosted.background[0]);
  await settle();

  expect(states(contentOf(cut!).jobs)).toEqual([['waited', 'ended'], ['other', 'running']]);
  expect(hosted.background.map((sent) => [idOf(sent, 'turn'), states(jobsAfter(sent))])).toEqual([[idOf(first!, 'turn'), [['waited-before', 'ended']]]]);
});

it('still reports the command that runs house agent run ended as a change of Engine cuts it after a planned restart', async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [...commanded('waited', 'house agent run -'), ...commanded('other', 'sleep 600'), '@wait'].join('\n'), first: false });
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => (oneWayCall.state as Turn['state'] | undefined)?.running.some(({ count }) => count === 2)));

  await next(hosted);
  hosted.call({ kind: 'change_engine' });
  const [cut] = await ends(hosted, 1);

  expect(contentOf(cut!).jobs?.map(({ key, state }) => [key, state])).toEqual([['waited', 'ended'], ['other', 'running']]);
});

it('tells House after a planned restart the end of a job of an ended turn and of the turn that runs, each once under its key', async () => {
  const hosted = await opened(CLAUDE);
  await jobsIn(hosted, [spawned('job-1'), '@say launched']);
  hosted.call({ kind: 'message', text: [spawned('job-2'), '@say running', '@gate restarted', jobEnds('job-1', 'failed'), jobEnds('job-2', 'completed'), '@say done'].join('\n'), first: false });
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => (oneWayCall.state as Turn['state'] | undefined)?.running.some(({ count }) => count === 2)));

  await next(hosted);
  await writeFile(join(hosted.home, 'restarted'), '');
  const [first, second] = await ends(hosted, 2);
  await until(() => hosted.background[0]);
  await settle();

  expect(contentOf(second!).jobs).toEqual([job('job-2', 'shell', 'ended', ALONE)]);
  expect(hosted.background.map((sent) => [idOf(sent, 'turn'), jobsAfter(sent)])).toEqual([[idOf(first!, 'turn'), [job('job-1', 'shell', 'failed', ALONE)]]]);
  await killed(hosted);
});

it('takes over a turn that goes on after an error with the jobs of the process before it', async () => {
  const hosted = await opened(CLAUDE);
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  await writeFile(join(hosted.home, 'unscripted'), '@say going on\n@gate restarted\n@say done');
  hosted.call({ kind: 'message', text: [spawned('job-1'), '@say launched'].join('\n'), first: false });
  await until(async () => (await hosted.adapterLog()).filter(({ method }) => method === 'session/prompt').length === 2);
  await until(async () => (await held(hosted)).entries.some((entry) => entry.includes('"text":"going on"')));

  await next(hosted);
  await gate(hosted, 'restarted');

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).parts.at(-1)).toEqual(textPart('going ondone'));
  expect(contentOf(end!).jobs).toEqual([job('job-1', 'shell', 'ended', ALONE)]);
  await killed(hosted);
});
