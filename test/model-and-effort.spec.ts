import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { hostKit, lastCall, type Hosted } from './environment.ts';

type Entry = Record<string, unknown>;

interface Kind {
  kind: string;
  name: string;
  effort: string;
  agent: { model: string; effort: string };
  chosen: { model: string; effort: string };
}

const KINDS: Kind[] = [
  {
    kind: 'codex-acp',
    name: 'Codex',
    effort: 'reasoning_effort',
    agent: { model: 'gpt-5.5', effort: 'high' },
    chosen: { model: 'gpt-5.5-mini', effort: 'low' },
  },
  {
    kind: 'claude-agent-acp',
    name: 'Claude Code',
    effort: 'effort',
    agent: { model: 'opus', effort: 'high' },
    chosen: { model: 'sonnet', effort: 'max' },
  },
  {
    kind: 'grok-build',
    name: 'Grok Build',
    effort: 'reasoning_effort',
    agent: { model: 'grok-4.6', effort: 'high' },
    chosen: { model: 'grok-4.5', effort: 'low' },
  },
];

const STARTS = new Set(['session/new', 'session/resume']);

const SESSION = new Set([...STARTS, 'session/set_config_option', 'session/prompt']);

function setting(entry: Entry): string[] {
  if (entry.method !== 'session/set_config_option') return [];
  const { configId, value } = entry.params as { configId: string; value: unknown };
  return configId === 'mode' ? [] : [`${configId}=${String(value)}`];
}

function beforePrompt(entries: Entry[], index: number): string[] {
  const prompt = entries.flatMap((entry, at) => (entry.method === 'session/prompt' ? [at] : []))[index]!;
  const start = entries.findLastIndex((entry, at) => at < prompt && STARTS.has(entry.method as string));
  return entries.slice(start, prompt).flatMap((entry) => {
    if (STARTS.has(entry.method as string)) return [entry.method as string];
    return setting(entry);
  });
}

function settings(entries: Entry[], after = 0): string[] {
  return entries.slice(after).flatMap(setting);
}

function launched(case_: Kind, model: string, effort: string): string[] {
  return [`model=${model}`, `${case_.effort}=${effort}`];
}

function expected(case_: Kind, start: string, model: string, effort: string): string[] {
  return [start, ...launched(case_, model, effort)];
}

async function host(case_: Kind): Promise<Hosted> {
  return hostKit([{ harness: case_.kind, ...case_.agent }]);
}

async function turnsEnded(hosted: Hosted, count: number): Promise<void> {
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/end').length === count);
}

async function prompted(hosted: Hosted): Promise<string> {
  hosted.call({ kind: 'open' });
  const { harness_session_id: session } = (await hosted.result(lastCall())) as { harness_session_id: string };
  hosted.call({ kind: 'message', text: '@say first', first: true });
  await turnsEnded(hosted, 1);
  return session;
}

function refusedSettings({ name }: Kind): { refused: string } {
  return { refused: `the Agent’s AI refused its model or effort. Update ${name} on the Agent’s server, or pick another model.` };
}

function runs(hosted: Hosted): { model: unknown; effort: unknown } {
  const { model, effort } = hosted.connection.oneWayCalls.findLast((oneWayCall) => oneWayCall.type === 'state')!.state as Entry;
  return { model, effort };
}

async function optionsRelayed(hosted: Hosted): Promise<void> {
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'options'));
}

it.each(KINDS)('runs a session $kind opens for `open` with the model and the effort the call names', async (case_) => {
  const hosted = await host(case_);

  hosted.call({ kind: 'open', ...case_.chosen });
  hosted.call({ kind: 'message', text: '@say first', first: true });

  await turnsEnded(hosted, 1);
  expect(beforePrompt(await hosted.adapterLog(), 0)).toEqual(expected(case_, 'session/new', case_.chosen.model, case_.chosen.effort));
});

it.each(KINDS)('runs a session $kind opens for an `open` that names no effort with its model alone, sending the harness no effort', async (case_) => {
  const hosted = await hostKit([{ harness: case_.kind, model: case_.agent.model, effort: null }]);

  hosted.call({ kind: 'open' });
  hosted.call({ kind: 'message', text: '@say first', first: true });

  await turnsEnded(hosted, 1);
  expect(beforePrompt(await hosted.adapterLog(), 0)).toEqual(['session/new', `model=${case_.agent.model}`]);
});

