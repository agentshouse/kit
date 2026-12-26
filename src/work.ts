import { readFileSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { now } from './clock.ts';
import { RUNNING_JOB, type Message } from './events.ts';
import { kitHome } from './home.ts';
import type { HarnessStream, Unread } from './messages.ts';

type Fields = Record<string, any>;

const ENDED_TASK = new Set(['completed', 'failed', 'killed']);
const SHELL_JOB = 'shell';
const SHELL_TASK = 'local_bash';
const COMMAND_ITEM = 'commandExecution';
const SCHEDULING = new Set(['CronCreate', 'CronDelete', 'ScheduleWakeup']);
const QUEUE_LIST = 'house-kit-queue-';
const SYNC = 'house-kit-sync-';
const ENDED_CALL = new Set(['completed', 'failed']);
const RUNS_WAIT = /^\s*(?:\S*\/)?house\s+agent\s+run(?:\s|$)/;
const WAKEUP = /Next wakeup scheduled for (\d\d):(\d\d):(\d\d) \(in (\d+)s\)/;
const HALF_DAY = 12 * 60 * 60 * 1000;
const SETTINGS = '.claude';
const SCHEDULE = 'scheduled_tasks.json';

export function codexLauncher(): string {
  return join(kitHome(), 'launchers', 'codex');
}

export type Shown = 'none' | 'runs' | 'work';

function shown(waits: Iterable<boolean>): Shown {
  let shown: Shown = 'none';
  for (const wait of waits) {
    if (!wait) return 'work';
    shown = 'runs';
  }
  return shown;
}

function joined(first: Shown, second: Shown): Shown {
  return first === 'work' || second === 'work' ? 'work' : first === 'runs' || second === 'runs' ? 'runs' : 'none';
}

export class Work implements HarnessStream {
  protected readonly changed: () => void;
  private readonly commands = new Map<string, string>();
  private readonly jobs = new Map<string, boolean>();

  constructor(changed: () => void) {
    this.changed = changed;
  }

  environment(_harness: string): Record<string, string> {
    return {};
  }

  streamOpened(): void {}

  streamed(_line: string): void {}

  streamLost(): void {}

  asks(_write: (message: object) => void): void {}

  caughtUp(): Promise<void> | null {
    return null;
  }

  read(message: Message): void {
    this.take(message);
    this.changed();
  }

  protected take(message: Message): void {
    const update = message.params?.update as Fields | undefined;
    if (message.method !== 'session/update' || update === undefined) return;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') this.called(update);
    if (update.sessionUpdate === 'async_task_spawned') {
      this.jobs.set(update.asyncTaskId, update.taskType === SHELL_JOB && RUNS_WAIT.test(this.commands.get(update.toolCallId) ?? ''));
    }
    if (update.sessionUpdate === 'async_task_state_update' && !RUNNING_JOB.has(update.state)) this.jobs.delete(update.asyncTaskId);
  }

  waits(job: string): boolean {
    return this.jobs.get(job) === true;
  }

  shown(): Shown {
    return shown(this.jobs.values());
  }

  runsWaits(): number {
    return [...this.jobs.values()].filter(Boolean).length;
  }

  runsTurn(): boolean {
    return true;
  }

  skipped(_message: Message): void {}

  close(): void {}

  private called(update: Fields): void {
    if (typeof update.rawInput?.command === 'string') this.commands.set(update.toolCallId, update.rawInput.command);
    if (ENDED_CALL.has(update.status)) this.commands.delete(update.toolCallId);
  }
}

class ClaudeWork extends Work {
  private readonly cwd: string;
  private level = new Map<string, unknown>();
  private readonly listed = new Set<string>();
  private readonly started = new Map<string, unknown>();
  private readonly unreadEnds = new Set<unknown>();
  private running = false;
  private idle = false;
  private answering = false;
  private readonly hooks = new Set<string>();
  private readonly calls = new Map<string, Fields>();
  private readonly crons = new Map<string, string>();
  private wakeups: number[] = [];
  private goal = false;
  private folder: FSWatcher | null = null;
  private settings: FSWatcher | null = null;
  private unwatched = false;

  constructor(cwd: string, changed: () => void) {
    super(changed);
    this.cwd = cwd;
    try {
      this.folder = watch(cwd, (_, name) => {
        if (name === null || name === SETTINGS) this.watchSettings();
      }).on('error', (error) => this.unwatch(error));
    } catch (error) {
      this.unwatch(error);
    }
    this.settings = this.settingsWatcher();
  }

  override close(): void {
    this.folder?.close();
    this.settings?.close();
  }

  protected override take(message: Message): void {
    super.take(message);
    if (message.method === '_claude/sdkMessage') this.sdk(message.params!.message as Fields);
    if (message.method === 'session/update') this.update(message.params!.update as Fields);
  }

  override shown(): Shown {
    const jobs = super.shown();
    if (jobs === 'work' || this.running || this.answering || this.hooks.size > 0 || this.crons.size > 0 || this.wakeups.length > 0 || this.goal) return 'work';
    const tasks = shown([...this.level, ...this.started].map(([id, type]) => type === SHELL_TASK && this.waits(id)));
    if (tasks === 'work' || this.durable()) return 'work';
    return joined(jobs, tasks);
  }

  override runsTurn(): boolean {
    return this.running || this.answering;
  }

  // A change with no patch may have ended its task, so tasks close only once every one of them had such a change.
  override skipped(message: Message): void {
    const sdk = message.method === '_claude/sdkMessage' ? (message.params?.message as Fields | undefined) : undefined;
    if (sdk?.subtype !== 'task_updated') return;
    this.unreadEnds.add(sdk.task_id);
    this.closeUnread();
  }

  private closeUnread(): void {
    if (![...this.started.keys()].every((id) => this.unreadEnds.has(id))) return;
    this.started.clear();
    this.unreadEnds.clear();
  }

  private sdk(message: Fields): void {
    switch (message.subtype) {
      case 'background_tasks_changed':
        this.level = new Map((message.tasks as Fields[]).map((task) => [task.task_id as string, task.task_type]));
        for (const id of this.level.keys()) {
          this.listed.add(id);
          this.started.delete(id);
        }
        this.closeUnread();
        break;
      case 'task_started':
        if (!this.listed.has(message.task_id)) this.started.set(message.task_id, message.task_type);
        break;
      case 'task_updated':
        if (ENDED_TASK.has(message.patch.status)) this.started.delete(message.task_id);
        this.closeUnread();
        break;
      case 'task_notification':
        this.started.delete(message.task_id);
        this.closeUnread();
        if (this.idle) this.answering = true;
        break;
      case 'session_state_changed':
        if (message.state === 'running' && !this.running) this.wakeups = this.wakeups.filter((due) => due > now());
        this.running = message.state === 'running';
        this.idle = message.state === 'idle';
        if (this.running) this.answering = false;
        break;
      case 'hook_started':
        this.hooks.add(message.hook_id);
        break;
      case 'hook_response':
        this.hooks.delete(message.hook_id);
        break;
    }
  }

  private update(update: Fields): void {
    const air = update._meta?.jetbrains?.air as Fields | undefined;
    if (update.sessionUpdate === 'session_info_update' && air !== undefined && 'goal' in air) {
      this.goal = air.goal?.status === 'active';
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
    const tool = update._meta?.claudeCode?.toolName as string | undefined;
    if (update.sessionUpdate === 'tool_call' && SCHEDULING.has(tool ?? '')) this.calls.set(update.toolCallId, { tool });
    const call = this.calls.get(update.toolCallId);
    if (call === undefined) return;
    if (update.rawInput !== undefined) call.input = update.rawInput;
    if (update.content !== undefined) call.content = update.content;
    if (update.status === 'failed') this.calls.delete(update.toolCallId);
    if (update.status !== 'completed') return;
    this.calls.delete(update.toolCallId);
    if (call.tool === 'CronCreate') this.crons.set(update.toolCallId, JSON.stringify(call.content ?? []));
    if (call.tool === 'ScheduleWakeup') this.wakeup(call);
    if (call.tool !== 'CronDelete') return;
    for (const [id, text] of this.crons) if (text.includes(String(call.input?.id))) this.crons.delete(id);
  }

  private wakeup(call: Fields): void {
    if (call.input?.stop === true) {
      this.wakeups = [];
      return;
    }
    const time = WAKEUP.exec(JSON.stringify(call.content ?? []));
    if (time === null) {
      this.wakeups.push(Infinity);
      return;
    }
    const fires = now() + Number(time[4]) * 1000;
    const due = new Date(fires);
    due.setHours(Number(time[1]), Number(time[2]), Number(time[3]), 0);
    if (due.getTime() - fires > HALF_DAY) due.setDate(due.getDate() - 1);
    if (fires - due.getTime() > HALF_DAY) due.setDate(due.getDate() + 1);
    this.wakeups.push(due.getTime());
  }

  private watchSettings(): void {
    this.settings?.close();
    this.settings = this.settingsWatcher();
    this.changed();
  }

  private settingsWatcher(): FSWatcher | null {
    try {
      return watch(join(this.cwd, SETTINGS), (_, name) => {
        if (name === null || name === SCHEDULE) this.changed();
      }).on('error', () => this.watchSettings());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.unwatch(error);
      return null;
    }
  }

  private unwatch(error: unknown): void {
    if (this.unwatched) return;
    this.unwatched = true;
    process.stderr.write(`kit: Kit does not watch the durable schedule in ${this.cwd}: ${(error as Error).message}\n`);
    this.changed();
  }

  private durable(): boolean {
    if (this.unwatched) return true;
    let text: string;
    try {
      text = readFileSync(join(this.cwd, SETTINGS, SCHEDULE), 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    try {
      return (JSON.parse(text) as { tasks?: unknown[] }).tasks?.length !== 0;
    } catch {
      return true;
    }
  }
}

class CodexWork extends Work {
  private readonly tapped: (message: Message) => void;
  private readonly unread: Unread;
  private readonly threads = new Map<string, boolean>();
  private readonly queues = new Map<string, number>();
  private readonly goals = new Set<string>();
  private readonly items = new Map<string, { type: unknown; id: string }>();
  private readonly hooks = new Set<string>();
  private readonly waiting: { heard: number; resolve: () => void }[] = [];
  private open = false;
  private lost = false;
  private write: ((message: object) => void) | null = null;
  private asked = 0;
  private heard = 0;
  private proving = -1;
  private proven = -1;

  constructor(changed: () => void, tapped: (message: Message) => void, unread: Unread) {
    super(changed);
    this.tapped = tapped;
    this.unread = unread;
  }

  override environment(harness: string): Record<string, string> {
    return { CODEX_PATH: codexLauncher(), HOUSE_KIT_CODEX: harness };
  }

  override streamOpened(): void {
    this.open = true;
  }

  override streamed(line: string): void {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return this.streamLost();
    }
    try {
      this.stream(message);
    } catch (error) {
      this.unread(message, error);
    }
    this.changed();
  }

  override streamLost(): void {
    this.lost = true;
    this.release();
    this.changed();
  }

  override asks(write: (message: object) => void): void {
    this.write = write;
    if (this.waiting.length > 0) this.prove();
  }

  protected override take(message: Message): void {
    super.take(message);
    this.heard++;
  }

  override caughtUp(): Promise<void> | null {
    if (this.lost || !this.open) return null;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiting.push({ heard: this.heard, resolve });
    this.prove();
    return promise;
  }

  override shown(): Shown {
    const jobs = super.shown();
    const items = shown([...this.items.values()].map(({ type, id }) => type === COMMAND_ITEM && this.waits(id)));
    if (
      jobs === 'work' ||
      items === 'work' ||
      this.lost ||
      [...this.threads.values()].some(Boolean) ||
      this.queues.size > 0 ||
      this.goals.size > 0 ||
      this.hooks.size > 0
    ) {
      return 'work';
    }
    if (this.proven !== this.heard) {
      this.prove();
      return 'work';
    }
    return joined(jobs, items);
  }

  private prove(): void {
    if (this.write === null || this.proving === this.heard) return;
    this.proving = this.heard;
    this.write({ jsonrpc: '2.0', id: `${SYNC}${this.heard}`, method: 'house-kit/sync' });
  }

  private release(): void {
    while (this.waiting[0] !== undefined && (this.lost || this.waiting[0].heard <= this.proven)) this.waiting.shift()!.resolve();
  }

  private stream(message: Message): void {
    const params = message.params as Fields;
    if (message.method !== undefined) {
      try {
        this.tapped(message);
      } catch (error) {
        this.unread(message, error);
      }
    }
    switch (message.method) {
      case 'thread/status/changed':
        this.threads.set(params.threadId, params.status.type === 'active' && params.status.activeFlags.length === 0);
        break;
      case 'thread/closed':
        this.threads.delete(params.threadId);
        break;
      case 'thread/queue/changed':
        this.queues.set(params.threadId, ++this.asked);
        this.write?.({ jsonrpc: '2.0', id: `${QUEUE_LIST}${this.asked}`, method: 'thread/queue/list', params: { threadId: params.threadId } });
        break;
      case 'thread/goal/updated':
        if (params.goal.status === 'active') this.goals.add(params.threadId);
        else this.goals.delete(params.threadId);
        break;
      case 'thread/goal/cleared':
        this.goals.delete(params.threadId);
        break;
      case 'item/started':
        this.items.set(`${params.threadId} ${params.item.id}`, { type: params.item.type, id: params.item.id });
        break;
      case 'item/completed':
        this.items.delete(`${params.threadId} ${params.item.id}`);
        break;
      case 'hook/started':
        this.hooks.add(params.run.id);
        break;
      case 'hook/completed':
        this.hooks.delete(params.run.id);
        break;
      case undefined:
        this.answered(message);
    }
  }

  private answered(message: Message): void {
    if (typeof message.id === 'string' && message.id.startsWith(SYNC)) {
      this.proven = Math.max(this.proven, Number(message.id.slice(SYNC.length)));
      this.release();
    } else if (typeof message.id === 'string' && message.id.startsWith(QUEUE_LIST)) {
      const asked = Number(message.id.slice(QUEUE_LIST.length));
      for (const [thread, latest] of this.queues) {
        if (latest === asked && message.result?.data?.length === 0) this.queues.delete(thread);
      }
    }
  }
}

interface Report {
  session: string;
  subagent: boolean;
  turn: string | null;
}

class GrokWork extends Work {
  private readonly running = new Map<string, string>();
  private readonly tasks = new Map<string, boolean>();
  private readonly subagents = new Set<string>();
  private readonly schedules = new Set<string>();
  private readonly goals = new Set<string>();
  private readonly reports = new Map<string, Report>();
  private unreadEnds = 0;

  override skipped(message: Message): void {
    if (message.method !== '_x.ai/task_completed') return;
    this.unreadEnds++;
    this.closeUnread();
  }

  // An end that cannot be read names no task, so tasks close only once there are as many such ends as tasks open.
  private closeUnread(): void {
    if (this.unreadEnds === 0 || this.unreadEnds < this.tasks.size) return;
    this.tasks.clear();
    this.unreadEnds = 0;
  }

  override read(message: Message): void {
    this.take(message);
    if (message.method !== '_x.ai/queue/changed' || (message.params!.runningPromptId ?? null) === null) this.changed();
  }

  protected override take(message: Message): void {
    super.take(message);
    const params = message.params as Fields | undefined;
    const update = params?.update as Fields | undefined;
    switch (message.method) {
      case '_x.ai/queue/changed':
        return this.queued(params!.sessionId, params!.runningPromptId);
      case '_x.ai/task_backgrounded':
        this.tasks.set(update!.task_id, RUNS_WAIT.test(update!.command ?? ''));
        return;
      case '_x.ai/task_completed':
        this.tasks.delete(update!.task_snapshot.task_id);
        this.closeUnread();
        return this.reported(params!.sessionId, update!, `task-completed-${update!.task_snapshot.task_id}`, false);
      case '_x.ai/scheduled_task_created':
        this.schedules.add(update!.task_id);
        return;
      case '_x.ai/scheduled_task_deleted':
        this.schedules.delete(update!.task_id);
        return;
      case '_x.ai/session_notification':
        return this.notified(params!.sessionId, update!);
    }
  }

  override shown(): Shown {
    const jobs = super.shown();
    if (
      jobs === 'work' ||
      this.subagents.size > 0 ||
      this.schedules.size > 0 ||
      this.goals.size > 0 ||
      this.reports.size > 0
    ) {
      return 'work';
    }
    return joined(jobs, shown(this.tasks.values()));
  }

  override waits(job: string): boolean {
    return super.waits(job) || this.tasks.get(job) === true;
  }

  override runsWaits(): number {
    return super.runsWaits() + [...this.tasks.values()].filter(Boolean).length;
  }

  private notified(session: string, update: Fields): void {
    switch (update.sessionUpdate) {
      case 'turn_completed':
        if (this.running.get(session) === update.prompt_id) this.running.delete(session);
        return this.settle(session, update.prompt_id);
      case 'subagent_spawned':
        this.subagents.add(update.subagent_id);
        return;
      case 'subagent_finished':
        this.subagents.delete(update.subagent_id);
        return this.reported(session, update, `subagent-completed-${update.subagent_id}`, true);
      case 'goal_updated':
        if (update.status === 'active') this.goals.add(update.goal_id);
        else this.goals.delete(update.goal_id);
        return;
    }
  }

  private reported(session: string, update: Fields, prompt: string, subagent: boolean): void {
    if (update.will_wake !== true || this.running.get(session) === prompt) return;
    this.reports.set(prompt, { session, subagent, turn: this.running.get(session) ?? null });
  }

  private queued(session: string, prompt: string | null | undefined): void {
    if (prompt === undefined || prompt === null) {
      this.running.delete(session);
      return;
    }
    this.running.set(session, prompt);
    this.reports.delete(prompt);
    for (const report of this.reports.values()) if (report.session === session) report.turn ??= prompt;
  }

  private settle(session: string, turn: string): void {
    for (const [prompt, report] of this.reports) {
      if (report.subagent && report.session === session && report.turn === turn) this.reports.delete(prompt);
    }
  }
}

export function workFor(kind: string, cwd: string, changed: () => void, tapped: (message: Message) => void, unread: Unread): Work {
  if (kind === 'claude-agent-acp') return new ClaudeWork(cwd, changed);
  if (kind === 'codex-acp') return new CodexWork(changed, tapped, unread);
  return new GrokWork(changed);
}
