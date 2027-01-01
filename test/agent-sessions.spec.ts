import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { DesiredAgentRoute, KitCall } from '@agentshouse/kit-wire';
import { isState, isTurn, withSubagents, type Operation, type Part, type SessionState, type Turn, type TurnBackground } from '@agentshouse/session-content';
import { agentInstructions } from '@agentshouse/skills';
import { expect, it, onTestFinished, vi } from 'vitest';
import { socketDirectory } from '../src/home.ts';
import { ATTACHMENTS, asked, link } from './attachments.ts';
import { idOf, settle, until, without, type Answer, type Received } from './double.ts';
import { answersEnds, askedAgain, emit, ENGINE, headOf, hostKit, installHeld, lastCall, lastMessage, outcome, releasePrefix, shelled, steers, textPart, UNSTORED, userBin, type Hosted } from './environment.ts';
import { accountOf, alive, placeHostKey, runKit } from './kit.ts';

const FAST_REPORTS = fileURLToPath(new URL('./fast-reports.ts', import.meta.url));
const UNASKED_FAILURES = fileURLToPath(new URL('./unasked-failures.ts', import.meta.url));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it("opens a Session's harness session in its own folder with the route settings and full access, and reports its id", async () => {
  const hosted = await hostKit([{ model: 'gpt-route', effort: 'high' }]);

  hosted.call({ kind: 'open' });

  const result = (await hosted.result(lastCall())) as { harness_session_id: string };
  const log = await hosted.adapterLog();
  const opened = log.find((entry) => entry.method === 'session/new')!;
  expect(result).toEqual({ harness_session_id: opened.sessionId });
  expect(opened.params).toMatchObject({ cwd: hosted.workingDirectory });
  expect(log.filter((entry) => entry.method === 'session/set_config_option').map((entry) => entry.params)).toEqual([
    { sessionId: opened.sessionId, configId: 'mode', value: 'agent-full-access' },
    { sessionId: opened.sessionId, configId: 'model', value: 'gpt-route' },
    { sessionId: opened.sessionId, configId: 'reasoning_effort', value: 'high' },
  ]);
  expect(new Set(log.map((entry) => entry.pid)).size).toBe(1);
  expect(hosted.connection.oneWayCalls).toContainEqual({ type: 'process', session_id: 'agent-session-1', running: true });
});

it("starts Codex so that it runs the installed `house` and each other one on the Session's PATH outside its sandbox whenever its shell starts it, and none of a release's own folder", async () => {
  const hosted = await hostKit([{}], {
    prepare: async (home) => {
      const released = join(releasePrefix(home), 'releases', '0.2.1', 'bin');
      await mkdir(released, { recursive: true });
      await writeFile(join(released, 'house'), '#!/bin/sh\n', { mode: 0o755 });
      await mkdir(join(accountOf(home), '.codex', 'rules'), { recursive: true });
      await writeFile(join(accountOf(home), '.codex', 'rules', 'house.rules'), `prefix_rule(pattern = ["house"], decision = "allow")\nhost_executable(name = "house", paths = ["${join(released, 'house')}"])\n`);
      await writeFile(join(userBin(home), 'house'), '#!/bin/sh\n', { mode: 0o755 });
      await writeFile(join(accountOf(home), '.profile'), `PATH="${released}:${userBin(home)}:/usr/bin:/bin"\n`);
    },
  });

  hosted.call({ kind: 'open' });

  await hosted.result(lastCall());
  const log = await hosted.adapterLog();
  expect(log.filter((entry) => entry.method === 'session/set_config_option').map((entry) => entry.params)).toEqual([
    expect.objectContaining({ configId: 'mode', value: 'agent-full-access' }),
    expect.objectContaining({ configId: 'model', value: 'session-model' }),
    expect.objectContaining({ configId: 'reasoning_effort', value: 'session-effort' }),
  ]);
  expect(log.find((entry) => entry.method === 'initialize')!.env).toMatchObject({
    CODEX_CONFIG: '{"features":{"shell_zsh_fork":true}}',
  });
  expect(await readFile(join(accountOf(hosted.home), '.codex', 'rules', 'house.rules'), 'utf8')).toBe(
    `prefix_rule(pattern = ["house"], decision = "allow")\nhost_executable(name = "house", paths = ["${join(hosted.home, 'bin', 'house')}","${join(userBin(hosted.home), 'house')}"])\n`,
  );
});

async function launchedModes(kind: string): Promise<string[]> {
  const hosted = await hostKit([{ harness: kind }]);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  return (await hosted.adapterLog())
    .filter((entry) => entry.method === 'session/set_config_option')
    .map((entry) => entry.params as { configId: string; value: string })
    .filter((params) => params.configId === 'mode')
    .map((params) => params.value);
}

it.each([
  ['codex-acp', ['agent-full-access']],
  ['claude-agent-acp', ['bypassPermissions']],
  ['grok-build', []],
])("opens a %s session in its harness's full access", async (kind, full) => {
  expect(await launchedModes(kind)).toEqual(full);
});

it('resumes a session in full access, as it opens one', async () => {
  const hosted = await hostKit();

  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: 'hello', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  const log = await until(async () => {
    const entries = await hosted.adapterLog();
    return entries.some((entry) => entry.method === 'session/prompt') ? entries : undefined;
  });
  expect(log.some((entry) => entry.method === 'session/resume')).toBe(true);
  expect(
    log
      .filter((entry) => entry.method === 'session/set_config_option')
      .map((entry) => entry.params)
      .find((params) => (params as { configId: string }).configId === 'mode'),
  ).toMatchObject({ sessionId: 'session-stored', value: 'agent-full-access' });
});

it("opens a Claude Code session in bypass permissions with `house` allowed in every mode and its sandbox open to unix sockets", async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp', model: 'default', effort: 'high' }]);

  hosted.call({ kind: 'open' });

  await hosted.result(lastCall());
  const log = await hosted.adapterLog();
  expect(log.find((entry) => entry.method === 'initialize')!.env).toMatchObject({ IS_SANDBOX: '1' });
  expect(log.find((entry) => entry.method === 'session/new')!.params).toMatchObject({
    _meta: {
      claudeCode: {
        options: {
          allowedTools: ['Bash(house:*)'],
          perTaskStopAffordance: true,
          settings: { sandbox: { network: { allowAllUnixSockets: true } } },
        },
      },
    },
  });
  expect(log.filter((entry) => entry.method === 'session/set_config_option').map((entry) => entry.params)).toEqual([
    expect.objectContaining({ configId: 'mode', value: 'bypassPermissions' }),
    expect.objectContaining({ configId: 'model', value: 'default' }),
    expect.objectContaining({ configId: 'effort', value: 'high' }),
  ]);
});

it.each([
  ['codex-acp', ['asyncTasks', 'nativeSubagentSessions', 'sessionFailure']],
  ['claude-agent-acp', ['asyncTasks', 'backgroundSubagents', 'sessionFailure']],
  ['grok-build', ['asyncTasks']],
])('starts %s as a JetBrains AIR client that runs none of its commands and asks for no terminal output', async (kind, air) => {
  const hosted = await hostKit([{ harness: kind }]);

  hosted.call({ kind: 'open' });

  await hosted.result(lastCall());
  const { clientCapabilities } = (await hosted.adapterLog()).find((entry) => entry.method === 'initialize')!.params as { clientCapabilities: Record<string, unknown> };
  expect(clientCapabilities).toMatchObject({
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
    session: { compaction: {}, notices: {} },
  });
  expect(clientCapabilities._meta).toEqual({ jetbrains: { air: { version: 1, capabilities: air } } });
});

it('starts Grok approving every tool, since it offers no mode', async () => {
  const hosted = await hostKit([{ harness: 'grok-build', model: 'grok-4.6', effort: 'high' }]);

  hosted.call({ kind: 'open' });

  await hosted.result(lastCall());
  const log = await hosted.adapterLog();
  const { pid } = log.find((entry) => entry.method === 'session/new')!;
  const { argv } = log.find((entry) => entry.method === 'initialize' && entry.pid === pid)! as { argv: string[] };
  expect(argv.slice(2)).toEqual(['--sandbox', 'off', 'agent', '--always-approve', '--no-leader', 'stdio']);
  expect(log.filter((entry) => entry.method === 'session/set_config_option').map((entry) => entry.params)).toEqual([
    expect.objectContaining({ configId: 'model', value: 'grok-4.6' }),
    expect.objectContaining({ configId: 'reasoning_effort', value: 'high' }),
  ]);
});

