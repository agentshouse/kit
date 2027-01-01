import { agent, ndJsonStream, RequestError, type AgentContext, type ElicitationSchema, type PromptResponse, type SessionConfigOption, type SessionConfigSelectOption } from '@agentclientprotocol/sdk';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { MODELS, SESSION_OPTIONS, type HarnessModel } from './fixtures/harnesses/session-options.ts';
import { recordStart } from './started.ts';

const HOUSE = fileURLToPath(new URL('../src/house-main.ts', import.meta.url));
const WAITED_RUN = 'rooms/garden-club/house/agent-runs/review/2026-12-03-090000.md';
const EVENTS = fileURLToPath(new URL('./fixtures/events/', import.meta.url));
const kind = process.env.ADAPTER_KIND ?? 'codex-acp';
const home = join(process.env.HOME ?? '/tmp', '.agents', 'house');
const signedIn = () => existsSync(join(home, 'signed-in', kind));
const executable = process.env.CODEX_PATH ?? process.env.CLAUDE_CODE_EXECUTABLE;
const harness =
  executable === undefined
    ? { path: process.env.HARNESS_PATH, release: process.env.HARNESS_RELEASE }
    : {
        path: process.env.HOUSE_KIT_CODEX ?? executable,
        release: /\d+\.\d+\.\d+/.exec(spawnSync(executable, ['--version'], { encoding: 'utf8' }).stdout)?.[0],
      };
recordStart(process.argv.includes('status') ? 'status' : 'adapter');

function log(entry: Record<string, unknown>): void {
  appendFileSync(join(home, 'adapter.log'), `${JSON.stringify({ kind, pid: process.pid, ...entry })}\n`);
}

if (process.argv.includes('status')) {
  process.exit(signedIn() ? 0 : 1);
}

const unwrittenSessions = join(home, 'unwritten-sessions');

function unwritten(): string[] {
  return existsSync(unwrittenSessions) ? readFileSync(unwrittenSessions, 'utf8').split('\n').filter((line) => line !== '') : [];
}

function written(sessionId: string): void {
  writeFileSync(unwrittenSessions, unwritten().filter((held) => held !== sessionId).map((held) => `${held}\n`).join(''));
}

function neverWritten(sessionId: string): RequestError {
  return kind === 'claude-agent-acp'
    ? new RequestError(-32002, `Resource not found: ${sessionId}`, { uri: sessionId })
    : new RequestError(-32603, 'Internal error', { details: `no rollout found for thread id ${sessionId}` });
}

const failingPrompts = join(home, 'failing-prompts');

function failing(): string | null {
  if (!existsSync(failingPrompts)) return null;
  const { left, failure } = JSON.parse(readFileSync(failingPrompts, 'utf8')) as { left: number | null; failure: string };
  if (left === 0) return null;
  if (left !== null) writeFileSync(failingPrompts, JSON.stringify({ left: left - 1, failure }));
  return failure;
}

async function failingNow(sessionId: string, failure: string): Promise<void> {
  prompting.delete(sessionId);
  turning.delete(sessionId);
  log({ failing: failure });
  // Twenty milliseconds answers the held failure as soon as the spec removes its file.
  while (existsSync(join(home, 'hold-failure'))) await new Promise((resolve) => setTimeout(resolve, 20));
}

function held(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function released(hold: string, value = ''): Promise<void> {
  const path = join(home, hold);
  // Twenty milliseconds answers a request as soon as the spec stops holding it.
  while (held(path) === value) await new Promise((resolve) => setTimeout(resolve, 20));
}

function unscripted(): string[] {
  const script = join(home, 'unscripted');
  return existsSync(script) ? directives(readFileSync(script, 'utf8')) : ['@say ok'];
}

const offered = join(home, 'models', kind);
const models = existsSync(offered) ? (JSON.parse(readFileSync(offered, 'utf8')) as HarnessModel[]) : MODELS[kind]!;
let model = models[0]!.id;
let effort = models[0]!.effort ?? 'medium';
let mode: string | undefined;
const collaborating = join(home, 'collaboration');
let collaboration = existsSync(collaborating) ? readFileSync(collaborating, 'utf8') : undefined;
const policed = existsSync(join(home, 'company-policy'));
const BYPASS = 'bypassPermissions';
const allowed = (option: SessionConfigOption): SessionConfigOption =>
  option.id === 'mode' && option.type === 'select' ? { ...option, options: (option.options as SessionConfigSelectOption[]).filter(({ value }) => value !== BYPASS) } : option;
const options = () => SESSION_OPTIONS[kind]!(models, model, effort, mode, collaboration).map((option) => (policed ? allowed(option) : option));
const cancelled = new Map<string, () => void>();
// The prompts cancelled before their script came to its wait, as a harness that is still on its way there hears a cancel too.
const early = new Set<string>();
type Entered = { with: 'step'; done(): void } | { with: 'next' | 'cancel' };
interface OwnTurn {
  queued: ((entered: Entered) => void) | null;
  ended: PromiseWithResolvers<PromptResponse['stopReason']>;
}
const ownTurns = new Map<string, OwnTurn>();
const claudeTurns = new Map<string, string>();
const claudeRuns = new Set<string>();
const prompting = new Set<string>();
const lost = new Map<string, RequestError>();
const turning = new Set<string>();
const compacting = new Map<string, (steps: string[]) => void>();
const reviewing = new Set<string>();
const woken = new Set<string>();
const WAKE_PROMPT = 'task-completed-1';
let spent: Record<string, unknown> = {};
const steers = kind !== 'grok-build';
let forms = true;
const unquestioned = new Set<string>();
const sparing = new Set<string>();
const subagents = new Set<string>();
let holdsAnswers = true;
const alwaysApproved = process.argv.includes('--always-approve') && !policed;
const approvals = new Map<string, unknown>();
const CODEX_MODES: Record<string, { approvalPolicy: string; approvalsReviewer: string; sandboxPolicy: Record<string, unknown> }> = {
  'read-only': { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false } },
  'workspace-write': { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'workspaceWrite', networkAccess: false } },
  agent: { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite', networkAccess: false } },
  'agent-full-access': { approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } },
};

function launched(sessionId: string, meta: unknown): void {
  const held = meta as { askUserQuestion?: unknown; claudeCode?: { options?: { perTaskStopAffordance?: unknown } } } | null | undefined;
  if (held?.claudeCode?.options?.perTaskStopAffordance === true) sparing.add(sessionId);
  if (held?.askUserQuestion === false) unquestioned.add(sessionId);
}