it.each(KINDS)('runs the new session of a cold `open` to $kind with the model and the effort that `open` names', async (case_) => {
  const hosted = await host(case_);
  await prompted(hosted);

  hosted.call({ kind: 'open', ...case_.chosen });
  hosted.call({ kind: 'message', text: '@say again', first: true, recent: 'Earlier: first' });

  await turnsEnded(hosted, 2);
  expect(beforePrompt(await hosted.adapterLog(), 1)).toEqual(expected(case_, 'session/new', case_.chosen.model, case_.chosen.effort));
});

it.each(KINDS)("runs the new session $kind opens after it refused a resume with the model and the effort of the `open` that follows", async (case_) => {
  const hosted = await host(case_);
  const session = await prompted(hosted);
  await hosted.restart();
  await writeFile(join(hosted.home, 'refuse-resume'), '');
  hosted.call({ kind: 'message', text: '@say lost', first: false, harness_session_id: session, ...case_.chosen });
  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI could not continue this chat', resume_refused: true });
  await rm(join(hosted.home, 'refuse-resume'));

  hosted.call({ kind: 'open', harness_session_id: session, ...case_.chosen });
  hosted.call({ kind: 'message', text: '@say again', first: true, harness_session_id: session, recent: 'Earlier: first' });

  await turnsEnded(hosted, 2);
  expect(beforePrompt(await hosted.adapterLog(), 1)).toEqual(expected(case_, 'session/new', case_.chosen.model, case_.chosen.effort));
});

it.each(KINDS.filter((case_) => case_.kind !== 'grok-build'))(
  'runs the session $kind opens in place of one it never wrote with the model and the effort of the first message',
  async (case_) => {
    const hosted = await host(case_);
    hosted.call({ kind: 'open' });
    const { harness_session_id: stored } = (await hosted.result(lastCall())) as { harness_session_id: string };
    await hosted.restart();

    hosted.call({ kind: 'message', text: '@say first', first: true, harness_session_id: stored, ...case_.chosen });

    await turnsEnded(hosted, 1);
    const entries = await hosted.adapterLog();
    const started = entries.filter((entry) => STARTS.has(entry.method as string) && (entry.params as { cwd: string }).cwd === hosted.workingDirectory);
    expect(started.map((entry) => entry.method)).toEqual([
      'session/new',
      'session/resume',
      'session/new',
    ]);
    expect(beforePrompt(entries, 0)).toEqual(expected(case_, 'session/new', case_.chosen.model, case_.chosen.effort));
  },
);

it.each(KINDS)('resumes a session whose $kind process ended with the model and the effort the message names', async (case_) => {
  const hosted = await host(case_);
  const session = await prompted(hosted);
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));

  hosted.call({ kind: 'message', text: '@say back', first: false, harness_session_id: session, ...case_.chosen });

  await turnsEnded(hosted, 2);
  expect(beforePrompt(await hosted.adapterLog(), 1)).toEqual(expected(case_, 'session/resume', case_.chosen.model, case_.chosen.effort));
});

it.each(KINDS)('resumes a $kind session after a Kit restart with the model and the effort the message names', async (case_) => {
  const hosted = await host(case_);
  const session = await prompted(hosted);
  await hosted.restart();

  hosted.call({ kind: 'message', text: '@say back', first: false, harness_session_id: session, ...case_.chosen });

  await turnsEnded(hosted, 2);
  expect(beforePrompt(await hosted.adapterLog(), 1)).toEqual(expected(case_, 'session/resume', case_.chosen.model, case_.chosen.effort));
});

it.each(KINDS)('resumes a $kind session for an answer the Kit holds no question for with the model and the effort the answer names', async (case_) => {
  const hosted = await host(case_);
  const request = { method: 'session/request_permission', params: { sessionId: 'session-stored' } };
  const response = { outcome: { outcome: 'selected', optionId: 'allow' } };

  hosted.call({ kind: 'answer', harness_session_id: 'session-stored', interaction_id: 'interaction-1', request, response, ...case_.chosen });

  await turnsEnded(hosted, 1);
  expect(beforePrompt(await hosted.adapterLog(), 0)).toEqual(expected(case_, 'session/resume', case_.chosen.model, case_.chosen.effort));
});