it('opens a Session of an Agent House added after the Kit read its Agents', async () => {
  const hosted = await hostKit();
  await until(() => hosted.house.requests.find((request) => request.path === '/kit/agents/report'));
  const added: DesiredAgentRoute = { agent_id: 'agent-2' };
  hosted.house.route('POST', '/kit/agents/desired/list', () => ({ body: { agents: ['codex-acp'], routes: [added] } }));

  hosted.call({ kind: 'open', agent_id: 'agent-2' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
});

it('opens a Session of an Agent whose harness House added once the Kit has installed that harness', async () => {
  const hosted = await hostKit();
  const hold = await installHeld(hosted);

  hosted.call({ kind: 'open', agent_id: 'agent-2' });
  const open = lastCall();
  // Half a second lets the open reach the held install before the spec releases it.
  await new Promise((resolve) => setTimeout(resolve, 500));
  await rm(hold);

  expect(await hosted.result(open)).toEqual({ harness_session_id: expect.any(String) });
  expect((await hosted.adapterLog()).find((entry) => entry.method === 'session/new')).toBeDefined();
});

function autoCompactOf(log: Record<string, unknown>[]): unknown {
  const { CODEX_CONFIG } = log.find((entry) => entry.method === 'initialize')!.env as { CODEX_CONFIG: string };
  return (JSON.parse(CODEX_CONFIG) as { model_auto_compact_token_limit?: number }).model_auto_compact_token_limit;
}

it('opens a Session with the launch settings House changed while the Kit was still reading them', async () => {
  const hosted = await hostKit();
  await until(() => hosted.house.requests.find((request) => request.path === '/kit/agents/report'));
  const changed: DesiredAgentRoute = { agent_id: 'agent-1', auto_compact: 90_000 };
  hosted.house.route('POST', '/kit/agents/desired/list', async () => {
    // House answers the read half a second late, so the open arrives while the Kit is still reading.
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { body: { agents: ['codex-acp'], routes: [changed] } };
  });

  hosted.connection.send({ type: 'work_available', subject: 'agents' });
  hosted.call({ kind: 'open' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(autoCompactOf(await hosted.adapterLog())).toBe(90_000);
});

async function reportHeld(hosted: Hosted): Promise<void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(release);
  let reporting = false;
  hosted.house.route('POST', '/kit/agents/report', async () => {
    reporting = true;
    await held;
    return { body: {} };
  });
  await placeHostKey(hosted.home);
  hosted.connection.send({ type: 'work_available', subject: 'agents' });
  await until(() => reporting);
}

it('writes a message to a running process while the Kit is still reporting its harnesses', async () => {
  const hosted = await hostKit();
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  await reportHeld(hosted);

  hosted.call({ kind: 'message', text: '@say reached', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  const sent = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/prompt'));
  expect(sent.text).toBe('@say reached');
});

async function promptOf(hosted: Hosted, message: Record<string, unknown>): Promise<unknown> {
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());

  hosted.call({ kind: 'message', first: false, ...message });

  expect(await hosted.result(lastCall())).toEqual({});
  const sent = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/prompt'));
  return (sent.params as { prompt: unknown }).prompt;
}

it.each([
  ['claude-agent-acp', '/compact Keep the open Runs', '/compact Keep the open Runs'],
  ['claude-agent-acp', '/compact', '/compact'],
  ['codex-acp', '/compact Keep the open Runs', '/compact'],
  ['grok-build', '/compact Keep the open Runs', '/compact'],
])("runs House's compact message on %s as the harness's own compact command, `%s` reaching it as `%s`", async (kind, text, reached) => {
  expect(await promptOf(await hostKit([{ harness: kind }]), { text, compact: true })).toEqual([{ type: 'text', text: reached }]);
});

it("sends a person's own compact command to a harness whose command takes no words as typed", async () => {
  expect(await promptOf(await hostKit([{ harness: 'codex-acp' }]), { text: '/compact Keep the open Runs' })).toEqual([{ type: 'text', text: '/compact Keep the open Runs' }]);
});

it("asks House for no transcript of a link in House's compaction words that a harness's compact command does not take", async () => {
  const hosted = await hostKit([{ harness: 'codex-acp' }]);
  const voice = link(`${ATTACHMENTS}/voice.ogg?key=k_1`);

  expect(await promptOf(hosted, { text: `/compact Keep what ${voice} says`, compact: true })).toEqual([{ type: 'text', text: '/compact' }]);
  expect(hosted.transcripts).toEqual([]);
});

it('opens a Session with the launch settings House changed while the Kit was still reporting its harnesses', async () => {
  const hosted = await hostKit();
  await reportHeld(hosted);
  const changed: DesiredAgentRoute = { agent_id: 'agent-1', auto_compact: 90_000 };
  hosted.house.route('POST', '/kit/agents/desired/list', () => ({ body: { agents: ['codex-acp'], routes: [changed] } }));

  hosted.connection.send({ type: 'work_available', subject: 'agents' });
  hosted.call({ kind: 'open' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(autoCompactOf(await hosted.adapterLog())).toBe(90_000);
});

it("starts a Session with no Room in sessions/<its name> of the workspace, which it makes holding the generated instruction file alone, House's lines alone where the Environment does not reach the Private Room, makes nothing in agents, and resumes it there after a restart", async () => {
  const hosted = await hostKit([{}, { agent_id: 'agent-2' }], {
    tools: { shell: (args) => (args.command === 'cat rooms/private/my-instructions-for-every-room.md' ? shelled('Answer briefly.') : shelled('', 1, ['cat: path_not_found'])) },
  });
  const folder = join(hosted.workspace, 'sessions', 'scout-1');
  const agents = await readdir(join(hosted.workspace, 'agents'));

  hosted.call({ kind: 'open', agent_id: 'agent-2', session_id: 'agent-session-2', name: 'scout-1' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect((await hosted.adapterLog()).find((entry) => entry.method === 'session/new')!.params).toMatchObject({ cwd: folder });
  expect((await readdir(folder)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  expect(await readFile(join(folder, 'AGENTS.md'), 'utf8')).toBe(`${agentInstructions().join('\n')}\n`);
  expect(await readFile(join(folder, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
  expect(await readdir(join(hosted.workspace, 'agents'))).toEqual(agents);
  expect(hosted.reports.every((report) => !Object.hasOwn(report, 'agent_base'))).toBe(true);

  await hosted.restart();
  hosted.call({ kind: 'message', agent_id: 'agent-2', session_id: 'agent-session-2', harness_session_id: 'session-stored', text: 'again', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  const resumed = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/resume'));
  expect(resumed.params).toMatchObject({ sessionId: 'session-stored', cwd: folder });
});

it("writes its owner's instructions for every Room into a Session's own folder where the Environment reaches the Private Room, each link made relative to that folder, and keeps them current at a notice naming the Private Room", async () => {
  let everyRoom = 'Answer briefly. See [the plan](house/plan.md) and [the club](rooms/garden-club/notes.md).';
  const hosted = await hostKit([{}], {
    tools: {
      shell: (args) =>
        args.command === 'cat rooms/private/my-instructions-for-every-room.md'
          ? shelled(everyRoom)
          : shelled('', 1, [`cat: path_not_found ${String(args.command).replace(/^cat /u, '')}`]),
    },
  });
  hosted.house.route('POST', '/kit/local-copies/selection/read', () => ({
    body: { local_copy: { rooms: [{ room_ref: 'private-room', room_handle: 'private', level: 'open' }] } },
  }));
  const selections = () => hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
  const read = selections();
  hosted.connection.send({ type: 'work_available', subject: 'rooms', room_ref: 'private-room' });
  await until(() => selections() > read || undefined);
  await settle();
  const agents = join(hosted.workingDirectory, 'AGENTS.md');
  const written = (text: string) =>
    `${agentInstructions().join('\n')}\n\nThese instructions come after House’s; where two disagree, the later holds.\n\n# Your instructions for every Room\n\n${text}\n`;

  hosted.call({ kind: 'open' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(await readFile(agents, 'utf8')).toBe(written('Answer briefly. See [the plan](../../rooms/private/house/plan.md) and [the club](../../rooms/garden-club/notes.md).'));
  everyRoom = 'Answer at length.';
  hosted.connection.send({ type: 'work_available', subject: 'rooms', room_ref: 'private-room' });
  await until(async () => (await readFile(agents, 'utf8')) === written('Answer at length.'));
});

it('resumes a Session in the folder its record names, a launch directory an earlier Kit opened it in included', async () => {
  const hosted = await hostKit([{}], {
    prepare: async (home) => {
      const chosen = join(accountOf(home), 'shop');
      await mkdir(chosen, { recursive: true });
      await mkdir(join(home, 'local-copies', 'places'), { recursive: true });
      await writeFile(join(home, 'local-copies', 'places', 'agent-session-1.json'), JSON.stringify({ session: chosen }));
    },
  });

  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: 'hello', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  const resumed = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/resume'));
  expect(resumed.params).toMatchObject({ sessionId: 'session-stored', cwd: join(accountOf(hosted.home), 'shop') });
});

it('resumes the stored harness session for a message with no process and prompts it, in agents/<agent id> where no record names its folder', async () => {
  const hosted = await hostKit();

  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: 'hello', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  const log = await until(async () => {
    const entries = await hosted.adapterLog();
    return entries.some((entry) => entry.method === 'session/prompt') ? entries : undefined;
  });
  expect(log.find((entry) => entry.method === 'session/resume')!.params).toMatchObject({
    sessionId: 'session-stored',
    cwd: hosted.agentFolder,
  });
  expect(log.find((entry) => entry.method === 'session/prompt')).toMatchObject({
    text: 'hello',
    params: { sessionId: 'session-stored' },
  });
});

it("reports a refused resume in the Kit's words, never the harness's, marked as a refused resume, and logs the harness's cause", async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'refuse-resume'), '');

  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: 'hello', first: false });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI could not continue this chat', resume_refused: true });
  expect(hosted.kit.stderr()).toMatch(/^kit: Session .+ did not start: the Agent’s AI could not continue this chat: .*the session cannot be resumed/m);
});

it('refuses a message whose harness does not start before resuming its session with that reason and no mark of a refused resume', async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'refuse-initialize'), '');

  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: 'hello', first: false });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI did not start' });
  expect((await hosted.adapterLog()).some((entry) => entry.method === 'session/resume')).toBe(false);
});

it.each([
  ['opening', null],
  ['resuming', 'session-stored'],
])("refuses a message whose harness is not signed in when %s its session, saying so in the Kit's words", async (_step, stored) => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'signed-out'), '');

  hosted.call({ kind: 'message', harness_session_id: stored, text: 'hello', first: stored === null });

  expect(await hosted.result(lastCall())).toEqual({
    refused: 'the Agent’s AI is signed out; sign it in on its server',
  });
});

interface Launched {
  harness: unknown;
  opened: unknown;
  settings: unknown[];
}

async function launches(hosted: Hosted): Promise<Launched[]> {
  const log = await hosted.adapterLog();
  return log
    .filter((entry) => ['session/new', 'session/resume'].includes(entry.method as string))
    .filter((entry) => {
      const { cwd } = entry.params as { cwd: string };
      return cwd === hosted.agentFolder || dirname(cwd) === join(hosted.workspace, 'sessions');
    })
    .map((opened) => ({
      harness: opened.kind,
      opened: opened.method,
      settings: log
        .filter((entry) => entry.method === 'session/set_config_option' && entry.pid === opened.pid)
        .map((entry) => entry.params as { configId: string; value: string })
        .map((params) => [params.configId, params.value]),
    }));
}

it("starts each Session's process on the harness, the model and the effort its open names, so two Sessions of one Agent run two harnesses", async () => {
  const hosted = await hostKit();

  hosted.call({ kind: 'open', harness: 'claude-agent-acp', model: 'opus-named', effort: 'max' });
  await hosted.result(lastCall());
  hosted.call({ kind: 'open', session_id: 'agent-session-2', harness: 'grok-build', model: 'grok-named', effort: undefined });
  await hosted.result(lastCall());

  expect(await launches(hosted)).toEqual([
    { harness: 'claude-agent-acp', opened: 'session/new', settings: [['mode', 'bypassPermissions'], ['model', 'opus-named'], ['effort', 'max']] },
    { harness: 'grok-build', opened: 'session/new', settings: [['model', 'grok-named']] },
  ]);
});

it('resumes a harness session in a process of the harness its message names, with that message’s model and effort', async () => {
  const hosted = await hostKit();

  hosted.call({ kind: 'message', harness_session_id: 'session-stored', text: '@say back', first: false, harness: 'claude-agent-acp', model: 'opus-named', effort: 'low' });

  expect(await hosted.result(lastCall())).toEqual({});
  expect(await launches(hosted)).toEqual([
    { harness: 'claude-agent-acp', opened: 'session/resume', settings: [['mode', 'bypassPermissions'], ['model', 'opus-named'], ['effort', 'low']] },
  ]);
});

const ENDPOINT = 'https://openrouter.ai/api';

async function claudeKeyed(hosted: Hosted, env: Record<string, string>): Promise<void> {
  await mkdir(join(accountOf(hosted.home), '.claude'), { recursive: true });
  await writeFile(join(accountOf(hosted.home), '.claude', 'settings.json'), JSON.stringify({ env }));
}

async function codexKeyed(hosted: Hosted): Promise<void> {
  await mkdir(join(accountOf(hosted.home), '.codex'), { recursive: true });
  await writeFile(join(accountOf(hosted.home), '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'stand-in-api-key' }));
}

const SIGNED_IN_ANOTHER_WAY: [string, Record<string, unknown>, (hosted: Hosted) => Promise<void>, string][] = [
  ['its subscription, on a Codex that holds a key', { harness: 'codex-acp' }, codexKeyed, 'its subscription'],
  ['a key, on a Codex signed in by its own login', { harness: 'codex-acp', api_key: true }, async () => undefined, 'an API key'],
  [
    "a key for another endpoint's host, on a Claude Code that holds a key for OpenRouter",
    { harness: 'claude-agent-acp', api_key: true, provider: 'api.example.com' },
    (hosted) => claudeKeyed(hosted, { ANTHROPIC_AUTH_TOKEN: 'stand-in-api-key', ANTHROPIC_BASE_URL: ENDPOINT }),
    'an API key for api.example.com',
  ],
  [
    "its subscription, on a Grok Build that runs on the Kit's own key",
    { harness: 'grok-build' },
    (hosted) => writeFile(join(hosted.home, 'grok-key.json'), JSON.stringify({ key: 'stand-in-api-key' })),
    'its subscription',
  ],
];

it.each(SIGNED_IN_ANOTHER_WAY)(
  "refuses, as it refuses a harness signed out, a message that names %s, naming the sign-in its Session needs and opening no harness session",
  async (_case, engine, signed, needed) => {
    const hosted = await hostKit();
    await signed(hosted);

    hosted.call({ kind: 'message', text: 'hello', first: true, ...engine });

    expect(await hosted.result(lastCall())).toEqual({
      refused: `the Agent’s AI is not signed in with ${needed}; sign it in that way on its server`,
    });
    expect(await launches(hosted)).toEqual([]);
  },
);

it('refuses a message to a harness that is signed out before it starts that harness', async () => {
  const hosted = await hostKit([{}], { signedIn: false });

  hosted.call({ kind: 'message', text: 'hello', first: true, api_key: true });

  expect(await hosted.result(lastCall())).toEqual({
    refused: 'the Agent’s AI is signed out; sign it in on its server',
  });
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'initialize')).toEqual([]);
});

it.each([
  [
    "a key for OpenRouter, on a Claude Code that holds one",
    { harness: 'claude-agent-acp', api_key: true, provider: 'openrouter.ai' },
    (hosted: Hosted) => claudeKeyed(hosted, { ANTHROPIC_AUTH_TOKEN: 'stand-in-api-key', ANTHROPIC_BASE_URL: ENDPOINT }),
  ],
  ['a key, on a Codex that holds one', { harness: 'codex-acp', api_key: true }, codexKeyed],
  [
    "a key, on a Grok Build that runs on the Kit's own key",
    { harness: 'grok-build', api_key: true },
    (hosted: Hosted) => writeFile(join(hosted.home, 'grok-key.json'), JSON.stringify({ key: 'stand-in-api-key' })),
  ],
])('starts a message that names %s', async (_case, engine, signed) => {
  const hosted = await hostKit();
  await signed(hosted);

  hosted.call({ kind: 'message', text: '@say signed in', first: true, ...engine });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect((await launches(hosted)).map((launched) => launched.harness)).toEqual([engine.harness]);
});

it('reports the start-up step of a message whose session takes over a second to open, and its end before the turn starts', async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'hold-new'), '');
  const starting = () => hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'starting');

  hosted.call({ kind: 'message', text: '@say Hello', first: true });

  await until(() => starting().length > 0);
  expect(starting()).toEqual([{ type: 'starting', session_id: 'agent-session-1', step: 'harness_session' }]);
  await rm(join(hosted.home, 'hold-new'));
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(starting()).toEqual([
    { type: 'starting', session_id: 'agent-session-1', step: 'harness_session' },
    { type: 'starting', session_id: 'agent-session-1', step: null },
  ]);
});

it('writes a start-up step that changed while its Kit connection was closed once the connection reopens', async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'hold-new'), '');
  const starting = (connection = hosted.house.connections.at(-1)!) =>
    connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'starting').map((oneWayCall) => oneWayCall.step);
  hosted.call({ kind: 'open' });
  await until(() => starting().length > 0);

  hosted.house.connections.at(-1)!.close(1001, 'shutting_down');
  await settle();
  await rm(join(hosted.home, 'hold-new'));
  await hosted.result(lastCall());
  const reopened = await until(() => hosted.house.connections[1]);

  await until(() => starting(reopened).length > 0);
  expect(starting(hosted.house.connections[0])).toEqual(['harness_session']);
  expect(starting(reopened)).toEqual([null]);
});

it('writes the start-up step it is still in on a Kit connection that reopens', async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'hold-new'), '');
  const starting = (connection = hosted.house.connections.at(-1)!) =>
    connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'starting').map((oneWayCall) => oneWayCall.step);
  hosted.call({ kind: 'open' });
  await until(() => starting().length > 0);

  hosted.house.connections.at(-1)!.close(1001, 'shutting_down');
  const reopened = await until(() => hosted.house.connections[1]);

  await until(() => starting(reopened).length > 0);
  expect(starting(hosted.house.connections[0])).toEqual(['harness_session']);
  expect(starting(reopened)).toEqual(['harness_session']);
  await rm(join(hosted.home, 'hold-new'));
  await hosted.result(lastCall());
  await until(() => starting(reopened).length > 1);
  expect(starting(reopened)).toEqual(['harness_session', null]);
});

it("prepares a new Session's first message, asking House for the transcript of what it links while its harness opens the session", async () => {
  const hosted = await hostKit();
  const photo = `${ATTACHMENTS}/photo.jpg?key=k_1`;
  await writeFile(join(hosted.home, 'hold-new'), '');
  const text = `@say hello ${link(photo)}`;

  hosted.call({ kind: 'open' });
  hosted.call({ kind: 'message', text, first: true, head: headOf('Writer') });

  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/new'));
  await until(() => hosted.transcripts[0]);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt')).toEqual([]);
  await rm(join(hosted.home, 'hold-new'));
  const prompted = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/prompt'));
  expect((prompted.params as { prompt: { text: string }[] }).prompt.map((block) => block.text)).toEqual([
    headOf('Writer'),
    text,
  ]);
  expect(asked(hosted)).toEqual([['agent-session-1', lastMessage(), photo]]);
});

it("prompts a first message with what House sent for it through the harness it starts itself when its open's start failed", async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'refuse-new'), '');

  hosted.call({ kind: 'open' });
  const open = lastCall();

  expect(await hosted.result(open)).toEqual({ refused: 'the Agent’s AI did not start' });
  await rm(join(hosted.home, 'refuse-new'));
  hosted.call({ kind: 'message', text: '@say hello', first: true, head: headOf('Writer') });
  const message = lastCall();
  expect(await hosted.result(message)).toHaveProperty('harness_session_id');
  const prompted = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/prompt'));
  expect((prompted.params as { prompt: { text: string }[] }).prompt.map((block) => block.text)).toEqual([
    headOf('Writer'),
    '@say hello',
  ]);
});

it("writes a running process's facts, its latest commands and options included, again on a Kit connection that reopens", async () => {
  const hosted = await hostKit();
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  hosted.call({ kind: 'message', text: '@commands\n@config', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  const facts = (connection: (typeof hosted.house.connections)[number]) =>
    connection.oneWayCalls.filter((oneWayCall) => ['process', 'commands', 'options'].includes(String(oneWayCall.type)));
  const before = facts(hosted.house.connections[0]!);

  hosted.house.connections.at(-1)!.close(1001, 'shutting_down');
  const reopened = await until(() => hosted.house.connections[1]);

  await until(() => facts(reopened).length === 3);
  expect(facts(reopened)).toEqual([
    { type: 'process', session_id: 'agent-session-1', running: true },
    before.findLast((oneWayCall) => oneWayCall.type === 'commands'),
    before.findLast((oneWayCall) => oneWayCall.type === 'options'),
  ]);
  expect(
    (facts(reopened)[2]!.options as { id: string; currentValue: string }[]).find((option) => option.id === 'reasoning_effort')!
      .currentValue,
  ).toBe('from-harness');
});

it('writes the exit of a process a closed Kit connection did not take once the connection reopens', async () => {
  const hosted = await hostKit();
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  hosted.call({ kind: 'message', text: '@gate exit-now\n@exit 1', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  const processes = (connection: (typeof hosted.house.connections)[number]) =>
    connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process');

  const reopen = hosted.house.holdConnections();
  hosted.house.connections.at(-1)!.close(1001, 'shutting_down');
  await settle();
  await writeFile(join(hosted.home, 'exit-now'), '');
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  reopen();
  const reopened = await until(() => hosted.house.connections[1]);

  await until(() => processes(reopened).length > 0);
  expect(processes(hosted.house.connections[0]!)).toEqual([{ type: 'process', session_id: 'agent-session-1', running: true }]);
  expect(processes(reopened)).toEqual([{ type: 'process', session_id: 'agent-session-1', running: false }]);
});

it('tells House that the process of each Session it runs is not running when house logout disconnects its computer, before it exits', async () => {
  const hosted = await hostKit();
  for (const session_id of ['agent-session-1', 'agent-session-2']) {
    hosted.call({ kind: 'open', session_id });
    await hosted.result(lastCall());
  }

  hosted.house.route('POST', '/kit/kits/log-out', () => ({ body: {} }));
  await runKit(['logout'], { HOME: accountOf(hosted.home) }).exited;

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.kit.stderr()).not.toContain('Error');
  expect(hosted.house.connections).toHaveLength(1);
  expect(hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process')).toEqual([
    { type: 'process', session_id: 'agent-session-1', running: true },
    { type: 'process', session_id: 'agent-session-2', running: true },
    { type: 'process', session_id: 'agent-session-1', running: false },
    { type: 'process', session_id: 'agent-session-2', running: false },
  ]);
});

it.each(['SIGTERM', 'SIGINT'] as const)(
  'reports no end of a turn its own stop by %s ended while House has not answered its close, so House resumes that turn at the restart it records',
  async (signal) => {
    const hosted = await hostKit();
    hosted.call({ kind: 'message', text: '@wait', first: true });
    await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
    hosted.connection.transport.pause();

    process.kill(hosted.kit.pid, signal);

    expect(await hosted.kit.exited).toBe(null);
    expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toEqual([]);
    expect(hosted.kit.stderr()).not.toContain('failed: the harness exited');
  },
);

it('starts no harness once a Kit whose credential ended stops while House has not answered its close, neither for the message that waited behind the turn it killed, which stays with House for the next Kit process, nor for a Session whose start was under way', async () => {
  const hosted = await hostKit();
  hosted.call({ kind: 'message', text: '@wait', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '/review\n@say waited', first: false });
  const waiting = lastCall();
  const listing = () => hosted.house.requests.filter((request) => request.path === '/kit/agents/desired/list').length;
  const listed = listing();
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  hosted.house.route('POST', '/kit/agents/desired/list', async () => {
    await answered;
    return { body: { agents: ['codex-acp'], routes: [{ agent_id: 'agent-1' }, { agent_id: 'agent-2' }] } };
  });
  hosted.call({ kind: 'open', session_id: 'agent-session-2', agent_id: 'agent-2' });
  await until(() => listing() > listed);
  const [killed] = await hosted.adapterLog();
  hosted.connection.transport.pause();

  await rm(join(hosted.home, 'credential.json'));
  await until(() => !alive(killed!.pid as number));
  await settle();
  answer();

  expect(await hosted.kit.exited).toBe(1);
  expect(await prompts(hosted)).toHaveLength(1);
  expect(new Set((await hosted.adapterLog()).map((entry) => entry.pid)).size).toBe(1);
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(waiting);
});

it('keeps the start-up step of the message being started while a later one arrives, which goes into the turn it starts', async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.home, 'hold-new'), '');
  const release = gated(hosted, 'first');
  const starting = () => hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'starting').map((oneWayCall) => oneWayCall.step);
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: true });
  const first = lastCall();
  await until(() => starting().length > 0);

  hosted.call({ kind: 'message', text: '@say second', first: true });
  await settle();
  expect(starting()).toEqual(['harness_session']);

  await rm(join(hosted.home, 'hold-new'));
  expect(await hosted.result(lastCall())).toEqual(await hosted.result(first));
  await release();
  expect(await ends(hosted, 1)).toEqual([{ text: 'secondfirst' }]);
  expect(starting()).toEqual(['harness_session', null]);
});

