import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { idOf, until, without, type Answer } from './double.ts';
import { hostKit, installHeld, lastCall, outcome, type Hosted } from './environment.ts';
import { stopped } from './holders.ts';
import { alive, filesUnder } from './kit.ts';

const ended = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
const started = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/start');

async function descendingAndLeft(hosted: Hosted): Promise<[number[], number[]]> {
  const log = await until(async () => {
    const entries = await hosted.adapterLog();
    return entries.some((entry) => entry.spawned) ? entries : undefined;
  });
  const one = (field: string) => log.find((entry) => entry[field] !== undefined)!;
  const descending = [one('spawned').pid, one('server').server, one('background').background] as number[];
  expect(descending.map(alive)).toEqual([true, true, true]);
  return [descending, [one('spawned').spawned, one('spawned').clean] as number[]];
}

async function opened(hosted: Hosted): Promise<string> {
  hosted.call({ kind: 'open' });
  return ((await hosted.result(lastCall())) as { harness_session_id: string }).harness_session_id;
}

it('cancels the running turn on interrupt and keeps the process and session', async () => {
  const hosted = await hostKit();
  const session = await opened(hosted);
  hosted.call({ kind: 'message', text: '@wait', first: true });
  const turn = idOf(await until(() => started(hosted)[0]), 'turn');

  hosted.call({ kind: 'interrupt', turn_id: turn });

  const interrupted = await until(() => ended(hosted)[0]);
  expect(idOf(interrupted, 'turn')).toBe(turn);
  expect(outcome(interrupted.body)).toEqual({ text: '' });
  hosted.call({ kind: 'interrupt', turn_id: turn });
  await hosted.result(lastCall());
  hosted.call({ kind: 'message', text: '@say again', first: false });
  await until(() => ended(hosted)[1]);
  const log = await hosted.adapterLog();
  expect(log.filter((entry) => entry.method === 'session/cancel')).toHaveLength(1);
  expect(new Set(log.map((entry) => entry.pid)).size).toBe(1);
  expect(log.filter((entry) => entry.method === 'session/prompt').map((entry) => (entry.params as { sessionId: string }).sessionId)).toEqual([
    session,
    session,
  ]);
  expect(hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process')).toEqual([
    { type: 'process', session_id: 'agent-session-1', running: true },
  ]);
});

it('kills the process and every process still descending from it, and leaves running what has left it, and the next message resumes the session', async () => {
  const hosted = await hostKit();
  const session = await opened(hosted);
  hosted.call({ kind: 'message', text: '@server\n@background\n@spawn\n@wait', first: true });
  const [descending, left] = await descendingAndLeft(hosted);

  hosted.call({ kind: 'kill' });

  expect(await hosted.result(lastCall())).toEqual({});
  await until(() => descending.every((pid) => !alive(pid)));
  expect(left.map(alive)).toEqual([true, true]);
  expect(await until(() => ended(hosted)[0])).toMatchObject({ body: { failed: 'killed' } });
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));

  hosted.call({ kind: 'message', harness_session_id: session, text: 'after', first: false });
  await hosted.result(lastCall());
  const resumed = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/resume'));
  expect(resumed.params).toMatchObject({ sessionId: session });
});

it('kills a process still opening its session and refuses the open, and the next message opens a new one', async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'hold-open'), '');
  hosted.call({ kind: 'open' });
  const open = lastCall();
  const held = await until(async () => (await hosted.adapterLog()).find((entry) => entry.held));

  hosted.call({ kind: 'kill' });

  expect(await hosted.result(lastCall())).toEqual({});
  expect(await hosted.result(open)).toEqual({ refused: 'the chat was killed' });
  expect(alive(held.pid as number)).toBe(false);
  await until(() => !alive(held.held as number));
  await rm(join(hosted.home, 'hold-open'));
  hosted.call({ kind: 'message', text: '@say again', first: false });
  expect(await hosted.result(lastCall())).toHaveProperty('harness_session_id');
});