it.each(KINDS)("sets only what a typed `option` carries on the running $kind process, by the option of the harness's category", async (case_) => {
  const hosted = await host(case_);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  await optionsRelayed(hosted);
  const started = (await hosted.adapterLog()).length;

  hosted.call({ kind: 'option', effort: case_.chosen.effort });
  await hosted.result(lastCall());
  hosted.call({ kind: 'option', model: case_.chosen.model });
  await hosted.result(lastCall());

  expect(settings(await hosted.adapterLog(), started)).toEqual([`${case_.effort}=${case_.chosen.effort}`, `model=${case_.chosen.model}`]);
  const states = hosted.connection.oneWayCalls
    .filter((oneWayCall) => oneWayCall.type === 'state')
    .map((oneWayCall) => {
      const { model, effort } = oneWayCall.state as { model: string; effort: string };
      return { model, effort };
    });
  expect(states.at(-1)).toEqual(case_.chosen);
  expect(states).toContainEqual({ model: case_.agent.model, effort: case_.chosen.effort });
});

it('sets an `option` sent behind an `open` on the process that `open` starts, before its first prompt', async () => {
  const [case_] = KINDS;
  const hosted = await host(case_!);

  hosted.call({ kind: 'open' });
  hosted.call({ kind: 'option', model: case_!.chosen.model });
  hosted.call({ kind: 'option', effort: case_!.chosen.effort });
  hosted.call({ kind: 'message', text: '@say first', first: true });

  await turnsEnded(hosted, 1);
  expect(beforePrompt(await hosted.adapterLog(), 0)).toEqual([
    ...expected(case_!, 'session/new', case_!.agent.model, case_!.agent.effort),
    `model=${case_!.chosen.model}`,
    `${case_!.effort}=${case_!.chosen.effort}`,
  ]);
});

it('sets an `option` sent behind a message that starts a process on the process that message starts', async () => {
  const [case_] = KINDS;
  const hosted = await host(case_!);
  await writeFile(join(hosted.home, 'hold-new'), '');

  hosted.call({ kind: 'message', text: '@say first', first: true });
  hosted.call({ kind: 'option', model: case_!.chosen.model });
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/new'));
  await settle();
  await rm(join(hosted.home, 'hold-new'));

  await turnsEnded(hosted, 1);
  const expectedSettings = [...launched(case_!, case_!.agent.model, case_!.agent.effort), `model=${case_!.chosen.model}`];
  await until(async () => settings(await hosted.adapterLog()).length === expectedSettings.length);
  const entries = await hosted.adapterLog();
  expect(settings(entries)).toEqual(expectedSettings);
  expect(new Set(entries.filter((entry) => SESSION.has(entry.method as string)).map((entry) => entry.pid)).size).toBe(1);
});

it('changes nothing for an `option` that reaches a Session with no process, and starts none', async () => {
  const [case_] = KINDS;
  const hosted = await host(case_!);

  hosted.call({ kind: 'option', model: case_!.chosen.model, effort: case_!.chosen.effort });

  expect(await hosted.result(lastCall())).toEqual({});
  await settle();
  expect((await hosted.adapterLog()).filter((entry) => SESSION.has(entry.method as string))).toEqual([]);
  hosted.call({ kind: 'message', text: '@say back', first: false, harness_session_id: 'session-stored' });
  await turnsEnded(hosted, 1);
  expect(beforePrompt(await hosted.adapterLog(), 0)).toEqual(expected(case_!, 'session/resume', case_!.agent.model, case_!.agent.effort));
});

it.each([
  ['codex-acp', { model: 'codex-instant', effort: 'high' }, {}, ['model=codex-instant']],
  ['codex-acp', { model: 'gpt-5.5', effort: 'high' }, { model: 'codex-instant', effort: 'low' }, ['model=codex-instant']],
  ['claude-agent-acp', { model: 'opus', effort: 'high' }, { model: 'haiku' }, ['model=haiku']],
  ['codex-acp', { model: 'codex-instant', effort: null }, {}, ['model=codex-instant']],
] as const)('opens a %s session on a model that offers no effort with none, whatever effort the call names or none', async (kind, agent, chosen, set) => {
  const hosted = await hostKit([{ harness: kind, ...agent }]);

  hosted.call({ kind: 'open', ...chosen });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(settings(await hosted.adapterLog())).toEqual(set);
});