it('returns the result of a message it prompted before a restart lost its result once House sends it again, and prompts it no second time', async () => {
  const hosted = await hostKit();
  hosted.house.route('POST', '/kit/kit-calls/results/return', () => ({ drop: true }));
  hosted.call({ kind: 'message', text: '@say once', first: true });
  const sent = lastCall();
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  await hosted.restart();
  hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
    hosted.results.push(request);
    return { body: {} };
  });

  hosted.call({ kind: 'message', input_id: sent, text: '@say once', first: true });

  expect(await hosted.result(sent)).toEqual({ harness_session_id: expect.any(String) });
  await settle();
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt')).toHaveLength(1);
});

it('prompts no second time a message whose harness asked a question about it before a restart lost its result', async () => {
  const hosted = await hostKit();
  hosted.house.route('POST', '/kit/kit-calls/results/return', () => ({ drop: true }));
  hosted.call({ kind: 'message', text: '@ask', first: true });
  const sent = lastCall();
  await until(() => hosted.interactions[0]);
  await hosted.restart();
  hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
    hosted.results.push(request);
    return { body: {} };
  });

  hosted.call({ kind: 'message', input_id: sent, text: '@ask', first: true });

  expect(await hosted.result(sent)).toEqual({ harness_session_id: expect.any(String) });
  await settle();
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt')).toHaveLength(1);
});

it('prompts again a message House sends again after a restart when its harness showed nothing of it before the restart', async () => {
  const hosted = await hostKit();
  hosted.house.route('POST', '/kit/kit-calls/results/return', () => ({ drop: true }));
  hosted.call({ kind: 'message', text: '@gate never-opened', first: true });
  const sent = lastCall();
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/prompt'));
  await hosted.restart();
  hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
    hosted.results.push(request);
    return { body: {} };
  });

  hosted.call({ kind: 'message', input_id: sent, text: '@say again', first: true });

  expect(await hosted.result(sent)).toEqual({ harness_session_id: expect.any(String) });
  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(outcome(ended.body)).toEqual({ text: 'again' });
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt')).toHaveLength(2);
});

it.each([
  ['claude-agent-acp', 'a Kit restart', 'Resource not found'],
  ['claude-agent-acp', 'a kill', 'Resource not found'],
  ['codex-acp', 'a Kit restart', 'Internal error'],
])(
  'starts the first message of a %s Session in a new session it names when the harness wrote nothing of the opened one before %s',
  async (kind, ending, refused) => {
    const hosted = await hostKit([{ harness: kind }]);
    hosted.call({ kind: 'open' });
    const { harness_session_id: stored } = (await hosted.result(lastCall())) as { harness_session_id: string };
    if (ending === 'a kill') {
      hosted.call({ kind: 'kill' });
      await hosted.result(lastCall());
    } else {
      await hosted.restart();
    }

    hosted.call({ kind: 'message', harness_session_id: stored, text: '@say started', first: true });

    const { harness_session_id: opened } = (await hosted.result(lastCall())) as { harness_session_id: string };
    expect(opened).not.toBe(stored);
    const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
    expect(outcome(ended.body)).toEqual({ text: 'started' });
    expect((await hosted.adapterLog()).find((entry) => entry.method === 'session/prompt')!.params).toMatchObject({ sessionId: opened });
    expect(hosted.kit.stderr()).toContain(`opens a new harness session: the Agent’s AI could not continue this chat: ${refused}`);
  },
);

it('resumes the session Grok Build wrote when the Session opened for its first message after a Kit restart', async () => {
  const hosted = await hostKit([{ harness: 'grok-build' }]);
  hosted.call({ kind: 'open' });
  const { harness_session_id: stored } = (await hosted.result(lastCall())) as { harness_session_id: string };
  await hosted.restart();

  hosted.call({ kind: 'message', harness_session_id: stored, text: '@say resumed', first: true });

  expect(await hosted.result(lastCall())).toEqual({});
  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(outcome(ended.body)).toEqual({ text: 'resumed' });
  expect(await sessionsOpened(hosted)).toHaveLength(1);
  const log = await hosted.adapterLog();
  expect(log.find((entry) => entry.method === 'session/prompt')!.params).toMatchObject({ sessionId: stored });
});

it('names the new session in the result of every first message House sent before it learned of it', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  hosted.call({ kind: 'open' });
  const { harness_session_id: stored } = (await hosted.result(lastCall())) as { harness_session_id: string };
  await hosted.restart();

  hosted.call({ kind: 'message', harness_session_id: stored, text: '@say one', first: true });
  const one = lastCall();
  hosted.call({ kind: 'message', harness_session_id: stored, text: '@say two', first: true });

  const opened = ((await hosted.result(one)) as { harness_session_id: string }).harness_session_id;
  expect(opened).not.toBe(stored);
  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: opened });
});

it('refuses a first message whose session this Kit already prompted when the harness cannot resume it, and opens no other session', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  hosted.call({ kind: 'open' });
  const { harness_session_id: stored } = (await hosted.result(lastCall())) as { harness_session_id: string };
  hosted.call({ kind: 'message', harness_session_id: stored, text: '@say one', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());
  await writeFile(join(hosted.home, 'refuse-resume'), '');

  hosted.call({ kind: 'message', harness_session_id: stored, text: '@say two', first: true });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI could not continue this chat', resume_refused: true });
  expect(await sessionsOpened(hosted)).toHaveLength(1);
});

it('refuses a first message whose resume the harness refuses for another reason than not holding the session, and opens no other session', async () => {
  const hosted = await hostKit([{ harness: 'codex-acp' }]);
  hosted.call({ kind: 'open' });
  const { harness_session_id: stored } = (await hosted.result(lastCall())) as { harness_session_id: string };
  await hosted.restart();
  await writeFile(join(hosted.home, 'refuse-resume'), '');

  hosted.call({ kind: 'message', harness_session_id: stored, text: '@say lost', first: true });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI could not continue this chat', resume_refused: true });
  expect(await sessionsOpened(hosted)).toHaveLength(1);
});

it('refuses a later message of a Claude Code Session whose session the harness cannot resume, and opens no other session', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  hosted.call({ kind: 'open' });
  const { harness_session_id: stored } = (await hosted.result(lastCall())) as { harness_session_id: string };
  await hosted.restart();

  hosted.call({ kind: 'message', harness_session_id: stored, text: '@say lost', first: false });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI could not continue this chat', resume_refused: true });
  expect(await sessionsOpened(hosted)).toHaveLength(1);
});

it("refuses a Session whose harness does not install in the Kit's words, never the installer's, and logs the installer's cause", async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }], {
    prepare: async (home) => {
      await rm(join(userBin(home), 'claude'));
      await writeFile(join(home, 'install-fail'), 'claude-agent-acp\n');
      await writeFile(join(home, 'install-output'), 'Claude installer private diagnostic\n');
    },
  });

  hosted.call({ kind: 'open' });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI is not ready on its server' });
  expect(hosted.kit.stderr()).toContain('claude-agent-acp did not install: Claude installer private diagnostic\nChecksum verification failed');
});

it("refuses a Session whose connection cannot open in the Kit's words, and logs why", async () => {
  const hosted = await hostKit();
  vi.stubEnv('HOME', accountOf(hosted.home));
  const sockets = socketDirectory();
  vi.unstubAllEnvs();
  await rm(sockets, { recursive: true, force: true });
  await writeFile(sockets, '');
  onTestFinished(() => rm(sockets, { force: true }));

  hosted.call({ kind: 'open' });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s server could not open this chat; try again' });
  expect(hosted.kit.stderr()).toContain(`${sockets} is not a directory`);
});

const KINDS = ['codex-acp', 'claude-agent-acp', 'grok-build'];

async function opened(kind = 'codex-acp'): Promise<Hosted> {
  const hosted = await hostKit([{ harness: kind }]);
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  return hosted;
}

async function ends(hosted: Hosted, count: number, timeoutMs?: number): Promise<unknown[]> {
  const ended = await until(() => {
    const reported = hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
    return reported.length === count ? reported : undefined;
  }, timeoutMs);
  return ended.map((turn) => outcome(turn.body));
}

async function prompts(hosted: Hosted): Promise<string[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt').map((entry) => String(entry.text));
}

function operations(hosted: Hosted, connection = hosted.house.connections.at(-1)!): Record<string, unknown>[] {
  return connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'turn');
}

function written(turn: unknown, operation: Operation): Record<string, unknown> {
  return { type: 'turn', session_id: 'agent-session-1', turn_id: turn, operation };
}

function partWritten(call: Record<string, unknown>): Part {
  return (call.operation as Extract<Operation, { op: 'start' }>).part;
}

function failing(hosted: Hosted, failure: string, left: number | null): Promise<void> {
  return writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left, failure }));
}

function gated(hosted: Hosted, gate: string): () => Promise<void> {
  return () => writeFile(join(hosted.home, gate), '');
}

it.each(['codex-acp', 'claude-agent-acp'])('steers each message that reaches %s mid-turn into that turn at its next step, in the order they arrived, and the turn goes on with them', async (kind) => {
  const hosted = await opened(kind);
  const release = gated(hosted, 'first');
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));

  hosted.call({ kind: 'message', text: '@say second', first: false });
  const second = lastCall();
  hosted.call({ kind: 'message', text: '@say third', first: false });

  expect(await hosted.result(second)).toEqual({});
  expect(await hosted.result(lastCall())).toEqual({});
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toEqual([]);
  await release();
  expect(await ends(hosted, 1)).toEqual([{ text: 'secondthirdfirst' }]);
  const log = await hosted.adapterLog();
  expect(await steers(hosted)).toEqual(['@say second', '@say third']);
  expect(log.filter((entry) => entry.method === 'session/cancel')).toEqual([]);
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first']);
  await settle();
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toHaveLength(1);
});

it.each(['codex-acp', 'claude-agent-acp'])('steers a message that waited while %s started a turn for the message before it into that turn once its prompt is sent', async (kind) => {
  const hosted = await opened(kind);
  const release = gated(hosted, 'first');

  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  const first = lastMessage();
  hosted.call({ kind: 'message', text: '@say second', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  await release();
  expect(await ends(hosted, 1)).toEqual([{ text: 'secondfirst' }]);
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first']);
  expect(await steers(hosted)).toEqual(['@say second']);
  const starts = hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
  expect(starts.map((turn) => without(turn, 'session', 'turn'))).toEqual([{ message_id: first }]);
});

it.each(['codex-acp', 'claude-agent-acp'])('keeps a message that arrives after an interrupt out of the turn %s is still ending, and sends it as the next turn', async (kind) => {
  const hosted = await opened(kind);
  await writeFile(join(hosted.home, 'hold-stop'), '');
  hosted.call({ kind: 'message', text: '@wait', first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/cancel'));

  hosted.call({ kind: 'message', text: '@say after', first: false });
  const after = lastCall();
  await settle();

  expect((await hosted.adapterLog()).filter((entry) => entry.method === '_session/steering')).toEqual([]);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toEqual([]);
  await rm(join(hosted.home, 'hold-stop'));
  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'after' }]);
  expect(await hosted.result(after)).toEqual({});
  expect(await prompts(hosted)).toEqual(['@wait', '@say after']);
});

it.each(['codex-acp', 'claude-agent-acp'])("returns the Result of a message it steers into a %s turn only once House has answered that turn's start, and reports the turn's end only once House has that Result", async (kind) => {
  const hosted = await opened(kind);
  const release = gated(hosted, 'first');
  const started = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  hosted.house.route('POST', '/kit/turns/start', async (request) => {
    hosted.turns.push(request);
    await started.promise;
    return { body: {} };
  });
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '@say second', first: false });
  const second = lastCall();
  hosted.house.route('POST', '/kit/kit-calls/results/return', async (request) => {
    hosted.results.push(request);
    if (idOf(request, 'call') === second) await returned.promise;
    return { body: {} };
  });

  await until(async () => (await hosted.adapterLog()).some((entry) => entry.method === '_session/steering'));
  await settle();
  expect(hosted.results.filter((result) => idOf(result, 'call') === second)).toEqual([]);
  started.resolve();
  expect(await hosted.result(second)).toEqual({});
  await release();
  await settle();
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toEqual([]);
  returned.resolve();
  expect(await ends(hosted, 1)).toEqual([{ text: 'secondfirst' }]);
});