function reviewsPlan(params: Record<string, unknown> | undefined): boolean {
  return kind === 'codex-acp' && String((params?.toolCall as { toolCallId?: unknown } | undefined)?.toolCallId).startsWith('plan-review:');
}

function asks(sessionId: string, method: string, params?: Record<string, unknown>): boolean {
  if (existsSync(join(home, 'asks-anyway'))) return true;
  if (method === 'elicitation/create') return forms;
  if (method === '_x.ai/ask_user_question') return !unquestioned.has(sessionId);
  if (method !== 'session/request_permission') return true;
  if (reviewsPlan(params)) return collaboration === 'plan';
  return !alwaysApproved && mode !== BYPASS && approvals.get(sessionId) !== 'never';
}

// A ten-minute sleep and an idle tick each minute keep the job and its child alive past any spec that watches them.
const JOB =
  "const clean = require('node:child_process').spawn('sleep', ['600'], { detached: true, stdio: 'ignore', env: { PATH: process.env.PATH } }); process.stdout.write(String(clean.pid)); setInterval(() => undefined, 60_000);";
const LAUNCHER = `const job = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(JOB)}], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); job.stdout.once('data', (clean) => { process.stdout.write(JSON.stringify({ spawned: job.pid, clean: Number(clean) })); process.exit(0); });`;

// Twenty milliseconds writes the late message as soon as the spec creates its file.
const LINGER =
  "const [gate, line] = process.argv.slice(1); const wait = setInterval(() => { if (!require('node:fs').existsSync(gate)) return; clearInterval(wait); process.stdout.write(line); }, 20);";

function spawnJob(): void {
  log(JSON.parse(spawnSync(process.execPath, ['-e', LAUNCHER], { encoding: 'utf8' }).stdout) as Record<string, unknown>);
}

function ran(entry: Record<string, unknown>, result: SpawnSyncReturns<string>): void {
  log({ ...entry, status: result.status, stdout: result.stdout, stderr: result.stderr });
}

const appServer = kind === 'codex-acp' ? spawn(process.env.CODEX_PATH!, ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] }) : null;
interface CodexMessage {
  id?: unknown;
  method?: string;
  params?: { threadId: string; threadSettings: Record<string, unknown> };
  result?: { approvalPolicy?: unknown };
  error?: { code: number; message: string };
}

