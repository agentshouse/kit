import type { AvailableCommand, SessionConfigOption } from '@agentclientprotocol/sdk';
import type { Job, ModelTokens, PartOf, SessionState, Subagent } from '@agentshouse/session-content';
import { now } from './clock.ts';
import type { Called, FileLines, Kind } from './content.ts';
import { nextRun } from './cron.ts';

type Fields = Record<string, any>;

export interface Message {
  id?: unknown;
  method?: string;
  params?: Fields;
  result?: Fields;
}

export type Stop = 'end_turn' | 'refusal';

export type NoticeKind = PartOf<'notice'>['kind'];

type Status = 'running' | 'done' | 'failed' | 'stopped';

type Running = SessionState['running'][number]['kind'];

type Files = SessionState['files'];

type Limit = SessionState['limits'][number];

type Lifetimes = Required<Pick<ModelTokens, 'cache_write_5m' | 'cache_write_1h'>>;

type Written = Required<Pick<ModelTokens, 'cache_write'>> | Lifetimes;

export type Spent = { readonly model: string } & Required<Pick<ModelTokens, 'input' | 'cache_read' | 'output'>> & Written;

interface Reported {
  model: unknown;
  input: unknown;
  cache_write: unknown;
  cache_read: unknown;
  output: unknown;
}

interface Whole {
  model: string;
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}

export type Named = Pick<Subagent, 'label' | 'stop' | 'task'>;

export interface CallEvent {
  kind: 'call';
  key: string;
  parent: string | null;
  first: boolean;
  call: Called;
  uncalled?: true;
  subagent: ({ readonly state: Subagent['state'] } & Named) | null;
}

type ToldOf<One> = One extends unknown ? Omit<One, 'key' | 'started' | 'state' | 'ended'> : never;

export type JobTold = ToldOf<Job>;

export interface JobEvent {
  kind: 'job';
  key: string;
  parent: string | null;
  told: JobTold;
  state: Job['state'];
}

export interface OutputEvent {
  kind: 'output';
  key: string;
  command?: string;
  path?: string;
}

export interface StopRequest {
  method: string;
  params: Fields;
  stopped(answer: Fields): boolean;
}

export interface SaidEvent {
  kind: 'said';
  key: string;
  id: string | null;
  text: string;
  whole: boolean;
}

export type Event =
  | { kind: 'started' }
  | { kind: 'ended'; stop: Stop | null; rests?: true }
  | { kind: 'text'; id: string | null; text: string }
  | CallEvent
  | JobEvent
  | OutputEvent
  | SaidEvent
  | { kind: 'notice'; notice: NoticeKind; text: string }
  | { kind: 'failure'; failure: HarnessFailure }
  | { kind: 'image'; data: string; mediaType: string }
  | { kind: 'state'; state: Partial<SessionState> }
  | { kind: 'tokens'; tokens: Spent[] }
  | { kind: 'commands'; commands: AvailableCommand[] }
  | { kind: 'prompt'; id: string; state: string }
  | { kind: 'options'; options: SessionConfigOption[] };

type Counting = Kind | 'subagent' | 'plan';

interface Call {
  id: string;
  parent: string | null;
  counted: Counting | null;
  kind?: string;
  title?: string;
  status: string;
  rawInput?: Fields;
  rawOutput?: any;
  content?: Fields[];
  meta: Fields;
  imaged: boolean;
}

interface HeldJob {
  readonly parent: string | null;
  readonly told: JobTold;
  readonly status: Status;
}

const AUTONOMOUS_ORIGINS = new Set(['task-notification', 'peer', 'coordinator', 'observer', 'observer-activity']);

const DAY = 24 * 60 * 60 * 1000;
const SCHEDULING = new Set(['CronCreate', 'CronDelete', 'ScheduleWakeup']);
const EXPIRES = /Auto-expires after (\d+) days?/;
const WAKEUP = /Next wakeup scheduled for (\d\d):(\d\d):(\d\d) \(in (\d+)s\)/;

const FINISHED = new Set(['completed', 'failed', 'stopped']);
export const RUNNING_JOB = new Set(['running', 'paused']);
const STATES: Record<Status, Job['state']> = { running: 'running', done: 'ended', failed: 'failed', stopped: 'stopped' };
const ENDED: Record<string, Status> = { completed: 'done', failed: 'failed', stopped: 'stopped', killed: 'stopped', cancelled: 'stopped', interrupted: 'stopped' };
const JOB_STOPPED = 'Task stopped by user';
const NOTICES: Record<string, NoticeKind> = { info: 'info', warning: 'warning', error: 'error' };
// Claude Code names its limit windows without their length, so the Kit holds the length each name stands for.
const WINDOW_MINUTES: Record<string, number> = { five_hour: 300, seven_day: 10_080 };
const CHILD_UPDATES = new Set(['agent_message_chunk', 'tool_call', 'tool_call_update', 'async_task_spawned', 'async_task_state_update']);
const GROK_JOBS = new Set(['_x.ai/task_backgrounded', '_x.ai/task_completed', '_x.ai/monitor_event']);
const GROK_WORKFLOW_ENDED: Record<string, Status> = { complete: 'done', interrupted: 'done', failed: 'failed', cancelled: 'stopped' };

function startedItself(result: Fields): boolean {
  return AUTONOMOUS_ORIGINS.has(result.origin?.kind) && (result.user_message_uuids ?? []).length === 0;
}

function isWhole(report: Reported): report is Whole {
  const { model, ...figures } = report;
  return typeof model === 'string' && model !== '' && Object.values(figures).every((figure) => count(figure) !== null);
}

function counted(reports: Reported[], written: (model: string, total: number) => Written = (_model, total) => ({ cache_write: total })): Event[] {
  if (reports.length === 0 || !reports.every(isWhole)) return [];
  const tokens = reports.map(({ model, input, cache_write, cache_read, output }) => ({ model, input, ...written(model, cache_write), cache_read, output }));
  return [{ kind: 'tokens', tokens }];
}

function quotaReports(result: Fields | undefined, written: string): Reported[] {
  return ((result?._meta?.quota?.model_usage ?? []) as Fields[]).map(({ model, token_count: count }) => ({
    model,
    input: count?.inputTokens,
    cache_write: count?.[written],
    cache_read: count?.cachedInputTokens,
    output: count?.outputTokens,
  }));
}

function lifetimesOf(used: Fields | undefined): Lifetimes | null {
  const five = count(used?.cacheCreationEphemeral5mInputTokens);
  const hour = count(used?.cacheCreationEphemeral1hInputTokens);
  return five === null || hour === null ? null : { cache_write_5m: five, cache_write_1h: hour };
}

function joined(held: Lifetimes | null | undefined, more: Lifetimes | null): Lifetimes | null {
  if (held === undefined) return more;
  if (held === null || more === null) return null;
  return { cache_write_5m: held.cache_write_5m + more.cache_write_5m, cache_write_1h: held.cache_write_1h + more.cache_write_1h };
}

