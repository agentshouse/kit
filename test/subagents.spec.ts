import {
  appliedSubagent,
  isOperation,
  isSubagentOperation,
  withSubagents,
  type Operation,
  type Subagent,
  type Subagents,
  type SubagentOperation,
  type Turn,
} from '@agentshouse/session-content';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { idOf, settle, until, type Answer, type Received } from './double.ts';
import { emit, hostKit, lastCall, textPart, type Hosted } from './environment.ts';
import { killed, next } from './holders.ts';

const CLAUDE = 'claude-agent-acp';
const CODEX = 'codex-acp';
const GROK = 'grok-build';

const AT = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
const CHILD = '$SESSION-child';
const HELPER = 'call-helper';
const TASK = 'task-helper';

async function opened(kind: string): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind }]);
  hosted.call({ kind: 'open', mode: null });
  await hosted.result(lastCall());
  return hosted;
}

function ended(hosted: Hosted): Received[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

async function ends(hosted: Hosted, count: number): Promise<Received[]> {
  return until(() => (ended(hosted).length === count ? ended(hosted) : undefined));
}

function contentOf(received: Received): Turn {
  return (received.body as { content: Turn }).content;
}

function after(received: Received): readonly Subagent[] {
  return (received.body as { content: Subagents }).content.subagents;
}

function running(key: string, said: string[] = [], parent: string | null = null): unknown {
  return { key, parent, started: AT, state: 'running', parts: said.map((text) => textPart(text)) };
}

function over(key: string, said: string[] = [], state = 'ended', parent: string | null = null): unknown {
  return { key, parent, started: AT, state, ended: AT, parts: said.map((text) => textPart(text)) };
}

function operations(hosted: Hosted, turn: string): SubagentOperation[] {
  return hosted.connection.oneWayCalls
    .filter((oneWayCall) => oneWayCall.type === 'turn' && oneWayCall.turn_id === turn)
    .map((oneWayCall) => oneWayCall.operation as Operation)
    .filter(isOperation)
    .filter(isSubagentOperation);
}

function update(update: Record<string, unknown>, session?: string): string {
  return emit('session/update', { update }, session);
}

function raw(message: Record<string, unknown>): string {
  return emit('_claude/sdkMessage', { message });
}

function grokNotified(update: Record<string, unknown>): string {
  return emit('_x.ai/session_notification', { update });
}

const GROK_TASK = { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } };

const STARTS: Record<string, string[]> = {
  [CLAUDE]: [
    update({ sessionUpdate: 'tool_call', toolCallId: HELPER, title: 'Find the failing specs', kind: 'think', status: 'pending', _meta: { claudeCode: { toolName: 'Agent' } } }),
  ],
  [CODEX]: [update({ sessionUpdate: 'subagent_spawned', subagentSessionId: CHILD, name: 'Find the failing specs', task: 'Find the failing specs', capabilities: {} })],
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

it.each([
  [
    'claude-subagents',
    CLAUDE,
    2,
    [over('toolu_019yYPH6RK3faC7jLfGYPa2D', ['There is 1 file in the directory: `notes.txt`.']), running('toolu_01UjsC5mZvcJEBnPxRbAr43P')],
    [over('toolu_01UjsC5mZvcJEBnPxRbAr43P', ['`sleep 5; ls` listed one file: `notes.txt`.'])],
  ],
  [
    'claude-tools',
    CLAUDE,
    2,
    [running('toolu_01KqeunMkNmhaKrWCufXqDeq')],
    [over('toolu_01KqeunMkNmhaKrWCufXqDeq', ['There is 1 regular file in the current directory: `notes.txt`.'])],
  ],
  ['codex-tools', CODEX, 1, [over('01a1a788-516f-74c0-ab55-1ae4a5691aa7', ['`ls` returned one file: `notes.txt`.'])], []],
  [
    'grok-subagent',
    GROK,
    2,
    [running('call-d6f91b2e-1e7e-4db1-a335-6fb65c2b55f6-0')],
    [over('call-d6f91b2e-1e7e-4db1-a335-6fb65c2b55f6-0', ['`sleep 5; ls` finished successfully in the current working directory and listed one entry: **notes.txt**.'])],
  ],
] as [string, string, number, unknown[], unknown[]][])(
  "sends each sub-agent recorded in %s under its key with the turn that started it, what it said and how it stands, and what it says and its end after that turn closed under the same key and turn",
  async (fixture, kind, count, inTurn, afterTurn) => {
    const hosted = await opened(kind);
    hosted.watch(true);
    hosted.call({ kind: 'message', text: `@replay ${fixture}`, first: false });

    const turns = await ends(hosted, count);
    const first = idOf(hosted.turns.find((turn) => turn.path === '/kit/turns/start')!, 'turn');
    const started = turns.find((turn) => idOf(turn, 'turn') === first)!;
    expect(contentOf(started).subagents).toEqual(inTurn);
    for (const other of turns.filter((turn) => turn !== started)) expect(contentOf(other)).not.toHaveProperty('subagents');
    expect(operations(hosted, first).reduce<readonly Subagent[]>((held, operation) => appliedSubagent(held, operation)!, [])).toEqual(contentOf(started).subagents);
    await until(() => afterTurn.length === 0 || hosted.subagents.some((sent) => after(sent).every(({ state }) => state !== 'running')));
    expect(hosted.subagents.map((sent) => idOf(sent, 'turn'))).toEqual(hosted.subagents.map(() => first));
    expect(hosted.subagents.map(after).reduce(withSubagents, [])).toEqual(afterTurn);
  },
);

it.each([
  [CLAUDE, 'completed', 'ended'],
  [CLAUDE, 'stopped', 'ended'],
  [CLAUDE, 'failed', 'failed'],
  [CODEX, 'completed', 'ended'],
  [CODEX, 'cancelled', 'ended'],
  [CODEX, 'failed', 'failed'],
  [CODEX, 'disconnected', 'failed'],
  [GROK, 'completed', 'ended'],
  [GROK, 'cancelled', 'ended'],
  [GROK, 'failed', 'failed'],
])("shows a %s sub-agent running from its start and, once its harness reports it %s, %s", async (kind, status, state) => {
  const hosted = await opened(kind);
  hosted.watch(true);
  hosted.call({ kind: 'message', text: [...STARTS[kind]!, ending(kind, status), '@say done'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([expect.objectContaining({ key: await keyOf(hosted, kind), parent: null, state })]);
  const shown = operations(hosted, idOf(end!, 'turn')).flatMap((operation) => (operation.op === 'subagent' ? [operation.subagent.state] : []));
  expect(shown).toEqual(['running', state]);
});

it.each(['stopped', 'failed'])("sends no summary Claude Code writes of a sub-agent that %s as that sub-agent's own words", async (status) => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [...STARTS[CLAUDE]!, words('Reading the specs.'), ending(CLAUDE, status), '@say done'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over(HELPER, ['Reading the specs.'], status === 'failed' ? 'failed' : 'ended')]);
});

it.each([CLAUDE, GROK])("sends the start and the end alone of a %s sub-agent whose harness reports no message of it", async (kind) => {
  const hosted = await opened(kind);
  hosted.call({ kind: 'message', text: '@subagent Find the failing specs\n@say done', first: false });

  const [end] = await ends(hosted, 1);
  expect(contentOf(end!).subagents).toEqual([over('call-1')]);
});

function task(subtype: string, run: number, call: string, fields: Record<string, unknown> = {}): string {
  return raw({ type: 'system', subtype, task_id: TASK, run_id: `run-${run}`, tool_use_id: call, ...fields });
}

function launched(status: string): string[] {
  return [...STARTS[CLAUDE]!, task('task_started', 1, HELPER, { subagent_type: 'general-purpose' }), words('First answer.'), task('task_notification', 1, HELPER, { status, summary: 'First answer.' })];
}

const AGAIN = 'call-again';

const RESUMED = [
  update({ sessionUpdate: 'tool_call', toolCallId: AGAIN, title: 'Ask it again', kind: 'other', status: 'completed', _meta: { claudeCode: { toolName: 'SendMessage' } } }),
  task('task_started', 2, AGAIN, { subagent_type: 'general-purpose', is_backgrounded: true }),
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
  await until(() => hosted.subagents[0]);
  await settle();
  expect(hosted.subagents.map(after)).toEqual([[{ ...(running(HELPER, ['First answer.']) as object), started: before!.started }]]);
  await writeFile(join(hosted.home, 'answered'), '');
  await ends(hosted, 2);
  hosted.call({ kind: 'message', text: [words('Looking again.'), calling('call-read', 'Read'), task('task_notification', 2, AGAIN, { status, summary: 'Second answer.' }), '@say done'].join('\n'), first: false });

  const [, second, third] = await ends(hosted, 3);
  await until(() => hosted.subagents.some((sent) => after(sent).some((subagent) => subagent.state === state)));
  expect(hosted.subagents.map(after).reduce(withSubagents, [])).toEqual([{ ...(over(HELPER, said, state) as object), started: before!.started }]);
  expect(new Set(hosted.subagents.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(first!, 'turn')]));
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
  const answers = hosted.subagentsKept;
  if (!confirms) hosted.subagentsKept = () => new Promise(() => undefined);
  hosted.call({ kind: 'message', text: [words('One found.'), '@say one'].join('\n'), first: false });
  await until(() => hosted.subagents[0]);
  hosted.call({ kind: 'message', text: [finishes(HELPER), '@say two'].join('\n'), first: false });
  if (confirms) await until(() => hosted.subagents[1]);
  await settle();

  await next(hosted, () => {
    hosted.subagentsKept = answers;
  });
  hosted.call({ kind: 'message', text: [finishes(SECOND), '@say three'].join('\n'), first: false });

  const said = () => hosted.subagents.map(after).reduce(withSubagents, []);
  await until(() => said().length === 2 && said().every(({ state }) => state === 'ended'));
  expect(said()).toEqual([over(HELPER, ['One found.']), over(SECOND, ['Two specs fail'])]);
  expect(new Set(hosted.subagents.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(first!, 'turn')]));
  await killed(hosted);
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
  expect(contentOf(resumed).subagents).toEqual([running(AGAIN, ['Looking again.']), over('call-nested', [], 'ended', AGAIN)]);
  expect(contentOf(resumed).parts).toEqual([{ type: 'counts', commands: 1, edited: 0, other: 2, added: 0, removed: 0, failed: 0 }, textPart('resumed')]);

  const third = [task('task_notification', 2, AGAIN, { status: 'completed', summary: 'Second answer.' }), task('task_started', 3, 'call-third', { subagent_type: 'general-purpose' }), words('Third answer.')];
  hosted.call({ kind: 'message', text: [...third, task('task_notification', 3, 'call-third', { status: 'failed', summary: 'It failed.' }), '@say done'].join('\n'), first: false });
  await ends(hosted, before + 2);
  await until(() => hosted.subagents.some((sent) => after(sent).some(({ state }) => state === 'failed')));
  expect(hosted.subagents.map(after).reduce(withSubagents, [])).toEqual([over(AGAIN, ['Looking again.', 'Second answer.', 'Third answer.'], 'failed')]);
  expect(new Set(hosted.subagents.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(resumed, 'turn')]));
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
  expect(contentOf(end!).subagents).toEqual([over(HELPER, ['Reading the specs.', 'Two specs fail.'])]);
  expect(hosted.images).toEqual([]);
});