it('steers a message again at the first event of a prompt Claude Code had not queued yet when it answered the steer that it held no turn', async () => {
  const hosted = await opened('claude-agent-acp');
  await writeFile(join(hosted.home, 'queue-late'), '');
  onTestFinished(() => rm(join(hosted.home, 'queue-late'), { force: true }));
  const release = gated(hosted, 'first');

  hosted.call({ kind: 'message', text: '@say early\n@gate first\n@say first', first: false });
  hosted.call({ kind: 'message', text: '@say second', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  await release();
  expect(await ends(hosted, 1)).toEqual([{ text: 'earlysecondfirst' }]);
  expect(await prompts(hosted)).toEqual(['@say early\n@gate first\n@say first']);
  expect(await steers(hosted)).toEqual(['@say second', '@say second']);
});

it('holds every message that reaches Grok Build mid-turn, which takes none, until that turn ends and never ends the turn for one, one sent at once and one steered among them, then sends each as a turn of its own in the order they arrived', async () => {
  const hosted = await opened('grok-build');
  const release = gated(hosted, 'first');
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '@say waited', first: false });
  const waited = lastCall();
  hosted.call({ kind: 'message', text: '@say at once', first: false, at_once: true });
  const atOnce = lastCall();
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const steered = lastCall();

  hosted.call({ kind: 'steer', message_id: lastMessage() });

  expect(await hosted.result(lastCall())).toEqual({});
  await settle();
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first']);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toEqual([]);
  await release();
  expect(await ends(hosted, 4)).toEqual([{ text: 'first' }, { text: 'waited' }, { text: 'at once' }, { text: 'steered' }]);
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first', '@say waited', '@say at once', '@say steered']);
  const log = await hosted.adapterLog();
  expect(log.filter((entry) => entry.method === 'session/cancel' || entry.method === '_session/steering')).toEqual([]);
  for (const call of [waited, atOnce, steered]) expect(await hosted.result(call)).toEqual({});
  expect(new Set(hosted.turns.map((turn) => idOf(turn, 'turn'))).size).toBe(4);
});

it("holds the owner's command and House's compact message that reach Claude Code mid-turn until no turn runs and sends each as a turn's prompt, and steers every other message into the running turn past them, a command's turn included", async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'first');
  const reviewed = gated(hosted, 'review');
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '/review\n@gate review\n@say reviewed', first: false });
  const command = lastCall();
  hosted.call({ kind: 'message', text: '/compact Keep the plan', first: false, compact: true });
  hosted.call({ kind: 'message', text: '@say steered', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  await release();
  await until(async () => (await prompts(hosted)).length === 2);
  hosted.call({ kind: 'message', text: '@say after', first: false });
  expect(await hosted.result(lastCall())).toEqual({});
  await reviewed();

  expect(await ends(hosted, 3)).toEqual([{ text: 'steeredfirst' }, { text: 'afterreviewed' }, { text: 'ok' }]);
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first', '/review\n@gate review\n@say reviewed', '/compact Keep the plan']);
  expect(await steers(hosted)).toEqual(['@say steered', '@say after']);
  expect(await hosted.result(command)).toEqual({});
});

it.each([
  ['claude-agent-acp', '/compact'],
  ['claude-agent-acp', '/compact Keep the plan'],
  ['codex-acp', '/compact'],
])('lets the compact %s runs for `%s` end by itself, and then sends the first message that arrived meanwhile as the next turn', async (kind, text) => {
  const hosted = await opened(kind);
  const release = gated(hosted, 'compacted');
  const second = gated(hosted, 'second');
  await writeFile(join(hosted.home, 'unscripted'), '@compact compacted');
  hosted.call({ kind: 'message', text, first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));

  hosted.call({ kind: 'message', text: '@gate second\n@say second', first: false });
  const waited = [lastCall()];
  hosted.call({ kind: 'message', text: '@say third', first: false });
  waited.push(lastCall());
  await settle();
  expect(await steers(hosted)).toEqual([]);
  await release();

  expect(await hosted.result(waited[0]!)).toEqual({});
  expect(await hosted.result(waited[1]!)).toEqual({});
  await second();
  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'thirdsecond' }]);
  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([{ type: 'notice', kind: 'compaction', text: '' }]);
  expect(await prompts(hosted)).toEqual([text, '@gate second\n@say second']);
  expect(await steers(hosted)).toEqual(['@say third']);
});

it.each(['/review', '/review Look at the sign-in', '/review-branch main', '/review-commit 517f3cbf'])('lets the review Codex runs for `%s` end by itself, and then sends the first message that arrived meanwhile as the next turn', async (text) => {
  const hosted = await opened('codex-acp');
  const release = gated(hosted, 'reviewed');
  const second = gated(hosted, 'second');
  await writeFile(join(hosted.home, 'unscripted'), '@review reviewed\n@say nothing to fix');
  hosted.call({ kind: 'message', text, first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));

  hosted.call({ kind: 'message', text: '@gate second\n@say second', first: false });
  const waited = [lastCall()];
  hosted.call({ kind: 'message', text: '@say third', first: false });
  waited.push(lastCall());
  await settle();
  expect(await steers(hosted)).toEqual([]);
  await release();

  expect(await hosted.result(waited[0]!)).toEqual({});
  expect(await hosted.result(waited[1]!)).toEqual({});
  await second();
  expect(await ends(hosted, 2)).toEqual([{ text: 'nothing to fix' }, { text: 'thirdsecond' }]);
  expect(await prompts(hosted)).toEqual([text, '@gate second\n@say second']);
  expect(await steers(hosted)).toEqual(['@say third']);
});

it.each([
  ['holds', 'codex-acp', 'one its owner began with a capital letter', { text: '/Compact' }],
  ['holds', 'codex-acp', 'one its owner began with a space', { text: ' /compact' }],
  ['holds', 'codex-acp', "House's own, which reaches it without its words", { text: '/compact Keep the plan', compact: true }],
  ['holds', 'claude-agent-acp', "House's own with its words", { text: '/compact Keep the plan', compact: true }],
  ['holds', 'claude-agent-acp', 'one that follows what House sent before it', { text: '/compact', recent: 'Anna: hello' }],
  ['steers', 'claude-agent-acp', 'text that only begins as one', { text: '/compact, please' }],
  ['steers', 'claude-agent-acp', 'one in a capital letter, which it does not take for its command', { text: '/Compact' }],
  ['holds', 'codex-acp', 'a review its owner began with a space and a capital letter', { text: ' /Review' }],
  ['steers', 'codex-acp', 'one that follows what House sent before it, which it reads as text', { text: '/compact', recent: 'Anna: hello' }],
  ['steers', 'codex-acp', 'text that only begins as a review', { text: '/review-branches' }],
  ['steers', 'claude-agent-acp', 'a review, which takes messages there', { text: '/review' }],
])('%s the message that arrives while %s runs the turn of %s', async (does, kind, _which, call) => {
  const hosted = await opened(kind);
  const release = gated(hosted, 'go');
  await writeFile(join(hosted.home, 'unscripted'), '@gate go\n@say first');
  hosted.call({ kind: 'message', first: false, ...call });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));

  hosted.call({ kind: 'message', text: '@say second', first: false });
  const second = lastCall();
  await settle();

  expect(await steers(hosted)).toEqual(does === 'steers' ? ['@say second'] : []);
  await release();
  expect(await hosted.result(second)).toEqual({});
  expect(await ends(hosted, does === 'steers' ? 1 : 2)).toEqual(does === 'steers' ? [{ text: 'secondfirst' }] : [{ text: 'first' }, { text: 'second' }]);
});

it('gives a message that waits for a compact back when its owner takes it out, and sends the next one after the compact', async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'compacted');
  await writeFile(join(hosted.home, 'unscripted'), '@compact compacted');
  hosted.call({ kind: 'message', text: '/compact', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '@say second', first: false });
  const second = lastCall();
  const waiting = lastMessage();
  hosted.call({ kind: 'message', text: '@say third', first: false });

  hosted.call({ kind: 'take_out', message_id: waiting });

  expect(await hosted.result(lastCall())).toEqual({});
  expect(await hosted.result(second)).toEqual({ refused: 'the message was taken out before it started' });
  await release();
  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'third' }]);
  expect(await prompts(hosted)).toEqual(['/compact', '@say third']);
});

it.each([
  ['claude-agent-acp', '@compact compacted', [{ text: '' }, { text: 'second' }], ['/compact', '@say second']],
  ['codex-acp', '@compact compacted\n@sessionfailure provider_error The summary was refused', [{ text: 'secondok' }], ['/compact', 'The AI answered with an error. Continue where you stopped.']],
])('lets a message that waited for a compact go in at once where the compact fails on %s', async (kind, script, turns, prompted) => {
  const hosted = await opened(kind);
  await writeFile(join(hosted.home, 'unscripted'), script);
  hosted.call({ kind: 'message', text: '/compact', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '@say second', first: false });
  const second = lastCall();
  await settle();
  expect(await steers(hosted)).toEqual([]);

  await writeFile(join(hosted.home, 'unscripted'), '@hold 500\n@say ok');
  await writeFile(join(hosted.home, 'compacted'), 'failed');

  expect(await hosted.result(second)).toEqual({});
  expect(await ends(hosted, turns.length)).toEqual(turns);
  expect(await prompts(hosted)).toEqual(prompted);
});

it.each(['codex-acp', 'claude-agent-acp'])('ends the compact %s runs when its owner stops it, and sends the message that waited as the next turn', async (kind) => {
  const hosted = await opened(kind);
  await writeFile(join(hosted.home, 'unscripted'), '@compact never');
  hosted.call({ kind: 'message', text: '/compact', first: false });
  const start = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '@say second', first: false });
  const second = lastCall();
  await settle();

  hosted.call({ kind: 'interrupt', turn_id: idOf(start, 'turn') });

  expect(await hosted.result(second)).toEqual({});
  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'second' }]);
  expect(await steers(hosted)).toEqual([]);
});

it("takes a waiting message out of the queue, which then never starts, and answers that it started one it already has", async () => {
  const hosted = await opened('grok-build');
  const release = gated(hosted, 'first');
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  const started = lastMessage();
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '@say second', first: false });
  const second = lastCall();
  const waiting = lastMessage();
  hosted.call({ kind: 'message', text: '@say third', first: false });

  hosted.call({ kind: 'take_out', message_id: waiting });
  expect(await hosted.result(lastCall())).toEqual({});
  expect(await hosted.result(second)).toEqual({ refused: 'the message was taken out before it started' });
  hosted.call({ kind: 'take_out', message_id: started });
  expect(await hosted.result(lastCall())).toEqual({ started: true });
  await release();

  expect(await ends(hosted, 2)).toEqual([{ text: 'first' }, { text: 'third' }]);
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first', '@say third']);
});

it.each([
  ['codex-acp', 2],
  ['claude-agent-acp', 1],
  ['grok-build', 2],
])("counts the sub-agent a script's @subagent starts in %s as one other call and each call of its own in the same stretch, and nothing of its report", async (kind, other) => {
  const hosted = await opened(kind);
  hosted.call({ kind: 'message', text: '@subagent Find the failing specs\n@say found', first: false });
  await ends(hosted, 1);

  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([
    { type: 'counts', commands: 0, edited: 0, other, added: 0, removed: 0, failed: 0 },
    textPart('found'),
  ]);
});

it.each([
  ['codex-acp', 4],
  ['claude-agent-acp', 3],
  ['grok-build', 4],
])("ends a failed %s turn with the Agent's notes, one part of counts for the stretch between them, its sub-agent's steps folded in, and the failure's notice", async (kind, other) => {
  const hosted = await opened(kind);
  const asked = (update: Record<string, unknown>) => emit('session/update', { update: { toolCallId: 'call-other', ...update } });
  const script = [
    '@note Reading the plan',
    '@tool Read the plan',
    asked({ sessionUpdate: 'tool_call', title: 'Look it up', kind: 'other', status: 'pending' }),
    asked({ sessionUpdate: 'tool_call_update', status: 'completed' }),
    '@subagent Find the failing specs',
    '@say The plan is read.',
    '@sessionfailure bad_request The request was malformed',
  ];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });
  await ends(hosted, 1);

  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([
    textPart('Reading the plan'),
    { type: 'counts', commands: 0, edited: 0, other, added: 0, removed: 0, failed: 0 },
    textPart('The plan is read.'),
    { type: 'notice', kind: 'error', text: 'The request was malformed' },
  ]);
});

it.each(KINDS)("counts a call a script's @emit reports to %s as an other call, and nothing it returned", async (kind) => {
  const hosted = await opened(kind);
  const asked = (update: Record<string, unknown>) => emit('session/update', { update: { toolCallId: 'call-asked', ...update } });
  const script = [
    asked({ sessionUpdate: 'tool_call', title: 'Ask the docs', kind: 'other', status: 'pending' }),
    asked({ sessionUpdate: 'tool_call_update', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Two specs fail' } }] }),
  ].join('\n');
  hosted.call({ kind: 'message', text: script, first: false });
  await ends(hosted, 1);

  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([{ type: 'counts', commands: 0, edited: 0, other: 1, added: 0, removed: 0, failed: 0 }]);
});

it("links a sub-agent Grok Build spawns for no task it started to none, so its steps count nowhere and its end ends no sub-agent", async () => {
  const hosted = await opened('grok-build');
  const child = '$SESSION-child';
  const _meta = { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } };
  const script = [
    emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'call-task', title: 'Find the failing specs', status: 'pending', rawInput: { description: 'Find the failing specs' }, _meta } }),
    emit('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', child_session_id: child, description: 'Fix the failing specs', subagent_type: 'general' } }),
    emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'call-step', title: 'Read the specs', kind: 'read', status: 'pending' } }, child),
    emit('session/update', { update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-step', status: 'completed' } }, child),
    emit('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_finished', child_session_id: child, status: 'completed', output: 'Two specs fail' } }),
    emit('session/update', { update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-task', status: 'completed', _meta } }),
  ].join('\n');
  hosted.call({ kind: 'message', text: script, first: false });
  await ends(hosted, 1);

  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([{ type: 'counts', commands: 0, edited: 0, other: 1, added: 0, removed: 0, failed: 0 }]);
  expect(running(hosted).at(-1)).toEqual([{ kind: 'subagent', count: 1 }]);
});

it('counts an empty file Claude Code writes as one file edited with no lines', async () => {
  const hosted = await opened('claude-agent-acp');
  const path = '/work/empty.txt';
  const result = { type: 'tool_result', tool_use_id: 'call-write', content: `File created successfully at: ${path}` };
  const script = [
    emit('session/update', {
      update: { sessionUpdate: 'tool_call', toolCallId: 'call-write', title: `Write ${path}`, kind: 'edit', status: 'pending', rawInput: { file_path: path, content: '' }, _meta: { claudeCode: { toolName: 'Write' } } },
    }),
    emit('_claude/sdkMessage', {
      message: {
        type: 'user',
        message: { role: 'user', content: [result] },
        parent_tool_use_id: null,
        timestamp: '2026-11-04T16:24:02.279Z',
        tool_use_result: { type: 'create', filePath: path, content: '', structuredPatch: [], originalFile: null },
      },
    }),
    emit('session/update', { update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-write', status: 'completed' } }),
  ].join('\n');
  hosted.call({ kind: 'message', text: script, first: false });
  await ends(hosted, 1);

  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([{ type: 'counts', commands: 0, edited: 1, other: 0, added: 0, removed: 0, failed: 0 }]);
});

it.each(KINDS)("sends the session state of a Session %s runs once it opens, and last the state its turn ended with", async (kind) => {
  const hosted = await opened(kind);
  expect(states(hosted.connection)).not.toHaveLength(0);
  hosted.call({ kind: 'message', text: '@say hi', first: false });
  await ends(hosted, 1);

  const sent = states(hosted.connection);
  expect(sent.every(isState)).toBe(true);
  expect(sent.at(-1)).toEqual((endedTurns(hosted)[0]!.body as { content: Turn }).content.state);
});

function processes(hosted: Hosted): unknown[] {
  return hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process').map((oneWayCall) => oneWayCall.running);
}

async function sessionsOpened(hosted: Hosted): Promise<Record<string, unknown>[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === 'session/new' && (entry.params as { cwd: string }).cwd === hosted.workingDirectory);
}

it('steers a message into a turn whose question waits, and the question waits on for its answer', async () => {
  const hosted = await opened();
  hosted.call({ kind: 'message', text: '@ask', first: false });
  const question = await until(() => hosted.interactions[0]);

  hosted.call({ kind: 'message', text: '@say steered', first: false });

  expect(await hosted.result(lastCall())).toEqual({});
  const response = { action: 'accept', content: { size: 'small' } };
  hosted.call({ kind: 'answer', interaction_id: (question.body as { interaction_id: string }).interaction_id, response });
  expect(await ends(hosted, 1)).toEqual([{ text: `steered${JSON.stringify(response)}` }]);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
});

const ITSELF = '@itself 100 @gate self';
const STEPPING = `${ITSELF}; @step; @say after`;

it.each([
  ['codex-acp', 'into that turn', ITSELF, [{ text: '' }, { text: 'steered' }], [ITSELF]],
  ['claude-agent-acp', "into that turn at the harness's next step", STEPPING, [{ text: '' }, { text: 'steeredafter' }], [STEPPING, '@say steered']],
  ['claude-agent-acp', 'as the next turn where that turn takes no further step', ITSELF, [{ text: '' }, { text: '' }, { text: 'steered' }], [ITSELF, '@say steered']],
])('lands a message that meets a turn %s started by itself after its prompt ended %s', async (kind, _where, script, turns, sent) => {
  const hosted = await opened(kind);
  const release = gated(hosted, 'self');
  hosted.call({ kind: 'message', text: script, first: false });
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start').length === 2);

  hosted.call({ kind: 'message', text: '@say steered', first: false });

  const message = lastCall();
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === '_session/steering'));
  await release();
  expect(await ends(hosted, turns.length)).toEqual(turns);
  expect(await hosted.result(message)).toEqual({});
  expect(await prompts(hosted)).toEqual(sent);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
});