function linesOf(text: string): string[] {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function instant(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

function given<Key extends string>(texts: Record<Key, unknown>): { readonly [K in Key]?: string } {
  return Object.fromEntries(Object.entries(texts).filter(([, text]) => typeof text === 'string' && text.trim() !== '')) as { [K in Key]?: string };
}

function wakesAt(said: string): number | null {
  const time = WAKEUP.exec(said);
  if (time === null) return null;
  const fires = now() + Number(time[4]) * 1000;
  const due = new Date(fires);
  due.setHours(Number(time[1]), Number(time[2]), Number(time[3]), 0);
  if (due.getTime() - fires > DAY / 2) due.setDate(due.getDate() - 1);
  if (fires - due.getTime() > DAY / 2) due.setDate(due.getDate() + 1);
  return due.getTime();
}

function onOneLine(text: unknown): string {
  return String(text).trim().replace(/\s+/g, ' ');
}

function commandLabel(description: unknown, command: unknown): Named {
  return onOneLine(description) === onOneLine(command) ? {} : given({ label: description });
}

function changeCounts(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { added, removed };
}

function wholeFile(path: string, sign: '+' | '-', text: string): FileLines {
  const lines = linesOf(text).length;
  return sign === '+' ? { path, added: lines, removed: 0 } : { path, added: 0, removed: lines };
}

function patched(path: string, patch: Fields[]): FileLines {
  let added = 0;
  let removed = 0;
  for (const line of patch.flatMap((hunk) => hunk.lines as string[])) {
    if (line.startsWith('+')) added++;
    if (line.startsWith('-')) removed++;
  }
  return { path, added, removed };
}

function replacement(site: Fields): { added: number; removed: number } {
  const before = linesOf((site.line_prefix ?? '') + (site.old_string ?? ''));
  const after = linesOf((site.line_prefix ?? '') + (site.new_string ?? ''));
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return { added: after.length - head - tail, removed: before.length - head - tail };
}

function replaced(entry: Fields): FileLines {
  const sites: Fields[] = entry._meta?.details ?? [{ old_string: entry.oldText, new_string: entry.newText }];
  const hunks = sites.map(replacement);
  return {
    path: entry.path,
    added: hunks.reduce((sum, hunk) => sum + hunk.added, 0),
    removed: hunks.reduce((sum, hunk) => sum + hunk.removed, 0),
  };
}

function changedFiles(files: ReadonlyMap<string, { added: number; removed: number }>): Files {
  const changes = [...files.values()];
  return {
    count: files.size,
    added: changes.reduce((sum, change) => sum + change.added, 0),
    removed: changes.reduce((sum, change) => sum + change.removed, 0),
  };
}

function turnDiffFiles(diff: string): Files {
  const files = new Map<string, { added: number; removed: number }>();
  for (const section of diff.split(/^diff --git /m).filter((one) => one.trim() !== '')) {
    const header = section.split('\n')[0]!;
    const path = /^\+\+\+ b\/(.+)$/m.exec(section)?.[1] ?? header.slice(header.indexOf(' b/') + 3);
    files.set(path, changeCounts(section));
  }
  return changedFiles(files);
}

function merged(into: Fields, from: Fields | null | undefined): Fields {
  if (from === null || from === undefined) return into;
  const result: Fields = { ...into };
  for (const [key, value] of Object.entries(from)) {
    result[key] =
      typeof value === 'object' && value !== null && !Array.isArray(value) && typeof into[key] === 'object'
        ? merged(into[key] as Fields, value as Fields)
        : value;
  }
  return result;
}

function heldStatus(held: Call): Status {
  if (!FINISHED.has(held.status)) return 'running';
  return held.status === 'failed' ? 'failed' : 'done';
}

function backgroundKey(id: string): string {
  return `background ${id}`;
}

abstract class Reader {
  session: string | null = null;
  protected readonly calls = new Map<string, Call>();
  private readonly subagents = new Map<string, { readonly parent: string | null; readonly named: Named }>();
  protected readonly jobs = new Map<string, HeldJob>();
  private readonly work = new Map<string, Running>();
  private readonly seenOptions = new Map<string, unknown>();
  private readonly requestedOptions = new Map<string, unknown>();
  private readonly compactions = new Set<string>();
  private readonly turns = new Set<string>();
  private readonly edits = new Map<string, readonly FileLines[]>();
  protected abstract readonly watchedOptions: Record<string, NoticeKind>;

  read(message: Message): Event[] {
    if (message.method === undefined) return this.answered(message.result);
    const session = message.params?.sessionId as string | undefined;
    if (session !== undefined && this.session !== null && session !== this.session) {
      return this.elsewhere(session, message);
    }
    return this.own(message);
  }

  tap(_message: Message): Event[] {
    return [];
  }

  skipped(_message: Message): Event[] {
    return [];
  }

  requested(option: string, value: unknown): void {
    this.requestedOptions.set(option, value);
  }

  refused(option: string): void {
    this.requestedOptions.delete(option);
  }

  began(): Event[] {
    this.edits.clear();
    return [...this.editedFiles(), ...this.due()];
  }

  // Whether the harness holds a schedule or a wake-up it has yet to run.
  scheduled(): boolean {
    return false;
  }

  protected due(): Event[] {
    return [...this.jobs].flatMap(([key, { told, status }]) =>
      status === 'running' && told.kind === 'schedule' && told.next !== null && Date.parse(told.next) <= now() && this.repeats(key) ? this.tells(key, { ...told, next: null }) : [],
    );
  }

  protected repeats(_schedule: string): boolean {
    return true;
  }

  stops(key: string): StopRequest {
    return { method: '_session/async_task/stop', params: { sessionId: this.session, asyncTaskId: key }, stopped: ({ stopped }) => stopped === true };
  }

  closeTurn(): void {
    for (const [id, held] of this.calls) if (!this.outlives(held)) this.calls.delete(id);
  }

  protected outlives(held: Call): boolean {
    return held.counted === 'subagent';
  }

  protected answered(result: Fields | undefined): Event[] {
    if (typeof result?.sessionId === 'string' && this.session === null) this.session = result.sessionId;
    for (const option of (result?.configOptions ?? []) as Fields[]) {
      this.seenOptions.set(option.id, option.currentValue);
      this.requestedOptions.delete(option.id);
    }
    return [];
  }

  protected elsewhere(_session: string, _message: Message): Event[] {
    return [];
  }

  protected own(message: Message): Event[] {
    if (message.method !== 'session/update') return this.extension(message);
    return this.update(message.params!.update as Fields, null);
  }

  protected extension(_message: Message): Event[] {
    return [];
  }

  protected update(update: Fields, parent: string | null): Event[] {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (parent !== null) {
          return update.content.type === 'text' ? [{ kind: 'said', key: parent, id: update.messageId ?? null, text: update.content.text, whole: false }] : [];
        }
        if (update.content.type === 'image') return [{ kind: 'image', data: update.content.data, mediaType: update.content.mimeType }];
        return update.content.type === 'text' ? [{ kind: 'text', id: update.messageId ?? null, text: update.content.text }] : [];
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(update, parent);
      case 'usage_update':
        return [{ kind: 'state', state: this.used(update) }];
      case 'available_commands_update':
        return [{ kind: 'commands', commands: update.availableCommands }];
      case 'config_option_update':
        return [{ kind: 'options', options: update.configOptions }, ...this.optionsChanged(update.configOptions)];
      case 'compaction_update':
        if (update.status !== 'completed' || this.compactions.has(update.compactionId)) return [];
        this.compactions.add(update.compactionId);
        return [{ kind: 'notice', notice: 'compaction', text: '' }];
      case 'session_info_update':
        return this.info(update);
      case 'notice': {
        const said = [update.title, update.description].filter((text) => typeof text === 'string' && text !== '');
        return [{ kind: 'notice', notice: NOTICES[update.severity] ?? 'info', text: said.join('\n') }];
      }
      case 'async_task_spawned':
        if (update.taskType === 'turn') {
          this.turns.add(update.asyncTaskId);
          return [{ kind: 'started' }];
        }
        return this.spawned(update, parent);
      case 'async_task_progress':
        return this.prints(update.asyncTaskId, { path: update.outputFilePath });
      case 'async_task_state_update':
        if (this.turns.has(update.asyncTaskId)) {
          if (!RUNNING_JOB.has(update.state)) this.turns.delete(update.asyncTaskId);
          return [];
        }
        return [
          ...this.prints(update.asyncTaskId, { path: update.outputFilePath }),
          ...(RUNNING_JOB.has(update.state) ? [] : this.over(update.asyncTaskId, ENDED[update.state] ?? 'done')),
        ];
      default:
        return [];
    }
  }

  protected used(update: Fields): Partial<SessionState> {
    return { context: { used: update.used, window: update.size, breakdown: [] } };
  }

  private info(update: Fields): Event[] {
    const failure = sessionFailure(update);
    if (failure !== undefined) {
      return [failure.severity === 'warning' ? { kind: 'notice', notice: 'retry', text: failure.title } : { kind: 'failure', failure: failureOf(failure) }];
    }
    const suggestion = update._meta?.promptSuggestions?.suggestions?.[0]?.text;
    return typeof suggestion === 'string' ? [{ kind: 'state', state: { suggestion } }] : [];
  }

  protected handedOff(id: string | undefined): void {
    const held = id === undefined ? undefined : this.calls.get(id);
    if (held !== undefined && !FINISHED.has(held.status)) held.status = 'completed';
  }

  private spawned(update: Fields, parent: string | null): Event[] {
    const call = this.calls.get(update.toolCallId);
    this.handedOff(update.toolCallId);
    const kind = update.taskType === 'shell' || update.taskType === 'monitor' ? update.taskType : 'task';
    const label = kind === 'task' ? given({ label: update.description }) : commandLabel(call?.rawInput?.description, call?.rawInput?.command);
    return [
      ...this.starts(update.asyncTaskId, call?.parent ?? parent, { kind, ...label, ...(update.canStop === true ? { stop: 'alone' } : {}) }),
      ...this.prints(update.asyncTaskId, { command: this.commandOf(update.toolCallId), path: update.outputFilePath }),
    ];
  }

  protected commandOf(call: string | undefined): unknown {
    return call === undefined ? undefined : this.calls.get(call)?.rawInput?.command;
  }

  protected prints(key: string, said: { readonly command?: unknown; readonly path?: unknown }): Event[] {
    const kind = this.jobs.get(key)?.told.kind;
    const output = given({ command: said.command, path: said.path });
    return (kind === 'shell' || kind === 'monitor') && Object.keys(output).length > 0 ? [{ kind: 'output', key, ...output }] : [];
  }

  protected starts(key: string, parent: string | null, told: JobTold): Event[] {
    const held = this.jobs.get(key);
    const merged = { ...held?.told, ...told } as JobTold;
    if (held?.status === 'running') return this.tells(key, merged);
    this.jobs.set(key, { parent: held?.parent ?? parent, told: merged, status: 'running' });
    return [...this.runs(backgroundKey(key), told.kind), this.stands(key)];
  }

  private tells(key: string, told: JobTold): Event[] {
    const held = this.jobs.get(key)!;
    if (JSON.stringify(held.told) === JSON.stringify(told)) return [];
    this.jobs.set(key, { ...held, told });
    return [this.stands(key)];
  }

  protected over(key: string, status: Status): Event[] {
    const held = this.jobs.get(key);
    if (held === undefined || held.status === status || (held.status !== 'running' && status === 'stopped')) return [];
    this.jobs.set(key, { ...held, status });
    return [...this.runs(backgroundKey(key), null), this.stands(key)];
  }

  protected reported(key: string): Event[] {
    const told = this.jobs.get(key)?.told;
    return told?.kind === 'monitor' ? this.tells(key, { ...told, reports: { count: (told.reports?.count ?? 0) + 1, last: instant(now()) } }) : [];
  }

  private stands(key: string): JobEvent {
    const { parent, told, status } = this.jobs.get(key)!;
    return { kind: 'job', key, parent, told, state: STATES[status] };
  }

  protected runs(key: string, running: Running | null): Event[] {
    const before = this.work.get(key) ?? null;
    if (running === null) this.work.delete(key);
    else this.work.set(key, running);
    if (before === running) return [];
    const counts = new Map<Running, number>();
    for (const kind of this.work.values()) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    return [{ kind: 'state', state: { running: [...counts].map(([kind, count]) => ({ kind, count })) } }];
  }

  private optionsChanged(options: Fields[]): Event[] {
    const events: Event[] = [];
    for (const option of options) {
      const notice = this.watchedOptions[option.id];
      const before = this.seenOptions.get(option.id);
      this.seenOptions.set(option.id, option.currentValue);
      if (notice === undefined || before === undefined || before === option.currentValue) continue;
      if (this.requestedOptions.get(option.id) === option.currentValue) {
        this.requestedOptions.delete(option.id);
        continue;
      }
      events.push({ kind: 'notice', notice, text: String(option.currentValue) });
    }
    return events;
  }

  protected tool(update: Fields, parent: string | null): Event[] {
    let held = this.calls.get(update.toolCallId);
    if (held === undefined) {
      if (update.sessionUpdate !== 'tool_call') return [];
      held = { id: update.toolCallId, parent, counted: null, meta: {}, imaged: false, status: 'in_progress' };
      this.calls.set(held.id, held);
    }
    if (update.kind !== undefined) held.kind = update.kind;
    if (update.title !== undefined) held.title = update.title;
    if (update.status !== undefined && !FINISHED.has(held.status)) held.status = update.status;
    if (update.rawInput !== undefined) held.rawInput = merged(held.rawInput ?? {}, update.rawInput as Fields);
    if (update.rawOutput !== undefined) held.rawOutput = update.rawOutput;
    if (update.content !== undefined) held.content = update.content;
    held.meta = merged(held.meta, (update._meta ?? {}) as Fields);
    return this.shown(held);
  }

  protected shown(held: Call): Event[] {
    const first = held.counted === null;
    held.counted ??= this.kindOf(held);
    if (held.counted === 'plan') return [];
    if (held.counted === 'subagent') return this.subagent(held.id, held.parent, this.subagentStatus(held), first, this.named(held), this.subagentNow(held));
    const call: Called = { kind: held.counted, files: held.counted === 'edit' ? this.filesOf(held) : [], failed: this.failed(held) };
    return [{ kind: 'call', key: held.id, parent: held.parent, first, call, subagent: null }, ...this.edited(held.id, call), ...this.produced(held)];
  }

  protected subagent(key: string, parent: string | null, status: Status, first: boolean, named: Named, now = status): Event[] {
    const held = this.subagents.get(key);
    const kept = { parent: held?.parent ?? parent, named: { ...held?.named, ...named } };
    this.subagents.set(key, kept);
    const call: Called = { kind: 'other', files: [], failed: status === 'failed' };
    return [
      { kind: 'call', key, parent: kept.parent, first, call, subagent: { state: STATES[now], ...kept.named } },
      ...this.runs(key, now === 'running' ? 'subagent' : null),
    ];
  }

  protected named(held: Call): Named {
    return given({ label: held.rawInput?.description, task: held.rawInput?.prompt });
  }

  protected subagentStatus(held: Call): Status {
    return heldStatus(held);
  }

  protected subagentNow(held: Call): Status {
    return this.subagentStatus(held);
  }

  private failed(held: Call): boolean {
    if (held.status === 'failed') return true;
    const exit = held.rawOutput?.exit_code;
    return held.counted === 'command' && FINISHED.has(held.status) && typeof exit === 'number' && exit !== 0;
  }

  protected filesFromEdits(): boolean {
    return true;
  }

  private edited(key: string, call: Called): Event[] {
    if (call.kind !== 'edit' || !this.filesFromEdits()) return [];
    this.edits.set(key, call.files);
    return this.editedFiles();
  }

  private editedFiles(): Event[] {
    const files = new Map<string, { added: number; removed: number }>();
    for (const change of [...this.edits.values()].flat()) {
      const held = files.get(change.path);
      files.set(change.path, { added: (held?.added ?? 0) + change.added, removed: (held?.removed ?? 0) + change.removed });
    }
    return [{ kind: 'state', state: { files: changedFiles(files) } }];
  }

  protected produced(_call: Call): Event[] {
    return [];
  }

  protected abstract kindOf(call: Call): Counting;

  protected abstract filesOf(call: Call): FileLines[];
}

interface Schedule {
  readonly wakeup: boolean;
  readonly id: string | null;
  readonly said: string;
  readonly cron: string;
  // Infinity where the Kit cannot read the moment.
  next: number;
  // The time from which a firing is its last, nought for what runs once.
  readonly lastFrom: number;
}

class ClaudeReader extends Reader {
  protected override readonly watchedOptions: Record<string, NoticeKind> = { model: 'model' };
  private readonly settled = new Map<string, Status>();
  private readonly tasks = new Map<string, { readonly key: string; run: string | undefined }>();
  private readonly launches = new Map<string, string>();
  private readonly resumed = new Map<string, Status>();
  private readonly spoke = new Set<string>();
  private readonly answers = new Map<string, Fields>();
  private readonly windows = new Map<string, Limit>();
  private readonly schedules = new Map<string, Schedule>();
  private readonly made = new Set<string>();
  private readonly resumedAs = new Map<string, Named>();
  private readonly lived = new Map<string, Lifetimes | null>();
  private readonly compactsAt = new Map<string | undefined, { told: number; window: number; readonly of: Map<number, number> }>();
  private breakdown: readonly { readonly name: string; readonly tokens: number }[] = [];
  private stop: Stop | null = null;
  private resulted = false;
  private unanswered = false;
  // Claude Code tells twice, in one turn, of the last firing of a schedule that repeats: how many second messages this turn still waits for.
  private toldAgain = 0;

  protected override answered(result: Fields | undefined): Event[] {
    if (result?._meta?.quota === undefined) return super.answered(result);
    const spent = counted(quotaReports(result, 'cachedWriteTokens'), (model, total) => {
      const parts = this.lived.get(model);
      return parts !== undefined && parts !== null && parts.cache_write_5m + parts.cache_write_1h === total ? parts : { cache_write: total };
    });
    this.lived.clear();
    return [...spent, ...super.answered(result)];
  }

  private measured(usage: Record<string, Fields> | undefined): void {
    for (const [model, used] of Object.entries(usage ?? {})) this.lived.set(model, joined(this.lived.get(model), lifetimesOf(used)));
  }

  protected override own(message: Message): Event[] {
    const update = message.params?.update as Fields | undefined;
    const parent = update?._meta?.claudeCode?.parentToolUseId as string | undefined;
    if (parent === undefined) return super.own(message);
    return update!.sessionUpdate === 'tool_call' || update!.sessionUpdate === 'tool_call_update' ? this.tool(update!, this.keyOf(parent)) : [];
  }

  protected override used(update: Fields): Partial<SessionState> {
    return { context: { used: update.used, window: this.window(update._meta?.['_claude/model'], update.size, update.cost !== undefined), breakdown: this.breakdown } };
  }

  // Claude Code reports the window it compacts at apart from a model's whole one, which a turn's result names, and its adapter passes on the one it read last, under one name for a model and its 1M version.
  private window(model: string | undefined, told: number, result: boolean): number {
    const held = this.compaction(model);
    held.window = result ? Math.min(held.window, told) : (held.of.get(told) ?? told);
    if (result) held.of.set(told, held.window);
    held.told = told;
    return held.window;
  }

  private compaction(model: string | undefined): { told: number; window: number; readonly of: Map<number, number> } {
    const held = this.compactsAt.get(model) ?? { told: 0, window: Infinity, of: new Map<number, number>() };
    this.compactsAt.set(model, held);
    return held;
  }

  protected override update(update: Fields, parent: string | null): Event[] {
    if (update.sessionUpdate === 'notice' && update.title === JOB_STOPPED) return [];
    if (update.sessionUpdate === 'async_task_spawned' && update.taskType === 'turn') return [...super.update(update, parent), ...this.wokeItself()];
    if (update.sessionUpdate !== 'usage_update' || update.cost === undefined || this.unanswered) return super.update(update, parent);
    return [...super.update(update, parent), ...this.cycleEnded()];
  }

  private cycleEnded(): Event[] {
    const stop = this.stop;
    this.stop = null;
    this.resulted = false;
    return [{ kind: 'ended', stop }];
  }

  protected override extension(message: Message): Event[] {
    if (message.method !== '_claude/sdkMessage') return [];
    const sdk = message.params!.message as Fields;
    if (sdk.type === 'command_lifecycle') {
      if (sdk.wakeup_source === undefined) return [{ kind: 'prompt', id: sdk.command_uuid, state: sdk.state }];
      return [...(sdk.wakeup_source === 'schedule_wakeup' ? this.fired() : []), ...this.due(), ...this.wokeItself()];
    }
    const speaking = this.tasks.get(sdk.agent_id);
    if (speaking !== undefined && typeof sdk.parent_tool_use_id === 'string') this.launches.set(sdk.parent_tool_use_id, speaking.key);
    if (sdk.subtype === 'session_state_changed') return sdk.state === 'idle' && this.resulted ? this.cycleEnded() : [];
    switch (sdk.type) {
      case 'result':
        this.resulted = true;
        this.unanswered = false;
        if (startedItself(sdk)) {
          this.stop = null;
          // Where several jobs end together, Claude Code reports a result of no turns for each but the last before the one turn that answers them all.
          this.unanswered = sdk.num_turns === 0 && sdk.is_error !== true;
        } else {
          this.measured(sdk.model_usage_since_last_result);
          this.stop = sdk.stop_reason === 'refusal' ? 'refusal' : sdk.is_error === true ? null : 'end_turn';
        }
        return count(sdk.duration_ms) === null ? resultFailure(sdk) : [...resultFailure(sdk), { kind: 'state', state: { duration: sdk.duration_ms } }];
      case 'assistant':
        return this.assistant(sdk);
      case 'user':
        return this.user(sdk);
      case 'rate_limit_event':
        return this.limited(sdk.rate_limit_info as Fields);
    }
    return typeof sdk.task_id === 'string' || typeof sdk.tool_use_id === 'string' ? this.task(sdk) : [];
  }

  private task(sdk: Fields): Event[] {
    const known = this.tasks.get(sdk.task_id);
    if (known === undefined && sdk.subtype === 'task_started' && sdk.tool_use_id !== undefined) {
      this.tasks.set(sdk.task_id, { key: sdk.tool_use_id, run: sdk.run_id });
      const call = this.calls.get(sdk.tool_use_id);
      if (call === undefined || sdk.subagent_type === undefined || this.toolName(call) !== 'SendMessage') return [];
      call.counted = 'subagent';
      this.resumedAs.set(call.id, given({ label: sdk.description, task: sdk.prompt }));
      return this.resume(call.id);
    }
    if (known?.run !== undefined && sdk.run_id < known.run) return [];
    const again = known?.run !== undefined && sdk.run_id > known.run;
    if (again) known.run = sdk.run_id;
    const key: string | undefined = known?.key ?? sdk.tool_use_id;
    if (key === undefined) return [];
    const resumed = again ? this.resume(key) : [];
    return sdk.subtype === 'task_notification' ? [...resumed, ...this.settle(key, ENDED[sdk.status] ?? 'done', sdk.summary)] : resumed;
  }

  private keyOf(launch: string): string {
    return this.launches.get(launch) ?? launch;
  }

  private resume(key: string): Event[] {
    const held = this.calls.get(key);
    if (held?.counted !== 'subagent') return [];
    this.resumed.set(key, 'running');
    this.spoke.delete(key);
    return this.shown(held);
  }

  private settle(key: string, status: Status, summary: unknown): Event[] {
    const held = this.calls.get(key);
    if (held?.counted !== 'subagent' && held !== undefined) return [];
    (this.resumed.has(key) ? this.resumed : this.settled).set(key, status);
    if (held === undefined) return [];
    const reported = status === 'done' && !this.spoke.has(key) ? this.said(key, [{ type: 'text', text: summary }]) : [];
    return [...reported, ...this.shown(held)];
  }

  private said(key: string, content: unknown): Event[] {
    const events: Event[] = [];
    for (const block of (Array.isArray(content) ? content : []) as Fields[]) {
      if (block.type === 'tool_use') this.spoke.delete(key);
      if (block.type !== 'text' || typeof block.text !== 'string' || block.text === '') continue;
      this.spoke.add(key);
      events.push({ kind: 'said', key, id: null, text: block.text, whole: true });
    }
    return events;
  }

  // Some models return what the Agent or a sub-agent writes before a call as a thinking block that holds a summary of it, and Claude Code lists the places of such blocks. Any other thinking stays as it is and is never shown: the user's own settings can fill it with the Agent's reasoning.
  private written(sdk: Fields): Fields[] {
    const places = (sdk.narration_block_indexes ?? []) as number[];
    const content = (Array.isArray(sdk.message?.content) ? sdk.message.content : []) as Fields[];
    return content.map((block, place) => (places.includes(place) ? { type: 'text', text: block.thinking, note: `${sdk.uuid}:${place}` } : block));
  }

  private notes(content: Fields[]): Event[] {
    return content.flatMap(({ note, text }) => (note !== undefined && typeof text === 'string' && text !== '' ? [{ kind: 'text' as const, id: note, text }] : []));
  }

  private assistant(sdk: Fields): Event[] {
    const written = this.written(sdk);
    const said = typeof sdk.parent_tool_use_id === 'string' ? this.said(this.keyOf(sdk.parent_tool_use_id), written) : this.notes(written);
    const usage = sdk.context_usage as Fields | undefined;
    if (usage === undefined) return said;
    this.breakdown = (usage.categories as Fields[]).map((category) => ({ name: category.name, tokens: category.tokens }));
    // Its report names a model's 1M version so, where every other frame names the model alone.
    const held = this.compaction(usage.model.replace('[1m]', ''));
    held.window = usage.raw_max_tokens;
    held.of.set(held.told, held.window);
    return [...said, { kind: 'state', state: { context: { used: usage.total_tokens, window: held.window, breakdown: this.breakdown } } }];
  }

  private user(sdk: Fields): Event[] {
    const content = sdk.message?.content;
    if (!Array.isArray(content)) return [];
    const events: Event[] = [];
    for (const block of content as Fields[]) {
      if (block.type !== 'tool_result') continue;
      this.answers.set(block.tool_use_id, (sdk.tool_use_result ?? {}) as Fields);
      const held = this.calls.get(block.tool_use_id);
      if (held !== undefined) events.push(...this.shown(held));
    }
    return events;
  }

  private limited(info: Fields | undefined): Event[] {
    for (const [name, window] of Object.entries((info?.unifiedWindows ?? {}) as Record<string, Fields>)) {
      const minutes = WINDOW_MINUTES[name] ?? WINDOW_MINUTES[name.replace(/_[a-z]+$/, '')];
      if (typeof window.utilization !== 'number' || minutes === undefined) continue;
      this.windows.set(name, {
        name: name in WINDOW_MINUTES ? null : name,
        minutes,
        percent: Math.round(window.utilization * 1000) / 10,
        resets: typeof window.resetsAt === 'number' ? instant(window.resetsAt * 1000) : null,
      });
    }
    return this.windows.size === 0 ? [] : [{ kind: 'state', state: { limits: [...this.windows.values()] } }];
  }

  private toolName(held: Call): string {
    return (held.meta.claudeCode?.toolName as string | undefined) ?? '';
  }

  protected override kindOf(held: Call): Counting {
    const tool = this.toolName(held);
    if (tool === 'Agent' || tool === 'Task' || held.meta.jetbrains?.air?.subagent === true) return 'subagent';
    if (tool.startsWith('mcp__')) return 'other';
    if (tool === 'Bash') return 'command';
    return held.kind === 'edit' ? 'edit' : 'other';
  }

  protected override subagentStatus(held: Call): Status {
    const settled = this.settled.get(held.id);
    if (settled !== undefined) return settled;
    const answered = this.answers.get(held.id);
    const launched = held.meta.claudeCode?.toolResponse?.isAsync === true || answered?.status === 'async_launched';
    if (launched || (!FINISHED.has(held.status) && answered === undefined)) return 'running';
    return held.status === 'failed' ? 'failed' : 'done';
  }

  protected override subagentNow(held: Call): Status {
    return this.resumed.get(held.id) ?? this.subagentStatus(held);
  }

  protected override named(held: Call): Named {
    return this.resumedAs.get(held.id) ?? super.named(held);
  }

  protected override filesOf(held: Call): FileLines[] {
    const result = this.answers.get(held.id) ?? {};
    const path = result.filePath ?? held.rawInput?.file_path;
    if (typeof path !== 'string') return [];
    if (Array.isArray(result.structuredPatch) && result.structuredPatch.length > 0) return [patched(path, result.structuredPatch)];
    if (result.type === 'create' && typeof result.content === 'string') return [wholeFile(path, '+', result.content)];
    return [{ path, added: 0, removed: 0 }];
  }

  protected override produced(held: Call): Event[] {
    if (held.status !== 'completed') return [];
    const tool = this.toolName(held);
    if (tool === 'CronDelete') return this.deleted(held.rawInput?.id);
    if (!SCHEDULING.has(tool) || this.made.has(held.id)) return [];
    this.made.add(held.id);
    const [result, said, asks] = [this.answers.get(held.id) ?? {}, JSON.stringify(held.content ?? []), String(held.rawInput?.prompt ?? '')];
    return tool === 'CronCreate' ? this.scheduledBy(held, result, said, asks) : this.wokenBy(held, result, said, asks);
  }

  override scheduled(): boolean {
    return this.schedules.size > 0;
  }

  override closeTurn(): void {
    super.closeTurn();
    this.toldAgain = 0;
  }

  // A sub-agent that works on sets a schedule in a turn that may close before the answer comes.
  protected override outlives(held: Call): boolean {
    return super.outlives(held) || (SCHEDULING.has(this.toolName(held)) && !FINISHED.has(held.status));
  }

  // A wake-up is over at the first turn from its moment on.
  protected override due(): Event[] {
    const woken = [...this.schedules].flatMap(([key, { wakeup, next }]) => (wakeup && next <= now() ? this.scheduleOver(key, 'done') : []));
    return [...woken, ...super.due()];
  }

  protected override repeats(schedule: string): boolean {
    return this.schedules.get(schedule)?.lastFrom !== 0;
  }

  // Claude Code does not name the schedule that fires, so it is the one due whose moment came first. A message that comes while none is due is the second of a last firing, or else of a schedule whose moment the Kit cannot read.
  private fired(): Event[] {
    const crons = [...this.schedules].filter(([, { wakeup }]) => !wakeup).sort(([, one], [, other]) => one.next - other.next);
    const due = crons.find(([, { next }]) => next <= now());
    if (due === undefined && this.toldAgain > 0) {
      this.toldAgain -= 1;
      return [];
    }
    const [key, schedule] = due ?? crons.find(([, { next }]) => next === Infinity) ?? [];
    if (key === undefined || schedule === undefined) return [];
    if (schedule.lastFrom > now()) {
      schedule.next = nextRun(schedule.id ?? '', schedule.cron, now());
      return [];
    }
    if (this.repeats(key)) this.toldAgain += 1;
    return this.scheduleOver(key, 'done');
  }

  // A wake-up whose moment the Kit cannot read is taken for run at the next turn Claude Code starts by itself.
  private wokeItself(): Event[] {
    return [...this.schedules].flatMap(([key, { wakeup, next }]) => (wakeup && next === Infinity ? this.scheduleOver(key, 'done') : []));
  }

  private scheduleOver(key: string, status: Status): Event[] {
    this.schedules.delete(key);
    return this.over(key, status);
  }

  private scheduledBy(held: Call, result: Fields, said: string, asks: string): Event[] {
    const id = typeof result.id === 'string' ? result.id : null;
    const next = typeof result.nextFireAt === 'number' ? result.nextFireAt : null;
    const age = typeof result.maxAgeMs === 'number' ? result.maxAgeMs : Number(EXPIRES.exec(said)?.[1] ?? Infinity) * DAY;
    const once = (result.recurring ?? held.rawInput?.recurring) === false;
    this.schedules.set(held.id, { wakeup: false, id, said, cron: String(held.rawInput?.cron ?? ''), next: next ?? Infinity, lastFrom: once ? 0 : now() + age });
    return id === null ? [] : this.starts(held.id, held.parent, { kind: 'schedule', next: next === null ? null : instant(next), asks });
  }

  private deleted(id: unknown): Event[] {
    if (typeof id !== 'string') return [];
    return [...this.schedules].flatMap(([key, schedule]) => ((schedule.id === null ? schedule.said.includes(id) : schedule.id === id) ? this.scheduleOver(key, 'stopped') : []));
  }

  // Claude Code waits for one wake-up at a time, and answers a loop it ends with a moment of nought.
  private wokenBy(held: Call, result: Fields, said: string, asks: string): Event[] {
    const replaced = [...this.schedules].flatMap(([key, { wakeup }]) => (wakeup ? this.scheduleOver(key, 'stopped') : []));
    if (held.rawInput?.stop === true || result.scheduledFor === 0) return replaced;
    const told = typeof result.scheduledFor === 'number' ? result.scheduledFor : null;
    this.schedules.set(held.id, { wakeup: true, id: null, said, cron: '', next: told ?? wakesAt(said) ?? Infinity, lastFrom: 0 });
    if (told === null) return replaced;
    return [...replaced, ...this.starts(held.id, held.parent, { kind: 'schedule', next: instant(told), asks, ...given({ label: held.rawInput?.reason }) })];
  }
}

export const STREAM_LOST = 'house-kit/stream-lost';

// The adapter names a sub-agent that goes on after it reported its end by its thread and a count.
function threadOf(subagent: string): string {
  return subagent.replace(/:generation:\d+$/, '');
}

class CodexReader extends Reader {
  protected override readonly watchedOptions: Record<string, NoticeKind> = {};
  private readonly children = new Set<string>();
  private readonly items = new Map<string, Fields>();
  private readonly working = new Set<string>();
  private readonly kept = new Map<string, string>();
  private readonly told = new Map<string, string>();
  private readonly wrote = new Map<string, Fields[]>();
  private readonly ended = new Map<string, Status>();
  private readonly finished = new Map<string, Status>();
  private lost = false;

  protected override answered(result: Fields | undefined): Event[] {
    return [...counted(quotaReports(result, 'cacheWriteInputTokens')), ...super.answered(result)];
  }

  protected override filesFromEdits(): boolean {
    return false;
  }

  protected override commandOf(call: string | undefined): unknown {
    return super.commandOf(call) ?? (call === undefined ? undefined : this.items.get(call)?.command);
  }

  override tap(message: Message): Event[] {
    const params = (message.params ?? {}) as Fields;
    if (message.method === 'account/rateLimits/updated') return this.limited(params.rateLimits as Fields);
    if (message.method === STREAM_LOST) return this.untold();
    if (message.method === 'turn/started') {
      this.working.add(params.threadId);
      this.ended.delete(params.threadId);
    }
    if (message.method === 'turn/completed') this.working.delete(params.threadId);
    if (params.threadId !== this.session && !this.children.has(params.threadId)) return [];
    switch (message.method) {
      case 'item/started':
      case 'item/completed': {
        this.items.set(params.item.id, params.item);
        if (message.method === 'item/completed' && params.item.type === 'collabAgentToolCall' && params.item.tool === 'spawnAgent') this.startedBy(params.item);
        if (message.method === 'item/completed' && params.item.type === 'agentMessage' && params.threadId !== this.session) return this.written(params.threadId, params.item);
        const held = this.calls.get(params.item.id);
        return held === undefined ? [] : this.shown(held);
      }
      case 'turn/completed':
        if (params.threadId !== this.session) return this.rested(params.threadId, ENDED[params.turn.status] ?? 'failed');
        return count(params.turn?.durationMs) !== null ? [{ kind: 'state', state: { duration: params.turn.durationMs } }] : [];
      case 'turn/diff/updated':
        return params.threadId === this.session ? [{ kind: 'state', state: { files: turnDiffFiles(params.diff) } }] : [];
      default:
        return [];
    }
  }

  private startedBy({ id, receiverThreadIds: threads }: Fields): void {
    for (const thread of threads as string[]) {
      if (this.children.has(thread)) continue;
      this.children.add(thread);
      this.kept.set(thread, id);
    }
  }

  protected override subagentStatus(held: Call): Status {
    return this.finished.get(held.id) ?? (held.status === 'failed' ? 'failed' : 'running');
  }

  // An interrupted answer ends its sub-agents for the adapter alone, which says nothing more of them, so one whose turn Codex still runs is read on from Codex's own stream.
  private reports(key: string, state: Status): Event[] {
    const thread = threadOf(key);
    if (this.working.has(thread)) return this.keeps(key);
    return [...this.unsaid(thread, key), ...this.leaves(thread, key, this.ended.get(thread) ?? state)];
  }

  private keeps(key: string): Event[] {
    const thread = threadOf(key);
    this.kept.set(thread, key);
    return this.unsaid(thread, key);
  }

  private unsaid(thread: string, key: string): Event[] {
    const wrote = this.wrote.get(thread) ?? [];
    this.wrote.delete(thread);
    return wrote.flatMap((item) => this.rest(key, item));
  }

  private written(thread: string, item: Fields): Event[] {
    const key = this.kept.get(thread);
    if (key !== undefined) return this.rest(key, item);
    this.wrote.set(thread, [...(this.wrote.get(thread) ?? []), item]);
    return [];
  }

  private rest(key: string, { id, text }: Fields): Event[] {
    const told = this.told.get(id) ?? '';
    this.told.delete(id);
    return text.startsWith(told) && text !== told ? [{ kind: 'said', key, id, text: text.slice(told.length), whole: true }] : [];
  }

  private rested(thread: string, status: Status): Event[] {
    const key = this.kept.get(thread);
    if (key !== undefined) return this.leaves(thread, key, status);
    this.ended.set(thread, status);
    return [];
  }

  private leaves(thread: string, key: string, status: Status): Event[] {
    this.kept.delete(thread);
    this.wrote.delete(thread);
    this.ended.delete(thread);
    this.finished.set(key, status);
    return this.subagent(key, null, status, false, {});
  }

  private untold(): Event[] {
    this.lost = true;
    this.working.clear();
    return [
      ...[...this.kept].flatMap(([thread, key]) => this.leaves(thread, key, 'stopped')),
      ...[...this.calls.values()].flatMap((held) => (held.counted === 'subagent' && this.subagentStatus(held) === 'running' ? this.leaves(held.id, held.id, 'stopped') : [])),
    ];
  }

  private limited(limits: Fields | undefined): Event[] {
    const windows = [limits?.primary, limits?.secondary].filter((window): window is Fields => typeof window?.usedPercent === 'number');
    if (windows.length === 0) return [];
    const name = typeof limits!.limitName === 'string' ? limits!.limitName : null;
    const limited = windows.map((window) => ({
      name,
      // Codex sends each window's length; a limit always carries one, so a window Codex sends without it has 0.
      minutes: count(window.windowDurationMins) ?? 0,
      percent: window.usedPercent,
      resets: typeof window.resetsAt === 'number' ? instant(window.resetsAt * 1000) : null,
    }));
    return [{ kind: 'state', state: { limits: limited } }];
  }

  protected override own(message: Message): Event[] {
    if (message.method === 'session/request_permission' && message.params!.toolCall?.kind === 'switch_mode') {
      return [{ kind: 'started' }];
    }
    return super.own(message);
  }

  protected override update(update: Fields, parent: string | null): Event[] {
    switch (update.sessionUpdate) {
      case 'session_info_update': {
        const codex = update._meta?.codex as Fields | undefined;
        if (codex?.threadStatus?.type === 'active') return [{ kind: 'started' }];
        if (codex?.threadStatus?.type === 'idle') return [{ kind: 'ended', stop: null, rests: true }];
        return super.update(update, parent);
      }
      case 'subagent_spawned': {
        const first = !this.children.has(update.subagentSessionId);
        this.children.add(update.subagentSessionId);
        const kept = this.kept.get(threadOf(update.subagentSessionId));
        const before = kept === undefined ? [] : this.leaves(threadOf(update.subagentSessionId), kept, 'done');
        const task = update.task === `Delegated task for ${update.name}` ? null : update.task;
        return [...before, ...this.subagent(update.subagentSessionId, parent, 'running', first, given({ label: update.name, task }))];
      }
      case 'subagent_state_update':
        if (!this.children.has(update.subagentSessionId)) return [];
        return this.reports(update.subagentSessionId, ENDED[update.state] ?? 'failed');
      case 'agent_message_chunk':
        if (parent !== null && update.content.type === 'text') this.told.set(update.messageId, (this.told.get(update.messageId) ?? '') + update.content.text);
        return super.update(update, parent);
      default:
        return super.update(update, parent);
    }
  }

  protected override elsewhere(session: string, message: Message): Event[] {
    const update = message.params?.update as Fields | undefined;
    if (!this.children.has(session) || update === undefined) return [];
    if (update.sessionUpdate === 'subagent_spawned' || update.sessionUpdate === 'subagent_state_update') return this.update(update, session);
    return CHILD_UPDATES.has(update.sessionUpdate) ? this.update(update, session) : [];
  }

  protected override kindOf(held: Call): Counting {
    if (held.meta.is_mcp_tool_call === true) return 'other';
    if (held.meta.jetbrains?.air?.subagent === true && held.rawInput?.receiverThreadIds !== undefined && !this.lost) return 'subagent';
    if (held.kind === 'execute') return 'command';
    return held.kind === 'edit' ? 'edit' : 'other';
  }

  protected override filesOf(held: Call): FileLines[] {
    const item = this.items.get(held.id);
    if (item?.type !== 'fileChange') return [];
    return (item.changes as Fields[]).map((change) => {
      if (change.kind?.type === 'add') return wholeFile(change.path, '+', change.diff);
      if (change.kind?.type === 'delete') return wholeFile(change.path, '-', change.diff);
      return { path: change.kind?.move_path ?? change.path, ...changeCounts(change.diff) };
    });
  }

  protected override produced(held: Call): Event[] {
    if (held.imaged || held.kind === 'read' || held.parent !== null) return [];
    const image = (held.content ?? []).find((entry) => entry.type === 'content' && entry.content?.type === 'image');
    if (image === undefined) return [];
    held.imaged = true;
    return [{ kind: 'image', data: image.content.data, mediaType: image.content.mimeType }];
  }
}

class GrokReader extends Reader {
  protected override readonly watchedOptions: Record<string, NoticeKind> = {};
  private readonly children = new Map<string, string | null>();
  private readonly spawnedAs = new Map<string, string>();
  private readonly fired = new Map<string, unknown>();
  private readonly settled = new Map<string, Status>();
  private models: Fields[] = [];
  private model: string | null = null;
  private unreadEnds = 0;

  override stops(key: string): StopRequest {
    const sessionId = this.session;
    const kind = this.jobs.get(key)?.told.kind;
    if (kind === undefined) {
      return { method: '_x.ai/subagent/cancel', params: { sessionId, subagentId: this.spawnedAs.get(key) }, stopped: ({ result }) => result?.cancelled === true };
    }
    if (kind === 'schedule') return { method: '_x.ai/scheduler/delete', params: { sessionId, taskId: key }, stopped: ({ result }) => result?.deleted === true };
    return { method: '_x.ai/task/kill', params: { sessionId, taskId: key }, stopped: ({ result }) => result?.outcome === 'killed' || result?.outcome === 'already_exited' };
  }

  override skipped(message: Message): Event[] {
    if (message.method !== '_x.ai/task_completed') return [];
    this.unreadEnds++;
    return this.closeUnread();
  }

  private closeUnread(): Event[] {
    const open = [...this.jobs].filter(([, { told, status }]) => status === 'running' && (told.kind === 'shell' || told.kind === 'monitor'));
    if (this.unreadEnds === 0 || this.unreadEnds < open.length) return [];
    this.unreadEnds = 0;
    return open.flatMap(([key]) => this.over(key, 'done'));
  }

  protected override answered(result: Fields | undefined): Event[] {
    if (result?.models !== undefined) this.offered(result.models);
    return super.answered(result);
  }

  override read(message: Message): Event[] {
    const session = message.params?.sessionId as string;
    if (this.session !== null && session !== undefined && session !== this.session && !this.children.has(session)) return [];
    if (message.method === '_x.ai/queue/changed') {
      return (message.params!.runningPromptId ?? null) !== null && session === this.session ? [{ kind: 'started' }] : [];
    }
    if (message.params?.update?.sessionUpdate === 'turn_completed') {
      if (session !== this.session) return [];
      return [...this.spent(message.params.update.usage as Fields | null | undefined), { kind: 'ended', stop: null }];
    }
    if (message.method === '_x.ai/models/update') {
      this.offered(message.params!);
      return [];
    }
    return super.read(message);
  }

  protected override elsewhere(session: string, message: Message): Event[] {
    const parent = this.children.get(session);
    const update = message.params?.update as Fields | undefined;
    if (typeof parent !== 'string') return [];
    if (GROK_JOBS.has(message.method!)) return this.extension(message);
    if (message.method !== 'session/update' || !CHILD_UPDATES.has(update?.sessionUpdate)) return [];
    return this.update(update!, parent);
  }

  private spent(usage: Fields | null | undefined): Event[] {
    const models = Object.entries((usage?.modelUsage ?? {}) as Record<string, Fields | null>);
    return counted(
      models.map(([model, used]) => ({
        model,
        input: used?.inputTokens - used?.cachedReadTokens - used?.cacheCreationTokens,
        cache_write: used?.cacheCreationTokens,
        cache_read: used?.cachedReadTokens,
        output: used?.outputTokens,
      })),
    );
  }

  private offered(models: Fields): void {
    this.models = models.availableModels ?? this.models;
    this.model = models.currentModelId ?? this.model;
  }

  private window(): number | null {
    return this.models.find((model) => model.modelId === this.model)?._meta?.totalContextTokens ?? null;
  }

  protected override extension(message: Message): Event[] {
    const update = message.params?.update as Fields | undefined;
    switch (message.method) {
      case '_x.ai/task_backgrounded': {
        this.handedOff(update!.tool_call_id);
        const parent = this.calls.get(update!.tool_call_id)?.parent ?? null;
        const kind = update!.monitor_description === undefined ? 'shell' : 'monitor';
        return [
          ...this.starts(update!.task_id, parent, { kind, ...commandLabel(update!.description, update!.command), stop: 'alone' }),
          ...this.prints(update!.task_id, { command: update!.command, path: update!.output_file }),
        ];
      }
      case '_x.ai/monitor_event':
        return this.reported(update!.task_id);
      case '_x.ai/task_completed': {
        const snapshot = update!.task_snapshot as Fields;
        const ended = this.over(snapshot.task_id, snapshot.explicitly_killed === true ? 'stopped' : snapshot.exit_code === 0 ? 'done' : 'failed');
        return [...ended, ...this.closeUnread()];
      }
      case '_x.ai/scheduled_task_created':
      case '_x.ai/scheduled_task_fired':
        if (typeof update!.subagent_id === 'string') this.fired.set(update!.subagent_id, update!.prompt);
        return this.starts(update!.task_id, null, { kind: 'schedule', next: instant(Date.parse(update!.next_fire_at)), asks: update!.prompt, stop: 'alone' });
      case '_x.ai/scheduled_task_deleted':
        return this.over(update!.task_id, update!.reason === 'deleted' ? 'stopped' : 'done');
      case '_x.ai/session_notification':
        return this.notification(update!);
      default:
        return [];
    }
  }

  private notification(update: Fields): Event[] {
    switch (update.sessionUpdate) {
      case 'response_completed': {
        const usage = update.usage as Fields;
        const window = this.window();
        if (window === null) return [];
        const used =
          usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + usage.output_tokens;
        return [{ kind: 'state', state: { context: { used, window, breakdown: [] } } }];
      }
      case 'subagent_spawned': {
        if (typeof update.workflow_run_id === 'string' || this.fired.has(update.subagent_id)) {
          const key = update.subagent_id as string;
          const task = this.fired.get(key);
          this.fired.delete(key);
          this.children.set(update.child_session_id, key);
          this.spawnedAs.set(key, key);
          return this.uncalled(key, 'running', true, { ...given({ label: update.description, task }), stop: 'alone' });
        }
        const linked = [...this.children.values()];
        const unlinked = [...this.calls.values()].filter((candidate) => candidate.counted === 'subagent' && !linked.includes(candidate.id));
        const held = unlinked.find((candidate) => candidate.rawInput?.description === update.description);
        this.children.set(update.child_session_id, held?.id ?? null);
        if (held === undefined || typeof update.subagent_id !== 'string') return [];
        this.spawnedAs.set(held.id, update.subagent_id);
        return this.shown(held);
      }
      case 'subagent_finished': {
        const key = this.children.get(update.child_session_id);
        if (typeof key !== 'string') return [];
        const status = ENDED[update.status] ?? 'failed';
        this.settled.set(key, status);
        const held = this.calls.get(key);
        return held === undefined ? this.uncalled(key, status, false, {}) : this.shown(held);
      }
      case 'workflow_updated': {
        const ended = GROK_WORKFLOW_ENDED[update.status];
        return ended === undefined ? this.starts(update.run_id, null, { kind: 'task', ...given({ label: update.objective }) }) : this.over(update.run_id, ended);
      }
      case 'auto_compact_completed':
        return [{ kind: 'notice', notice: 'compaction', text: '' }];
      case 'model_auto_switched':
        this.model = update.new_model_id;
        return [{ kind: 'notice', notice: 'model', text: update.new_model_id }];
      case 'retry_state':
        return [{ kind: 'notice', notice: 'retry', text: update.message ?? update.reason ?? update.error_type ?? '' }];
      default:
        return [];
    }
  }

  private uncalled(key: string, status: Status, first: boolean, named: Named): Event[] {
    return this.subagent(key, null, status, first, named).map((event) => (event.kind === 'call' ? { ...event, uncalled: true } : event));
  }

  private xai(held: Call): Fields {
    return (held.meta['x.ai/tool'] ?? {}) as Fields;
  }

  protected override kindOf(held: Call): Counting {
    const tool = this.xai(held);
    if (tool.name === 'spawn_subagent' || tool.kind === 'task') return 'subagent';
    if (tool.kind === 'plan') return 'plan';
    if (tool.name === 'run_terminal_command') return 'command';
    const kind = tool.kind ?? held.kind;
    if (kind === 'execute') return 'command';
    return kind === 'write' || kind === 'edit' ? 'edit' : 'other';
  }

  protected override subagentStatus(held: Call): Status {
    return this.settled.get(held.id) ?? (held.status === 'failed' ? 'failed' : 'running');
  }

  protected override named(held: Call): Named {
    return { ...super.named(held), ...(this.spawnedAs.has(held.id) ? { stop: 'alone' } : {}) };
  }

  protected override filesOf(held: Call): FileLines[] {
    return (held.content ?? []).filter((entry) => entry.type === 'diff').map(replaced);
  }
}

export type { Reader };

export interface HarnessFailure {
  title: string;
  limit: boolean;
  again: boolean;
}

function sessionFailure(carrier: Fields): Fields | undefined {
  return carrier._meta?.jetbrains?.air?.sessionFailure;
}

function failureOf(failure: Fields): HarnessFailure {
  const limit = failure.category === 'limit';
  return { title: failure.title, limit, again: !limit && failure.actions.includes('retry') };
}

function resultFailure(result: Fields): Event[] {
  if (result.is_error !== true || result.stop_reason === 'refusal') return [];
  const said = result.subtype === 'success' ? result.result : (result.errors ?? []).join(', ') || result.subtype;
  return [{ kind: 'failure', failure: { title: String(said), limit: false, again: true } }];
}

export function answeredFailure(answer: Fields): HarnessFailure | null {
  const failure = sessionFailure(answer);
  return typeof failure?.title === 'string' ? failureOf(failure) : null;
}

export function readerFor(kind: string): Reader {
  if (kind === 'claude-agent-acp') return new ClaudeReader();
  if (kind === 'grok-build') return new GrokReader();
  return new CodexReader();
}