it('sends what a sub-agent streams after its turn closed once each message is whole, never by its pieces', async () => {
  const hosted = await opened(CODEX);
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, chunk('Reading '), '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  const key = await keyOf(hosted, CODEX);
  expect(contentOf(first!).subagents).toEqual([running(key, ['Reading '])]);

  hosted.call({ kind: 'message', text: [chunk('the '), chunk('specs.'), '@say next'].join('\n'), first: false });
  await ends(hosted, 2);
  await settle();
  expect(hosted.subagents).toEqual([]);

  hosted.call({ kind: 'message', text: [chunk('Two ', 'item-last'), chunk('specs fail.', 'item-last'), '@say again'].join('\n'), first: false });
  await ends(hosted, 3);
  await until(() => hosted.subagents[0]);
  hosted.call({ kind: 'message', text: [ending(CODEX, 'completed'), '@say done'].join('\n'), first: false });
  await ends(hosted, 4);
  await until(() => hosted.subagents[1]);
  await settle();

  expect(hosted.subagents).toHaveLength(2);
  expect(after(hosted.subagents[0]!)[0]!.parts[0]).toEqual(textPart('Reading the specs.'));
  expect(after(hosted.subagents[1]!)).toEqual([over(key, ['Reading the specs.', 'Two specs fail.'])]);
  for (const sent of hosted.subagents) expect(idOf(sent, 'turn')).toBe(idOf(first!, 'turn'));
});