async function inOwnTurn(hosted: Hosted, script: string): Promise<string> {
  hosted.call({ kind: 'message', text: `@itself 100 ${script}`, first: false });
  const own = await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start')[1]);
  await settle();
  return idOf(own, 'turn');
}

function prompted(hosted: Hosted, text: string): Promise<unknown> {
  return until(async () => (await prompts(hosted)).includes(text) || undefined);
}

function startsAfter(hosted: Hosted, before: number): unknown[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/start').slice(before).map((turn) => without(turn, 'session', 'turn'));
}

it('tells House that a message went into a turn Claude Code started by itself once it has gone in, before the end of that turn', async () => {
  const hosted = await opened('claude-agent-acp');
  const [step, over] = [gated(hosted, 'step'), gated(hosted, 'over')];
  await inOwnTurn(hosted, '@gate step; @step; @gate over');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const message = lastCall();
  await prompted(hosted, '@say steered');
  await settle();
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(message);

  await step();

  expect(await hosted.result(message)).toEqual({});
  expect(endedTurns(hosted)).toHaveLength(1);
  await over();
  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'steered' }]);
  expect(startsAfter(hosted, 1)).toEqual([{}]);
});

it('keeps a turn Claude Code started by itself open through the results of the jobs it answers together, and takes a message into it', async () => {
  const hosted = await opened('claude-agent-acp');
  const placeholder = [
    emit('_claude/sdkMessage', { message: { type: 'result', subtype: 'success', is_error: false, result: '', stop_reason: null, num_turns: 0, origin: { kind: 'task-notification' } } }),
    emit('session/update', { update: { sessionUpdate: 'usage_update', used: 3, size: 9, cost: { amount: 0.1, currency: 'USD' }, _meta: { '_claude/origin': { kind: 'task-notification' } } } }),
  ].join('; ');
  const release = gated(hosted, 'step');
  await inOwnTurn(hosted, `${placeholder}; @gate step; @step; @say after`);

  hosted.call({ kind: 'message', text: '@say steered', first: false });
  await prompted(hosted, '@say steered');
  await release();

  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'steeredafter' }]);
  await settle();
  expect(startsAfter(hosted, 1)).toEqual([{}]);
});

it('names the message in the start of the turn it opens where the turn Claude Code started by itself took no further step', async () => {
  const hosted = await opened('claude-agent-acp');
  const over = gated(hosted, 'over');
  await inOwnTurn(hosted, '@gate over');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const [message, named] = [lastCall(), lastMessage()];
  await prompted(hosted, '@say steered');

  await over();

  expect(await hosted.result(message)).toEqual({});
  expect(await ends(hosted, 3)).toEqual([{ text: '' }, { text: '' }, { text: 'steered' }]);
  expect(startsAfter(hosted, 1)).toEqual([{}, { message_id: named }]);
});

it('takes the messages that arrive while Claude Code runs a turn it started by itself into that turn in the order they arrived, each written once', async () => {
  const hosted = await opened('claude-agent-acp');
  const [step, over] = [gated(hosted, 'step'), gated(hosted, 'over')];
  await inOwnTurn(hosted, '@gate step; @step; @gate over');
  const calls = ['one', 'two', 'three'].map((text) => {
    hosted.call({ kind: 'message', text: `@say ${text}`, first: false });
    return lastCall();
  });
  await prompted(hosted, '@say one');
  await settle();

  await step();

  for (const call of calls) expect(await hosted.result(call)).toEqual({});
  await over();
  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'onetwothree' }]);
  expect((await prompts(hosted)).slice(1)).toEqual(['@say one']);
  expect(await steers(hosted)).toEqual(['@say one', '@say two', '@say three']);
});

it('sends a message as the next turn where an Interrupt ends the turn Claude Code started by itself before it went in', async () => {
  const hosted = await opened('claude-agent-acp');
  const turn = await inOwnTurn(hosted, '@say working; @wait');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const [message, named] = [lastCall(), lastMessage()];
  await prompted(hosted, '@say steered');
  await settle();

  hosted.call({ kind: 'interrupt', turn_id: turn });

  expect(await hosted.result(message)).toEqual({});
  expect(await ends(hosted, 3)).toEqual([{ text: '' }, { text: 'working' }, { text: 'steered' }]);
  expect(startsAfter(hosted, 1)).toEqual([{}, { message_id: named }]);
});

it('stops a message with the turn Claude Code started by itself where it went in before the Interrupt', async () => {
  const hosted = await opened('claude-agent-acp');
  const turn = await inOwnTurn(hosted, '@gate step; @step; @wait');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const message = lastCall();
  await prompted(hosted, '@say steered');
  await gated(hosted, 'step')();
  expect(await hosted.result(message)).toEqual({});

  hosted.call({ kind: 'interrupt', turn_id: turn });

  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'steered' }]);
  await settle();
  expect(startsAfter(hosted, 1)).toEqual([{}]);
  expect((await prompts(hosted)).slice(1)).toEqual(['@say steered']);
});

it('sends a message to the next process where the one that ran a turn Claude Code started by itself exits before it went in', async () => {
  const hosted = await opened('claude-agent-acp');
  const exit = gated(hosted, 'exit');
  await inOwnTurn(hosted, '@gate exit; @exit 1');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const [message, named] = [lastCall(), lastMessage()];
  await prompted(hosted, '@say steered');

  await exit();

  expect(await hosted.result(message)).toEqual({});
  expect(await ends(hosted, 3)).toEqual([{ text: '' }, { failed: 'exited' }, { text: 'steered' }]);
  expect(startsAfter(hosted, 1)).toEqual([{}, { message_id: named }]);
});

it('refuses a message with the kill of a Session whose turn Claude Code started by itself had not taken it', async () => {
  const hosted = await opened('claude-agent-acp');
  await inOwnTurn(hosted, '@wait');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const message = lastCall();
  await prompted(hosted, '@say steered');

  hosted.call({ kind: 'kill' });

  expect(await hosted.result(message)).toEqual({ refused: 'the chat was killed' });
  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { failed: 'killed' }]);
  await settle();
  expect(startsAfter(hosted, 1)).toEqual([{}]);
});

it('holds two messages until Codex has answered the prompt of a turn it reported idle, then sends them, the next turn naming the first', async () => {
  const hosted = await opened();
  const release = gated(hosted, 'first');
  hosted.call({ kind: 'message', text: '@ended\n@gate first', first: false });
  const first = lastMessage();
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await settle();

  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const steered = lastCall();
  const named = lastMessage();
  hosted.call({ kind: 'message', text: '@say again', first: false });
  const again = lastCall();
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === '_session/steering'));
  await settle();
  expect(await prompts(hosted)).toEqual(['@ended\n@gate first']);

  await release();

  expect(await hosted.result(steered)).toEqual({});
  expect(await hosted.result(again)).toEqual({});
  const starts = await until(() => {
    const started = hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
    return started.length > 1 ? started : undefined;
  });
  expect(starts.slice(0, 2).map((turn) => without(turn, 'session', 'turn'))).toEqual([{ message_id: first }, { message_id: named }]);
  expect((await prompts(hosted)).slice(0, 2)).toEqual(['@ended\n@gate first', '@say steered']);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
});

it("refuses a message in the Kit's words when the harness refuses to take it into its running turn, which goes on", async () => {
  const hosted = await opened();
  const release = gated(hosted, 'first');
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await writeFile(join(hosted.home, 'refuse-steering'), '');

  hosted.call({ kind: 'message', text: '@say steered', first: false });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI did not take the message while it worked' });
  expect(hosted.kit.stderr()).toMatch(/did not start: the Agent’s AI did not take the message while it worked: the steer was refused/);
  await release();
  expect(await ends(hosted, 1)).toEqual([{ text: 'first' }]);
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first']);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
});

it.each(['codex-acp', 'claude-agent-acp'])('steers into the turn %s runs what House sent for a message before its text', async (kind) => {
  const hosted = await opened(kind);
  const release = gated(hosted, 'first');
  hosted.call({ kind: 'message', text: '/init\n@gate first\n@say first', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));

  hosted.call({ kind: 'message', text: '@say steered', first: false, head: headOf('Writer') });

  expect(await hosted.result(lastCall())).toEqual({});
  const steered = (await hosted.adapterLog()).filter((entry) => entry.method === '_session/steering');
  expect(steered.map((entry) => (entry.params as { prompt: unknown }).prompt)).toEqual([
    [
      { type: 'text', text: headOf('Writer') },
      { type: 'text', text: '@say steered' },
    ],
  ]);
  await release();
  expect(await ends(hosted, 1)).toEqual([{ text: 'steeredfirst' }]);
  expect(await prompts(hosted)).toEqual(['/init\n@gate first\n@say first']);
});

it('sends what House sent for a message once, before its text, where the harness has a steered message sent as the next turn', async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'self');
  hosted.call({ kind: 'message', text: '@itself 100 @gate self', first: true });
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start').length === 2);

  hosted.call({ kind: 'message', text: '@say steered', first: false, head: headOf('Writer') });

  const message = lastCall();
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === '_session/steering'));
  await release();
  expect(await hosted.result(message)).toEqual({});
  expect(await ends(hosted, 3)).toEqual([{ text: '' }, { text: '' }, { text: 'steered' }]);
  expect(await prompts(hosted)).toEqual(['@itself 100 @gate self', `${headOf('Writer')}\n@say steered`]);
});

it('leaves a message steered while no turn runs where it waits, so it goes in the order it arrived', async () => {
  const hosted = await hostKit([{ harness: 'grok-build' }]);
  await writeFile(join(hosted.home, 'hold-new'), '');
  onTestFinished(() => rm(join(hosted.home, 'hold-new'), { force: true }));
  hosted.call({ kind: 'message', text: '@say first', first: true });
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/new'));
  hosted.call({ kind: 'message', text: '@say waited', first: false });
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  const queued = lastCall();
  const message = lastMessage();

  hosted.call({ kind: 'steer', message_id: message });

  expect(await hosted.result(lastCall())).toEqual({});
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toEqual([]);
  await rm(join(hosted.home, 'hold-new'));
  expect(await ends(hosted, 3)).toEqual([{ text: 'first' }, { text: 'waited' }, { text: 'steered' }]);
  expect((await prompts(hosted)).slice(1)).toEqual(['@say waited', '@say steered']);
  expect(await hosted.result(queued)).toEqual({});
  const log = await hosted.adapterLog();
  expect(log.filter((entry) => entry.method === '_session/steering' || entry.method === 'session/cancel')).toEqual([]);
});

it('answers a steer naming a message its queue no longer holds, one started or one taken out, that it started, and changes nothing', async () => {
  const hosted = await opened('grok-build');
  const release = gated(hosted, 'first');
  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  const started = lastMessage();
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '@say second', first: false });
  const taken = lastMessage();
  hosted.call({ kind: 'message', text: '@say third', first: false });
  hosted.call({ kind: 'take_out', message_id: taken });
  expect(await hosted.result(lastCall())).toEqual({});

  hosted.call({ kind: 'steer', message_id: started });
  expect(await hosted.result(lastCall())).toEqual({ started: true });
  hosted.call({ kind: 'steer', message_id: taken });
  expect(await hosted.result(lastCall())).toEqual({ started: true });

  await release();
  expect(await ends(hosted, 2)).toEqual([{ text: 'first' }, { text: 'third' }]);
  expect(await prompts(hosted)).toEqual(['@gate first\n@say first', '@say third']);
  const log = await hosted.adapterLog();
  expect(log.filter((entry) => entry.method === '_session/steering' || entry.method === 'session/cancel')).toEqual([]);
});

const HELD = fileURLToPath(new URL('./fixtures/events/claude-held.jsonl', import.meta.url));
const HELD_LINES = readFileSync(HELD, 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as { params?: Record<string, any> });
const RESULT = HELD_LINES.findIndex((line) => line.params?.message?.type === 'result');
const ENDED = HELD_LINES.findIndex((line, index) => index > RESULT && line.params?.update?._meta?.['_claude/origin'] !== undefined);

const HOLDING = `@play ${HELD} 0 ${ENDED + 1}\n@held\n@gate held\n@play ${HELD} ${ENDED + 1}`;

function endedTurns(hosted: Hosted): Hosted['turns'] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
}

function states(connection: Hosted['connection']): SessionState[] {
  return connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'state').map((oneWayCall) => oneWayCall.state as SessionState);
}

function running(hosted: Hosted): SessionState['running'][] {
  return states(hosted.connection)
    .map((state) => state.running)
    .filter((now, index, all) => index === 0 || JSON.stringify(now) !== JSON.stringify(all[index - 1]));
}

function partsOf(received: Received): readonly Part[] {
  return (received.body as { content: Turn }).content.parts;
}

function saved(received: Received): { parts: readonly Part[]; failed?: string } {
  const { content, failed } = received.body as { content: Turn; failed?: string };
  return { parts: content.parts, ...(failed === undefined ? {} : { failed }) };
}

function claudeResult(fields: Record<string, unknown>): string {
  const message = { type: 'result', origin: { kind: 'human' }, ...fields };
  return emit('_claude/sdkMessage', { message });
}

it('ends a recorded Claude Code turn at its result while the sub-agent it started runs on in the background, sends a message that arrives then at once, and shows the follow-up as a turn the harness started', async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'held');
  hosted.call({ kind: 'message', text: HOLDING, first: false });

  expect(await ends(hosted, 1)).toEqual([{ text: 'launched' }]);
  expect(partsOf(endedTurns(hosted)[0]!).filter((part) => part.type === 'counts')).toEqual([expect.objectContaining({ other: 1 })]);
  hosted.call({ kind: 'message', text: '@say next', first: false });
  expect(await ends(hosted, 2)).toEqual([{ text: 'launched' }, { text: 'next' }]);
  await release();

  const turns = await ends(hosted, 3);
  expect(turns[2]).toEqual({ text: 'The background agent finished and replied "slept".' });
  expect(partsOf(endedTurns(hosted)[2]!).map((part) => part.type)).toEqual(['text']);
  expect(await prompts(hosted)).toEqual([HOLDING, '@say next']);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
});

it("counts a background Claude Code sub-agent in the session's state while it runs, with nothing of what it does, and none once it ends", async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'held');
  hosted.call({ kind: 'message', text: HOLDING, first: false });
  await ends(hosted, 1);

  expect(running(hosted)).toEqual([[], [{ kind: 'subagent', count: 1 }]]);
  await release();

  await ends(hosted, 2);
  expect(running(hosted)).toEqual([[], [{ kind: 'subagent', count: 1 }], []]);
});

