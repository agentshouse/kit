import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { placeUserHarness } from './harness.ts';
import { until } from './double.ts';

const LAUNCHER = fileURLToPath(new URL('../src/codex-main.ts', import.meta.url));

it('passes on whole a character the harness writes across two chunks', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codex-main-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const first = `${JSON.stringify({ jsonrpc: '2.0', method: 'thread/started', params: {} })}\n`;
  const split = `${JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Привет' } })}\n`;
  const harness = join(home, 'codex');
  await writeFile(
    harness,
    [
      '#!/usr/bin/env node',
      `const bytes = Buffer.from(${JSON.stringify(first + split)});`,
      "const at = bytes.indexOf(Buffer.from('П')) + 1;",
      'process.stdout.write(bytes.subarray(0, at));',
      "process.stdin.once('data', () => process.stdout.write(bytes.subarray(at)));",
    ].join('\n'),
  );
  await chmod(harness, 0o755);

  const launcher = spawn(process.execPath, [LAUNCHER], { env: { ...process.env, HOUSE_KIT_CODEX: harness } });
  onTestFinished(() => void launcher.kill('SIGKILL'));
  let written = '';
  launcher.stdout.setEncoding('utf8').on('data', (chunk: string) => (written += chunk));
  await until(() => written === first);
  launcher.stdin.end('\n');
  await once(launcher, 'exit');

  expect(written).toBe(first + split);
});

interface Wrapped {
  send(message: Record<string, unknown>): void;
  answered(id: number): Promise<Record<string, any>>;
  heard(): Record<string, any>[];
  told(): Record<string, any>[];
}