it('kills a running process the moment the kill arrives while House holds the transcript of a file its first message links, and refuses that message', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  const adapter = (await hosted.adapterLog()).find((entry) => entry.method === 'session/new')!.pid as number;
  let release!: (answer: Answer) => void;
  const held = new Promise<Answer>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => release({ body: { outcome: 'none' } }));
  hosted.transcribed = () => held;
  hosted.call({ kind: 'message', text: '@say [file.txt](rooms/private/file.txt)', first: true });
  const message = lastCall();
  await until(() => hosted.transcripts[0]);

  hosted.call({ kind: 'kill' });

  expect(await hosted.result(message)).toEqual({ refused: 'the chat was killed' });
  expect(await hosted.result(lastCall())).toEqual({});
  expect(alive(adapter)).toBe(false);
});

it('refuses an open and returns the result of the kill at once while the Kit still installs the harness the open needs', async () => {
  const hosted = await hostKit();
  await installHeld(hosted);
  hosted.call({ kind: 'open', agent_id: 'agent-2' });
  const open = lastCall();

  hosted.call({ kind: 'kill', agent_id: 'agent-2' });

  expect(await hosted.result(lastCall())).toEqual({});
  expect(await hosted.result(open)).toEqual({ refused: 'the chat was killed' });
});

it.each(['SIGTERM', 'SIGINT'] as const)(
  "kills every process still descending from a running Session and from one still opening, and leaves running what has left them, when %s stops a Sandbox's Kit",
  async (signal) => {
    const hosted = await hostKit([{}], { environment: { HOUSE_KIT_SANDBOX: '1' } });
    await opened(hosted);
    hosted.call({ kind: 'message', text: '@server\n@background\n@spawn\n@wait', first: true });
    const [descending, left] = await descendingAndLeft(hosted);
    await writeFile(join(hosted.home, 'hold-open'), '');
    hosted.call({ kind: 'open', session_id: 'agent-session-2' });
    const held = await until(async () => (await hosted.adapterLog()).find((entry) => entry.held));

    process.kill(hosted.kit.pid, signal);
    await hosted.kit.exited;

    await until(() => [...descending, held.pid as number, held.held as number].every((pid) => !alive(pid)));
    expect(left.map(alive)).toEqual([true, true]);
  },
);

it('kills every process of a Session still opening, and none of one it hands over, when SIGTERM stops it', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@server\n@background\n@spawn\n@wait', first: true });
  const [descending, left] = await descendingAndLeft(hosted);
  await writeFile(join(hosted.home, 'hold-open'), '');
  hosted.call({ kind: 'open', session_id: 'agent-session-2' });
  const held = await until(async () => (await hosted.adapterLog()).find((entry) => entry.held));

  await stopped(hosted);

  await until(() => [held.pid as number, held.held as number].every((pid) => !alive(pid)));
  expect([...descending, ...left].map(alive)).not.toContain(false);
});

it('leaves running what its crashed process left when SIGTERM stops the Kit', async () => {
  const hosted = await hostKit();
  hosted.call({ kind: 'message', text: '@background\n@spawn\n@exit 1', first: false });
  await until(() => ended(hosted)[0]);
  const log = await hosted.adapterLog();
  const left = [log.find((entry) => entry.background)!.background, log.find((entry) => entry.spawned)!.spawned, log.find((entry) => entry.spawned)!.clean] as number[];
  expect(alive(log.find((entry) => entry.background)!.pid as number)).toBe(false);

  process.kill(hosted.kit.pid, 'SIGTERM');
  await hosted.kit.exited;

  expect(left.map(alive)).toEqual([true, true, true]);
});