it('sends in one request what a sub-agent said and how it ended while House held the request before it', async () => {
  const hosted = await opened(CLAUDE);
  hosted.call({ kind: 'message', text: [...STARTS[CLAUDE]!, '@say launched'].join('\n'), first: false });
  await ends(hosted, 1);
  const { promise, resolve: release } = Promise.withResolvers<Answer>();
  hosted.subagentsKept = () => promise;

  hosted.call({ kind: 'message', text: [words('First.'), '@say next'].join('\n'), first: false });
  await until(() => hosted.subagents[0]);
  hosted.call({ kind: 'message', text: [words('Second.'), words('Third.'), ending(CLAUDE, 'completed'), '@gate released'].join('\n'), first: false });
  await settle();
  expect(hosted.subagents).toHaveLength(1);
  release({ body: {} });
  await until(() => hosted.subagents[1]);
  await writeFile(join(hosted.home, 'released'), '');
  await ends(hosted, 3);
  await settle();

  expect(hosted.subagents.map(after)).toEqual([[running(HELPER, ['First.'])], [over(HELPER, ['First.', 'Second.', 'Third.'])]]);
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
  await until(() => hosted.subagents.some((sent) => after(sent).some(({ state }) => state === 'ended')));
  expect(contentOf(second!)).not.toHaveProperty('subagents');
  expect(hosted.subagents.map((sent) => idOf(sent, 'turn'))).toEqual(hosted.subagents.map(() => idOf(first!, 'turn')));
  expect(hosted.subagents.map(after).reduce(withSubagents, [])).toEqual([over(`${key}-nested`, ['It fails.'], 'ended', key)]);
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
  expect(contentOf(second!).subagents).toEqual([over(key.replace(/child$/u, 'other'))]);
  await until(() => hosted.subagents[0]);
  expect(hosted.subagents.map(after)).toEqual([[over(key, ['Reading the sp'])]]);
  expect(idOf(hosted.subagents[0]!, 'turn')).toBe(idOf(first!, 'turn'));
});

it('ends the sub-agents of the process an error ended inside a turn that goes on', async () => {
  const hosted = await opened(CODEX);
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left: 1, failure: '@fail Overloaded' }));
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, '@say launched'].join('\n'), first: false });

  const [end] = await ends(hosted, 1);
  expect(end!.body).not.toHaveProperty('failed');
  expect(contentOf(end!).parts.at(-1)).toEqual(textPart('ok'));
  expect(contentOf(end!).subagents).toEqual([over(await keyOf(hosted, CODEX))]);
});

it("writes a running turn's sub-agents and what they said so far once the owner becomes watched", async () => {
  const hosted = await opened(CODEX);
  const told = update({ sessionUpdate: 'usage_update', used: 7, size: 9 });
  hosted.call({ kind: 'message', text: [...STARTS[CODEX]!, chunk('Two '), chunk('specs fail.'), told, '@gate watched', '@say done'].join('\n'), first: false });
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => (oneWayCall.state as { context?: { used: number } } | undefined)?.context?.used === 7));
  const turn = idOf(hosted.turns[0]!, 'turn');
  expect(operations(hosted, turn)).toEqual([]);

  hosted.watch(true);
  await until(() => operations(hosted, turn)[1]);
  const key = await keyOf(hosted, CODEX);
  expect(operations(hosted, turn)).toEqual([
    { op: 'subagent', subagent: { key, parent: null, started: AT, state: 'running' } },
    { op: 'subagent_said', key, operation: { op: 'start', index: 0, part: textPart('Two specs fail.') } },
  ]);
  await writeFile(join(hosted.home, 'watched'), '');
  await ends(hosted, 1);
});
