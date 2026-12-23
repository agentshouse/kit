import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { brotliDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { HARNESSES, PLAIN_LAUNCH } from '../src/harnesses.ts';
import { until } from './double.ts';
import { stop, temporaryDirectory } from './kit.ts';
import { startProvider } from './provider.ts';

const PLATFORM = `linux-${process.arch}`;
const TRIPLE = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-musl`;
const RUNNING = 'tail -f /dev/null';

const PINNED = { 'claude-agent-acp': '0.100.0', 'codex-acp': '2.5.0', 'grok-build': null };
const MINIMUM = { 'claude-agent-acp': '2.1.316', 'codex-acp': '0.166.0', 'grok-build': '1.0.59' };
const KINDS = Object.keys(PINNED);

const KIT_PACKAGE = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { peerDependencies: Record<string, string> };

let installed: string;

async function install(folder: string, ...packages: string[]): Promise<void> {
  const quiet = ['--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error'];
  await promisify(execFile)('npm', ['install', '--prefix', join(installed, folder), '--no-save', '--omit=optional', ...quiet, ...packages]);
}

function harness(kind: string): string {
  const modules = join(installed, 'harnesses', 'node_modules');
  if (kind === 'claude-agent-acp') return join(modules, '@anthropic-ai', `claude-code-${PLATFORM}`, 'claude');
  if (kind === 'codex-acp') return join(modules, '@openai', 'codex', 'vendor', TRIPLE, 'bin', 'codex');
  return join(installed, 'grok');
}

beforeAll(async () => {
  installed = await mkdtemp(join(tmpdir(), 'kit-adapters-'));
  await Promise.all([
    ...KINDS.flatMap((kind) => {
      const { adapter } = HARNESSES[kind]!;
      return adapter === null ? [] : [install(kind, `${adapter.package}@${KIT_PACKAGE.peerDependencies[adapter.package]}`)];
    }),
    install(
      'harnesses',
      `@anthropic-ai/claude-code-${PLATFORM}@${HARNESSES['claude-agent-acp']!.minimum}`,
      `@openai/codex@${HARNESSES['codex-acp']!.minimum}-${PLATFORM}`,
      `@xai-official/grok-${PLATFORM}@${HARNESSES['grok-build']!.minimum}`,
    ),
  ]);
  const packed = await readFile(join(installed, 'harnesses', 'node_modules', '@xai-official', `grok-${PLATFORM}`, 'bin', 'grok.br'));
  await writeFile(harness('grok-build'), brotliDecompressSync(packed), { mode: 0o755 });
// Ten minutes cover installing both adapters and three AIs, some three hundred megabytes, from npm on a cold cache.
}, 600_000);

afterAll(() => rm(installed, { recursive: true, force: true }));

interface Process {
  parent: number;
  command: string;
}

async function processes(): Promise<Map<number, Process>> {
  const found = new Map<number, Process>();
  for (const pid of (await readdir('/proc')).filter((entry) => /^\d+$/.test(entry))) {
    const [stat, command] = await Promise.all(['stat', 'cmdline'].map((name) => readFile(`/proc/${pid}/${name}`, 'utf8').catch(() => '')));
    const [state, parent] = stat!.slice(stat!.lastIndexOf(')') + 2).split(' ');
    if (stat !== '' && state !== 'Z') found.set(Number(pid), { parent: Number(parent), command: command!.replaceAll('\0', ' ').trim() });
  }
  return found;
}

async function under(root: number): Promise<Map<number, string>> {
  const all = await processes();
  const tree = new Map<number, string>();
  const pending = [root];
  for (const pid of pending) {
    const running = all.get(pid);
    if (running === undefined) continue;
    tree.set(pid, running.command);
    pending.push(...[...all].filter(([, { parent }]) => parent === pid).map(([child]) => child));
  }
  return tree;
}

async function home(origin: string): Promise<string> {
  const folder = await temporaryDirectory();
  await Promise.all(['.codex', '.grok', 'work'].map((name) => mkdir(join(folder, name))));
  await writeFile(
    join(folder, '.codex', 'config.toml'),
    `model = "gpt-5.3-codex"\nmodel_provider = "double"\n[model_providers.double]\nname = "double"\nbase_url = "${origin}/v1"\nwire_api = "responses"\nexperimental_bearer_token = "key"\n[features]\nplugins = false\n`,
  );
  await writeFile(join(folder, '.grok', 'config.toml'), `[model.double]\nmodel = "double"\nbase_url = "${origin}/v1"\napi_key = "key"\n[models]\ndefault = "double"\n`);
  return folder;
}

async function started(kind: string, command: string | null) {
  const origin = await startProvider(command);
  const folder = await home(origin);
  const { adapter, args, sessionMeta, fullAccess } = HARNESSES[kind]!;
  const child = spawn(adapter === null ? harness(kind) : join(installed, kind, 'node_modules', '.bin', adapter.bin), args(true), {
    cwd: join(folder, 'work'),
    env: {
      PATH: process.env.PATH,
      HOME: folder,
      SHELL: '/bin/bash',
      ANTHROPIC_BASE_URL: origin,
      ANTHROPIC_API_KEY: 'key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...(adapter === null ? {} : { ...adapter.env(PLAIN_LAUNCH), [adapter.executable]: harness(kind) }),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const connection = client({ name: 'kit-test' })
    .onNotification('session/update', () => undefined)
    .connect(ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  const { agent } = connection;
  await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'kit-test', version: '1' } });
  const { sessionId } = await agent.request('session/new', { cwd: join(folder, 'work'), mcpServers: [], _meta: sessionMeta('', null, null, PLAIN_LAUNCH) });
  if (fullAccess !== null) await agent.request('session/set_mode', { sessionId, modeId: fullAccess });
  const prompt = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Run it.' }] });
  prompt.catch(() => undefined);
  return { child, exited, prompt };
}

it('runs the adapters and the oldest AIs whose closed stdin these cases measure', () => {
  for (const kind of KINDS as (keyof typeof PINNED)[]) {
    const { adapter, minimum } = HARNESSES[kind]!;
    expect([kind, adapter === null ? null : KIT_PACKAGE.peerDependencies[adapter.package], minimum]).toEqual([kind, PINNED[kind], MINIMUM[kind]]);
  }
});

it.each(KINDS.flatMap((kind) => [[kind, 'in a running turn', RUNNING] as const, [kind, 'while idle', null] as const]))(
  '%s exits with success, and every process under it ends, when its stdin closes %s',
  async (kind, _when, command) => {
    const { child, exited, prompt } = await started(kind, command);
    if (command === null) await prompt;
    else await until(async () => [...(await under(child.pid!)).values()].includes(command));
    const tree = await under(child.pid!);
    onTestFinished(() => [...tree.keys()].forEach(stop));

    child.stdin.end();

    expect(await exited).toBe(0);
    await until(async () => {
      const left = await processes();
      return [...tree].every(([pid, running]) => left.get(pid)?.command !== running);
    });
  },
);