const answers = new Map<unknown, (message: CodexMessage) => void>();
const configured = appServer === null ? Promise.resolve() : new Promise<void>((resolve) => answers.set('config', () => resolve()));
let requested = 0;
if (appServer !== null) {
  log({ appServer: appServer.pid });
  createInterface({ input: appServer.stdout! }).on('line', (line) => {
    const message = JSON.parse(line) as CodexMessage;
    if (message.method === 'thread/settings/updated') {
      log({ settingsUpdated: message.params });
      if ('approvalPolicy' in message.params!.threadSettings) approvals.set(message.params!.threadId, message.params!.threadSettings.approvalPolicy);
    }
    answers.get(message.id)?.(message);
  });
  appServer.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'config', method: 'config/read', params: { includeLayers: false } })}\n`);
}

function codexRequest(method: string, params: unknown): Promise<CodexMessage> {
  const id = `${method}-${++requested}`;
  const answered = new Promise<CodexMessage>((resolve) => answers.set(id, resolve));
  appServer!.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return answered;
}

async function codex(params: unknown): Promise<void> {
  await codexRequest('emit', params);
}

async function threadOpen(method: 'thread/start' | 'thread/resume', sessionId: string, cwd: string): Promise<void> {
  const { result } = await codexRequest(method, { threadId: sessionId, cwd });
  approvals.set(sessionId, result!.approvalPolicy);
}

async function turnStart(sessionId: string, text: string): Promise<void> {
  const input = [{ type: 'text', text, text_elements: [] }];
  const { error } = await codexRequest('turn/start', { threadId: sessionId, input, ...CODEX_MODES[mode ?? 'agent']! });
  if (error !== undefined) throw new RequestError(-32603, 'Internal error', { details: error.message });
}

async function plan(client: AgentContext, sessionId: string): Promise<PromptResponse> {
  const wanted = collaboration === 'plan' ? 'default' : 'plan';
  const collaborationMode = { mode: wanted, settings: { model, reasoning_effort: effort, developer_instructions: null } };
  const { error } = await codexRequest('thread/settings/update', { threadId: sessionId, collaborationMode });
  if (error !== undefined) throw new RequestError(-32603, 'Internal error', { details: error.message });
  collaboration = wanted;
  await client.notify('session/update', { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: options() } });
  return { stopReason: 'end_turn' };
}

function promptText(prompt: { type: string; text?: string }[]): string {
  return prompt.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

function directives(text: string): string[] {
  return text.split('\n').filter((line) => line.startsWith('@'));
}

const STEERING = {
  parse(value: unknown): { sessionId: string; prompt: { type: string; text?: string }[] } {
    return value as { sessionId: string; prompt: { type: string; text?: string }[] };
  },
};

const RENAME = {
  parse(value: unknown): { sessionId: string; title: string } {
    return value as { sessionId: string; title: string };
  },
};

interface StopsJob {
  sessionId: string;
  asyncTaskId: string;
  taskId: string;
  subagentId: string;
}

const STOPS_JOB = {
  parse(value: unknown): StopsJob {
    return value as StopsJob;
  },
};

interface Job {
  sessionId: string;
  update: Record<string, any>;
}

const jobs = new Map<string, Job>();

const JOB_STARTS = new Set(['async_task_spawned', 'task_backgrounded', 'scheduled_task_created', 'subagent_spawned']);
const JOB_ENDS = new Set(['async_task_state_update', 'task_completed', 'scheduled_task_deleted', 'subagent_finished']);

function jobOf(update: Record<string, any>): string {
  return update.asyncTaskId ?? update.task_id ?? update.task_snapshot?.task_id ?? update.subagent_id;
}

async function notified(client: AgentContext, method: string, params: Record<string, any>): Promise<void> {
  const { update } = params;
  if (JOB_STARTS.has(update?.sessionUpdate)) jobs.set(jobOf(update), { sessionId: params.sessionId, update });
  if (JOB_ENDS.has(update?.sessionUpdate)) jobs.delete(jobOf(update));
  if (update?.sessionUpdate === 'tool_call' && update._meta?.claudeCode?.toolName === 'Agent') subagents.add(update.toolCallId);
  if (params.message?.subtype === 'task_notification') subagents.delete(params.message.tool_use_id);
  await client.notify(method as 'session/update', params as never);
}

async function stopping(method: string, params: StopsJob, id: string): Promise<Job | undefined> {
  log({ method, params });
  if (method.startsWith('_x.ai/') !== (kind === 'grok-build')) throw RequestError.methodNotFound(method);
  await released('hold-job-stop');
  const refusal = held(join(home, 'refuse-job-stop'));
  if (refusal === 'error') throw new RequestError(-32603, 'Internal error', { details: 'the task was not stopped' });
  const job = jobs.get(id);
  return refusal !== null || job?.update.canStop === false ? undefined : job;
}

async function subagentCancelled(client: AgentContext, job: Job, subagentId: string): Promise<void> {
  const child = job.update.child_session_id as string;
  for (const own of [...jobs.values()].filter(({ sessionId }) => sessionId === child)) await killed(client, own);
  await notified(client, '_x.ai/session_notification', { sessionId: job.sessionId, update: { sessionUpdate: 'subagent_finished', subagent_id: subagentId, child_session_id: child, status: 'cancelled', error: 'Subagent was cancelled' } });
}

async function interrupted(client: AgentContext, sessionId: string, meta: Record<string, unknown> | null | undefined): Promise<void> {
  if (kind === 'claude-agent-acp' && !sparing.has(sessionId)) {
    for (const tool_use_id of subagents) {
      await notified(client, '_claude/sdkMessage', { sessionId, message: { type: 'system', subtype: 'task_notification', tool_use_id, status: 'stopped', summary: 'The sub-agent was stopped' } });
    }
  }
  if (kind !== 'grok-build' || meta?.cancelSubagents === false) return;
  for (const [id, job] of [...jobs]) if (job.update.sessionUpdate === 'subagent_spawned') await subagentCancelled(client, job, id);
}

async function killed(client: AgentContext, { sessionId, update: { task_id, command } }: Job): Promise<void> {
  const task_snapshot = { task_id, command, exit_code: null, signal: 'killed', completed: true, explicitly_killed: true };
  await notified(client, '_x.ai/task_completed', { sessionId, update: { sessionUpdate: 'task_completed', task_snapshot, will_wake: false } });
}

function lines(path: string, from?: string, to?: string): Record<string, any>[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .slice(Number(from ?? 0), to === undefined ? undefined : Number(to))
    .map((line) => JSON.parse(line) as Record<string, any>);
}

let items = 0;
let apiMessages = 1;
let toolCalls = 0;

function messageSignal(phase: 'commentary' | 'final_answer'): Record<string, unknown> {
  if (kind === 'codex-acp') {
    return { messageId: `item-${phase}-${items}`, _meta: { jetbrains: { air: { phase } } } };
  }
  if (kind === 'claude-agent-acp') return { messageId: `msg_${apiMessages}` };
  return {};
}

async function chunk(client: AgentContext, sessionId: string, text: string, phase: 'commentary' | 'final_answer') {
  await client.notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...messageSignal(phase) },
  });
}

async function say(client: AgentContext, sessionId: string, text: string) {
  await chunk(client, sessionId, text, 'final_answer');
}

async function note(client: AgentContext, sessionId: string, text: string) {
  items++;
  for (const fragment of text.match(/\S+\s*/g) ?? []) await chunk(client, sessionId, fragment, 'commentary');
}

async function tool(client: AgentContext, sessionId: string, title: string) {
  const toolCallId = `call-${++toolCalls}`;
  await client.notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call', toolCallId, title, kind: 'read', status: 'pending' },
  });
  await client.notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' },
  });
  apiMessages++;
}

const SUBAGENT_STEP = 'Read the specs';
const SUBAGENT_REPORT = 'Two specs fail';

async function update(client: AgentContext, sessionId: string, update: Record<string, unknown>) {
  await client.notify('session/update', { sessionId, update } as never);
}

async function subagent(client: AgentContext, sessionId: string, task: string) {
  const id = `call-${++toolCalls}`;
  const step = `call-${++toolCalls}`;
  const child = `${sessionId}-${id}`;
  const read = { toolCallId: step, title: SUBAGENT_STEP, kind: 'read' };
  if (kind === 'codex-acp') {
    await update(client, sessionId, { sessionUpdate: 'subagent_spawned', subagentSessionId: child, name: task, task: `Delegated task for ${task}`, capabilities: {} });
    await update(client, child, { sessionUpdate: 'tool_call', ...read, status: 'pending' });
    await update(client, child, { sessionUpdate: 'tool_call_update', toolCallId: step, status: 'completed' });
    await update(client, child, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: SUBAGENT_REPORT }, messageId: `item-${child}` });
    await update(client, sessionId, { sessionUpdate: 'subagent_state_update', subagentSessionId: child, state: 'completed' });
  } else if (kind === 'claude-agent-acp') {
    const _meta = { claudeCode: { toolName: 'Agent' } };
    const rawInput = { description: task, prompt: task, subagent_type: 'general-purpose' };
    await update(client, sessionId, { sessionUpdate: 'tool_call', toolCallId: id, title: task, kind: 'think', status: 'pending', rawInput, _meta });
    await client.notify('_claude/sdkMessage', { sessionId, message: { type: 'system', subtype: 'task_progress', tool_use_id: id, description: SUBAGENT_STEP } });
    const content = [{ type: 'content', content: { type: 'text', text: SUBAGENT_REPORT } }];
    await update(client, sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content, _meta });
  } else {
    const _meta = { 'x.ai/tool': { name: 'spawn_subagent', kind: 'task' } };
    const spawned = { sessionUpdate: 'subagent_spawned', child_session_id: child, description: task, subagent_type: 'general' };
    await update(client, sessionId, { sessionUpdate: 'tool_call', toolCallId: id, title: task, status: 'pending', rawInput: { description: task }, _meta });
    await client.notify('_x.ai/session_notification', { sessionId, update: spawned });
    await update(client, child, { sessionUpdate: 'tool_call', ...read, status: 'pending' });
    await update(client, child, { sessionUpdate: 'tool_call_update', toolCallId: step, status: 'completed' });
    const finished = { sessionUpdate: 'subagent_finished', child_session_id: child, status: 'completed', output: SUBAGENT_REPORT };
    await client.notify('_x.ai/session_notification', { sessionId, update: finished });
    await update(client, sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', _meta });
  }
}

async function turnStarted(client: AgentContext, sessionId: string) {
  turning.add(sessionId);
  if (kind === 'grok-build') {
    woken.add(sessionId);
    await client.notify('_x.ai/queue/changed', { sessionId, entries: [], runningPromptId: WAKE_PROMPT });
  } else if (kind === 'claude-agent-acp') {
    const asyncTaskId = `autonomous-turn-${randomUUID()}`;
    claudeTurns.set(sessionId, asyncTaskId);
    claudeRuns.add(sessionId);
    await claudeState(client, sessionId, 'running');
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'async_task_spawned', asyncTaskId, name: 'Claude is working', taskType: 'turn', description: 'Claude Code started a turn without a prompt.' },
    });
  } else {
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'session_info_update', _meta: { codex: { threadStatus: { type: 'active', activeFlags: [] } } } },
    });
  }
}

async function lifecycle(client: AgentContext, sessionId: string, command_uuid: string, state: string) {
  if (kind === 'claude-agent-acp') await client.notify('_claude/sdkMessage', { sessionId, message: { type: 'command_lifecycle', command_uuid, state } });
}

function enters(own: OwnTurn | undefined, entered: Entered): boolean {
  if (own === undefined || own.queued === null) return false;
  const queued = own.queued;
  own.queued = null;
  queued(entered);
  return true;
}

async function claudeState(client: AgentContext, sessionId: string, state: string) {
  await client.notify('_claude/sdkMessage', { sessionId, message: { type: 'system', subtype: 'session_state_changed', state } });
}

async function claudeTurnEnded(client: AgentContext, sessionId: string) {
  const asyncTaskId = claudeTurns.get(sessionId);
  if (claudeTurns.delete(sessionId)) await client.notify('session/update', { sessionId, update: { sessionUpdate: 'async_task_state_update', asyncTaskId, state: 'completed' } });
}

async function turnEnded(client: AgentContext, sessionId: string) {
  turning.delete(sessionId);
  await claudeTurnEnded(client, sessionId);
  if (kind === 'grok-build') {
    const prompt = woken.delete(sessionId) ? { prompt_id: WAKE_PROMPT } : {};
    await client.notify('_x.ai/session_notification', {
      sessionId,
      update: { sessionUpdate: 'turn_completed', ...prompt, stop_reason: 'end_turn' },
    });
  } else if (kind === 'claude-agent-acp') {
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 0, currency: 'USD' }, _meta: { '_claude/origin': { kind: 'task-notification' } } },
    });
    if (claudeRuns.delete(sessionId)) await claudeState(client, sessionId, 'idle');
  } else {
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'session_info_update', _meta: { codex: { threadStatus: { type: 'idle' } } } },
    });
  }
}

const SIZE: ElicitationSchema = { type: 'object', properties: { size: { type: 'string', title: 'Size' } }, required: ['size'] };

interface FailurePolicy {
  category: string;
  actions: string[];
}

const FAILURE_POLICIES: Record<string, FailurePolicy> = {
  overloaded: { category: 'service', actions: ['retry'] },
  provider_error: { category: 'service', actions: ['retry'] },
  internal_error: { category: 'service', actions: ['retry', 'new_session'] },
  rate_limited: { category: 'limit', actions: ['retry'] },
  quota_exhausted: { category: 'limit', actions: [] },
  bad_request: { category: 'request', actions: [] },
  auth_required: { category: 'access', actions: ['login'] },
  transport_lost: { category: 'connection', actions: kind === 'codex-acp' ? ['retry', 'new_session'] : ['new_session'] },
};
let failuresAsked = false;
let erredTurns = 0;

async function failed(client: AgentContext, sessionId: string, failure: string, title: string): Promise<PromptResponse | undefined> {
  if (failuresAsked || kind !== 'codex-acp') {
    const sessionFailure = { id: `${sessionId}:error`, revision: 1, ...FAILURE_POLICIES[failure]!, severity: 'error', title };
    return { stopReason: 'end_turn', _meta: { jetbrains: { air: { version: 1, sessionFailure } } } };
  }
  await say(client, sessionId, `${title}\n\n`);
  if (failure === 'quota_exhausted') throw new RequestError(-32603, 'Internal error', { message: title, codexErrorInfo: 'usageLimitExceeded' });
  return undefined;
}

async function erred(client: AgentContext, sessionId: string, failure: string, title: string): Promise<void> {
  if (kind === 'claude-agent-acp') {
    const result = { type: 'result', subtype: 'success', is_error: true, result: title, stop_reason: null, num_turns: 1, origin: { kind: 'task-notification' } };
    await client.notify('_claude/sdkMessage', { sessionId, message: result });
  } else if (kind === 'codex-acp') {
    const sessionFailure = { id: `${sessionId}:error:${++erredTurns}`, revision: 1, ...FAILURE_POLICIES[failure]!, severity: 'error', title };
    await update(client, sessionId, { sessionUpdate: 'session_info_update', _meta: { jetbrains: { air: { version: 1, sessionFailure } } } });
  }
}

// Claude Code cancels the compact of its command for a steered message, which the same turn then goes on with.
async function compact(client: AgentContext, sessionId: string, gate: string): Promise<'cancelled' | undefined> {
  const compactionId = randomUUID();
  let ends: string[] | 'cancelled' | null = null;
  compacting.set(sessionId, (steps) => (ends = steps));
  cancelled.set(sessionId, () => (ends = 'cancelled'));
  await update(client, sessionId, { sessionUpdate: 'compaction_update', compactionId, status: 'in_progress' });
  // Twenty milliseconds ends the compact as soon as the spec creates its file, which holds how it ends where it does not complete.
  while (ends === null && held(join(home, gate)) === null) await new Promise((resolve) => setTimeout(resolve, 20));
  compacting.delete(sessionId);
  cancelled.delete(sessionId);
  const status = ends === null ? held(join(home, gate)) || 'completed' : ends === 'cancelled' ? 'cancelled' : 'failed';
  await update(client, sessionId, { sessionUpdate: 'compaction_update', compactionId, status });
  if (ends === 'cancelled') return 'cancelled';
  for (const line of ends ?? []) await directive(client, sessionId, line);
  return undefined;
}

async function directive(
  client: AgentContext,
  sessionId: string,
  line: string,
): Promise<'cancelled' | 'answered' | PromptResponse | undefined> {
  const [name, ...rest] = line.slice(1).split(' ');
  const argument = rest.join(' ');
  if (name === 'line') process.stdout.write(`${argument}\n`);
  if (name === 'say') await say(client, sessionId, argument.replaceAll('\\n', '\n'));
  if (name === 'version') await say(client, sessionId, `${harness.path} ${harness.release}`);
  if (name === 'note') await note(client, sessionId, argument);
  if (name === 'tool') await tool(client, sessionId, argument);
  if (name === 'subagent') await subagent(client, sessionId, argument);
  if (name === 'think') {
    const messageId =
      kind === 'codex-acp' ? `item-reasoning-${++items}` : kind === 'claude-agent-acp' ? `msg_${apiMessages}` : undefined;
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: argument }, messageId },
    });
  }
  if (name === 'hidden') apiMessages++;
  if (name === 'started') await turnStarted(client, sessionId);
  if (name === 'ended') await turnEnded(client, sessionId);
  if (name === 'fail') throw new RequestError(-32603, argument);
  if (name === 'fail-kind') throw new RequestError(-32603, 'Internal error', { errorKind: argument });
  if (name === 'drop-session') {
    const ended = 'Internal error: The Claude Agent session has ended. Please start a new session.';
    lost.set(sessionId, argument === 'ended' ? new RequestError(-32603, ended) : new RequestError(-32002, 'Resource not found', { sessionId }));
  }
  if (name === 'signedout') throw RequestError.authRequired();
  if (name === 'sessionfailure') {
    const [failure, ...title] = rest;
    return failed(client, sessionId, failure!, title.join(' '));
  }
  if (name === 'erred') {
    const [failure, ...title] = rest;
    await erred(client, sessionId, failure!, title.join(' '));
  }
  if (name === 'refusal') return { stopReason: 'refusal' };
  if (name === 'spent') Object.assign(spent, JSON.parse(argument));
  if (name === 'completed') {
    await client.notify('_x.ai/session_notification', {
      sessionId,
      update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: JSON.parse(argument) },
    });
  }
  if (name === 'answer') return 'answered';
  if (name === 'step') {
    await new Promise<void>((done) => {
      if (!enters(ownTurns.get(sessionId), { with: 'step', done })) done();
    });
  }
  // A hold keeps the turn running for the milliseconds its spec names, the time that spec stages something else in.
  if (name === 'hold') await new Promise((resolve) => setTimeout(resolve, Number(argument)));
  if (name === 'gate') {
    // Twenty milliseconds opens the gate as soon as the spec creates its file.
    while (!existsSync(join(home, argument))) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (name === 'compact') return compact(client, sessionId, argument);
  if (name === 'review') {
    reviewing.add(sessionId);
    // Twenty milliseconds ends the review as soon as the spec creates its file.
    while (!existsSync(join(home, argument))) await new Promise((resolve) => setTimeout(resolve, 20));
    reviewing.delete(sessionId);
  }
  if (name === 'ping') {
    await client.request('_kit/ping').catch(() => undefined);
    log({ pinged: true });
  }
  if (name === 'exit') process.exit(Number(argument));
  if (name === 'deaf') {
    process.stdin.destroy();
    closeSync(0);
    log({ deaf: true });
    // An idle tick each minute keeps the deaf harness alive after it stops reading, as a hung one stays.
    setInterval(() => undefined, 60_000);
  }
  if (name === 'plan') {
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'plan',
        entries: argument.split('|').map((content) => ({ content, priority: 'medium', status: 'pending' })),
      },
    });
  }
  if (name === 'wait') {
    if (!early.delete(sessionId)) await new Promise<void>((resolve) => cancelled.set(sessionId, resolve));
    await released('hold-stop');
    // A wait that names milliseconds keeps its turn ending that long after the cancel, the time its spec stages messages in.
    if (argument !== '') await new Promise((resolve) => setTimeout(resolve, Number(argument)));
    return 'cancelled';
  }
  if (name === 'later') {
    const [delay, ...text] = rest;
    // The harness starts a turn of its own the milliseconds its spec names after the prompted turn ends.
    setTimeout(async () => {
      await turnStarted(client, sessionId);
      if (text.length > 0) await say(client, sessionId, text.join(' '));
    }, Number(delay));
    // It ends that turn as long again after it started it, so the turn is seen running.
    setTimeout(() => void turnEnded(client, sessionId), 2 * Number(delay));
  }
  if (name === 'itself') {
    const [delay, ...script] = rest;
    // The harness starts a turn of its own the milliseconds its spec names after the prompted turn ends.
    setTimeout(async () => {
      const own: OwnTurn = { queued: null, ended: Promise.withResolvers() };
      if (kind === 'claude-agent-acp') ownTurns.set(sessionId, own);
      await turnStarted(client, sessionId);
      let stopReason: PromptResponse['stopReason'] = 'end_turn';
      for (const step of script.join(' ').split(';')) {
        if ((await directive(client, sessionId, step.trim())) === 'cancelled') stopReason = 'cancelled';
      }
      ownTurns.delete(sessionId);
      await turnEnded(client, sessionId);
      own.ended.resolve(stopReason);
      enters(own, { with: 'next' });
    }, Number(delay));
  }
  if (name === 'unprompted') {
    const [delay, ...script] = rest;
    // The harness sends what its spec names the milliseconds it names after the prompt asked, in no turn of its own.
    setTimeout(async () => {
      for (const step of script.join(' ').split(';')) await directive(client, sessionId, step.trim());
    }, Number(delay));
  }
  if (name === 'ask' && !asks(sessionId, 'elicitation/create')) log({ unasked: 'elicitation/create' });
  else if (name === 'ask') {
    const response = await client.request('elicitation/create', { sessionId, toolCallId: 'tool-1', mode: 'form', message: 'Which size?', requestedSchema: SIZE });
    await say(client, sessionId, JSON.stringify(response));
  }
  if (name === 'abandon' && !asks(sessionId, 'elicitation/create')) log({ unasked: 'elicitation/create' });
  else if (name === 'abandon') {
    const abandon = new AbortController();
    // The harness stops waiting on its question after the milliseconds its spec names.
    setTimeout(() => abandon.abort(), Number(argument));
    const outcome = await client
      .request(
        'elicitation/create',
        { sessionId, toolCallId: 'tool-2', mode: 'form', message: 'Which other size?', requestedSchema: SIZE },
        { cancellationSignal: abandon.signal },
      )
      .then(
        () => 'answered',
        () => 'cancelled',
      );
    log({ abandoned: outcome });
  }
  if (name === 'question' && !asks(sessionId, 'elicitation/create')) log({ unasked: 'elicitation/create' });
  else if (name === 'question') {
    const response = await client.request('elicitation/create', {
      sessionId,
      mode: 'form',
      message: 'Which colour?',
      requestedSchema: { type: 'object', properties: { colour: { type: 'string', title: 'Colour' } }, required: ['colour'] },
    });
    await say(client, sessionId, JSON.stringify(response));
  }
  if (name === 'secret' && !asks(sessionId, 'elicitation/create')) log({ unasked: 'elicitation/create' });
  else if (name === 'secret') {
    const response = await client.request('elicitation/create', {
      sessionId,
      mode: 'form',
      message: 'Codex needs your input to continue.',
      requestedSchema: {
        type: 'object',
        properties: { token: { type: 'string', title: 'Token', _meta: { codex: { isSecret: true } } } },
        required: ['token'],
      },
    });
    const value = response.action === 'accept' ? String((response.content as Record<string, unknown>).token) : '';
    const matched = createHash('sha256').update(value).digest('hex') === argument;
    await say(client, sessionId, matched ? 'secret matched' : 'secret mismatched');
  }
  if (name === 'commands') {
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'compact', description: 'Compact the session', input: null }],
      },
    });
  }
  if (name === 'config') {
    effort = 'from-harness';
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions: options() },
    });
  }
  if (name === 'job' && kind === 'grok-build') {
    await client.notify('_x.ai/task_backgrounded', {
      sessionId,
      update: { sessionUpdate: 'task_backgrounded', task_id: rest[0]!, command: 'sleep 600' },
    });
  } else if (name === 'job') {
    const [id, ...command] = rest;
    if (command.length > 0) {
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: id!, title: 'Terminal', kind: 'execute', status: 'in_progress', rawInput: { command: command.join(' ') } },
      });
    }
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'async_task_spawned', asyncTaskId: id, name: 'job', taskType: 'shell', toolCallId: id },
    } as never);
    if (command.length > 0) await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: id!, status: 'completed' } });
  }
  if (name === 'jobdone' && kind === 'grok-build') {
    await client.notify('_x.ai/task_completed', {
      sessionId,
      update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: argument, command: 'sleep 600' } },
    });
  } else if (name === 'jobdone') {
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'async_task_state_update', asyncTaskId: argument, state: 'completed' },
    } as never);
  }
  if (name === 'house') {
    const verb = rest[0] === 'agent' && rest[1] === 'run' ? 2 : 1;
    const args = rest.length > verb ? [...rest.slice(0, verb), rest.slice(verb).join(' ')] : rest;
    ran({ house: args }, spawnSync(process.execPath, [HOUSE, ...args], { encoding: 'utf8' }));
  }
  if (name === 'sh') ran({ sh: argument }, spawnSync('setsid', ['-w', 'sh', '-c', argument], { encoding: 'utf8' }));
  if (name === 'git') {
    ran({ git: rest }, spawnSync('git', rest, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }));
  }
  if (name === 'spawn') spawnJob();
  if (name === 'runs') {
    const output = argument === '' ? 'ignore' : openSync(join(home, argument), 'w');
    const waiting = spawn(process.execPath, [HOUSE, 'agent', 'run', JSON.stringify({ refs: [WAITED_RUN] })], { detached: true, stdio: ['ignore', output, output] });
    if (output !== 'ignore') closeSync(output);
    waiting.unref();
    log({ waiting: waiting.pid });
  }
  if (name === 'waits') {
    const waiting = spawn(process.execPath, [HOUSE, 'agent', 'run', JSON.stringify({ refs: rest })], { detached: true, stdio: 'ignore' });
    waiting.unref();
    log({ waiting: waiting.pid });
  }
  if (name === 'linger') {
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: rest.slice(1).join(' ') }, ...messageSignal('final_answer') };
    const line = `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })}\n`;
    const lingering = spawn(process.execPath, ['-e', LINGER, join(home, rest[0]!), line], { stdio: ['ignore', 'inherit', 'ignore'] });
    lingering.unref();
    log({ lingering: lingering.pid });
  }
  if (name === 'server') {
    const later = spawn('sleep', ['602'], { stdio: 'ignore' });
    later.unref();
    log({ server: later.pid });
  }
  if (name === 'background') {
    const command = spawn('setsid', ['sleep', '607'], { stdio: 'ignore' });
    command.unref();
    log({ background: command.pid });
  }
  if (name === 'emit') {
    const { method, params } = JSON.parse(argument.split('$SESSION').join(sessionId)) as { method: string; params: Record<string, any> };
    await notified(client, method, params);
  }
  if (name === 'play') {
    for (const { method, params, tap } of lines(rest[0]!, rest[1], rest[2])) {
      if (tap !== undefined) await codex({ messages: [{ ...tap, params: { ...tap.params, threadId: sessionId } }] });
      else if (method !== undefined) await client.notify(method as 'session/update', { ...params, sessionId } as never);
    }
  }
  if (name === 'codex') await codex(JSON.parse(argument) as unknown);
  if (name === 'stall') appServer!.kill('SIGSTOP');
  if (name === 'lose') {
    appServer!.kill('SIGKILL');
    await once(appServer!, 'exit');
  }
  if (name === 'stream') await codex({ messages: lines(rest[0]!, rest[1], rest[2]) });
  if (name === 'replay') return (await replay(client, sessionId, argument)) ?? 'answered';
  if (name === 'asked') await replay(client, sessionId, argument);
  return undefined;
}

interface Recorded {
  request?: true;
  method?: string;
  params?: Record<string, unknown>;
  result?: PromptResponse;
  tap?: unknown;
}

async function sent(client: AgentContext, sessionId: string, entries: Recorded[]): Promise<void> {
  for (const { request, method, params, tap } of entries) {
    if (tap !== undefined) await codex({ messages: [tap] });
    else if (request && !asks(sessionId, method!, params)) log({ unasked: method });
    else if (request) {
      const answered = await client.request(method as 'session/request_permission', params as never).catch((error: RequestError) => ({ code: error.code }));
      log({ replayed: method, answered });
    } else await client.notify(method as 'session/update', params as never);
  }
}

let replaying: Promise<void> = Promise.resolve();

async function replay(client: AgentContext, sessionId: string, fixture: string): Promise<PromptResponse | undefined> {
  const lines = readFileSync(join(EVENTS, `${fixture}.jsonl`), 'utf8').trim().split('\n');
  const recorded = lines.map((line) => JSON.parse(line) as Recorded).find((entry) => entry.params?.sessionId)!;
  const entries = lines.map((line) => JSON.parse(line.split(recorded.params!.sessionId as string).join(sessionId)) as Recorded);
  const answer = entries.findIndex((entry) => entry.result !== undefined);
  if (answer === -1) {
    await sent(client, sessionId, entries);
    return undefined;
  }
  await sent(client, sessionId, entries.slice(0, answer));
  replaying = new Promise<void>((resolve) => setImmediate(() => resolve(sent(client, sessionId, entries.slice(answer + 1)))));
  return entries[answer]!.result;
}

function authMethod(): { defaultAuthMethodId?: string } {
  if (signedIn()) return { defaultAuthMethodId: 'device' };
  return kind === 'grok-build' && process.env.XAI_API_KEY ? { defaultAuthMethodId: 'xai.api_key' } : {};
}

const app = agent({ name: 'adapter-double' })
  .onRequest('initialize', ({ params }) => {
    log({ method: 'initialize', params, env: process.env, argv: process.argv, harness });
    forms = params.clientCapabilities?.elicitation?.form !== undefined;
    const declared = (params.clientCapabilities?._meta?.jetbrains as { air?: { capabilities?: string[] } } | undefined)?.air?.capabilities ?? [];
    failuresAsked = declared.includes('sessionFailure');
    holdsAnswers = !declared.includes('backgroundSubagents');
    if (existsSync(join(home, 'refuse-initialize'))) throw new RequestError(-32603, 'the harness did not initialize');
    return {
      protocolVersion: params.protocolVersion,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      authMethods: [],
      _meta: { ...(steers ? { steering: { supported: true } } : {}), ...authMethod() },
    };
  })
  .onRequest('session/new', async ({ params, client }) => {
    await configured;
    const sessionId = `session-${process.pid}-${Date.now()}`;
    log({ method: 'session/new', params, sessionId });
    launched(sessionId, params._meta);
    if (appServer !== null) await threadOpen('thread/start', sessionId, params.cwd);
    // The harness asks a fifth of a second after it opens, with no prompt, once the Kit has taken the session.
    if (existsSync(join(home, 'ask-unprompted'))) setTimeout(() => void directive(client, sessionId, '@asked codex-permission'), 200);
    if (existsSync(join(home, 'refuse-new'))) throw new RequestError(-32603, 'the session did not open');
    if (existsSync(join(home, 'signed-out'))) throw RequestError.authRequired();
    // Twenty milliseconds opens the held session as soon as the spec removes its file.
    while (existsSync(join(home, 'hold-new'))) await new Promise((resolve) => setTimeout(resolve, 20));
    if (kind !== 'grok-build') appendFileSync(unwrittenSessions, `${sessionId}\n`);
    const probeHold = join(home, 'probe-hold');
    if (params.cwd === home && existsSync(probeHold) && readFileSync(probeHold, 'utf8') === models[0]!.id) {
      log({ heldProbe: models[0]!.id });
      // Twenty milliseconds releases the held model read as soon as the spec removes its file.
      while (existsSync(probeHold)) await new Promise((resolve) => setTimeout(resolve, 20));
      log({ releasedProbe: models[0]!.id });
    }
    if (existsSync(join(home, 'start-server'))) {
      const server = spawn('sleep', ['601'], { stdio: 'ignore' });
      server.unref();
      log({ server: server.pid });
    }
    if (existsSync(join(home, 'hold-open'))) {
      const held = spawn('sleep', ['608'], { stdio: 'ignore' });
      held.unref();
      log({ held: held.pid });
      await new Promise(() => undefined);
    }
    return { sessionId, configOptions: options() };
  })
  .onRequest('session/resume', async ({ params, client }) => {
    await configured;
    log({ method: 'session/resume', params });
    // Twenty milliseconds resumes the held session as soon as the spec removes its file.
    while (existsSync(join(home, 'hold-resume'))) await new Promise((resolve) => setTimeout(resolve, 20));
    launched(params.sessionId, params._meta);
    if (appServer !== null) await threadOpen('thread/resume', params.sessionId, params.cwd);
    if (existsSync(join(home, 'refuse-resume'))) {
      throw new RequestError(-32002, 'the session cannot be resumed');
    }
    if (existsSync(join(home, 'signed-out'))) throw RequestError.authRequired();
    if (unwritten().includes(params.sessionId)) throw neverWritten(params.sessionId);
    const told = join(home, 'resume-tells');
    if (existsSync(told)) for (const line of readFileSync(told, 'utf8').split('\n')) await directive(client, params.sessionId, line);
    return { configOptions: options() };
  })
  .onRequest('session/set_config_option', async ({ params }) => {
    log({ method: 'session/set_config_option', params });
    await released('hold-option', String(params.value));
    const option = options().find((candidate) => candidate.id === params.configId);
    if (option === undefined) throw new RequestError(-32602, `Unknown config option: ${params.configId}`);
    const refused = join(home, 'refuse-model');
    if (option.category === 'model' && existsSync(refused) && readFileSync(refused, 'utf8') === params.value) {
      throw new RequestError(-32603, `Model switch blocked by a PreModelSwitch hook: ${params.value} is not allowed`);
    }
    const unsupported = join(home, 'refuse-effort');
    if (option.category === 'thought_level' && existsSync(unsupported) && readFileSync(unsupported, 'utf8') === params.value) {
      throw new RequestError(-32602, `Invalid value for config option ${params.configId}: ${params.value}`);
    }
    if (option.category === 'model') model = String(params.value);
    if (option.category === 'thought_level') effort = String(params.value);
    if (option.category === 'mode') mode = String(params.value);
    if (option.category === 'collaboration_mode') collaboration = String(params.value);
    return { configOptions: options() };
  })
  .onNotification('session/cancel', async ({ params, client }) => {
    log({ method: 'session/cancel', params });
    await interrupted(client, params.sessionId, params._meta);
    enters(ownTurns.get(params.sessionId), { with: 'cancel' });
    if (!cancelled.has(params.sessionId) && prompting.has(params.sessionId)) early.add(params.sessionId);
    cancelled.get(params.sessionId)?.();
    cancelled.delete(params.sessionId);
  })
  .onRequest('_x.ai/session/rename', RENAME, ({ params }) => {
    log({ method: '_x.ai/session/rename', params });
    if (kind !== 'grok-build') throw RequestError.methodNotFound('_x.ai/session/rename');
    return { success: true };
  })
  .onRequest('_session/async_task/stop', STOPS_JOB, async ({ params, client }) => {
    const { sessionId, asyncTaskId } = params;
    const job = await stopping('_session/async_task/stop', params, asyncTaskId);
    if (job === undefined) return { stopped: false };
    await notified(client, 'session/update', { sessionId: job.sessionId, update: { sessionUpdate: 'async_task_state_update', asyncTaskId, state: 'stopped' } });
    if (kind === 'claude-agent-acp') {
      const { name, toolCallId } = job.update;
      await client.notify('_claude/sdkMessage', { sessionId, message: { type: 'system', subtype: 'task_notification', task_id: asyncTaskId, tool_use_id: toolCallId, status: 'stopped', summary: name } });
      await update(client, sessionId, { sessionUpdate: 'notice', severity: 'info', title: 'Task stopped by user', description: `${name}.` });
    }
    return { stopped: true };
  })
  .onRequest('_x.ai/task/kill', STOPS_JOB, async ({ params, client }) => {
    const { taskId } = params;
    const job = await stopping('_x.ai/task/kill', params, taskId);
    if (job !== undefined) await killed(client, job);
    return { result: { taskId, outcome: job === undefined ? (held(join(home, 'refuse-job-stop')) ?? 'not_found') : 'killed' } };
  })
  .onRequest('_x.ai/scheduler/delete', STOPS_JOB, async ({ params, client }) => {
    const { taskId } = params;
    const job = await stopping('_x.ai/scheduler/delete', params, taskId);
    if (job !== undefined) await notified(client, '_x.ai/scheduled_task_deleted', { sessionId: job.sessionId, update: { sessionUpdate: 'scheduled_task_deleted', task_id: taskId, reason: 'deleted' } });
    return { result: { taskId, deleted: job !== undefined } };
  })
  .onRequest('_x.ai/subagent/cancel', STOPS_JOB, async ({ params, client }) => {
    const { subagentId } = params;
    const job = await stopping('_x.ai/subagent/cancel', params, subagentId);
    if (job === undefined) return { result: { subagentId, cancelled: false, outcome: { kind: 'not_found' } } };
    await subagentCancelled(client, job, subagentId);
    return { result: { subagentId, cancelled: true, outcome: { kind: 'cancelled' } } };
  })
  .onRequest('_session/steering', STEERING, async ({ params, client }) => {
    const text = promptText(params.prompt);
    log({ method: '_session/steering', params, text });
    if (!steers) throw RequestError.methodNotFound('_session/steering');
    await released('hold-steering');
    if (existsSync(join(home, 'refuse-steering'))) throw new RequestError(-32603, 'the steer was refused');
    const steps = directives(text);
    const cuts = compacting.get(params.sessionId);
    if (reviewing.has(params.sessionId) || (cuts !== undefined && kind === 'codex-acp')) return { outcome: 'failed' };
    if (cuts !== undefined) {
      cuts(steps);
      return { outcome: 'injected' };
    }
    if ((kind === 'codex-acp' ? turning : prompting).has(params.sessionId)) {
      void (async () => {
        for (const line of steps) await directive(client, params.sessionId, line);
      })();
      return { outcome: 'injected' };
    }
    return { outcome: 'promptRequired' };
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    // A fifth of a second keeps the prompt out of what a steer finds running, as Claude Code's adapter queues a prompt only after awaits of its own.
    if (existsSync(join(home, 'queue-late'))) await new Promise((resolve) => setTimeout(resolve, 200));
    const refusal = lost.get(params.sessionId);
    if (refusal !== undefined) throw refusal;
    prompting.add(params.sessionId);
    early.delete(params.sessionId);
    const [first] = params.prompt;
    const planning = appServer !== null && first?.type === 'text' && first.text.trim() === '/plan';
    if (!planning) turning.add(params.sessionId);
    await replaying;
    const text = promptText(params.prompt);
    written(params.sessionId);
    log({ method: 'session/prompt', params, text });
    if (planning) {
      prompting.delete(params.sessionId);
      return plan(client, params.sessionId);
    }
    const command = randomUUID();
    await lifecycle(client, params.sessionId, command, 'queued');
    const own = ownTurns.get(params.sessionId);
    if (own !== undefined) {
      const entered = await new Promise<Entered>((resolve) => (own.queued = resolve));
      if (entered.with === 'cancel') {
        prompting.delete(params.sessionId);
        await lifecycle(client, params.sessionId, command, 'cancelled');
        return { stopReason: 'cancelled' };
      }
      if (entered.with === 'step') {
        await claudeTurnEnded(client, params.sessionId);
        await lifecycle(client, params.sessionId, command, 'started');
        for (const line of directives(text)) await directive(client, params.sessionId, line);
        entered.done();
        const stopReason = await own.ended.promise;
        prompting.delete(params.sessionId);
        return { stopReason };
      }
    }
    await lifecycle(client, params.sessionId, command, 'started');
    spent = {};
    try {
      if (appServer !== null) await turnStart(params.sessionId, text);
      const failure = failing();
      const steps = directives(text);
      const script = steps.length > 0 ? steps : failure === null ? unscripted() : [];
      for (const [index, line] of [...script, ...(failure === null ? [] : [failure])].entries()) {
        if (index === script.length) await failingNow(params.sessionId, line);
        if (line.startsWith('@held') && !holdsAnswers) {
          void (async () => {
            for (const later of script.slice(index + 1)) await directive(client, params.sessionId, later);
          })();
          return { stopReason: line === '@held refusal' ? 'refusal' : 'end_turn', ...spent };
        }
        const outcome = await directive(client, params.sessionId, line);
        if (outcome === 'answered') return { stopReason: 'end_turn' };
        if (outcome === 'cancelled') {
          await turnEnded(client, params.sessionId);
          return { stopReason: 'cancelled' };
        }
        if (outcome !== undefined) return outcome;
      }
      await turnEnded(client, params.sessionId);
      return { stopReason: 'end_turn', ...spent };
    } finally {
      prompting.delete(params.sessionId);
    }
  });

app.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
