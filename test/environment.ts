import { SESSION_GIT_HEADER, type DesiredAgentRoute, type KitCall, type KitCallOf, type KitRunState, type KitSkills } from '@agentshouse/kit-wire';
import { isTurn, isTurnBackground, type PartOf } from '@agentshouse/session-content';
import { agentInstructions } from '@agentshouse/skills';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished } from 'vitest';
import { HARNESSES } from '../src/harnesses.ts';
import { BINS, placeUserHarness, updatesRun } from './harness.ts';
import { type Answer, certificate, idOf, startHouse, until, without, type House, type KitConnection, type Received } from './double.ts';
import { accountOf, alive, fakeBin, runKit, stop, temporaryDirectory, temporaryHome, type KitRun } from './kit.ts';
import { placeAdapter } from './adapters.ts';
import { listed } from './listing.ts';
import { MISMATCH, startStore, type Store } from './store.ts';

const KIT_PACKAGE = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  peerDependencies: Record<string, string>;
};

export const LOGIN_SHELL = { SHELL: '/bin/sh' };

export const MOVED_CLOCK = ['./fast-intervals.ts', './moved-clock.ts'].flatMap((module) => ['--import', fileURLToPath(new URL(module, import.meta.url))]);

export function userBin(home: string): string {
  return join(home, 'user-bin');
}

export async function placeUserHarnesses(home: string): Promise<void> {
  for (const kind of Object.keys(BINS)) placeUserHarness(userBin(home), kind);
  await writeFile(join(accountOf(home), '.profile'), `PATH="${userBin(home)}:${join(home, 'bin')}:$PATH"\n`);
}

export function releasePrefix(home: string): string {
  return join(home, 'kit');
}

export async function placeRelease(home: string): Promise<{ HOUSE_KIT_PREFIX: string }> {
  const prefix = releasePrefix(home);
  await mkdir(prefix, { recursive: true });
  await writeFile(join(prefix, 'current'), `${KIT_PACKAGE.version}\n`);
  for (const [kind, { adapter }] of Object.entries(HARNESSES)) {
    if (adapter !== null) placeAdapter(join(prefix, 'releases', KIT_PACKAGE.version, 'adapters', kind), kind, KIT_PACKAGE.peerDependencies[adapter.package]!);
  }
  return { HOUSE_KIT_PREFIX: prefix };
}

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export class ProtocolRefusal extends Error {
  readonly status: number;
  readonly error: { code: number; message: string; data: { code: string; retryable: boolean; retry_after?: number } };
  readonly headers: Record<string, string>;

  constructor(status: number, error: ProtocolRefusal['error'], headers: Record<string, string> = {}) {
    super(error.message);
    this.status = status;
    this.error = error;
    this.headers = headers;
  }
}

export type ToolAnswer = (args: Record<string, unknown>, request: Received) => ToolResult | null | Promise<ToolResult | null>;

export function shelled(stdout: string, exit = 0, stderr: string[] = []): ToolResult {
  const text = [
    ...(exit === 0 ? [] : [`exit: ${exit}`]),
    ...stderr.map((line) => `stderr: ${line}`),
    ...(stdout === '' ? [] : [stdout]),
  ];
  return { content: [{ type: 'text', text: text.join('\n') }] };
}

export interface McpCall {
  method: string;
  params: { name?: string; arguments?: Record<string, unknown>; _meta: Record<string, unknown> };
}

export type Engine = Pick<KitCallOf<'open'>, 'harness' | 'api_key' | 'provider' | 'model' | 'effort'>;

export type AgentOverrides = Partial<DesiredAgentRoute & Omit<Engine, 'effort'>> & { effort?: string | null };

export const ENGINE: Engine = { harness: 'codex-acp', model: 'session-model', effort: 'session-effort' };

const STARTING_CALLS = new Set(['open', 'message', 'answer']);

export function roleOf(agent: string): string {
  return `# ${agent}’s role description\n\n${agent} keeps the Room’s plans.`;
}

export function headOf(agent: string, workspace?: string): string {
  return [roleOf(agent), agentInstructions(workspace).join('\n')].join('\n\n');
}

export async function signIn(home: string, ...harnesses: string[]): Promise<void> {
  await mkdir(join(home, 'signed-in'), { recursive: true });
  for (const harness of harnesses) await writeFile(join(home, 'signed-in', harness), '');
}

