import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { KIT_RELEASE } from '../src/harnesses.ts';
import { entryOf } from '../src/holder-interface.ts';
import { settle, until } from './double.ts';
import { hostKit, lastCall, outcome } from './environment.ts';
import { CLAUDE, claude, CODEX, ended, gate, held, hostedOn, holdersOf, killed, next, noneHeld, record, started, stopped, streamsOf } from './holders.ts';
import { alive, filesUnder } from './kit.ts';

it('logs both directions of a Claude Code process in the order they came, in a log and at a socket its account alone reaches, and goes with the process, its log and its socket', async () => {
  const hosted = await claude();

  hosted.call({ kind: 'message', text: '@say logged', first: false });

  await until(() => ended(hosted)[0]);
  const { pid, socket, log, entries } = await held(hosted);
  const messages = entries
    .map(entryOf)
    .filter(({ kind }) => kind === '<' || kind === '>')
    .map(({ kind, text }) => ({ kind, message: JSON.parse(text) as Record<string, any> }));
  const at = (kind: string, found: (message: Record<string, any>) => boolean) => messages.findIndex((entry) => entry.kind === kind && found(entry.message));
  const prompt = at('>', ({ method }) => method === 'session/prompt');
  const said = at('<', ({ params }) => params?.update?.content?.text === 'logged');
  const answer = at('<', ({ id }) => id === messages[prompt]!.message.id);
  expect(at('>', ({ method }) => method === 'initialize')).toBe(0);
  expect([prompt, said, answer]).toEqual([prompt, said, answer].toSorted((one, other) => one - other));
  expect(prompt).toBeGreaterThan(0);
  expect(dirname(log)).toBe(join(hosted.home, 'process-holders', KIT_RELEASE));
  const modes = await Promise.all([dirname(log), log, dirname(socket), socket].map(async (path) => (await stat(path)).mode & 0o777));
  expect(modes).toEqual([0o700, 0o600, 0o700, 0o600]);

  hosted.call({ kind: 'kill' });

  await noneHeld(hosted.home);
  expect([alive(pid), existsSync(log), existsSync(socket)]).toEqual([false, false, false]);
});

it("logs both directions of Codex's stream beside its adapter's, taken at a socket its account alone reaches, which goes with the process", async () => {
  const hosted = await hostedOn(CODEX);

  hosted.call({ kind: 'message', text: '@say logged', first: false });

  await until(() => ended(hosted)[0]);
  const { socket, entries } = await held(hosted);
  const logged = entries.map(entryOf);
  const at = (kind: string, text: string) => logged.findIndex((entry) => entry.kind === kind && entry.text.includes(text));
  const asked = at(')', '"house-kit/sync"');
  const { id } = JSON.parse(logged[asked]!.text) as { id: string };
  const order = [at('o', ''), at('(', '"thread/settings/updated"'), at('<', '"stopReason"')];
  expect(order).toEqual(order.toSorted((one, other) => one - other));
  expect(order[0]).toBeGreaterThanOrEqual(0);
  expect(asked).toBeGreaterThan(0);
  expect(logged[asked]!.acted).toBeLessThanOrEqual(asked);
  expect(at('(', `"id":"${id}"`)).toBeGreaterThan(asked);
  expect(await streamsOf(hosted.home)).toHaveLength(1);
  const [stream] = await streamsOf(hosted.home);
  expect((await stat(join(dirname(socket), stream!))).mode & 0o777).toBe(0o600);

  await killed(hosted);

  expect(await streamsOf(hosted.home)).toEqual([]);
});

it('keeps the value of a secret question answered before the restart out of its log and the record, both naming only that the question was answered', async () => {
  const hosted = await claude();
  const secret = 's3cret-value-for-the-harness';
  hosted.house.route('POST', '/kit/secret-inputs/await', () => ({ body: { outcome: 'collected', content: { token: secret } } }));
  hosted.call({ kind: 'message', text: `@secret ${createHash('sha256').update(secret).digest('hex')}\n@gate go`, first: false });
  const answers = async () =>
    (await held(hosted)).entries
      .map(entryOf)
      .filter(({ kind, text }) => kind === '>' && (JSON.parse(text) as Record<string, unknown>).method === undefined);
  const answered = await until(async () => (await answers())[0]);
  expect(JSON.parse(answered.text)).toEqual({ jsonrpc: '2.0', id: expect.anything() });

  await stopped(hosted);

  expect(record(hosted.home)).toHaveLength(1);
  for (const file of await filesUnder(hosted.home)) expect(await readFile(file, 'utf8')).not.toContain(secret);
  await started(hosted);
  await gate(hosted, 'go');
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'secret matched' });
  expect(hosted.kit.stderr()).not.toContain('was not taken over');
  await killed(hosted);
});