it('sets no effort through an `option` on a running process whose model offers none', async () => {
  const hosted = await hostKit([{ harness: 'codex-acp', model: 'gpt-5.5', effort: 'high' }]);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  await optionsRelayed(hosted);
  const started = (await hosted.adapterLog()).length;

  hosted.call({ kind: 'option', model: 'codex-instant', effort: 'low' });
  await hosted.result(lastCall());
  hosted.call({ kind: 'option', effort: 'medium' });
  await hosted.result(lastCall());

  await settle();
  expect(settings(await hosted.adapterLog(), started)).toEqual(['model=codex-instant']);
});

it('leaves the model and the effort of a running process as they are for a message that names others', async () => {
  const [case_] = KINDS;
  const hosted = await host(case_!);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  const started = (await hosted.adapterLog()).length;

  hosted.call({ kind: 'message', text: '@say first', first: true, ...case_!.chosen });

  await turnsEnded(hosted, 1);
  expect(settings(await hosted.adapterLog(), started)).toEqual([]);
});

it.each(KINDS)("refuses an `open` whose model $kind refuses with what to do about it, and logs the harness's words", async (case_) => {
  const hosted = await host(case_);
  await writeFile(join(hosted.home, 'refuse-model'), 'gpt-refused');

  hosted.call({ kind: 'open', model: 'gpt-refused' });

  expect(await hosted.result(lastCall())).toEqual(refusedSettings(case_));
  expect(hosted.kit.stderr()).toContain('Model switch blocked by a PreModelSwitch hook: gpt-refused is not allowed');
});

it.each(KINDS)('refuses an `option` whose model the running $kind process refuses with what to do about it, sets nothing else of it, and answers on with the model it runs', async (case_) => {
  const hosted = await host(case_);
  await prompted(hosted);
  await writeFile(join(hosted.home, 'refuse-model'), 'model-refused');
  const started = (await hosted.adapterLog()).length;

  hosted.call({ kind: 'option', model: 'model-refused', effort: case_.chosen.effort });

  expect(await hosted.result(lastCall())).toEqual(refusedSettings(case_));
  expect(settings(await hosted.adapterLog(), started)).toEqual(['model=model-refused']);
  hosted.call({ kind: 'message', text: '@say again', first: false });
  await turnsEnded(hosted, 2);
  expect(runs(hosted)).toEqual(case_.agent);
  hosted.call({ kind: 'option', ...case_.chosen });
  expect(await hosted.result(lastCall())).toEqual({});
  await until(() => runs(hosted).model === case_.chosen.model);
});

it.each(KINDS)('puts the model of a running $kind process back where it refuses the effort of the same `option`', async (case_) => {
  const hosted = await host(case_);
  await prompted(hosted);
  await writeFile(join(hosted.home, 'refuse-effort'), 'effort-refused');
  const started = (await hosted.adapterLog()).length;

  hosted.call({ kind: 'option', model: case_.chosen.model, effort: 'effort-refused' });

  expect(await hosted.result(lastCall())).toEqual(refusedSettings(case_));
  expect(settings(await hosted.adapterLog(), started)).toEqual([
    `model=${case_.chosen.model}`,
    `${case_.effort}=effort-refused`,
    `model=${case_.agent.model}`,
  ]);
  await until(() => runs(hosted).model === case_.agent.model);
  expect(runs(hosted)).toEqual(case_.agent);
});

it('takes an `option` whose process ends before it answers as refused by nobody', async () => {
  const [case_] = KINDS;
  const hosted = await host(case_!);
  await prompted(hosted);
  await writeFile(join(hosted.home, 'hold-option'), case_!.chosen.model);

  hosted.call({ kind: 'option', model: case_!.chosen.model });
  const option = lastCall();
  const asked = await until(async () => (await hosted.adapterLog()).find((entry) => setting(entry).includes(`model=${case_!.chosen.model}`)));
  process.kill(asked.pid as number, 'SIGKILL');

  expect(await hosted.result(option)).toEqual({});
});