export interface Hosting {
  tls?: boolean;
  environment?: Record<string, string>;
  node?: string[];
  home?: string;
  skills?: KitSkills;
  workspace?: string;
  tools?: Record<string, ToolAnswer>;
  prepare?: (home: string) => Promise<void>;
  untilIdle?: boolean;
  signedIn?: boolean;
  folders?: boolean;
}

export interface Hosted {
  house: House;
  home: string;
  workspace: string;
  environment: Record<string, string>;
  node: string[] | undefined;
  kit: KitRun;
  connection: KitConnection;
  workingDirectory: string;
  agentFolder: string;
  results: Received[];
  turns: Received[];
  background: Received[];
  backgroundKept: () => Answer | Promise<Answer>;
  processEnds: Received[];
  processEnded: () => Answer | Promise<Answer>;
  keeps: Received[];
  starts: Record<string, unknown>[];
  activity: () => Answer | Promise<Answer>;
  interactions: Received[];
  images: Received[];
  finishes: Received[];
  transcripts: Received[];
  transcribed: (request: Received) => Answer | Promise<Answer>;
  store: Store;
  idles: number[];
  mcp: Received[];
  tools: Record<string, ToolAnswer>;
  reports: Record<string, unknown>[];
  engines: Map<string, Engine>;
  call(fields: Record<string, unknown>): void;
  watch(watching: boolean): void;
  idleEnd(seconds: number): void;
  restart(stopped?: () => Promise<void>): Promise<void>;
  refresh(): void;
  result(callId: string): Promise<unknown>;
  adapterLog(): Promise<Record<string, unknown>[]>;
}

export async function clocked(): Promise<{ shift: (by: number) => Promise<void>; hosting: Hosting }> {
  const directory = await temporaryDirectory();
  const file = join(directory, 'clock-shift');
  const shift = async (by: number) => {
    await writeFile(join(directory, 'clock-shift.next'), String(by));
    await rename(join(directory, 'clock-shift.next'), file);
  };
  return { shift, hosting: { environment: { KIT_CLOCK_SHIFT: file }, node: MOVED_CLOCK } };
}

const IMAGE_PART_BYTES = 32;

export const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Agent',
  GIT_AUTHOR_EMAIL: 'agent@example.com',
  GIT_COMMITTER_NAME: 'Agent',
  GIT_COMMITTER_EMAIL: 'agent@example.com',
};

let calls = 0;

interface Sent {
  id: string;
  at: number;
}

function busy({ turn, secret, background }: Record<string, unknown>): boolean {
  return background !== false || turn === 'running' || (turn === 'asking' && secret === true);
}

// When the Kit came to rest, as House sees it: its start-up done, each call sent answered, and no Session it runs at work.
function restsOf(home: string, house: House, kinds: readonly string[], sent: readonly Sent[]): number[] {
  const rests: number[] = [];
  let started: Received | undefined;
  let updated = 0;
  let rested = 0;
  let worked = 0;
  let since = 0;
  const startedUp = (at: number): boolean => {
    const report = house.requests.findLast((request) => request.path === '/kit/agents/report' && request.at >= at)?.body as { agents: { kind: string; release: string | null; installing?: true }[] } | undefined;
    const ended = updatesRun(home).slice(updated).filter((update) => update.ended === true || (update.held === true && !alive(update.pid!))).map((update) => update.kind);
    return kinds.every((kind) => {
      const agent = report?.agents.find((reported) => reported.kind === kind);
      return agent !== undefined && agent.installing === undefined && (agent.release === null || ended.includes(kind));
    });
  };
  // A rest of a tenth of a second is none between two reports of one step, and looking every twenty milliseconds misses no rest a spec waits for.
  const look = setInterval(() => {
    const restarts = house.requests.filter((request) => request.path === '/kit/kits/report-restart');
    const restart = restarts.at(-1);
    if (restart === undefined) return;
    if (restart !== started) updated = updatesRun(home).length;
    started = restart;
    const activities = house.connections.flatMap(({ at, oneWayCalls }) => oneWayCalls.filter(({ type }) => type === 'activity').map((activity) => ({ at, activity })));
    const last = new Map(activities.filter(({ at }) => at >= restart.at).map(({ activity }) => [activity.session_id, activity]));
    const answered = new Set(house.requests.filter((request) => request.path === '/kit/kit-calls/results/return').map((request) => idOf(request, 'call')));
    const work = restarts.length + sent.length + activities.filter(({ activity }) => busy(activity)).length;
    const resting = [...last.values()].every((activity) => !busy(activity)) && sent.every(({ id, at }) => at < restart.at || answered.has(id)) && startedUp(restart.at);
    if (!resting || work !== worked) since = Date.now();
    worked = work;
    if (work === rested || !resting || Date.now() - since < 100) return;
    rested = work;
    rests.push(Date.now());
  }, 20);
  onTestFinished(() => clearInterval(look));
  return rests;
}