it('answers after the restart a secret question raised before it, its value in neither the log nor the record of the next restart', async () => {
  const hosted = await claude();
  const secret = 's3cret-value-for-the-harness';
  let given = false;
  hosted.house.route('POST', '/kit/secret-inputs/await', () => ({ body: given ? { outcome: 'collected', content: { token: secret } } : { outcome: 'released', release: 'held' } }));
  hosted.call({ kind: 'message', text: `@secret ${createHash('sha256').update(secret).digest('hex')}\n@gate go`, first: false });
  await until(() => hosted.interactions[0]);

  await next(hosted);
  given = true;
  await until(async () => (await held(hosted)).entries.some((entry) => entry.includes('secret matched')));
  await stopped(hosted);

  expect(record(hosted.home)).toHaveLength(1);
  for (const file of await filesUnder(hosted.home)) expect(await readFile(file, 'utf8')).not.toContain(secret);
  await started(hosted);
  await gate(hosted, 'go');
  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ text: 'secret matched' });
  expect(hosted.interactions).toHaveLength(1);
  await killed(hosted);
});

it('leaves none of a Session killed at any moment of its start', async () => {
  const hosted = await hostKit([{ harness: CLAUDE }]);
  const killed: string[] = [];
  // Each Session is killed fifteen milliseconds later into its start than the one before it, so the kills land before, during and after its process holder's start.
  for (let at = 0; at < 12; at++) {
    hosted.call({ kind: 'open', session_id: `agent-session-${at}` });
    await new Promise((resolve) => setTimeout(resolve, at * 15));
    hosted.call({ kind: 'kill', session_id: `agent-session-${at}` });
    killed.push(lastCall());
  }

  for (const kill of killed) await hosted.result(kill);
  await settle();
  await noneHeld(hosted.home);
});

it('ends the harness of a process holder that dies, with its turn, and starts another for the next message', async () => {
  const hosted = await claude();
  hosted.call({ kind: 'message', text: '@say before\n@gate never', first: false });
  const harness = (await until(async () => (await hosted.adapterLog()).find(({ method }) => method === 'session/prompt'))).pid as number;
  const [holder] = holdersOf(hosted.home);

  process.kill(holder!.pid, 'SIGKILL');

  expect(outcome((await until(() => ended(hosted)[0])).body)).toEqual({ failed: expect.any(String) });
  await until(() => !alive(harness));
  await noneHeld(hosted.home);
  hosted.call({ kind: 'message', text: '@say again', first: false });
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'again' });
  await killed(hosted);
});

it.each([
  ['3', 'the harness exited with 3'],
  ['0', 'the harness exited with 0'],
])('leaves in its log the end of a harness that exits with %s while no Kit is attached, waits for a Kit to read it with no timer of its own, and the turn ends as it would have', async (code, cause) => {
  const hosted = await claude();
  hosted.call({ kind: 'message', text: `@say before\n@gate go\n@exit ${code}`, first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));

  await next(hosted, async () => {
    await gate(hosted, 'go');
    await until(async () => (await held(hosted)).entries.at(-1)!.startsWith('x'));
    await settle();
    expect(holdersOf(hosted.home)).toHaveLength(1);
    expect(ended(hosted)).toEqual([]);
  });

  const turn = await until(() => ended(hosted)[0]);
  expect(outcome(turn.body)).toEqual({ failed: expect.any(String) });
  expect(hosted.kit.stderr()).toContain(cause);
  await noneHeld(hosted.home);
  hosted.call({ kind: 'message', text: '@say again', first: false });
  expect(outcome((await until(() => ended(hosted)[1])).body)).toEqual({ text: 'again' });
  await killed(hosted);
});