const SECOND_SLEEP = HELD_LINES.findIndex((line) => line.params?.message?.message?.content?.[0]?.input?.description === 'Second sleep');
const SLEPT = HELD_LINES.findIndex((line) => line.params?.message?.subtype === 'task_updated');
const REPORTED = HELD_LINES.findIndex((line) => line.params?.message?.summary === 'slept') + 1;
const AGENT_SESSION = '$SESSION-agent';
const GROK_TASK = { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } };

function agentStep(id: string, title: string): string[] {
  return [
    emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'read', status: 'pending' } }, AGENT_SESSION),
    emit('session/update', { update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' } }, AGENT_SESSION),
  ];
}

function agentSaid(content: Record<string, unknown>): string {
  return emit('session/update', { update: { sessionUpdate: 'agent_message_chunk', content, messageId: 'item-agent' } }, AGENT_SESSION);
}

const AGENT_STEPS: [string[], string[]] = [
  [...agentStep('call-first', 'First sleep'), agentSaid({ type: 'image', data: Buffer.from('slept').toString('base64'), mimeType: 'image/png' })],
  [...agentStep('call-second', 'Second sleep'), agentSaid({ type: 'text', text: 'slept' })],
];
const CODEX_NESTED = [
  emit('session/update', { update: { sessionUpdate: 'subagent_spawned', subagentSessionId: `${AGENT_SESSION}-nested`, name: 'Sleep once', task: 'Sleep once', capabilities: {} } }, AGENT_SESSION),
  emit('session/update', { update: { sessionUpdate: 'subagent_state_update', subagentSessionId: `${AGENT_SESSION}-nested`, state: 'completed' } }, AGENT_SESSION),
];

it.each([
  ['claude-agent-acp', [`@play ${HELD} 0 ${ENDED + 1}`], [[`@play ${HELD} ${ENDED + 1} ${SECOND_SLEEP}`], [`@play ${HELD} ${SECOND_SLEEP} ${SLEPT}`]], [`@play ${HELD} ${SLEPT} ${REPORTED}`]],
  [
    'codex-acp',
    [emit('session/update', { update: { sessionUpdate: 'subagent_spawned', subagentSessionId: AGENT_SESSION, name: 'Sleep twice', task: 'Sleep twice', capabilities: {} } }), '@say launched'],
    [[...AGENT_STEPS[0], ...CODEX_NESTED], AGENT_STEPS[1]],
    [emit('session/update', { update: { sessionUpdate: 'subagent_state_update', subagentSessionId: AGENT_SESSION, state: 'completed' } })],
  ],
  [
    'grok-build',
    [
      emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'call-task', title: 'Sleep twice', status: 'pending', rawInput: { description: 'Sleep twice' }, _meta: GROK_TASK } }),
      emit('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', child_session_id: AGENT_SESSION, description: 'Sleep twice', subagent_type: 'general' } }),
      '@say launched',
    ],
    AGENT_STEPS,
    [
      emit('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_finished', child_session_id: AGENT_SESSION, status: 'completed', output: 'slept' } }),
      emit('session/update', { update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-task', status: 'completed', _meta: GROK_TASK } }),
    ],
  ],
] as [string, string[], [string[], string[]], string[]][])(
  "counts a background %s sub-agent only in the turn that started it while what it does reaches a message's turn and a compaction's, sends what it says and its end under its key with that first turn, and shows it in the session's state until its end, which no turn counts",
  async (kind, start, [message, compaction], end) => {
    const hosted = await opened(kind);
    const turns = [start, [...message, '@say next'], ['/compact', ...compaction, '@say compacted'], [...end, '@say done']];

    for (const [index, script] of turns.entries()) {
      hosted.call({ kind: 'message', text: script.join('\n'), first: false });
      await ends(hosted, index + 1);
    }

    const ended = endedTurns(hosted).map((turn) => (turn.body as { content: Turn }).content);
    expect(ended[0]!.parts.filter((part) => part.type === 'counts')).toEqual([expect.objectContaining({ other: 1 })]);
    expect(ended[0]!.state.running).toEqual([{ kind: 'subagent', count: 1 }]);
    for (const [later, text] of [[ended[1]!, 'next'], [ended[2]!, 'compacted']] as const) {
      expect(later.parts).toEqual([textPart(text)]);
      expect(later.state.running).toEqual([{ kind: 'subagent', count: 1 }]);
    }
    expect(hosted.images).toEqual([]);
    expect(ended[3]!.parts).toEqual([textPart('done')]);
    expect(ended[3]!.state.running).toEqual([]);
    const held = () => hosted.background.map((sent) => (sent.body as { content: TurnBackground }).content.subagents ?? []).reduce(withSubagents, []).find(({ parent }) => parent === null);
    await until(() => held()?.state === 'ended');
    const named = { key: held()!.key, parent: null, started: expect.any(String), label: 'Sleep twice', ...(kind === 'grok-build' ? {} : { task: expect.any(String) }) };
    expect(ended[0]!.subagents).toEqual([{ ...named, state: 'running', parts: [] }]);
    for (const later of ended.slice(1)) expect(later).not.toHaveProperty('subagents');
    expect(held()).toEqual({ ...named, state: 'ended', ended: expect.any(String), parts: [textPart('slept')] });
    expect(new Set(hosted.background.map((sent) => idOf(sent, 'turn')))).toEqual(new Set([idOf(endedTurns(hosted)[0]!, 'turn')]));
  },
);

it('ends a Claude Code turn whose sub-agent runs on refused at its result, and a refused one with none at its answer with the explanation the adapter sent after its result', async () => {
  const hosted = await opened('claude-agent-acp');
  onTestFinished(gated(hosted, 'held'));
  const refusal = claudeResult({ subtype: 'success', is_error: false, stop_reason: 'refusal' });
  hosted.call({ kind: 'message', text: `@play ${HELD} 0 ${RESULT}\n${refusal}\n@play ${HELD} ${ENDED} ${ENDED + 1}\n@held refusal\n@gate held`, first: false });
  expect(await ends(hosted, 1)).toEqual([{ failed: 'refused' }]);

  const release = gated(hosted, 'refused');
  hosted.call({ kind: 'message', text: `${refusal}\n@ended\n@say I cannot help with that\n@gate refused\n@refusal`, first: false });
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start').length === 2);
  await settle();
  expect(endedTurns(hosted)).toHaveLength(1);
  await release();

  expect(await ends(hosted, 2)).toEqual([{ failed: 'refused' }, { failed: 'refused' }]);
  expect(partsOf(endedTurns(hosted)[1]!)).toContainEqual(textPart('I cannot help with that'));
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toHaveLength(2);
});

const ANSWERED = claudeResult({ subtype: 'success', is_error: false, stop_reason: 'end_turn' });

it('keeps a Claude Code turn whose sub-agent runs on open until its answer for the result of a cycle the harness started itself', async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'held');
  const itself = claudeResult({ subtype: 'success', is_error: false, stop_reason: 'end_turn', origin: { kind: 'task-notification' } });
  hosted.call({ kind: 'message', text: [`@play ${HELD} 0 ${RESULT}`, itself, `@play ${HELD} ${ENDED} ${ENDED + 1}`, '@gate held'].join('\n'), first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));

  await settle();
  expect(endedTurns(hosted)).toEqual([]);
  await release();
  expect(await ends(hosted, 1)).toHaveLength(1);
});

it('ends a Claude Code turn a message was steered into at its result while its sub-agent runs on, runs a command at once, sends nothing for a Stop that names the ended turn, and shows the follow-up as a turn the harness started', async () => {
  const hosted = await opened('claude-agent-acp');
  const steer = gated(hosted, 'steer');
  const release = gated(hosted, 'held');
  const script = [`@play ${HELD} 0 ${RESULT}`, '@gate steer', ANSWERED, `@play ${HELD} ${ENDED} ${ENDED + 1}`, '@held', '@gate held', `@play ${HELD} ${ENDED + 1}`];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });
  const turn = idOf(await until(() => hosted.turns.find((reported) => reported.path === '/kit/turns/start')), 'turn');
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  expect(await hosted.result(lastCall())).toEqual({});
  await steer();

  await ends(hosted, 1);
  expect(running(hosted).at(-1)).toEqual([{ kind: 'subagent', count: 1 }]);
  expect(hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'activity').at(-1)).toMatchObject({ turn: 'ended', background: true });
  hosted.call({ kind: 'message', text: '/compact\n@say compacted', first: false });
  expect((await ends(hosted, 2)).at(-1)).toEqual({ text: 'compacted' });
  hosted.call({ kind: 'interrupt', turn_id: turn });
  expect(await hosted.result(lastCall())).toEqual({});
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toEqual([]);
  await release();

  expect((await ends(hosted, 3)).at(-1)).toEqual({ text: 'The background agent finished and replied "slept".' });
});

it('ends a Claude Code turn whose sub-agent runs on at the result of a cycle the harness started itself that took its prompt in', async () => {
  const hosted = await opened('claude-agent-acp');
  onTestFinished(gated(hosted, 'held'));
  const folded = claudeResult({ subtype: 'success', is_error: false, stop_reason: 'end_turn', origin: { kind: 'task-notification' }, user_message_uuids: ['prompt-folded'] });
  hosted.call({ kind: 'message', text: `@play ${HELD} 0 ${RESULT}\n${folded}\n@play ${HELD} ${ENDED} ${ENDED + 1}\n@held\n@gate held`, first: false });

  expect(await ends(hosted, 1)).toEqual([{ text: 'launched' }]);
});

const UNORIGINATED = emit('_claude/sdkMessage', { message: { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', num_turns: 2 } });
const IDLE = emit('_claude/sdkMessage', { message: { type: 'system', subtype: 'session_state_changed', state: 'idle' } });

it.each([
  ['at the usage its adapter reports after a result that names no origin, as a scheduled wakeup', [UNORIGINATED, emit('session/update', { update: { sessionUpdate: 'usage_update', used: 3, size: 9, cost: { amount: 0.1, currency: 'USD' } } })]],
  ['at the idle Claude Code reports after a result its adapter reports no usage for', [UNORIGINATED, IDLE]],
])('ends a turn Claude Code started by itself %s', async (_how, end) => {
  const hosted = await opened('claude-agent-acp');

  // The harness starts its own turn a third of a second after the prompted one ends, so the two stay apart.
  hosted.call({ kind: 'message', text: `@unprompted 300 @say by itself; ${end.join('; ')}`, first: false });

  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'by itself' }]);
  expect(hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'activity').at(-1)).toMatchObject({ turn: 'ended' });
});

const RUNNING = emit('_claude/sdkMessage', { message: { type: 'system', subtype: 'session_state_changed', state: 'running' } });

async function startedItself(hosted: Hosted, script: string): Promise<string> {
  // The harness starts its own turn a third of a second after the prompted one ends, so the two stay apart.
  hosted.call({ kind: 'message', text: `@unprompted 300 ${RUNNING}; @say by itself; ${script}`, first: false });
  const turn = idOf(await until(() => hosted.turns.filter((reported) => reported.path === '/kit/turns/start')[1]), 'turn');
  await settle();
  return turn;
}

it('stops at once a turn Claude Code started by itself once Claude Code runs nothing, the turn its harness left open', async () => {
  const hosted = await opened('claude-agent-acp');
  const turn = await startedItself(hosted, IDLE);
  expect(endedTurns(hosted)).toHaveLength(1);

  hosted.call({ kind: 'interrupt', turn_id: turn });

  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'by itself' }]);
  expect(idOf(endedTurns(hosted)[1]!, 'turn')).toBe(turn);
  await until(async () => (await hosted.adapterLog()).some((entry) => entry.method === 'session/cancel'));
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toHaveLength(1);
});

it('stops a turn Claude Code started by itself while it runs at the end Claude Code reports for it, and opens no turn for what it sends before', async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'cancelled');
  const usage = emit('session/update', { update: { sessionUpdate: 'usage_update', used: 3, size: 9, cost: { amount: 0.1, currency: 'USD' } } });
  const turn = await startedItself(hosted, `@gate cancelled; @say  and stopped; ${UNORIGINATED}; ${usage}; ${IDLE}`);

  hosted.call({ kind: 'interrupt', turn_id: turn });
  await settle();
  expect(endedTurns(hosted)).toHaveLength(1);
  await release();

  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'by itself and stopped' }]);
  await settle();
  expect(hosted.turns.filter((reported) => reported.path === '/kit/turns/start')).toHaveLength(2);
});

it.each([
  ['the answer that follows its result when no sub-agent runs on', claudeResult({ subtype: 'success', is_error: false, stop_reason: 'end_turn' }), '@say late', { text: 'late' }],
  ['the failure the adapter answers when its result failed', claudeResult({ subtype: 'error_during_execution', is_error: true, stop_reason: null }), '@sessionfailure quota_exhausted Usage limit reached', { failed: 'limit' }],
])('ends a Claude Code turn at %s', async (_how, result, after, expected) => {
  const hosted = await opened('claude-agent-acp');

  hosted.call({ kind: 'message', text: [result, '@ended', after].join('\n'), first: false });

  expect(await ends(hosted, 1)).toEqual([expected]);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toHaveLength(1);
});

it("tells a Kit connection that opens the session's state whole, no sub-agent running when they finished while no connection was open", async () => {
  const hosted = await opened('claude-agent-acp');
  const release = gated(hosted, 'held');
  hosted.call({ kind: 'message', text: HOLDING, first: false });
  await ends(hosted, 1);
  const admit = hosted.house.holdConnections();
  hosted.house.connections.at(-1)!.close(1001, 'shutting_down');

  await release();
  await ends(hosted, 2);
  admit();

  const reopened = await until(() => hosted.house.connections[1]);
  const told = await until(() => reopened.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'state'));
  expect(Object.keys(told).sort()).toEqual(['session_id', 'state', 'type']);
  expect(isState(told.state)).toBe(true);
  expect((told.state as SessionState).running).toEqual([]);
});

it("tells House in the session's state that no sub-agent runs once the process that ran one is killed", async () => {
  const hosted = await opened('claude-agent-acp');
  onTestFinished(gated(hosted, 'held'));
  hosted.call({ kind: 'message', text: HOLDING, first: false });
  await ends(hosted, 1);

  hosted.call({ kind: 'kill' });

  await until(() => running(hosted).length > 2 && running(hosted).at(-1)!.length === 0);
});

it('cancels a turn Claude Code reported the end of a cycle of its own in before it answered its prompt when the owner interrupts it', async () => {
  const hosted = await opened('claude-agent-acp');
  hosted.call({ kind: 'message', text: '@ended\n@wait', first: false });
  const turn = idOf(await until(() => hosted.turns.find((reported) => reported.path === '/kit/turns/start')), 'turn');
  await settle();

  hosted.call({ kind: 'interrupt', turn_id: turn });

  expect(await ends(hosted, 1)).toEqual([{ text: '' }]);
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/cancel')).toHaveLength(1);
});