export async function hostKit(agents: AgentOverrides[] = [{}], hosting: Hosting = {}): Promise<Hosted> {
  const house = await startHouse(hosting.tls ? certificate() : undefined);
  const home = hosting.home ?? (await temporaryHome());
  onTestFinished(async () => {
    for (const log of ['adapter.log', 'login.log']) {
      const lines = (await readFile(join(home, log), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
      for (const line of lines) {
        const { pid, spawned, clean, server, background, held, appServer, lingering } = JSON.parse(line) as Record<string, number | undefined>;
        for (const target of [pid, spawned, clean, server, background, held, appServer, lingering]) if (target !== undefined) stop(target);
      }
    }
  });
  const workspace = hosting.workspace ?? join(accountOf(home), 'house');
  const workingDirectory = join(workspace, 'sessions', 'agent-session-1');
  const agentFolder = join(workspace, 'agents', 'agent-1');
  await writeFile(
    join(home, 'credential.json'),
    JSON.stringify({ house: house.origin, environment: 'environment-one', credential: 'ahk_held' }),
  );
  if (hosting.home === undefined || hosting.skills !== undefined || hosting.workspace !== undefined) {
    const held = JSON.parse(await readFile(join(home, 'kit.json'), 'utf8').catch(() => '{}')) as Record<string, unknown>;
    await writeFile(
      join(home, 'kit.json'),
      JSON.stringify({ ...held, skills: hosting.skills ?? [], ...(hosting.workspace === undefined ? {} : { workspace: hosting.workspace }) }),
    );
  }
  const engines = new Map<string, Engine>();
  const resolved = agents.map((agent, index): DesiredAgentRoute => {
    const { harness = ENGINE.harness, api_key, provider, model = ENGINE.model, effort = ENGINE.effort, ...route } = agent;
    const agentId = route.agent_id ?? `agent-${index + 1}`;
    engines.set(agentId, { harness, model, ...(api_key === undefined ? {} : { api_key }), ...(provider === undefined ? {} : { provider }), ...(effort === null ? {} : { effort }) });
    return { agent_id: agentId, ...route };
  });
  const kinds = [...new Set([...engines.values()].map((engine) => engine.harness))];
  const placed = await placeRelease(home);
  await placeUserHarnesses(home);
  await hosting.prepare?.(home);
  const results: Received[] = [];
  const turns: Received[] = [];
  const background: Received[] = [];
  const interactions: Received[] = [];
  const images: Received[] = [];
  const finishes: Received[] = [];
  const transcripts: Received[] = [];
  const store = await startStore(hosting.tls ? certificate() : undefined);
  const sent: Sent[] = [];
  const idles = restsOf(home, house, kinds, sent);
  const mcp: Received[] = [];
  const tools: Record<string, ToolAnswer> = {
    shell: (args) => shelled('', 1, [`cat: path_not_found ${String(args.command).replace(/^cat /u, '')}`]),
    ...hosting.tools,
  };
  house.route('POST', '/', async (request) => {
    mcp.push(request);
    const message = request.body as { id: number } & McpCall;
    const name = message.params.name!;
    const answer = tools[name] ?? (() => ({ content: [{ type: 'text', text: `${name} answered` }] }));
    let result: ToolResult | { tools: unknown[] } | null;
    try {
      result = message.method === 'tools/list' ? listed(message.params) : await answer(message.params.arguments ?? {}, request);
    } catch (error) {
      if (!(error instanceof ProtocolRefusal)) throw error;
      return { status: error.status, headers: error.headers, body: { jsonrpc: '2.0', id: message.id, error: error.error } };
    }
    return result === null ? { drop: true } : { body: { jsonrpc: '2.0', id: message.id, result } };
  });
  house.route('POST', '/kit/kits/report-restart', () => ({ body: {} }));
  house.route('POST', '/kit/local-copies/selection/read', () => ({ body: { local_copy: { rooms: [] } } }));
  const reports: Record<string, unknown>[] = [];
  const processEnds: Received[] = [];
  house.route('POST', '/kit/agents/desired/list', () => ({ body: { agents: kinds, routes: resolved } }));
  house.route('POST', '/kit/agents/report', (request) => {
    reports.push(request.body as Record<string, unknown>);
    return { body: {} };
  });
  house.route('POST', '/kit/kit-calls/results/return', (request) => {
    results.push(request);
    return { body: {} };
  });
  house.route('POST', '/kit/turns/start', (request) => {
    turns.push(request);
    return { body: hosted.starts.shift() ?? {} };
  });
  house.route('POST', '/kit/turns/end', (request) => {
    const { content } = request.body as { content: unknown };
    if (isTurnBackground(content)) {
      background.push(request);
      return hosted.backgroundKept();
    }
    turns.push(request);
    return isTurn(content) ? { body: {} } : { status: 400, body: { error: { code: 'invalid_request', message: 'the content is no Session content', retryable: false } } };
  });
  house.route('POST', '/kit/processes/end', (request) => {
    processEnds.push(request);
    return hosted.processEnded();
  });
  const keeps: Received[] = [];
  house.route('POST', '/kit/waits/keep', (request) => {
    keeps.push(request);
    return { body: {} };
  });
  house.route('POST', '/kit/turns/activity/report', (request) => {
    turns.push(request);
    return hosted.activity();
  });
  house.route('POST', '/kit/agent_update.session_ask', (request) => {
    interactions.push(request);
    return { body: {} };
  });
  house.route('POST', '/kit/turns/images/declare', (request) => {
    images.push(request);
    const { bytes, sha256 } = request.body as { bytes: number; sha256: string };
    return { body: store.declare({ bytes, sha256, path: `version-${images.length}` }, IMAGE_PART_BYTES) };
  });
  house.route('POST', '/kit/uploads/finish', async (request) => {
    finishes.push(request);
    const { upload, part_sha256 } = request.body as { upload: string; part_sha256: unknown };
    const finished = await store.finish(upload, part_sha256);
    if ('mismatch' in finished) return { status: 409, body: { error: { code: 'upload_mismatch', message: MISMATCH, retryable: false } } };
    return { body: finished };
  });
  house.route('POST', '/kit/agent_update.transcript_make', (request) => {
    transcripts.push(request);
    return hosted.transcribed(request);
  });
  const environment = {
    HOME: accountOf(home),
    ...placed,
    PATH: await fakeBin(home),
    ...LOGIN_SHELL,
    ...GIT_IDENTITY,
    ...(hosting.tls ? { NODE_EXTRA_CA_CERTS: certificate().path } : {}),
    ...hosting.environment,
  };
  const kit = runKit(['resident'], environment, hosting.node);
  const connection = await until(() => house.connections[0]);
  await until(() => house.requests.find((request) => request.path === '/kit/local-copies/selection/read'));
  if (hosting.folders !== false) for (const folder of [workingDirectory, ...resolved.map(({ agent_id }) => join(workspace, 'agents', agent_id))]) await mkdir(folder, { recursive: true });
  const hosted: Hosted = {
    house,
    home,
    workspace,
    environment,
    node: hosting.node,
    kit,
    connection,
    workingDirectory,
    agentFolder,
    results,
    turns,
    background,
    backgroundKept: () => ({ body: {} }),
    processEnds,
    processEnded: () => ({ body: {} }),
    keeps,
    interactions,
    images,
    finishes,
    transcripts,
    transcribed: () => ({ body: { outcome: 'none' } }),
    store,
    idles,
    mcp,
    tools,
    reports,
    engines,
    starts: [],
    activity: () => ({ body: {} }),
    watch: (watching) => house.connections.at(-1)!.send({ type: 'watching', watching }),
    idleEnd: (seconds) => house.connections.at(-1)!.send({ type: 'idle_end', seconds }),
    restart: async (stopped = async () => {}) => {
      const opened = house.connections.length;
      const idled = idles.length;
      stop(hosted.kit.pid);
      await hosted.kit.exited;
      await stopped();
      hosted.kit = runKit(['resident'], environment, hosting.node);
      await until(() => house.connections.length > opened);
      await until(() => idles.length > idled);
    },
    refresh: () => house.connections.at(-1)!.send({ type: 'work_available', subject: 'agents' }),
    call: (fields) => {
      calls++;
      const engine = STARTING_CALLS.has(String(fields.kind)) ? (engines.get(String(fields.agent_id ?? 'agent-1')) ?? ENGINE) : {};
      sent.push({ id: String(fields.input_id ?? `call-${calls}`), at: Date.now() });
      house.connections.at(-1)!.send({
        type: 'input',
        input_id: `call-${calls}`,
        session_id: 'agent-session-1',
        agent_id: 'agent-1',
        harness_session_id: null,
        ...(fields.kind === 'message' ? { message_id: `message-${calls}`, head: null } : {}),
        ...(fields.kind === 'open' ? { room_ref: null, name: String(fields.session_id ?? 'agent-session-1') } : {}),
        ...engine,
        ...fields,
      } as KitCall);
    },
    result: async (callId) =>
      without(
        await until(
          () => results.find((result) => idOf(result, 'call') === callId),
          // The result follows the start of the harness double and its session, which can exceed ten seconds under constrained CPU.
          45_000,
        ),
        'call',
      ),
    adapterLog: async () => {
      try {
        const log = await readFile(join(home, 'adapter.log'), 'utf8');
        return log
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      } catch {
        return [];
      }
    },
  };
  if (hosting.untilIdle !== false) await until(() => idles[0]);
  if (hosting.signedIn !== false) await signIn(home, ...Object.keys(BINS));
  return hosted;
}

export async function macOS(home: string): Promise<Record<string, string>> {
  const bin = join(home, 'macos');
  await mkdir(bin);
  await writeFile(join(bin, 'ps'), `#!/bin/sh\nexec env -u NODE_OPTIONS ${process.execPath} ${fileURLToPath(new URL('./ps.ts', import.meta.url))} "$@"\n`);
  await writeFile(join(bin, 'sw_vers'), '#!/bin/sh\n[ "$*" = -productVersion ] && echo 27.0.1\n');
  await writeFile(join(bin, 'pmset'), '#!/bin/sh\n[ "$*" = "-g batt" ] && echo "Now drawing from Battery Power: InternalBattery-0"\n');
  await Promise.all(['ps', 'sw_vers', 'pmset'].map((tool) => chmod(join(bin, tool), 0o755)));
  return {
    PATH: `${bin}:${join(home, 'bin')}:${process.env.PATH}`,
    NODE_OPTIONS: `--import=${fileURLToPath(new URL('./darwin.ts', import.meta.url))}`,
  };
}

export async function hostMac(agents: AgentOverrides[] = [{}]): Promise<Hosted> {
  const home = await temporaryHome();
  return hostKit(agents, { home, skills: [], environment: await macOS(home) });
}

export function restartReports(house: House): unknown[] {
  return house.requests.filter((request) => request.path === '/kit/kits/report-restart').map((request) => request.body);
}

export function outcome(body: unknown): { text: string } | { failed: string } {
  const ended = body as { content: { parts: { type: string; text?: string }[] }; failed?: string };
  if (ended.failed !== undefined) return { failed: ended.failed };
  return { text: ended.content.parts.flatMap((part) => (part.type === 'text' ? [part.text!] : [])).join('') };
}

export function askedAgain(code: string, status: number, seconds = 0.01): Answer {
  return { status, body: { error: { code, message: `${code}: House did not take it`, retry_after: seconds, retryable: true } } };
}

export const UNSTORED = askedAgain('internal_error', 500);

export function answersEnds(hosted: Hosted, refused: (request: Received) => Answer | undefined): void {
  hosted.house.route('POST', '/kit/turns/end', (request) => {
    const answer = refused(request);
    if (answer !== undefined) return answer;
    (isTurnBackground((request.body as { content: unknown }).content) ? hosted.background : hosted.turns).push(request);
    return { body: {} };
  });
}

export function textPart(text: string | RegExp): PartOf<'text'> {
  return {
    type: 'text',
    text: typeof text === 'string' ? text : expect.stringMatching(text),
    at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/),
  };
}

export function emit(method: string, params: Record<string, unknown>, session = '$SESSION'): string {
  return `@emit ${JSON.stringify({ method, params: { sessionId: session, ...params } })}`;
}

export const BACKGROUND_WAITED = '019a0000-0000-7000-8000-000000000b09';

export type TellWaited = (state: KitRunState, work: boolean) => void;

export async function waitedInBackground(hosted: Hosted, said: (text: string) => Promise<void>, text = '@job job-1 house agent run -\n@runs'): Promise<TellWaited> {
  hosted.house.route('POST', '/kit/runs/find', (request) => ({
    body: { runs: (request.body as { refs: string[] }).refs.map((document) => ({ run: BACKGROUND_WAITED, document })) },
  }));
  await said(`${text}\n@say waiting`);
  const named = await until(() =>
    hosted.house.connections.at(-1)!.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'waiting' && (oneWayCall.runs as string[]).includes(BACKGROUND_WAITED)),
  );
  return (state, work) => hosted.house.connections.at(-1)!.send({ type: 'run', run: BACKGROUND_WAITED, wait: String(named.wait), state, work });
}