it('sets an option on the running process and relays the commands and options the harness sends', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  const options = (oneWayCall: Record<string, unknown>) => oneWayCall.type === 'options';
  await until(() => hosted.connection.oneWayCalls.find(options));

  hosted.call({ kind: 'option', model: 'other-model' });
  await hosted.result(lastCall());
  hosted.call({ kind: 'message', text: '@commands\n@config', first: true });
  await until(() => ended(hosted)[0]);

  const log = await hosted.adapterLog();
  expect(log.filter((entry) => entry.method === 'session/set_config_option').at(-1)!.params).toMatchObject({
    configId: 'model',
    value: 'other-model',
  });
  const current = (oneWayCall: Record<string, unknown>) =>
    Object.fromEntries((oneWayCall.options as { id: string; currentValue: string }[]).map((option) => [option.id, option.currentValue]));
  expect(hosted.connection.oneWayCalls.filter(options).map(current)).toEqual([
    { collaboration_mode: 'default', model: 'session-model', reasoning_effort: 'session-effort' },
    { collaboration_mode: 'default', model: 'other-model', reasoning_effort: 'session-effort' },
    { collaboration_mode: 'default', model: 'other-model', reasoning_effort: 'from-harness' },
  ]);
  expect(hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'commands')).toEqual([
    {
      type: 'commands',
      session_id: 'agent-session-1',
      commands: [{ name: 'compact', description: 'Compact the session', input: null }],
    },
  ]);
});

it.each([
  ['codex-acp', 'agent-full-access', 'gpt-5.5', 'reasoning_effort', ['collaboration_mode', 'model', 'reasoning_effort']],
  ['claude-agent-acp', 'bypassPermissions', 'opus', 'effort', ['model', 'effort']],
])("relays every option %s offers but its permission mode, which stays as a Run's session launched", async (kind, launched, model, effort, relayed) => {
  const hosted = await hostKit([{ harness: kind, model, effort: 'high' }]);
  hosted.call({ kind: 'open', mode: null });
  await hosted.result(lastCall());
  const options = (oneWayCall: Record<string, unknown>) => oneWayCall.type === 'options';
  await until(() => hosted.connection.oneWayCalls.find(options));

  hosted.call({ kind: 'message', text: '@config', first: true });
  await until(() => ended(hosted)[0]);

  const settings = (await hosted.adapterLog()).filter((entry) => entry.method === 'session/set_config_option');
  expect(settings.map((entry) => entry.params)).toEqual([
    expect.objectContaining({ configId: 'mode', value: launched }),
    expect.objectContaining({ configId: 'model', value: model }),
    expect.objectContaining({ configId: effort, value: 'high' }),
  ]);
  const ids = (oneWayCall: Record<string, unknown>) => (oneWayCall.options as { id: string }[]).map((option) => option.id);
  expect(hosted.connection.oneWayCalls.filter(options).map(ids)).toEqual([relayed, relayed]);
  const modes = hosted.connection.oneWayCalls
    .filter((oneWayCall) => oneWayCall.type === 'state')
    .map((oneWayCall) => (oneWayCall.state as { mode: string | null }).mode);
  expect(modes.at(-1)).toBe(launched);
  expect(new Set(modes.filter((mode) => mode !== null))).toEqual(new Set([launched]));
});

it('reports a question with the harness request unchanged and passes the answer back unchanged', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@ask', first: true });

  const question = await until(() => hosted.interactions[0]);
  const turn = idOf(started(hosted)[0]!, 'turn');
  expect({ session: idOf(question, 'session'), turn: idOf(question, 'turn') }).toEqual({ session: 'agent-session-1', turn });
  expect(without(question, 'session', 'turn')).toEqual({
    interaction_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    request: {
      method: 'session/request_permission',
      params: {
        sessionId: expect.any(String),
        toolCall: { toolCallId: 'tool-1', title: 'Run a command' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    },
    secret: false,
  });
  const { interaction_id } = question.body as { interaction_id: string };
  const response = { outcome: { outcome: 'selected', optionId: 'allow' } };

  hosted.call({ kind: 'answer', interaction_id, response });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: JSON.stringify(response) });
  hosted.call({ kind: 'answer', interaction_id, response: { outcome: { outcome: 'cancelled' } } });
  expect(await hosted.result(lastCall())).toEqual({});
});