it('ends the running process, every process still descending from it and its bridge for an open, opens a new session in a new process, answers its id and resumes only that session after', async () => {
  const hosted = await hostKit();
  hosted.call({ kind: 'open' });
  const { harness_session_id: old } = (await hosted.result(lastCall())) as { harness_session_id: string };
  hosted.call({ kind: 'message', harness_session_id: old, text: '@background\n@say before', first: true });
  await ends(hosted, 1);
  const [before] = await sessionsOpened(hosted);
  const job = await until(async () => (await hosted.adapterLog()).find((entry) => entry.background));
  expect(alive(job.background as number)).toBe(true);

  hosted.call({ kind: 'open', harness_session_id: old });

  const { harness_session_id: fresh } = (await hosted.result(lastCall())) as { harness_session_id: string };
  const sessions = await sessionsOpened(hosted);
  expect(sessions.map((entry) => entry.sessionId)).toEqual([old, fresh]);
  expect(fresh).not.toBe(old);
  expect(alive(before!.pid as number)).toBe(false);
  await until(() => !alive(job.background as number));
  expect(alive(sessions[1]!.pid as number)).toBe(true);
  expect(processes(hosted)).toEqual([true, false, true]);
  hosted.call({ kind: 'message', harness_session_id: old, text: '@say after\n@exit 3', first: false });
  await ends(hosted, 2);
  hosted.call({ kind: 'message', harness_session_id: old, text: '@say again', first: false });
  expect(await ends(hosted, 3)).toEqual([{ text: 'before' }, { failed: 'exited' }, { text: 'again' }]);
  const log = await hosted.adapterLog();
  expect(log.filter((entry) => entry.method === 'session/prompt').map((entry) => (entry.params as { sessionId: string }).sessionId)).toEqual([
    old,
    fresh,
    fresh,
  ]);
  expect(log.filter((entry) => entry.method === 'session/resume').map((entry) => (entry.params as { sessionId: string }).sessionId)).toEqual([fresh]);
});

it('resumes the harness session for a message that waited while the process crashed and sends it as the next turn', async () => {
  const hosted = await opened();
  const session = ((await hosted.adapterLog()).find((entry) => entry.method === 'session/new')!.sessionId) as string;
  const release = gated(hosted, 'crash');
  hosted.call({ kind: 'message', text: '@gate crash\n@exit 3', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '/review\n@say after', first: false });
  await settle();

  await release();

  expect(await ends(hosted, 2)).toEqual([{ failed: 'exited' }, { text: 'after' }]);
  const log = await hosted.adapterLog();
  expect(log.find((entry) => entry.method === 'session/resume')!.params).toMatchObject({ sessionId: session });
  expect(new Set(log.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid)).size).toBe(2);
});

it('keeps output a crashed Session process leaves behind out of the process that resumed its session', async () => {
  const hosted = await opened();
  const late = gated(hosted, 'late');
  const release = gated(hosted, 'replaced');
  hosted.call({ kind: 'message', text: '@linger late stale\n@exit 3', first: false });
  const lingering = (await until(async () => (await hosted.adapterLog()).find((entry) => entry.lingering !== undefined))).lingering as number;
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));
  hosted.call({ kind: 'message', text: '@gate replaced\n@say fresh', first: false });
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start')[1]);

  await late();
  await until(() => !alive(lingering));
  await settle();
  await release();

  expect(await ends(hosted, 2)).toEqual([{ failed: 'exited' }, { text: 'fresh' }]);
  await settle();
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toHaveLength(2);
});

it("does not return a result for a waiting message, so a restarted Kit process receives it again when its connection opens and sends it as the next turn", async () => {
  const hosted = await opened();
  const session = ((await hosted.adapterLog()).find((entry) => entry.method === 'session/new')!.sessionId) as string;
  hosted.call({ kind: 'message', text: '@wait', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '/review\n@say again', first: false });
  const waiting = lastCall();
  await settle();
  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(waiting);

  await hosted.restart();
  hosted.house.connections.at(-1)!.send({
    type: 'input',
    input_id: waiting,
    kind: 'message',
    message_id: 'message-again',
    session_id: 'agent-session-1',
    agent_id: 'agent-1',
    harness_session_id: session,
    text: '/review\n@say again',
    first: false,
    head: null,
    ...ENGINE,
  });

  expect(await hosted.result(waiting)).toEqual({});
  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(outcome(ended.body)).toEqual({ text: 'again' });
  expect((await hosted.adapterLog()).filter((entry) => entry.method === 'session/resume').map((entry) => entry.params)).toEqual([
    expect.objectContaining({ sessionId: session }),
  ]);
});

it('reports a turn start, naming the message its prompt carries, and end once each under the turn id Kit gave it', async () => {
  const hosted = await opened();

  hosted.call({ kind: 'message', text: '@say Hello', first: true });

  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  const started = hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
  expect(started).toHaveLength(1);
  expect(started[0]!.body).toEqual({ session: 'agent-session-1', turn: expect.stringMatching(UUID), message_id: lastMessage() });
  expect(idOf(ended, 'turn')).toBe(idOf(started[0]!, 'turn'));
  expect(Object.keys(without(ended, 'session', 'turn') as object)).toEqual(['content']);
  expect(isTurn((ended.body as { content: unknown }).content)).toBe(true);
  expect(saved(ended)).toEqual({ parts: [textPart('Hello')] });
});

it("takes its Agents' routes and its Sessions' calls in the shapes of the Kit wire it pins, House refusing a route that names a working directory or its Agent's harness, model and effort, a report that names an Agent base, a call that names none and a message that names no head", async () => {
  const hosted = await hostKit();
  const earlier = { agent_id: 'agent-1', kind: 'codex-acp', working_directory: hosted.workingDirectory, model: 'session-model', effort: 'session-effort' };
  hosted.house.route('POST', '/kit/agents/desired/list', () => ({ body: { agents: ['codex-acp'], routes: [earlier] } }));

  hosted.refresh();

  await until(() => hosted.house.refused.length > 0);
  expect(hosted.house.refused.splice(0)).toEqual(['the route names no kind, working_directory, model, effort']);
  const report = { ...(await until(() => hosted.reports[0])), agent_base: join(hosted.workspace, 'agents') };
  const reported = await fetch(`${hosted.house.origin}/kit/agents/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) });
  expect([reported.status, hosted.reports.length]).toEqual([400, 1]);
  const open = { type: 'input', input_id: 'call-earlier', kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', harness_session_id: null, room_ref: null, name: 'agent-session-1' };
  expect(() => hosted.connection.send(open as KitCall)).toThrow('the House double sends nothing outside the pinned wire: the open call needs harness, model');
  const message = { ...open, ...ENGINE, kind: 'message', message_id: 'message-earlier', text: 'hello', first: true, room_ref: undefined, name: undefined };
  expect(() => hosted.connection.send(message as unknown as KitCall)).toThrow('the House double sends nothing outside the pinned wire: the message call needs head');
  hosted.call({ kind: 'open' });
  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
});

it("names its Session to House in the session names of the Kit wire it pins, House refusing each act in the earlier wire's names", async () => {
  const hosted = await opened();
  const sent = async (path: string, body: Record<string, unknown>) =>
    (await fetch(`${hosted.house.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;

  hosted.call({ kind: 'message', text: '@ask', first: true });

  const question = await until(() => hosted.interactions[0]);
  expect(question.path).toBe('/kit/agent_update.session_ask');
  expect(hosted.turns.map((turn) => idOf(turn, 'session'))).toEqual(['agent-session-1']);
  const turn = idOf(question, 'turn');
  const earlier = { conversation: 'agent-session-1', turn };
  expect(await sent('/kit/turns/start', earlier)).toBe(400);
  expect(await sent('/kit/agent_update', { op: 'conversation_ask', ...earlier })).toBe(404);
  expect([hosted.turns.length, hosted.interactions.length]).toEqual([1, 1]);
});

it('ends a turn failed as exited when its process exits during it, with the parts it had, and logs the exit only on its computer', async () => {
  const hosted = await opened();

  hosted.call({ kind: 'message', text: '@say partial\n@exit 3', first: true });

  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(saved(ended)).toEqual({ parts: [textPart('partial')], failed: 'exited' });
  expect(hosted.kit.stderr()).toMatch(/^kit: Session agent-session-1 turn \S+ failed: the harness exited with 3/m);
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));
});

const FAST_HOLDS = fileURLToPath(new URL('./fast-holds.ts', import.meta.url));

// The harness says nothing for three seconds, ten times the third of a second fast-holds gives every wait longer than a minute, so a Kit that ended a quiet harness on any long wait would have ended it.
const QUIET_MS = 3_000;

it.each(KINDS)('keeps a turn whose %s sends nothing past every long wait the Kit holds, until the harness ends it', async (kind) => {
  const hosted = await hostKit([{ harness: kind }], { environment: { NODE_OPTIONS: `--import=${FAST_HOLDS}` } });
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());

  hosted.call({ kind: 'message', text: `@hold ${QUIET_MS}\n@say done`, first: true });

  expect(await ends(hosted, 1)).toEqual([{ text: 'done' }]);
});

it('opens a session its harness answers only after saying nothing past every long wait the Kit holds but the ten minutes of a start', async () => {
  const hosted = await hostKit([{}], { environment: { NODE_OPTIONS: `--import=${FAST_HOLDS}` } });
  await writeFile(join(hosted.home, 'hold-new'), '');
  hosted.call({ kind: 'open' });
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'session/new'));

  await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
  await rm(join(hosted.home, 'hold-new'));

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
});

it.each(['codex-acp', 'claude-agent-acp'])(
  'ends the %s process when a prompt fails signed out with no turn left running, so the next message resumes the session in a fresh one',
  async (kind) => {
    const hosted = await opened(kind);
    const session = ((await hosted.adapterLog()).find((entry) => entry.method === 'session/new')!.sessionId) as string;

    hosted.call({ kind: 'message', text: '@signedout', first: true });

    expect(await ends(hosted, 1)).toEqual([{ failed: 'signed_out' }]);
    await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));
    hosted.call({ kind: 'message', text: '@say back', first: false, harness_session_id: session });
    expect(await ends(hosted, 2)).toEqual([{ failed: 'signed_out' }, { text: 'back' }]);
    const log = await hosted.adapterLog();
    expect(log.find((entry) => entry.method === 'session/resume')!.params).toMatchObject({ sessionId: session });
    expect(new Set(log.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid)).size).toBe(2);
  },
);

it('sends a message that waited on a prompt the harness failed signed out to a fresh process that resumes the session', async () => {
  const hosted = await opened();
  const release = gated(hosted, 'failing');
  hosted.call({ kind: 'message', text: '@gate failing\n@signedout', first: false });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  hosted.call({ kind: 'message', text: '/review\n@say next', first: false });
  await settle();

  await release();

  expect(await ends(hosted, 2)).toEqual([{ failed: 'signed_out' }, { text: 'next' }]);
  const log = await hosted.adapterLog();
  expect(new Set(log.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid)).size).toBe(2);
});

it.each(KINDS)('continues a turn whose prompt %s fails after it ends the turn inside that turn, which ends once with no failure', async (kind) => {
  const hosted = await opened(kind);
  await failing(hosted, '@fail provider request failed', 1);

  // The prompt fails a tenth of a second after the harness ends its turn, so the failure arrives after the end.
  hosted.call({ kind: 'message', text: '@say partial\n@ended\n@hold 100', first: true });

  await ends(hosted, 1);
  const ended = endedTurns(hosted)[0]!;
  expect(saved(ended)).toEqual({ parts: [textPart('partial'), { type: 'notice', kind: 'retry', text: 'provider request failed (try 1 of 3)' }, textPart('ok')] });
  await settle();
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start').map((turn) => idOf(turn, 'turn'))).toEqual([idOf(ended, 'turn')]);
  expect(endedTurns(hosted)).toHaveLength(1);
});

it("ends a turn failed as a limit when Claude answers its prompt with an exhausted limit, keeps the harness's words as an error notice and keeps the process", async () => {
  const hosted = await opened('claude-agent-acp');
  const limit = "You've hit your weekly limit · resets 11am (UTC)";

  hosted.call({ kind: 'message', text: `@sessionfailure quota_exhausted ${limit}`, first: true });

  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(saved(ended)).toEqual({ parts: [{ type: 'notice', kind: 'error', text: limit }], failed: 'limit' });
  hosted.call({ kind: 'message', text: '@say back', first: false });
  expect(await ends(hosted, 2)).toEqual([{ failed: 'limit' }, { text: 'back' }]);
  const log = await hosted.adapterLog();
  expect(new Set(log.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.pid)).size).toBe(1);
});

async function codexFailing(asks: boolean, failure: string, left: number | null = null): Promise<Received> {
  const hosted = await hostKit([{ harness: 'codex-acp' }], asks ? {} : { node: ['--import', UNASKED_FAILURES] });
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
  await failing(hosted, `@sessionfailure ${failure}`, left);
  hosted.call({ kind: 'message', text: 'go', first: true });
  return until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
}

it("ends a Codex turn failed as an error when its harness fails with an overload at every try, the failure's title its retry and error notices and none of it the Agent's text, where a Kit that does not ask ends it with no failure and the error as its text", async () => {
  const overload = 'Our servers are currently overloaded. Please try again later.';

  const [asked, unasked] = await Promise.all([codexFailing(true, `overloaded ${overload}`), codexFailing(false, `overloaded ${overload}`)]);

  const retries = [1, 2, 3].map((tried) => ({ type: 'notice', kind: 'retry', text: `${overload} (try ${tried} of 3)` }));
  expect(saved(asked)).toEqual({ parts: [...retries, { type: 'notice', kind: 'error', text: overload }], failed: 'error' });
  expect(saved(unasked)).toEqual({ parts: [textPart(`${overload}\n\n`)] });
});

it('ends a Codex turn at a usage limit failed as a limit, where a Kit that does not ask takes it for an error it continues after', async () => {
  const limit = "You've hit your usage limit. Try again at 11:00 AM.";

  const [asked, unasked] = await Promise.all([codexFailing(true, `quota_exhausted ${limit}`, 1), codexFailing(false, `quota_exhausted ${limit}`, 1)]);

  expect(saved(asked)).toEqual({ parts: [{ type: 'notice', kind: 'error', text: limit }], failed: 'limit' });
  expect(saved(unasked)).toEqual({ parts: [textPart(`${limit}\n\n`), { type: 'notice', kind: 'retry', text: 'Internal error (try 1 of 3)' }, textPart('ok')] });
});

it.each(KINDS)('ends a turn failed when %s refuses its prompt, with the explanation it gave or none', async (kind) => {
  const hosted = await opened(kind);

  hosted.call({ kind: 'message', text: '@refusal', first: true });
  await ends(hosted, 1);
  hosted.call({ kind: 'message', text: '@say I cannot help with that.\n@refusal', first: false });

  await ends(hosted, 2);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end').map(saved)).toEqual([
    { parts: [], failed: 'refused' },
    { parts: [textPart('I cannot help with that.')], failed: 'refused' },
  ]);
});

it.each(KINDS)("ends a turn failed as signed out when %s answers its prompt that it needs a sign-in, its words as the turn's error notice", async (kind) => {
  const hosted = await opened(kind);

  hosted.call({ kind: 'message', text: '@say partial\n@signedout', first: true });

  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(saved(ended)).toEqual({
    parts: [
      textPart('partial'),
      { type: 'notice', kind: 'error', text: 'Authentication required' },
    ],
    failed: 'signed_out',
  });
  expect(hosted.kit.stderr()).toMatch(/^kit: Session agent-session-1 turn \S+ failed: Authentication required/m);
});

it('ends a turn when Claude answers its prompt without an end notice, as it does for a local command', async () => {
  const hosted = await opened('claude-agent-acp');

  hosted.call({ kind: 'message', text: '@say local output\n@answer', first: true });

  expect(await ends(hosted, 1)).toEqual([{ text: 'local output' }]);
});

it.each(KINDS)('reports a turn the harness starts by itself like any other, its start naming no message where the prompted one names its own, and ends it when %s ends it', async (kind) => {
  const hosted = await opened(kind);

  // The harness starts its own turn half a second after the prompted one ends, so the two stay apart.
  hosted.call({ kind: 'message', text: '@later 500 by itself', first: true });
  const prompted = lastMessage();

  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: 'by itself' }]);
  const starts = hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
  const finished = hosted.turns.filter((turn) => turn.path === '/kit/turns/end');
  expect(starts.map((turn) => idOf(turn, 'turn'))).toEqual(finished.map((turn) => idOf(turn, 'turn')));
  expect(starts.map((turn) => without(turn, 'session', 'turn'))).toEqual([{ message_id: prompted }, {}]);
});