export async function steers(hosted: Hosted): Promise<string[]> {
  return (await hosted.adapterLog()).filter(({ method }) => method === '_session/steering').map(({ text }) => String(text));
}

export function lastCall(): string {
  return `call-${calls}`;
}

export function lastMessage(): string {
  return `message-${calls}`;
}

export async function installHeld(hosted: Hosted): Promise<string> {
  const hold = join(hosted.home, 'install-hold-claude-agent-acp');
  await writeFile(hold, '');
  onTestFinished(() => rm(hold, { force: true }));
  await rm(join(userBin(hosted.home), BINS['claude-agent-acp']!), { force: true });
  const added: DesiredAgentRoute = { agent_id: 'agent-2' };
  hosted.engines.set('agent-2', { ...ENGINE, harness: 'claude-agent-acp' });
  hosted.house.route('POST', '/kit/agents/desired/list', () => ({
    body: { agents: ['codex-acp', 'claude-agent-acp'], routes: [added] },
  }));
  hosted.connection.send({ type: 'work_available', subject: 'agents' });
  await until(async () => (await readFile(join(hosted.home, 'curl.log'), 'utf8').catch(() => '')).includes('https://claude.ai/install.sh'));
  return hold;
}

export interface Ran {
  house?: string[];
  git?: string[];
  status: number;
  stdout: string;
  stderr: string;
}