it('resumes the session for an answer no process waits on and writes the question and the answer as one message whose turn reaches House', async () => {
  const hosted = await hostKit();
  const request = {
    method: 'session/request_permission',
    params: {
      sessionId: 'session-stored',
      toolCall: { toolCallId: 'tool-1', title: 'Run a command' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
  };
  const response = { outcome: { outcome: 'selected', optionId: 'allow' } };

  hosted.call({ kind: 'answer', harness_session_id: 'session-stored', interaction_id: 'interaction-1', request, response });

  expect(await hosted.result(lastCall())).toEqual({});
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'ok' });
  expect(started(hosted)).toHaveLength(1);
  const log = await hosted.adapterLog();
  expect(log.find((entry) => entry.method === 'session/resume')!.params).toMatchObject({ sessionId: 'session-stored' });
  expect(log.filter((entry) => entry.method === 'session/prompt')).toEqual([
    expect.objectContaining({
      text:
        'The User answered a question you asked earlier.\n' +
        'Question: {"method":"session/request_permission","params":{"sessionId":"session-stored","toolCall":{"toolCallId":"tool-1","title":"Run a command"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}}\n' +
        'Answer: {"outcome":{"outcome":"selected","optionId":"allow"}}',
      params: expect.objectContaining({ sessionId: 'session-stored' }),
    }),
  ]);
});

// The report lands at once or 2.5 s late, after the harness stopped waiting and ended its turn.
it.each([0, 2500])(
  'drops a question the harness stops waiting on, its report %i ms on its way, so the turn no longer counts as waiting and its answer goes to the harness as a new message',
  async (delay) => {
    const hosted = await hostKit();
    hosted.house.route('POST', '/kit/agent_update.session_ask', async (request) => {
      // House takes the report as late as the case names.
      await new Promise((resolve) => setTimeout(resolve, delay));
      hosted.interactions.push(request);
      return { body: {} };
    });
    await opened(hosted);
    await until(() => hosted.idles[1]);
    // The harness stops waiting 300 ms in and ends its turn 1.5 s later, before a late report lands.
    hosted.call({ kind: 'message', text: '@abandon 300\n@hold 1500\n@say after', first: true });
    await until(() => hosted.idles[2]);

    const abandoned = async () => (await hosted.adapterLog()).filter((entry) => 'abandoned' in entry);
    expect(await until(async () => (await abandoned())[0])).toMatchObject({ abandoned: 'cancelled' });
    expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'after' });
    const { interaction_id, request } = (await until(() => hosted.interactions[0])).body as { interaction_id: string; request: unknown };
    const response = { outcome: { outcome: 'selected', optionId: 'allow' } };
    hosted.call({ kind: 'answer', interaction_id, request, response });

    expect(await hosted.result(lastCall())).toEqual({});
    expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'ok' });
    await until(() => hosted.idles[3]);
    expect(await abandoned()).toHaveLength(1);
    const prompts = (await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.text).toMatch(
      /^The User answered a question you asked earlier\.\nQuestion: \{.*"title":"Run another command".*\}\nAnswer: \{"outcome":\{"outcome":"selected","optionId":"allow"\}\}$/,
    );
  },
);

it('passes a secret from the held secret-input request to the harness and keeps it nowhere', async () => {
  const hosted = await hostKit();
  const secret = 's3cret-value-for-the-harness';
  const holds: Record<string, unknown>[] = [];
  hosted.house.route('POST', '/kit/secret-inputs/await', (request) => {
    holds.push({ subject: idOf(request, 'subject'), body: without(request, 'subject') });
    return holds.length === 1
      ? { body: { outcome: 'released', release: 'held' } }
      : { body: { outcome: 'collected', content: { token: secret } } };
  });
  await opened(hosted);

  hosted.call({
    kind: 'message',
    text: `@secret ${createHash('sha256').update(secret).digest('hex')}`,
    first: true,
  });

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'secret matched' });
  const question = hosted.interactions[0]!.body as { interaction_id: string; secret: boolean };
  expect(question.secret).toBe(true);
  expect(holds).toEqual([
    { subject: question.interaction_id, body: { steps: [{ kind: 'collect', label: 'Token', name: 'token' }] } },
    { subject: question.interaction_id, body: { steps: [{ kind: 'collect', label: 'Token', name: 'token' }] } },
  ]);
  for (const file of await filesUnder(hosted.home)) {
    expect(await readFile(file, 'utf8')).not.toContain(secret);
  }
  expect(hosted.kit.stdout() + hosted.kit.stderr()).not.toContain(secret);
  expect(JSON.stringify(hosted.connection.oneWayCalls)).not.toContain(secret);
});