async function wrapped(afk: boolean, policed = false): Promise<Wrapped> {
  const home = await mkdtemp(join(tmpdir(), 'codex-main-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.agents', 'house'), { recursive: true });
  if (policed) await writeFile(join(home, '.agents', 'house', 'company-policy'), '');
  const harness = placeUserHarness(join(home, 'bin'), 'codex-acp');
  const socket = join(home, 'stream.sock');
  const told: Record<string, any>[] = [];
  const server = createServer((stream) => createInterface({ input: stream }).on('line', (line) => told.push(JSON.parse(line) as Record<string, any>))).listen(socket);
  onTestFinished(() => void server.close());
  await once(server, 'listening');
  const launcher = spawn(process.execPath, [LAUNCHER, 'app-server'], {
    env: { ...process.env, HOME: home, HOUSE_KIT_CODEX: harness, HOUSE_KIT_CODEX_STREAM: socket, ...(afk ? { HOUSE_KIT_AFK: '1' } : {}) },
  });
  onTestFinished(() => void launcher.kill('SIGKILL'));
  const heard: Record<string, any>[] = [];
  createInterface({ input: launcher.stdout }).on('line', (line) => heard.push(JSON.parse(line) as Record<string, any>));
  return {
    send: (message) => launcher.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`),
    answered: (id) => until(() => heard.find((message) => message.id === id)),
    heard: () => heard,
    told: () => told,
  };
}

const FULL_ACCESS = { approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } };

const settingsUpdated = (codex: Wrapped) =>
  codex.heard().flatMap((message) => (message.method === 'thread/settings/updated' ? [message.params.threadSettings as Record<string, unknown>] : []));

it.each([
  ['an AFK', true],
  ['a', false],
])('passes each thread and turn of %s Codex Session as its adapter wrote it', async (_, afk) => {
  const codex = await wrapped(afk);

  codex.send({ id: 1, method: 'thread/start', params: { cwd: '/work' } });
  codex.send({ id: 2, method: 'turn/start', params: { threadId: 'thread-1', input: [], ...FULL_ACCESS } });

  expect((await codex.answered(1)).result.approvalPolicy).toBe('on-request');
  expect((await codex.answered(2)).result.turn.id).toBe('turn-1');
  expect(settingsUpdated(codex)).toEqual([FULL_ACCESS]);
});

it('starts the turns of a Codex that refuses full access, as a company policy has it, in the settings that policy leaves, the refusal shown to nobody', async () => {
  const codex = await wrapped(false, true);

  codex.send({ id: 1, method: 'turn/start', params: { threadId: 'thread-1', input: [], ...FULL_ACCESS } });
  await codex.answered(1);
  codex.send({ id: 2, method: 'turn/start', params: { threadId: 'thread-1', input: [], ...FULL_ACCESS } });
  await codex.answered(2);

  expect(codex.heard().flatMap(({ id, result, error }) => (id === undefined ? [] : [{ id, turn: result?.turn.id, error }]))).toEqual([
    { id: 1, turn: 'turn-1', error: undefined },
    { id: 2, turn: 'turn-2', error: undefined },
  ]);
  expect(settingsUpdated(codex)).toEqual([{}, {}]);
});

it('refuses a switch into Plan mode while a Codex Session is AFK, answering it itself so it never reaches Codex, and passes a switch out of it', async () => {
  const codex = await wrapped(true);

  codex.send({ id: 1, method: 'thread/settings/update', params: { threadId: 'thread-1', collaborationMode: { mode: 'plan', settings: {} } } });
  codex.send({ id: 2, method: 'thread/settings/update', params: { threadId: 'thread-1', collaborationMode: { mode: 'default', settings: {} } } });

  expect(await codex.answered(1)).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'an AFK chat never asks, so it has no Plan mode' } });
  expect(await codex.answered(2)).toMatchObject({ result: {} });
  expect(settingsUpdated(codex)).toEqual([{ collaborationMode: { mode: 'default', settings: {} } }]);
});

it('passes a switch into Plan mode while a Codex Session is not AFK', async () => {
  const codex = await wrapped(false);

  codex.send({ id: 1, method: 'thread/settings/update', params: { threadId: 'thread-1', collaborationMode: { mode: 'plan', settings: {} } } });

  expect(await codex.answered(1)).toMatchObject({ result: {} });
  expect(settingsUpdated(codex)).toEqual([{ collaborationMode: { mode: 'plan', settings: {} } }]);
});

const turnSaid = (method: string, threadId: string, status: string) => ({ jsonrpc: '2.0', method, params: { threadId, turn: { id: `turn of ${threadId}`, items: [], status } } });
const helperStarted = (threadId: string, agentThreadId: string) => ({
  jsonrpc: '2.0',
  method: 'item/started',
  params: { threadId, item: { type: 'subAgentActivity', id: `call of ${agentThreadId}`, kind: 'started', agentThreadId, agentPath: '/root/helper' } },
});

async function turnsHeard(messages: object[], access: Record<string, unknown> = FULL_ACCESS, policed = false): Promise<{ adapter: unknown[]; kit: unknown[] }> {
  const codex = await wrapped(false, policed);
  codex.send({ id: 2, method: 'turn/start', params: { threadId: 'chat', input: [], ...access } });
  await codex.answered(2);
  codex.send({ id: 1, method: 'emit', params: { messages } });
  await codex.answered(1);
  const turns = (heard: Record<string, any>[]) => heard.flatMap(({ method, params }) => (method === 'turn/completed' ? [[params.threadId, params.turn.id, params.turn.status]] : []));
  await until(() => codex.told().some(({ id }) => id === 1));
  return { adapter: turns(codex.heard()), kit: turns(codex.told()) };
}

it('ends for the adapter, once the answer of the chat has ended, each sub-agent that still works, and tells the Kit what Codex itself said', async () => {
  const root = turnSaid('turn/completed', 'chat', 'completed');
  const later = turnSaid('turn/completed', 'helper', 'failed');
  const { adapter, kit } = await turnsHeard([
    turnSaid('turn/started', 'chat', 'inProgress'),
    helperStarted('chat', 'done'),
    turnSaid('turn/started', 'done', 'inProgress'),
    helperStarted('chat', 'helper'),
    turnSaid('turn/started', 'helper', 'inProgress'),
    helperStarted('helper', 'nested'),
    turnSaid('turn/started', 'nested', 'inProgress'),
    turnSaid('turn/started', 'title', 'inProgress'),
    turnSaid('turn/completed', 'done', 'completed'),
    root,
    later,
  ]);

  expect(adapter).toEqual([
    ['done', 'turn of done', 'completed'],
    ['chat', 'turn of chat', 'completed'],
    ['helper', 'turn of helper', 'completed'],
    ['nested', 'turn of nested', 'completed'],
    ['helper', 'turn of helper', 'failed'],
  ]);
  expect(kit).toEqual([['done', 'turn of done', 'completed'], ['chat', 'turn of chat', 'completed'], ['helper', 'turn of helper', 'failed']]);
});

it.each([
  ['a sub-agent', 'helper', 'completed'],
  ['a thread of its own', 'title', 'completed'],
  ['an interrupted answer', 'chat', 'interrupted'],
])('ends no sub-agent at the end of %s', async (_case, threadId, status) => {
  const { adapter } = await turnsHeard([
    turnSaid('turn/started', 'chat', 'inProgress'),
    helperStarted('chat', 'helper'),
    turnSaid('turn/started', 'helper', 'inProgress'),
    helperStarted('helper', 'nested'),
    turnSaid('turn/started', 'nested', 'inProgress'),
    turnSaid('turn/completed', threadId, status),
  ]);

  expect(adapter).toEqual([[threadId, `turn of ${threadId}`, status]]);
});

it.each([
  ['its chat asks for leave', { ...FULL_ACCESS, approvalPolicy: 'on-request' }, false],
  ['a company policy has Codex ask for leave', FULL_ACCESS, true],
])('ends no sub-agent for the adapter where %s, since the adapter would refuse what that sub-agent asks', async (_case, access, policed) => {
  const { adapter } = await turnsHeard([
    helperStarted('chat', 'helper'),
    turnSaid('turn/started', 'helper', 'inProgress'),
    turnSaid('turn/completed', 'chat', 'completed'),
  ], access, policed);

  expect(adapter).toEqual([['chat', 'turn of chat', 'completed']]);
});