export async function opened(hosted: Hosted, agentSession = 'agent-session-1', agent = 'agent-1'): Promise<void> {
  hosted.call({ kind: 'open', session_id: agentSession, agent_id: agent });
  await hosted.result(lastCall());
}

export async function bridgeOf(hosted: Hosted): Promise<string> {
  return until(async () => {
    const started = (await hosted.adapterLog()).find((entry) => (entry.env as Record<string, string> | undefined)?.HOUSE_BRIDGE !== undefined);
    return (started?.env as Record<string, string> | undefined)?.HOUSE_BRIDGE;
  });
}

export function directed(hosted: Hosted, text: string, agentSession = 'agent-session-1', agent = 'agent-1'): void {
  hosted.call({ kind: 'message', session_id: agentSession, agent_id: agent, text, first: false });
}

export async function runs(hosted: Hosted, count: number): Promise<Ran[]> {
  return until(async () => {
    const ran = (await hosted.adapterLog()).filter((entry) => 'house' in entry || 'git' in entry);
    return ran.length >= count ? (ran as unknown as Ran[]) : undefined;
  });
}

function line(text: string): string {
  return `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, '0')}${text}`;
}

export interface Presented {
  credential: string;
  agentSession?: string;
}

export function appRemote(house: House, commit: string): Presented[] {
  const credentials: Presented[] = [];
  house.route('GET', '/app/:app/info/refs', (received) => {
    const basic = /^Basic (.+)$/.exec(received.headers.authorization ?? '')?.[1];
    const presented = Buffer.from(basic ?? '', 'base64').toString('utf8');
    const agentSession = received.headers[SESSION_GIT_HEADER];
    credentials.push({
      credential: presented.slice(presented.indexOf(':') + 1),
      ...(typeof agentSession === 'string' ? { agentSession } : {}),
    });
    if (basic === undefined) {
      return {
        status: 401,
        headers: { 'www-authenticate': 'Basic realm="agents.house App source"' },
        bytes: { type: 'text/plain', content: 'authentication required\n' },
      };
    }
    return {
      bytes: {
        type: 'application/x-git-upload-pack-advertisement',
        content: [
          line('# service=git-upload-pack\n'),
          '0000',
          line(`${commit} HEAD\0side-band-64k\n`),
          line(`${commit} refs/heads/main\n`),
          '0000',
        ].join(''),
      },
    };
  });
  return credentials;
}