it("returns a message's Result only once House has answered the start of the turn its prompt opens, and names no message in the start of a turn a steered one joins", async () => {
  const hosted = await opened();
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  hosted.house.route('POST', '/kit/turns/start', async (request) => {
    hosted.turns.push(request);
    await answered;
    return { body: {} };
  });
  const release = gated(hosted, 'first');

  hosted.call({ kind: 'message', text: '@gate first\n@say first', first: false });
  const first = lastCall();
  const prompted = lastMessage();
  await until(async () => (await prompts(hosted)).length === 1);
  await settle();

  expect(hosted.results.map((result) => idOf(result, 'call'))).not.toContain(first);
  answer();
  expect(await hosted.result(first)).toEqual({});
  hosted.call({ kind: 'message', text: '@say steered', first: false });
  expect(await hosted.result(lastCall())).toEqual({});
  await release();
  expect(await ends(hosted, 1)).toEqual([{ text: 'steeredfirst' }]);
  const starts = hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
  expect(starts.map((turn) => without(turn, 'session', 'turn'))).toEqual([{ message_id: prompted }]);
});

it.each(KINDS)('reports a turn %s starts by itself when it starts it, before it writes any text', async (kind) => {
  const hosted = await opened(kind);

  // The harness starts its own turn half a second after the prompted one ends, so the two stay apart.
  hosted.call({ kind: 'message', text: '@later 500', first: true });

  expect(await ends(hosted, 2)).toEqual([{ text: '' }, { text: '' }]);
});

it('writes no part operation while nobody watches, and still reports the turn start, its question and its finished parts', async () => {
  const hosted = await opened();

  hosted.call({ kind: 'message', text: '@say Hello\n@tool Read the file\n@ask', first: true });
  const question = await until(() => hosted.interactions[0]);
  hosted.call({
    kind: 'answer',
    interaction_id: (question.body as { interaction_id: string }).interaction_id,
    response: { action: 'accept', content: { size: 'small' } },
  });

  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(partsOf(ended)).toEqual([
    textPart('Hello'),
    { type: 'counts', commands: 0, edited: 0, other: 1, added: 0, removed: 0, failed: 0 },
    textPart(/accept/),
  ]);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toHaveLength(1);
  expect(operations(hosted)).toEqual([]);
});

it('writes the operations so far once when the owner becomes watched mid-turn, then each new one, and none once watching stops, each text with the time the turn ends with', async () => {
  const hosted = await opened();
  const release = gated(hosted, 'second');
  const stopAgain = gated(hosted, 'third');
  hosted.call({ kind: 'message', text: '@say one\n@tool Read it\n@gate second\n@say two\n@gate third\n@say three', first: true });
  const turn = idOf(await until(() => hosted.turns.find((report) => report.path === '/kit/turns/start')), 'turn');
  await settle();
  expect(operations(hosted)).toEqual([]);

  hosted.watch(true);
  await until(() => operations(hosted).length === 2);
  hosted.watch(true);
  await release();
  await until(() => operations(hosted).length === 3);
  hosted.watch(false);
  await stopAgain();

  expect(await ends(hosted, 1)).toEqual([{ text: 'onetwothree' }]);
  expect(operations(hosted)).toEqual([
    written(turn, { op: 'start', index: 0, part: textPart('one') }),
    written(turn, { op: 'start', index: 1, part: { type: 'counts', commands: 0, edited: 0, other: 1, added: 0, removed: 0, failed: 0 } }),
    written(turn, { op: 'start', index: 2, part: textPart('two') }),
  ]);
  const [one, counts, two] = operations(hosted).map(partWritten);
  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([one, counts, { ...two, text: 'twothree' }]);
});

it.each(KINDS)("posts each text of a %s turn with the time its first words arrived, the note's before the answer's, whatever it appends to it later, and the command between them with none", async (kind) => {
  const hosted = await opened(kind);
  hosted.watch(true);
  const release = gated(hosted, 'answer');
  const releaseRest = gated(hosted, 'rest');
  const call = { toolCallId: 'call-list', kind: 'execute', _meta: { claudeCode: { toolName: 'Bash' } } };
  const script = [
    '@note Reading the plan',
    emit('session/update', { update: { sessionUpdate: 'tool_call', title: 'ls', status: 'pending', ...call } }),
    emit('session/update', { update: { sessionUpdate: 'tool_call_update', status: 'completed', ...call } }),
    '@gate answer',
    '@say The plan',
    '@gate rest',
    '@say  is read.',
  ];

  const asked = Date.now();
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });
  await until(() => operations(hosted).length === 4);
  const called = Date.now();
  await release();
  await until(() => operations(hosted).length === 5);
  const answered = Date.now();
  await releaseRest();
  await ends(hosted, 1);

  const parts = partsOf(endedTurns(hosted)[0]!);
  expect(parts).toEqual([
    textPart('Reading the plan'),
    { type: 'counts', commands: 1, edited: 0, other: 0, added: 0, removed: 0, failed: 0 },
    textPart('The plan is read.'),
  ]);
  const [note, answer] = parts.flatMap((part) => (part.type === 'text' ? [Date.parse(part.at!)] : []));
  const order = [asked, note!, called, answer!, answered];
  expect(order).toEqual(order.toSorted((one, other) => one - other));
});

it("writes the running turn's operations so far once on a Kit connection that reopens watched, its text with the time it had before, and none on one that reopens unwatched", async () => {
  const hosted = await opened();
  hosted.watch(true);
  const release = gated(hosted, 'later');
  hosted.call({ kind: 'message', text: '@say one\n@gate later\n@say  two', first: true });
  const first = await until(() => operations(hosted)[0]);
  const turn = first.turn_id;

  hosted.house.connections.at(-1)!.close(1001, 'shutting_down');
  const unwatched = await until(() => hosted.house.connections[1]);
  await settle();
  expect(operations(hosted, unwatched)).toEqual([]);
  unwatched.close(1001, 'shutting_down');
  const watched = await until(() => hosted.house.connections[2]);
  hosted.watch(true);
  await until(() => operations(hosted, watched)[0]);
  await release();

  expect(await ends(hosted, 1)).toEqual([{ text: 'one two' }]);
  expect(operations(hosted, watched)).toEqual([
    written(turn, { op: 'start', index: 0, part: textPart('one') }),
    written(turn, { op: 'append', index: 0, text: ' two' }),
  ]);
  expect(operations(hosted, watched)[0]).toEqual(first);
  expect(partsOf(endedTurns(hosted)[0]!)).toEqual([{ ...partWritten(first), text: 'one two' }]);
});

it("writes each operation of a turn as it happens, before House answers the turn's start report, so a turn that ends at once streams its text", async () => {
  const hosted = await opened();
  hosted.watch(true);
  let admit!: () => void;
  const admitted = new Promise<void>((resolve) => {
    admit = resolve;
  });
  onTestFinished(admit);
  hosted.house.route('POST', '/kit/turns/start', async (request) => {
    await admitted;
    hosted.turns.push(request);
    return { body: {} };
  });

  hosted.call({ kind: 'message', text: '@say one\n@tool Read the plan\n@say  two', first: true });
  await until(() => operations(hosted).length === 3);
  expect(hosted.turns).toEqual([]);
  admit();

  expect(await ends(hosted, 1)).toEqual([{ text: 'one two' }]);
  const turn = idOf(hosted.turns[0]!, 'turn');
  expect(operations(hosted)).toEqual([
    written(turn, { op: 'start', index: 0, part: textPart('one') }),
    written(turn, { op: 'start', index: 1, part: { type: 'counts', commands: 0, edited: 0, other: 1, added: 0, removed: 0, failed: 0 } }),
    written(turn, { op: 'start', index: 2, part: textPart(' two') }),
  ]);
});

it('calls restarted before it opens its Kit connection', async () => {
  const hosted = await hostKit();

  const order = hosted.house.requests.map((request) => request.path);
  expect(order.indexOf('/kit/kits/report-restart')).toBeGreaterThanOrEqual(0);
  expect(order.indexOf('/kit/kits/report-restart')).toBeLessThan(order.indexOf('/kit/stream'));
});

function reported(hosted: Hosted): string[] {
  return hosted.turns.map((turn) => turn.path.split('/').at(-1)!);
}

function fastReports(): { environment: Record<string, string> } {
  return { environment: { NODE_OPTIONS: `--import=${FAST_REPORTS}` } };
}

it.each([false, true])('reports a working run at most once a period, watched %s, between its start and its end', async (watched) => {
  const hosted = await hostKit([{}], fastReports());
  hosted.watch(watched);
  hosted.starts.push({ run: true });
  const arrivals: number[] = [];
  hosted.activity = () => {
    arrivals.push(Date.now());
    return { body: {} };
  };
  const working = Array.from({ length: 40 }, (_, index) => `@say ${index}\n@hold 50`).join('\n');

  hosted.call({ kind: 'message', text: working, first: true });

  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  await settle();
  const order = reported(hosted);
  expect(arrivals.length).toBeGreaterThanOrEqual(2);
  for (const [index, arrival] of arrivals.entries()) {
    if (index > 0) expect(arrival - arrivals[index - 1]!).toBeGreaterThanOrEqual(300);
  }
  expect(order[0]).toBe('start');
  expect(order.at(-1)).toBe('end');
  expect(order.filter((event) => event === 'report')).toHaveLength(arrivals.length);
});

it('reports a run only when its harness did something, so a run that stopped is reported no more', async () => {
  const hosted = await hostKit([{}], fastReports());
  hosted.starts.push({ run: true });

  hosted.call({ kind: 'message', text: '@hold 500\n@say one\n@hold 1500\n@say two\n@hold 500', first: true });

  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  await settle();
  expect(reported(hosted)).toEqual(['start', 'report', 'report', 'end']);
});

it('reports nothing of a Session House does not name a run, as a House that predates the report never does', async () => {
  const hosted = await hostKit([{}], fastReports());

  hosted.call({ kind: 'message', text: '@hold 500\n@say one\n@hold 500\n@say two\n@hold 500\n@say three', first: true });

  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  await settle();
  expect(reported(hosted)).toEqual(['start', 'end']);
});

it('stops reporting with the run, so a later turn of its Session is not reported', async () => {
  const hosted = await hostKit([{}], fastReports());
  hosted.starts.push({ run: true });
  hosted.call({ kind: 'message', text: '@hold 500\n@say one', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));

  hosted.call({ kind: 'message', text: '@hold 500\n@say two\n@hold 500\n@say three', first: false });

  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/end').length === 2);
  await settle();
  expect(reported(hosted)).toEqual(['start', 'report', 'end', 'start', 'end']);
});

it('never lets a report overtake the end of its turn', async () => {
  const hosted = await hostKit([{}], fastReports());
  hosted.starts.push({ run: true });
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  hosted.activity = async () => {
    await answered;
    return { body: {} };
  };

  hosted.call({ kind: 'message', text: '@hold 500\n@say one\n@say two', first: true });

  await until(() => reported(hosted).includes('report'));
  await settle();
  expect(reported(hosted)).toEqual(['start', 'report']);
  answer();
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(reported(hosted)).toEqual(['start', 'report', 'end']);
});

it('lets a question behind a report House does not take reach House while the turn runs', async () => {
  const hosted = await hostKit([{}], fastReports());
  hosted.starts.push({ run: true });
  hosted.activity = () => ({ status: 404, body: { message: 'Not Found' } });

  hosted.call({ kind: 'message', text: '@hold 500\n@say one\n@ask', first: true });

  await until(() => hosted.interactions[0]);
  expect(reported(hosted)).toEqual(['start', 'report']);
});

it.each([
  ['at once', []],
  ['after answers that it is busy and one that never came', [{ drop: true }, ...Array<Answer>(20).fill(askedAgain('house_unavailable', 503))]],
])('goes on with a chat’s later reports once House failed ten times on one turn’s end, %s, and asks for that end until House has stored it', async (_, uncounted: Answer[]) => {
  const hosted = await hostKit();
  const before = [...uncounted];
  let stores = false;
  let asked = 0;
  answersEnds(hosted, (request) => {
    if (stores || !isDeepStrictEqual(outcome(request.body), { text: 'one' })) return undefined;
    asked++;
    return before.shift() ?? UNSTORED;
  });
  let askedBefore = 0;
  hosted.house.route('POST', '/kit/turns/start', (request) => {
    hosted.turns.push(request);
    askedBefore = asked;
    return { body: {} };
  });

  hosted.call({ kind: 'message', text: '@say one', first: true });
  await until(() => asked > 0);
  hosted.call({ kind: 'message', text: '@say two', first: false });

  expect(await ends(hosted, 1)).toEqual([{ text: 'two' }]);
  expect(askedBefore).toBeGreaterThanOrEqual(uncounted.length + 10);
  expect(reported(hosted)).toEqual(['start', 'start', 'end']);
  const still = asked;
  await until(() => asked > still);
  stores = true;
  expect(await ends(hosted, 2)).toEqual([{ text: 'two' }, { text: 'one' }]);
  await settle();
  expect(reported(hosted)).toEqual(['start', 'start', 'end', 'end']);
});

it.each([
  ['the start', '/kit/turns/start', '@say one', ['end']],
  ['a question', '/kit/agent_update.session_ask', '@say one\n@ask', ['start', 'end']],
])('asks House ten times for %s it fails on, and then reports the turn’s end', async (_what, path, text, taken) => {
  const hosted = await hostKit();
  let asked = 0;
  hosted.house.route('POST', path, () => {
    asked++;
    return UNSTORED;
  });

  hosted.call({ kind: 'message', text, first: true });

  const end = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(partsOf(end)[0]).toEqual(textPart('one'));
  expect(asked).toBe(10);
  expect(reported(hosted)).toEqual(taken);
});

it('sends House no question its harness withdrew while it waited behind an earlier report', async () => {
  const hosted = await hostKit();
  const start = Promise.withResolvers<void>();
  hosted.house.route('POST', '/kit/turns/start', async () => {
    await start.promise;
    return { body: {} };
  });
  let asked = 0;
  hosted.house.route('POST', '/kit/agent_update.session_ask', () => {
    asked++;
    return { body: {} };
  });

  hosted.call({ kind: 'message', text: '@say one\n@abandon 200\n@say two', first: true });
  await until(async () => (await hosted.adapterLog()).some((entry) => entry.abandoned === 'cancelled'));
  start.resolve();

  expect(await ends(hosted, 1)).toEqual([{ text: 'onetwo' }]);
  expect(asked).toBe(0);
});

it("sends House no second time a question its harness withdrew after House failed on it, and the turn's end at once", async () => {
  const hosted = await hostKit();
  let asked = 0;
  hosted.house.route('POST', '/kit/agent_update.session_ask', () => {
    asked++;
    return askedAgain('internal_error', 500, 20);
  });

  hosted.call({ kind: 'message', text: '@say one\n@abandon 500\n@say two', first: true });

  expect(await ends(hosted, 1)).toEqual([{ text: 'onetwo' }]);
  expect(asked).toBe(1);
});

it.each([
  ['retryable', { status: 503, body: { error: { code: 'unavailable', retryable: true } } }],
  ['unknown to House', { status: 404, body: { message: 'Not Found' } }],
])('still ends a turn whose report House answered as %s', async (_, refused) => {
  const hosted = await hostKit([{}], fastReports());
  hosted.starts.push({ run: true });
  hosted.activity = () => refused;

  hosted.call({ kind: 'message', text: '@hold 500\n@say one\n@say done', first: true });

  const ended = await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  expect(outcome(ended.body)).toEqual({ text: 'onedone' });
});
