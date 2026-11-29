import {
  client,
  RequestError,
  type AvailableCommand,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type NewSessionResponse,
  type ResumeSessionRequest,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import { KIT_NOT_SAVED_FILES_MAX } from '@agentshouse/kit-wire';
import type {
  DesiredAgentRoute,
  KitActAnswer,
  KitActRequest,
  KitCall,
  KitCallOf,
  KitCallResult,
  KitOneWayCall,
  KitOneWayCallOf,
  KitQuestion,
  SecretCeremonyStep,
} from '@agentshouse/kit-wire';
import type { Operation, SessionState, Tokens, Turn as TurnContent } from '@agentshouse/session-content';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { unlessAborted } from './abort.ts';
import { signedOut, startAdapter, type Adapter } from './acp.ts';
import type { Agents } from './agents.ts';
import { finalRefusal, HouseRefusal, type House } from './api.ts';
import { openBridge, type Bridge } from './bridge.ts';
import { CLIS } from './clis.ts';
import type { LocalCopies, Opening, Place } from './copies.ts';
import { Content } from './content.ts';
import { answeredFailure, readerFor, type CallEvent, type Event, type Message, type Reader, type Spent, type Stop } from './events.ts';
import { fileInfo, linkedPaths, storeRefusal, uploaded, type Address, type Finished, type UploadParts } from './files.ts';
import { grokPlanAnswer, grokPlanForm, grokQuestionAnswer, grokQuestionForm, type GrokPlan, type GrokQuestions } from './grok.ts';
import { agentBase } from './home.ts';
import type { Calls } from './calls.ts';
import { copyInstructions, instructions, shellDocument } from './instructions.ts';
import { activityOf, IDLE, idle, stoppable, type Activity } from './activity.ts';
import type { ToolResult } from './mcp.ts';
import { PlaceRefused, refusalOf } from './refusals.ts';
import { relayed } from './relay.ts';
import { killMarked } from './kill.ts';
import type { RunWaits } from './run-waits.ts';
import { holdSecretInput } from './secret-input.ts';
import { transcribe } from './transcription.ts';
import { workFor, type Work } from './work.ts';

export interface Kit {
  house: House;
  agents: Agents;
  copies: LocalCopies;
  calls: Calls;
  waits: RunWaits;
  send(oneWayCall: KitOneWayCall): boolean;
  connected(): boolean;
  changed(): void;
}

type ConversationCall = Extract<KitCall, { conversation_id: string }>;

type Said = Omit<KitCallOf<'message'>, 'kind' | 'message_id'> & { kind: 'message' | 'answer'; message_id: string | null };

type Chosen = Pick<KitCallOf<'open'>, 'model' | 'effort' | 'mode'>;

interface LaunchRoute extends DesiredAgentRoute {
  mode?: string | null;
  afk: boolean;
}

const EFFORT = 'thought_level';

function conversationRoute(route: DesiredAgentRoute, chosen: Chosen & Pick<KitCallOf<'open'>, 'afk'>): LaunchRoute {
  return {
    ...route,
    model: chosen.model ?? route.model,
    effort: chosen.effort ?? route.effort,
    ...(chosen.mode === undefined ? {} : { mode: chosen.mode }),
    afk: chosen.afk === true,
  };
}

type Failure = 'signed_out' | 'limit' | 'refused' | 'exited' | 'killed' | 'error';

interface Failed {
  failure: Failure;
  cause: string;
}

const KILLED = 'the conversation was killed';

const INTERRUPTED = 'the conversation was interrupted';

const REFUSED = 'the CLI refused the prompt';

const NO_CONNECTION = "the Agent's computer could not open this conversation; try again";

const GONE = 'House no longer holds this conversation; start a new one';

const RETIRED = "this conversation's Agent is retired, so it cannot start";

const ENDED: Readonly<Record<string, string>> = {
  conversation_not_found: GONE,
  conversation_historical: RETIRED,
};

const NO_START = "the Agent's CLI did not start";

const NO_COPY = "the Agent's computer could not copy this conversation's Room; try again";

const NO_SESSION = "the Agent's CLI did not open a session";

const NO_RESUME = "the Agent's CLI could not resume this conversation";

const NOT_SIGNED_IN = "the Agent's CLI is not signed in; sign it in on the Agent's machine";

const NO_SETTINGS = "the Agent's CLI refused the model, effort or mode it was to start in";

const UNSTEERED = "the Agent's CLI did not take the message into its running turn";

const TAKEN_OUT = 'the message was taken out before it started';

const QUIET: SessionState = {
  context: null,
  limits: [],
  tokens: null,
  duration: null,
  files: { count: 0, added: 0, removed: 0 },
  branch: null,
  worktree: null,
  pull: null,
  model: null,
  effort: null,
  mode: null,
  suggestion: null,
  running: [],
};

// A reader tells a working run from a stopped one by the minute, and House keeps no finer figure, so a run reports no oftener.
const ACTIVITY_REPORT_MS = 60_000;

class NotStarted extends Error {}

class ResumeRefused extends NotStarted {}

async function step<T>(reason: string | ((error: unknown) => string), work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new NotStarted(typeof reason === 'string' ? reason : reason(error), { cause: error });
  }
}

function unplaced(error: unknown): string {
  return error instanceof PlaceRefused ? error.message : NO_COPY;
}

function unopened(reason: string): (error: unknown) => string {
  return (error) => (signedOut(error) ? NOT_SIGNED_IN : reason);
}

type Starting = NonNullable<KitOneWayCallOf<'starting'>['step']>;

type TurnAct = 'processes/end' | 'turns/start' | 'turns/activity/report' | 'turns/end' | 'turns/images/declare' | 'turns/not-saved/report' | 'agent_update.conversation_ask';

// A start-up step is shown only once it has lasted a second, so a quick start shows none of them.
const STARTING_SHOWN_AFTER_MS = 1_000;

// Ten seconds of reading idle confirm a process idle before its end, since Claude Code lists its last background task ended before it says the turn that answers it runs, and that turn shows far sooner on a loaded computer.
export const IDLE_SETTLED_MS = 10_000;

function turnOf(conversation: Conversation, turn: Turn): { conversation: string; turn: string } {
  return { conversation: conversation.id, turn: turn.id };
}

function unbridged(error: unknown): string {
  return (finalRefusal(error) ? ENDED[refusalOf(error.text)?.code ?? ''] : undefined) ?? NO_CONNECTION;
}

const GROK_PLAN = {
  parse(value: unknown): GrokPlan {
    return value as GrokPlan;
  },
};

const GROK_QUESTION = {
  parse(value: unknown): GrokQuestions {
    return value as GrokQuestions;
  },
};

const GROK_MCP_FORM = {
  parse(value: unknown): unknown {
    return value;
  },
};

function writes(spent: Spent): number {
  return 'cache_write' in spent ? spent.cache_write : spent.cache_write_5m + spent.cache_write_1h;
}

function joinedSpent(held: Spent, spent: Spent): Spent {
  const figures = { model: spent.model, input: held.input + spent.input, cache_read: held.cache_read + spent.cache_read, output: held.output + spent.output };
  if ('cache_write' in held || 'cache_write' in spent) return { ...figures, cache_write: writes(held) + writes(spent) };
  return { ...figures, cache_write_5m: held.cache_write_5m + spent.cache_write_5m, cache_write_1h: held.cache_write_1h + spent.cache_write_1h };
}

function addedSpent(held: readonly Spent[], spent: readonly Spent[]): Spent[] {
  const models = new Map(held.map((row) => [row.model, row]));
  for (const row of spent) {
    const before = models.get(row.model);
    models.set(row.model, before === undefined ? row : joinedSpent(before, row));
  }
  return [...models.values()];
}

function addedTokens(sum: Tokens | null, spent: readonly Spent[]): Tokens {
  return spent.reduce(
    (total, row) => ({
      input: total.input + row.input,
      output: total.output + row.output,
      cache_read: total.cache_read + row.cache_read,
      cache_write: total.cache_write + writes(row),
    }),
    sum ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  );
}

function cliSaid(error: unknown): string {
  const details = (error as { data?: { details?: unknown } } | null)?.data?.details;
  return typeof details === 'string' && details !== '' ? `${causeOf(error)}: ${details}` : causeOf(error);
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function answeredWith(error: unknown): Failed {
  return { failure: signedOut(error) ? 'signed_out' : 'error', cause: causeOf(error) };
}

function exitedWith(running: Running, cause: string): Failed {
  return running.killed ? { failure: 'killed', cause: KILLED } : { failure: 'exited', cause };
}

function answerMessage(request: unknown, response: unknown): string {
  return `The User answered a question you asked earlier.\nQuestion: ${JSON.stringify(request)}\nAnswer: ${JSON.stringify(response)}`;
}

interface SavedImage {
  path: string;
}

async function sentPart(url: string, bytes: Buffer, headers: Record<string, string>): Promise<void> {
  const answer = await fetch(relayed(url), { method: 'PUT', headers, body: bytes });
  await answer.arrayBuffer();
  if (!answer.ok) throw storeRefusal('upload', answer.status);
}

function logged(error: unknown): void {
  process.stderr.write(`kit: ${causeOf(error)}\n`);
}

function faulted(error: Error): Error {
  logged(error);
  return error;
}

function refusal(conversation: Conversation, error: unknown): string {
  if (conversation.kills > 0) return KILLED;
  const cause = error instanceof Error && error.cause !== undefined ? `${error.message}: ${causeOf(error.cause)}` : causeOf(error);
  logged(new Error(`conversation ${conversation.id} did not start: ${cause}`));
  return causeOf(error);
}

function audioOf(result: ToolResult): Address | null {
  if (result.isError === true) return null;
  const file = fileInfo(result.content.map((content) => content.text).join('\n'));
  return file?.media_type?.startsWith('audio/') === true ? file : null;
}

function marker(bridge: Bridge): string {
  return `HOUSE_BRIDGE=${bridge.env.HOUSE_BRIDGE}`;
}

function compactCommand(kind: string, text: string): string {
  return CLIS[kind]!.compactWords ? text : text.split(' ', 1)[0]!;
}

function steers(adapter: Adapter): boolean {
  return (adapter.initialized._meta?.steering as { supported?: unknown } | undefined)?.supported === true;
}

class Turn {
  readonly id = randomUUID();
  readonly content: Content;
  questions = 0;
  secrets = 0;
  prompted = false;
  steered = false;
  taken: (() => void) | null = null;
  ended = false;
  quietUntil = Infinity;
  images = 0;
  readonly uploads: Promise<unknown>[] = [];
  reported: Promise<unknown> = Promise.resolve();

  constructor(emit: (operation: Operation) => void) {
    this.content = new Content(emit);
  }
}

interface Running {
  adapter: Adapter;
  bridging: Promise<Bridge>;
  bridge: Bridge;
  sessionId: string;
  killed: boolean;
  reader: Reader;
  work: Work;
}

interface Waiting {
  call: Said;
  atOnce: boolean;
  route: LaunchRoute;
  content: ContentBlock[];
  settle(result: KitCallResult): void;
}

interface Launch {
  bridge: Promise<Bridge>;
  session: Promise<string>;
}

interface Steering {
  opened: Promise<string | null>;
  claim(turn: Turn): void;
}

interface Question {
  conversation: Conversation;
  answer(response: unknown): void;
}

class Conversation {
  readonly id: string;
  running: Running | null = null;
  session: string | null = null;
  turn: Turn | null = null;
  commands: AvailableCommand[] | null = null;
  options: SessionConfigOption[] | null = null;
  exitUntold = false;
  reader: Reader | null = null;
  state: SessionState = QUIET;
  sentState: string | null = null;
  tokens: Spent[] = [];
  readonly waiting: Waiting[] = [];
  sending: Promise<void> | null = null;
  readonly subagents = new Set<string>();
  opening: Bridge | null = null;
  steering: Steering | null = null;
  bridge: Promise<Bridge> | null = null;
  launch: Launch | null = null;
  prompted: string | null = null;
  kills = 0;
  killed = new AbortController();
  interrupts = 0;
  interrupted = new AbortController();
  readonly turns = new Set<Turn>();
  queue: Promise<unknown> = Promise.resolve();
  reports: Promise<unknown> = Promise.resolve();
  starting: Starting | null = null;
  preparing: Starting | null = null;
  told: Starting | null = null;
  untold = false;
  shown: ReturnType<typeof setTimeout> | null = null;
  place: Place | null = null;
  unsaved: { directory: string; text: string; paths: string[] } | null = null;
  activity: Activity = IDLE;
  reported: string | null = JSON.stringify(IDLE);
  restedAt = 0;
  idleSince = 0;
  idleEnd: ReturnType<typeof setTimeout> | null = null;

  constructor(id: string) {
    this.id = id;
  }
}

interface FormProperty {
  title?: string;
  description?: string;
  _meta?: Record<string, unknown> | null;
}

function formProperties(request: CreateElicitationRequest): Record<string, FormProperty> {
  if (request.mode !== 'form') return {};
  return (request as { requestedSchema?: { properties?: Record<string, FormProperty> } }).requestedSchema?.properties ?? {};
}

function asksSecret(request: CreateElicitationRequest): boolean {
  return Object.values(formProperties(request)).some((property) =>
    Object.values(property._meta ?? {}).some(
      (meta) => typeof meta === 'object' && meta !== null && (meta as { isSecret?: unknown }).isSecret === true,
    ),
  );
}

export class Conversations {
  private readonly kit: Kit;
  private readonly conversations = new Map<string, Conversation>();
  private readonly questions = new Map<string, Question>();
  private reporting = 0;
  private watched = false;
  private stopping = false;
  private idleWindowMs: number | null = null;

  constructor(kit: Kit) {
    this.kit = kit;
  }

  call(call: ConversationCall): void {
    void this.kit.calls.carry(call.input_id, () => {
      const conversation = this.conversation(call.conversation_id);
      if (call.kind === 'kill') {
        conversation.kills++;
        conversation.killed.abort(new Error(KILLED));
        for (const waiting of conversation.waiting.splice(0)) waiting.settle({ refused: KILLED });
        this.halt(conversation);
      }
      if (call.kind === 'interrupt') {
        conversation.interrupts++;
        conversation.interrupted.abort();
      }
      const handled = conversation.queue.then(() => this.carry(conversation, call));
      conversation.queue = handled.catch(() => undefined);
      return handled.then(async ({ result }) => ({ result: await result }));
    });
  }

  stoppable(): boolean {
    return this.reporting === 0 && !this.saveHolds() && [...this.conversations.values()].every(({ activity }) => stoppable(activity));
  }

  idle(): boolean {
    return this.stoppable() && [...this.conversations.values()].every(({ activity }) => idle(activity));
  }

  turnRuns(): boolean {
    return this.saveHolds() || [...this.conversations.values()].some(({ activity }) => activity.turn !== 'ended');
  }

  holdsProcess(id: string): boolean {
    const conversation = this.conversations.get(id);
    return conversation !== undefined && (conversation.running !== null || conversation.launch !== null);
  }

  runsIn(directory: string): boolean {
    return [...this.conversations.values()].some(
      (conversation) => (conversation.running !== null || conversation.launch !== null) && conversation.place?.directory === directory,
    );
  }

  private saveHolds(): boolean {
    return [...this.conversations.values()].some(
      (conversation) => (conversation.running !== null || conversation.launch !== null) && this.saving(conversation),
    );
  }

  private saving(conversation: Conversation): boolean {
    return (
      (conversation.place !== null && this.kit.copies.saving(conversation.place.directory)) ||
      this.kit.copies.sessionSaving(conversation.id)
    );
  }

  idleEnd(seconds: number): void {
    this.idleWindowMs = seconds * 1000;
    this.timeIdleEnds();
  }

  timeIdleEnds(): void {
    for (const conversation of this.conversations.values()) this.timeIdleEnd(conversation);
  }

  private timeIdleEnd(conversation: Conversation): void {
    if (conversation.idleEnd !== null) clearTimeout(conversation.idleEnd);
    conversation.idleEnd = null;
    const left = this.idleEndIn(conversation);
    if (left === null) return;
    // An idle process ends when the window House handed has passed since its conversation's last turn ended.
    conversation.idleEnd = setTimeout(() => {
      conversation.idleEnd = null;
      conversation.queue = conversation.queue.then(() => this.idleEndCame(conversation)).catch(logged);
    }, Math.max(0, left));
  }

  private async idleEndCame(conversation: Conversation): Promise<void> {
    const left = this.idleEndIn(conversation);
    if (left !== null && left <= 0) await this.endIfIdle(conversation);
    else this.timeIdleEnd(conversation);
  }

  private idleEndIn(conversation: Conversation): number | null {
    if (this.idleWindowMs === null || !this.endable(conversation)) return null;
    return Math.max(conversation.restedAt + this.idleWindowMs, conversation.idleSince + IDLE_SETTLED_MS) - Date.now();
  }

  private endable(conversation: Conversation): boolean {
    return (
      !this.stopping &&
      conversation.running !== null &&
      conversation.sending === null &&
      conversation.waiting.length === 0 &&
      idle(conversation.activity) &&
      !this.saving(conversation)
    );
  }

  private async endIfIdle(conversation: Conversation): Promise<void> {
    this.tellActivity(conversation, false);
    if (!this.endable(conversation)) return;
    await this.stop(conversation);
    await this.deliver(conversation, 'processes/end', { conversation: conversation.id });
  }

  stopped(): void {
    this.stopping = true;
    for (const conversation of this.conversations.values()) {
      if (conversation.running !== null) this.process(conversation, false);
    }
  }

  opened(): void {
    this.watched = false;
    for (const conversation of this.conversations.values()) {
      if (conversation.running !== null) {
        this.facts(conversation);
        this.stateChanged(conversation, true);
      } else if (conversation.exitUntold) this.process(conversation, false);
      if (conversation.running !== null || conversation.reported === null) this.tellActivity(conversation, true);
      if (conversation.untold || conversation.told !== null) this.retell(conversation);
    }
  }

  watching(watched: boolean): void {
    const resend = watched && !this.watched;
    this.watched = watched;
    if (!resend) return;
    for (const conversation of this.conversations.values()) {
      if (conversation.turn !== null) this.replay(conversation, conversation.turn);
    }
  }

  private conversation(id: string): Conversation {
    let conversation = this.conversations.get(id);
    if (conversation === undefined) {
      conversation = new Conversation(id);
      this.conversations.set(id, conversation);
    }
    return conversation;
  }

  private async carry(conversation: Conversation, call: ConversationCall): Promise<{ result: Promise<KitCallResult> }> {
    if (call.kind === 'open') return this.open(conversation, call);
    if (call.kind === 'message') return this.message(conversation, call);
    if (call.kind === 'take_out') return { result: Promise.resolve(this.takeOut(conversation, call.message_id)) };
    if (call.kind === 'steer') return { result: Promise.resolve(await this.steered(conversation, call.message_id)) };
    await this.launched(conversation);
    if (call.kind === 'interrupt') {
      if (--conversation.interrupts === 0) conversation.interrupted = new AbortController();
      await this.interrupt(conversation, call.turn_id);
    }
    if (call.kind === 'kill') {
      await this.kill(conversation);
      await conversation.sending;
      if (--conversation.kills === 0) conversation.killed = new AbortController();
      if (call.deleted === true) {
        const kept = await this.kit.copies.deleted(conversation.id);
        const result: KitCallResult = kept.length === 0 ? {} : { kept };
        return { result: Promise.resolve(result) };
      }
    }
    if (call.kind === 'option') await this.option(conversation, call);
    if (call.kind === 'answer') {
      const question = this.questions.get(call.interaction_id);
      if (question === undefined) {
        const text = answerMessage(call.request, call.response);
        return this.message(conversation, { ...call, text, first: false, message_id: null });
      }
      question.answer(call.response);
    }
    return { result: Promise.resolve({}) };
  }

  private takeOut(conversation: Conversation, messageId: string): KitCallResult {
    const index = conversation.waiting.findIndex((waiting) => waiting.call.message_id === messageId);
    if (index === -1) return { started: true };
    const [waiting] = conversation.waiting.splice(index, 1);
    waiting!.settle({ refused: TAKEN_OUT });
    return {};
  }

  private async steered(conversation: Conversation, messageId: string): Promise<KitCallResult> {
    const index = conversation.waiting.findIndex((waiting) => waiting.call.message_id === messageId);
    if (index === -1) return { started: true };
    const [waiting] = conversation.waiting.splice(index, 1);
    waiting!.atOnce = true;
    if (conversation.turns.size > 0) await this.atOnce(conversation, waiting!);
    else this.ahead(conversation, waiting!);
    this.next(conversation);
    return {};
  }

  private async open(conversation: Conversation, call: KitCallOf<'open'>): Promise<{ result: Promise<KitCallResult> }> {
    await this.stop(conversation);
    const opening: Opening = { room_ref: call.room_ref, name: call.name, ...(call.run === undefined ? {} : { run: call.run }) };
    const launch =
      conversation.launch ??
      this.launch(conversation, this.route(conversation, call.agent_id).then((route) => conversationRoute(route, call)), null, true, opening);
    return {
      result: launch.session.then(
        (session) => ({ provider_session_id: session }),
        (error: unknown) => ({ refused: refusal(conversation, error) }),
      ),
    };
  }

  private async stop(conversation: Conversation): Promise<void> {
    const running = conversation.running;
    running?.adapter.kill();
    await running?.adapter.exited;
  }

  private launch(
    conversation: Conversation,
    route: Promise<LaunchRoute>,
    sessionId: string | null,
    empty: boolean,
    opening: Opening | null,
  ): Launch {
    let opened!: (bridge: Bridge) => void;
    let failed!: (error: unknown) => void;
    const bridge = new Promise<Bridge>((resolve, reject) => {
      opened = resolve;
      failed = reject;
    });
    bridge.catch(() => undefined);
    const session = this.start(conversation, route, sessionId, empty, opened, opening);
    session.catch(failed);
    const launch: Launch = { bridge, session };
    conversation.launch = launch;
    void session
      .catch(() => undefined)
      .then(() => {
        if (conversation.launch !== launch) return;
        conversation.launch = null;
        this.closeIdleBridge(conversation);
        this.next(conversation);
      });
    this.next(conversation);
    return launch;
  }

  private async launched(conversation: Conversation): Promise<void> {
    while (conversation.launch !== null) await conversation.launch.session.catch(() => undefined);
  }

  private async message(conversation: Conversation, call: Said): Promise<{ result: Promise<KitCallResult> }> {
    const content: ContentBlock[] = call.recent === undefined ? [] : [{ type: 'text', text: call.recent }];
    let route: LaunchRoute;
    try {
      route = conversationRoute(await this.route(conversation, call.agent_id), call);
      const text = call.compact === true ? compactCommand(route.kind, call.text) : call.text;
      content.push({ type: 'text', text });
      if (call.message_id !== null) content.push(...(await this.transcribed(conversation, call.message_id, text)));
      if (conversation.kills > 0) throw new Error(KILLED);
    } catch (error) {
      this.closeIdleBridge(conversation);
      this.prepares(conversation, null);
      return { result: Promise.resolve({ refused: refusal(conversation, error) }) };
    }
    conversation.preparing = null;
    const { promise, resolve: settle } = Promise.withResolvers<KitCallResult>();
    const waiting: Waiting = { call, atOnce: call.at_once === true, route, content, settle };
    if (call.at_once === true && conversation.turns.size > 0) await this.atOnce(conversation, waiting);
    else conversation.waiting.push(waiting);
    this.next(conversation);
    return { result: promise };
  }

  private async atOnce(conversation: Conversation, waiting: Waiting): Promise<void> {
    while (conversation.sending !== null) await conversation.sending;
    const running = conversation.running;
    if (running !== null && conversation.turns.size > 0 && steers(running.adapter)) {
      conversation.sending = this.steer(conversation, running, waiting);
      await conversation.sending;
      conversation.sending = null;
      this.timeIdleEnd(conversation);
      return;
    }
    this.ahead(conversation, waiting);
    if (conversation.turns.size > 0) await this.cancel(conversation);
  }

  private ahead(conversation: Conversation, waiting: Waiting): void {
    const behind = conversation.waiting.findIndex((held) => !held.atOnce);
    conversation.waiting.splice(behind === -1 ? conversation.waiting.length : behind, 0, waiting);
  }

  private async steer(conversation: Conversation, running: Running, waiting: Waiting): Promise<void> {
    const opened = Promise.withResolvers<string | null>();
    const claimed = Promise.withResolvers<Turn>();
    const steering: Steering = { opened: opened.promise, claim: claimed.resolve };
    conversation.steering = steering;
    let outcome: unknown;
    try {
      ({ outcome } = await running.adapter.connection.agent.request<{ outcome?: unknown }>('_session/steering', {
        sessionId: running.sessionId,
        prompt: waiting.content,
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      }));
    } catch (error) {
      outcome = error;
    }
    const took = outcome === 'injected' || outcome === 'startedNewTurn';
    opened.resolve(took ? waiting.call.message_id : null);
    if (conversation.steering === steering && outcome === 'startedNewTurn' && conversation.turn === null) this.begin(conversation);
    const begun = conversation.steering !== steering;
    if (!begun) conversation.steering = null;
    if (outcome === 'promptRequired') {
      this.ahead(conversation, waiting);
    } else if (took) {
      if (outcome === 'injected') {
        for (const turn of conversation.turns) turn.steered ||= turn.prompted;
      }
      this.kit.calls.keepResult(waiting.call.input_id, {});
      if (begun) void claimed.promise.then((turn) => turn.reported).then(() => waiting.settle({}));
      else waiting.settle({});
    } else {
      const cause = outcome instanceof Error ? outcome : new Error(`the CLI answered ${JSON.stringify(outcome)}`);
      waiting.settle({ refused: refusal(conversation, new NotStarted(UNSTEERED, { cause })) });
    }
  }

  private next(conversation: Conversation): void {
    if (this.stopping || conversation.sending !== null || conversation.turns.size > 0) return;
    const waiting = conversation.waiting.shift();
    if (waiting === undefined) {
      const step = conversation.preparing ?? (conversation.launch === null ? null : 'session');
      if (conversation.starting !== step) this.starts(conversation, step);
      return;
    }
    conversation.sending = this.send(conversation, waiting).finally(() => {
      conversation.sending = null;
      this.next(conversation);
      this.timeIdleEnd(conversation);
    });
  }

  private async send(conversation: Conversation, waiting: Waiting): Promise<void> {
    const { call } = waiting;
    let result: KitCallResult = {};
    let started = false;
    const prompt: ContentBlock[] = [];
    try {
      if (conversation.running === null) {
        this.starts(conversation, 'session');
        await this.launched(conversation);
      }
      if (conversation.running === null) {
        const stored = conversation.session ?? call.provider_session_id;
        const empty = call.first === true && conversation.prompted !== stored;
        const launch = this.launch(conversation, Promise.resolve(waiting.route), stored, empty, null);
        started = (await launch.session) !== stored;
      }
      const session = conversation.running!.sessionId;
      if (started || (call.first === true && session !== call.provider_session_id)) {
        result = { provider_session_id: session };
      }
      const place = conversation.place!;
      if (call.first === true) {
        const base = waiting.route.base_instructions;
        const reads = CLIS[waiting.route.kind]!.reads !== null;
        prompt.push({ type: 'text', text: place.copy ? await copyInstructions(base, place.directory, reads) : instructions(base) });
      }
      if (conversation.kills > 0) throw new Error(KILLED);
    } catch (error) {
      this.starts(conversation, null);
      if (started) {
        conversation.session = null;
        await this.kill(conversation);
      }
      const refused = refusal(conversation, error);
      const resumeRefused = call.kind === 'message' && conversation.kills === 0 && error instanceof ResumeRefused;
      waiting.settle(resumeRefused ? { refused, resume_refused: true } : { refused });
      return;
    }
    this.starts(conversation, null);
    const line = call.text.startsWith('/') ? null : await this.unsavedText(conversation);
    const said: ContentBlock[] = line === null ? [] : [{ type: 'text', text: line }];
    const turn = this.prompt(conversation, [...prompt, ...waiting.content, ...said], call.message_id, () =>
      this.kit.calls.keepResult(call.input_id, result),
    );
    void turn.reported.then(() => waiting.settle(result));
  }

  private async unsavedText(conversation: Conversation): Promise<string | null> {
    const unsaved = conversation.unsaved;
    conversation.unsaved = null;
    if (unsaved === null) return null;
    const still = new Set(await this.kit.copies.unsaved(unsaved.directory));
    const [said, ...lines] = unsaved.text.split('\n');
    const kept = unsaved.paths.flatMap((path, index) => (still.has(path) && lines[index] !== undefined ? [lines[index]] : []));
    return kept.length === 0 ? null : [said, ...kept].join('\n');
  }

  private notSaved(conversation: Conversation, turn: Turn): void {
    const running = conversation.running;
    const place = conversation.place;
    if (running === null || running.killed || running.adapter.connection.signal.aborted || place === null || !place.copy || !place.synced) return;
    this.reporting++;
    void this.kit.copies
      .ended(place.directory)
      .then(async (files) => {
        if (files === null) return;
        if (files.length === 0) {
          conversation.unsaved = null;
          return;
        }
        const reported = files.slice(0, KIT_NOT_SAVED_FILES_MAX);
        const { text } = await this.deliver(conversation, 'turns/not-saved/report', { ...turnOf(conversation, turn), files: reported });
        conversation.unsaved = { directory: place.directory, text, paths: reported.map((file) => file.path) };
      })
      .catch(logged)
      .finally(() => {
        this.reporting--;
        this.changed(conversation);
      });
  }

  private starts(conversation: Conversation, step: Starting | null): void {
    conversation.starting = step;
    if (conversation.shown !== null) clearTimeout(conversation.shown);
    conversation.shown = null;
    if (step === null || conversation.told !== null) {
      this.tell(conversation, step);
      return;
    }
    conversation.shown = setTimeout(() => {
      conversation.shown = null;
      if (conversation.starting === step) this.tell(conversation, step);
    }, STARTING_SHOWN_AFTER_MS);
  }

  private prepares(conversation: Conversation, step: Starting | null): void {
    conversation.preparing = step;
    this.next(conversation);
  }

  private tell(conversation: Conversation, step: Starting | null): void {
    if (conversation.told === step && !conversation.untold) return;
    conversation.told = step;
    this.retell(conversation);
  }

  private retell(conversation: Conversation): void {
    conversation.untold = !this.kit.send({ type: 'starting', conversation_id: conversation.id, step: conversation.told });
  }

  private async transcribed(conversation: Conversation, messageId: string, text: string): Promise<ContentBlock[]> {
    const paths = linkedPaths(text);
    if (paths.length === 0) return [];
    const killed = conversation.killed.signal;
    const interrupted = conversation.interrupted.signal;
    const transcribing = AbortSignal.any([killed, interrupted]);
    let signal = killed;
    const blocks: ContentBlock[] = [];
    try {
      const read = async (path: string): Promise<Address | null> => {
        const bridging = this.bridged(conversation);
        const bridge = await step(unbridged, unlessAborted(bridging, signal));
        try {
          return audioOf(await unlessAborted(bridge.tool('info', { path }), signal));
        } catch (error) {
          if (signal.aborted || conversation.bridge === bridging) throw new NotStarted(unbridged(error), { cause: error });
          return read(path);
        }
      };
      for (const path of paths) {
        let answered = await read(path);
        if (answered === null) continue;
        signal = transcribing;
        this.prepares(conversation, 'transcription');
        const said = await transcribe(async () => {
          const address = answered ?? (await read(path));
          answered = null;
          if (address === null) throw new Error(`${path} is no longer an audio file`);
          return address;
        }, signal);
        await step(
          unbridged,
          unlessAborted(
            this.kit.house.deliver('agent_update.transcript_keep', { conversation: conversation.id, message: messageId, path, text: said }, () => !signal.aborted),
            signal,
          ),
        );
        blocks.push({ type: 'text', text: `${path}\nTranscript: ${said}` });
      }
    } catch (error) {
      if (signal === transcribing && interrupted.aborted && conversation.kills === 0) throw new NotStarted(INTERRUPTED, { cause: error });
      throw error;
    }
    return blocks;
  }

  private bridged(conversation: Conversation): Promise<Bridge> {
    if (conversation.bridge === null) {
      const bridging = openBridge(this.kit.copies, this.kit.waits, conversation.id, () => this.kit.connected());
      conversation.bridge = bridging;
      bridging.catch(() => {
        if (conversation.bridge === bridging) conversation.bridge = null;
      });
    }
    return conversation.bridge;
  }

  private closeBridge(conversation: Conversation, bridging: Promise<Bridge>, bridge: Bridge): void {
    bridge.close();
    if (conversation.bridge === bridging) conversation.bridge = null;
  }

  private closeIdleBridge(conversation: Conversation): void {
    const bridging = conversation.bridge;
    if (bridging === null || conversation.running !== null || conversation.launch !== null) return;
    conversation.bridge = null;
    void bridging.then(
      (bridge) => bridge.close(),
      () => undefined,
    );
  }

  private async interrupt(conversation: Conversation, turnId: string): Promise<void> {
    if ([...conversation.turns].some((turn) => turn.id === turnId)) await this.cancel(conversation);
  }

  private async cancel(conversation: Conversation): Promise<void> {
    if (conversation.running === null) return;
    await conversation.running.adapter.connection.agent.notify('session/cancel', {
      sessionId: conversation.running.sessionId,
    });
  }

  private halt(conversation: Conversation): void {
    if (conversation.opening !== null) killMarked(marker(conversation.opening));
    if (conversation.running === null) return;
    conversation.running.killed = true;
    conversation.running.adapter.kill();
  }

  private async kill(conversation: Conversation): Promise<void> {
    const running = conversation.running;
    this.halt(conversation);
    await running?.adapter.exited;
  }

  private async option(conversation: Conversation, chosen: Chosen): Promise<void> {
    while (conversation.running === null && conversation.sending !== null) await conversation.sending;
    const running = conversation.running;
    if (running === null) return;
    for (const [category, value] of [['model', chosen.model], [EFFORT, chosen.effort]] as const) {
      if (value === undefined) continue;
      try {
        const options = await this.setOption(running, conversation.options ?? [], category, value);
        if (options !== null) this.options(conversation, options);
      } catch (error) {
        logged(error);
      }
    }
  }

  private async setOption(running: Running, options: SessionConfigOption[], category: string, value: string): Promise<SessionConfigOption[] | null> {
    const option = options.find((candidate) => candidate.category === category);
    if (option === undefined && category === EFFORT) return null;
    const configId = option?.id ?? category;
    running.reader.requested(configId, value);
    try {
      const answered = await running.adapter.connection.agent.request('session/set_config_option', { sessionId: running.sessionId, configId, value });
      return answered.configOptions;
    } catch (error) {
      running.reader.refused(configId);
      throw error;
    }
  }

  private async route(conversation: Conversation, agentId: string): Promise<DesiredAgentRoute> {
    const signal = conversation.killed.signal;
    await unlessAborted(this.kit.agents.read(), signal);
    if (this.kit.agents.route(agentId) === undefined) await unlessAborted(this.kit.agents.refresh(), signal);
    const route = this.kit.agents.route(agentId);
    if (route === undefined) throw new Error(`this Environment hosts no Agent ${agentId}`);
    if (route.working_directory === join(agentBase(), route.agent_id)) {
      await mkdir(route.working_directory, { recursive: true });
    }
    return route;
  }

  private async start(
    conversation: Conversation,
    routed: Promise<LaunchRoute>,
    sessionId: string | null,
    empty: boolean,
    bridged: (bridge: Bridge) => void,
    opening: Opening | null,
  ): Promise<string> {
    const route = await routed;
    const { afk } = route;
    const unanswered = (method: string) =>
      faulted(new Error(`conversation ${conversation.id}: ${CLIS[route.kind]!.name} sent ${method} from an AFK session, which starts unable to ask`));
    const reader = readerFor(route.kind);
    reader.session = sessionId;
    conversation.reader = reader;
    const app = client({ name: '@agentshouse/kit' })
      .onRequest('session/request_permission', ({ params, signal }) => {
        if (afk) throw unanswered('session/request_permission');
        return this.ask(conversation, 'session/request_permission', params, false, signal);
      })
      .onRequest('elicitation/create', ({ params, signal }) => {
        if (afk) throw unanswered('elicitation/create');
        return this.ask(conversation, 'elicitation/create', params, asksSecret(params), signal);
      })
      .onRequest('_x.ai/exit_plan_mode', GROK_PLAN, async ({ params, signal }) => {
        if (afk) throw unanswered('_x.ai/exit_plan_mode');
        return grokPlanAnswer(await this.askForm(conversation, grokPlanForm(params), signal));
      })
      .onRequest('_x.ai/ask_user_question', GROK_QUESTION, async ({ params, signal }) => {
        if (afk) throw unanswered('_x.ai/ask_user_question');
        return grokQuestionAnswer(await this.askForm(conversation, grokQuestionForm(params), signal));
      })
      .onRequest('_x.ai/mcp/elicit', GROK_MCP_FORM, () => {
        if (afk) throw unanswered('_x.ai/mcp/elicit');
        throw RequestError.methodNotFound('_x.ai/mcp/elicit');
      });
    const cli = await unlessAborted(this.kit.agents.cli(route.kind), conversation.killed.signal);
    const bridging = this.bridged(conversation);
    const bridge = await step(unbridged, bridging);
    let place: Place;
    try {
      if (conversation.kills > 0) throw new Error(KILLED);
      place = await step(
        unplaced,
        this.kit.copies.placed(conversation.id, opening, bridge.caller, route.working_directory, (path) => shellDocument(bridge, path)),
      );
      if (conversation.kills > 0) throw new Error(KILLED);
    } catch (error) {
      this.closeBridge(conversation, bridging, bridge);
      throw conversation.kills > 0 ? new Error(KILLED) : error;
    }
    conversation.place = place;
    conversation.opening = bridge;
    const work = workFor(
      route.kind,
      place.directory,
      () => this.changed(conversation),
      (message) => this.tapped(conversation, reader, message),
    );
    const processStart = { unable: afk, autoCompact: route.auto_compact };
    let adapter: Adapter | null = null;
    try {
      bridged(bridge);
      await CLIS[route.kind]!.allowHouse(bridge.env.PATH!);
      const streamed = await step(NO_CONNECTION, work.open(cli));
      if (this.stopping) throw new Error(KILLED);
      adapter = await step(
        NO_START,
        startAdapter(
          route.kind,
          cli,
          place.directory,
          app,
          (message) => {
            work.read(message);
            return this.read(conversation, reader, work, message);
          },
          { ...bridge.env, ...streamed },
          undefined,
          route.mode === null,
          processStart,
        ),
      );
      void adapter.exited.then(() => this.closeBridge(conversation, bridging, bridge));
      const agent = adapter.connection.agent;
      const cwd = place.directory;
      const _meta = CLIS[route.kind]!.sessionMeta(bridge.env.HOUSE_BRIDGE!, place.name, place.code, processStart);
      const resumed = sessionId === null ? null : await this.resume(conversation, route.kind, adapter, { sessionId, cwd, mcpServers: [], _meta }, empty);
      const opened =
        resumed ?? (await step(unopened(NO_SESSION), agent.request('session/new', { cwd, mcpServers: [], _meta })));
      reader.session = opened.sessionId;
      const renames = CLIS[route.kind]!.renames;
      if (renames !== null && place.name !== null) {
        await step(unopened(NO_SESSION), agent.request(renames, { sessionId: opened.sessionId, title: place.name }));
      }
      if (opened.sessionId !== conversation.session) conversation.state = QUIET;
      const running: Running = { adapter, bridging, bridge, sessionId: opened.sessionId, killed: false, reader, work };
      const options = await step(NO_SETTINGS, this.launchSettings(running, route, opened.configOptions ?? []));
      conversation.running = running;
      conversation.session = running.sessionId;
      conversation.options = options;
      conversation.restedAt = conversation.idleSince = Date.now();
      this.facts(conversation);
      this.changed(conversation);
      this.timeIdleEnd(conversation);
      void adapter.lost.then((cause) => this.exited(conversation, running, cause));
      return running.sessionId;
    } catch (error) {
      adapter?.retire();
      work.close();
      this.closeBridge(conversation, bridging, bridge);
      throw conversation.kills > 0 ? new Error(KILLED) : error;
    } finally {
      conversation.opening = null;
    }
  }

  private async resume(
    conversation: Conversation,
    kind: string,
    adapter: Adapter,
    request: ResumeSessionRequest,
    empty: boolean,
  ): Promise<NewSessionResponse | null> {
    try {
      return { ...(await adapter.connection.agent.request('session/resume', request)), sessionId: request.sessionId };
    } catch (error) {
      if (!empty || conversation.kills > 0 || !CLIS[kind]!.unknownSession(error)) {
        throw signedOut(error) ? new NotStarted(NOT_SIGNED_IN, { cause: error }) : new ResumeRefused(NO_RESUME, { cause: error });
      }
      logged(new Error(`conversation ${conversation.id} opens a new session: ${NO_RESUME}: ${causeOf(error)}`));
      return null;
    }
  }

  private async launchSettings(
    running: Running,
    route: LaunchRoute,
    offered: SessionConfigOption[],
  ): Promise<SessionConfigOption[]> {
    let options = offered;
    const mode = route.mode === undefined ? null : (route.mode ?? CLIS[route.kind]!.fullAccess);
    if (mode !== null) options = (await this.setOption(running, options, 'mode', mode)) ?? options;
    options = (await this.setOption(running, options, 'model', route.model)) ?? options;
    if (route.effort !== null) options = (await this.setOption(running, options, EFFORT, route.effort)) ?? options;
    return options;
  }

  private exited(conversation: Conversation, running: Running, cause: string): void {
    const quiet = idle(conversation.activity);
    this.detach(conversation, running);
    if (conversation.turn !== null) {
      this.end(conversation, conversation.turn, exitedWith(running, cause));
    }
    this.next(conversation);
    this.changed(conversation);
    if (quiet) this.idleRun(conversation);
  }

  private idleRun(conversation: Conversation): void {
    if (conversation.place?.copy === true) this.kit.copies.idleRun(conversation.id, (id) => this.holdsProcess(id)).catch(logged);
  }

  private detach(conversation: Conversation, running: Running): void {
    if (conversation.bridge === running.bridging) conversation.bridge = null;
    running.work.close();
    conversation.running = null;
    this.timeIdleEnd(conversation);
    conversation.commands = null;
    conversation.options = null;
    conversation.subagents.clear();
    this.stated(conversation, { running: [] });
    for (const [id, question] of this.questions) {
      if (question.conversation === conversation) this.questions.delete(id);
    }
    this.process(conversation, false);
  }

  private changed(conversation: Conversation): void {
    this.tellActivity(conversation, false);
    this.kit.changed();
  }

  private tellActivity(conversation: Conversation, again: boolean): void {
    const turn = conversation.turn;
    const was = idle(conversation.activity);
    conversation.activity = activityOf({
      turns: conversation.turns.size,
      asking: turn === null || turn.questions === 0 ? null : { secret: turn.secrets > 0 },
      work: conversation.running?.work ?? null,
    });
    if (idle(conversation.activity) !== was) {
      conversation.idleSince = Date.now();
      this.timeIdleEnd(conversation);
      if (!was) this.idleRun(conversation);
    }
    const activity = JSON.stringify(conversation.activity);
    if (!again && activity === conversation.reported) return;
    conversation.reported = this.kit.send({ type: 'activity', conversation_id: conversation.id, ...conversation.activity }) ? activity : null;
  }

  private process(conversation: Conversation, running: boolean): void {
    conversation.exitUntold = !this.kit.send({ type: 'process', conversation_id: conversation.id, running }) && !running;
  }

  private facts(conversation: Conversation): void {
    this.process(conversation, true);
    if (conversation.commands !== null) this.commands(conversation, conversation.commands);
    if (conversation.options !== null) this.options(conversation, conversation.options);
  }

  private stated(conversation: Conversation, change: Partial<SessionState>): void {
    conversation.state = { ...conversation.state, ...change };
    this.stateChanged(conversation, false);
  }

  private stateChanged(conversation: Conversation, again: boolean): void {
    const state = JSON.stringify(conversation.state);
    if (!again && state === conversation.sentState) return;
    conversation.sentState = this.kit.send({ type: 'state', conversation_id: conversation.id, state: conversation.state }) ? state : null;
  }

  private commands(conversation: Conversation, commands: AvailableCommand[]): void {
    conversation.commands = commands;
    if (conversation.running === null) return;
    this.kit.send({ type: 'commands', conversation_id: conversation.id, commands });
  }

  private options(conversation: Conversation, options: SessionConfigOption[]): void {
    if (conversation.running === null) return;
    conversation.options = options;
    this.kit.send({ type: 'options', conversation_id: conversation.id, options: options.filter((option) => option.category !== 'mode') });
    const chosen = (category: string) => {
      const value = options.find((option) => option.category === category)?.currentValue;
      return value === undefined ? null : String(value);
    };
    this.stated(conversation, { model: chosen('model'), effort: chosen(EFFORT), mode: chosen('mode') });
  }

  private deliver<Act extends TurnAct>(
    conversation: Conversation,
    act: Act,
    request: KitActRequest<Act> | Promise<KitActRequest<Act>>,
    current?: () => boolean,
  ): Promise<KitActAnswer<Act>> {
    this.reporting++;
    const delivered = conversation.reports.then(async () => this.kit.house.deliver(act, await request, current));
    conversation.reports = delivered
      .catch(() => undefined)
      .finally(() => {
        this.reporting--;
        this.changed(conversation);
      });
    return delivered;
  }

  private write(conversation: Conversation, turn: Turn, operation: Operation): void {
    if (turn.ended || !this.watched) return;
    this.kit.send({ type: 'turn', conversation_id: conversation.id, turn_id: turn.id, operation });
  }

  private replay(conversation: Conversation, turn: Turn): void {
    for (const operation of turn.content.operations()) this.write(conversation, turn, operation);
  }

  private begin(conversation: Conversation, prompted?: string | null): Turn {
    const turn: Turn = new Turn((operation) => this.write(conversation, turn, operation));
    conversation.turns.add(turn);
    const steering = conversation.steering;
    conversation.steering = null;
    steering?.claim(turn);
    const request = Promise.resolve(prompted === undefined ? (steering?.opened ?? null) : prompted).then((messageId) => ({
      ...turnOf(conversation, turn),
      ...(messageId === null ? {} : { message_id: messageId }),
    }));
    const started = this.deliver(conversation, 'turns/start', request).then((answer) => {
      if (answer.run === true) turn.quietUntil = Date.now() + ACTIVITY_REPORT_MS;
    });
    turn.reported = started.catch(logged);
    conversation.turn = turn;
    this.stated(conversation, { suggestion: null });
    for (const event of conversation.reader?.began() ?? []) this.event(conversation, event);
    this.changed(conversation);
    return turn;
  }

  private end(conversation: Conversation, turn: Turn, failed: Failed | null, notice: string | null = null): void {
    if (turn.ended) return;
    if (failed !== null) logged(new Error(`conversation ${conversation.id} turn ${turn.id} failed: ${failed.cause}`));
    if (conversation.turn === turn) conversation.reader?.closeTurn();
    if (notice !== null) turn.content.add({ type: 'notice', kind: 'error', text: notice });
    turn.ended = true;
    conversation.restedAt = Date.now();
    conversation.turns.delete(turn);
    if (conversation.turn === turn) conversation.turn = null;
    const tokens = conversation.tokens;
    conversation.tokens = [];
    if (tokens.length > 0) this.stated(conversation, { tokens: addedTokens(conversation.state.tokens, tokens) });
    const body = Promise.allSettled(turn.uploads).then(() => ({
      ...turnOf(conversation, turn),
      content: { parts: turn.content.parts, tokens, state: conversation.state } satisfies TurnContent,
      ...(failed === null ? {} : { failed: failed.failure }),
    }));
    void this.deliver(conversation, 'turns/end', body).catch(logged);
    if (conversation.place?.copy === true) this.kit.copies.turnEnded(conversation.place.directory).catch(logged);
    this.notSaved(conversation, turn);
    this.next(conversation);
    this.changed(conversation);
  }

  private prompt(conversation: Conversation, prompt: ContentBlock[], messageId: string | null, taken: () => void): Turn {
    const running = conversation.running!;
    const turn = this.begin(conversation, messageId);
    turn.prompted = true;
    turn.taken = taken;
    conversation.prompted = running.sessionId;
    running.adapter.connection.agent.request('session/prompt', { sessionId: running.sessionId, prompt }).then(
      (answer) => {
        this.took(turn);
        const notice = answeredFailure(answer);
        if (notice !== null) {
          this.end(conversation, turn, { failure: notice.limit ? 'limit' : 'error', cause: notice.title }, notice.title);
        } else {
          this.end(conversation, turn, answer.stopReason === 'refusal' ? { failure: 'refused', cause: REFUSED } : null);
        }
      },
      async (error: unknown) => {
        if (running.adapter.connection.signal.aborted) {
          this.end(conversation, turn, exitedWith(running, await running.adapter.exited));
        } else {
          this.took(turn);
          if (conversation.turns.size === 1 && conversation.turns.has(turn) && conversation.running === running) {
            running.adapter.retire();
            this.detach(conversation, running);
          }
          this.end(conversation, turn, answeredWith(error), cliSaid(error));
        }
      },
    );
    return turn;
  }

  private started(conversation: Conversation): Turn {
    const turn = conversation.turn ?? this.begin(conversation);
    this.took(turn);
    return turn;
  }

  private ended(conversation: Conversation, stop: Stop | null): void {
    const turn = conversation.turn;
    if (turn === null) return;
    const held = stop !== null && !turn.steered && [...conversation.subagents].some((key) => turn.content.holds(key));
    if (!turn.prompted || held) {
      this.took(turn);
      this.end(conversation, turn, stop === 'refusal' ? { failure: 'refused', cause: REFUSED } : null);
      return;
    }
    if (stop !== null) return;
    conversation.reader?.closeTurn();
    conversation.turn = null;
    this.changed(conversation);
  }

  private askForm(conversation: Conversation, form: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse> {
    return this.ask(conversation, 'elicitation/create', form, false, signal);
  }

  private async ask<Response>(
    conversation: Conversation,
    method: string,
    params: object,
    secret: boolean,
    signal: AbortSignal,
  ): Promise<Response> {
    const turn = this.started(conversation);
    const interactionId = randomUUID();
    const answered = new Promise<Response | null>((answer, fail) => {
      this.questions.set(interactionId, { conversation, answer: (response) => answer(response as Response) });
      signal.addEventListener('abort', () => answer(null), { once: true });
      this.deliver(conversation, 'agent_update.conversation_ask', {
        ...turnOf(conversation, turn),
        interaction_id: interactionId,
        request: { method, params } as KitQuestion['request'],
        secret,
      }).then(() => {
        if (secret) void this.holdSecret(interactionId, params as CreateElicitationRequest);
      }, fail);
    });
    turn.questions++;
    if (secret) turn.secrets++;
    this.changed(conversation);
    try {
      const response = await answered;
      if (response === null) throw signal.reason;
      return response;
    } finally {
      this.questions.delete(interactionId);
      turn.questions--;
      if (secret) turn.secrets--;
      this.changed(conversation);
    }
  }

  private async holdSecret(interactionId: string, request: CreateElicitationRequest): Promise<void> {
    const steps: SecretCeremonyStep[] = Object.entries(formProperties(request)).map(([name, property]) => ({
      kind: 'collect',
      label: property.title ?? name,
      name,
      ...(property.description ? { description: property.description } : {}),
    }));
    const content = await holdSecretInput(this.kit.house, interactionId, steps, () => this.questions.has(interactionId));
    if (content !== null) this.questions.get(interactionId)?.answer({ action: 'accept', content });
  }

  private read(conversation: Conversation, reader: Reader, work: Work, message: Message): Promise<void> | null {
    const events = reader.read(message);
    const apply = () => {
      for (const event of events) this.event(conversation, event);
      this.reportActivity(conversation);
    };
    const held = message.method === undefined || events.some((event) => event.kind === 'ended') ? work.caughtUp() : null;
    if (held === null) {
      apply();
      return null;
    }
    return held.then(apply);
  }

  private tapped(conversation: Conversation, reader: Reader, message: Message): void {
    for (const event of reader.tap(message)) this.event(conversation, event);
  }

  private reportActivity(conversation: Conversation): void {
    const turn = conversation.turn;
    if (turn === null || Date.now() < turn.quietUntil) return;
    turn.quietUntil = Infinity;
    void this.deliver(conversation, 'turns/activity/report', turnOf(conversation, turn), () => false)
      .catch(logged)
      .finally(() => {
        turn.quietUntil = Date.now() + ACTIVITY_REPORT_MS;
      });
  }

  private event(conversation: Conversation, event: Event): void {
    switch (event.kind) {
      case 'started':
        this.started(conversation);
        return;
      case 'ended':
        this.ended(conversation, event.stop);
        return;
      case 'commands':
        this.commands(conversation, event.commands);
        return;
      case 'options':
        this.options(conversation, event.options);
        return;
      case 'state':
        this.stated(conversation, event.state);
        return;
      case 'tokens':
        conversation.tokens = addedSpent(conversation.tokens, event.tokens);
        return;
      case 'call':
        this.called(conversation, event);
        return;
      case 'notice':
      case 'image':
        if (conversation.turn === null) return;
        break;
    }
    this.apply(conversation, this.started(conversation), event);
  }

  private took(turn: Turn): void {
    const taken = turn.taken;
    turn.taken = null;
    taken?.();
  }

  private apply(conversation: Conversation, turn: Turn, event: Event): void {
    switch (event.kind) {
      case 'text':
        turn.content.write(event.id, event.text);
        return;
      case 'notice':
        turn.content.add({ type: 'notice', kind: event.notice, text: event.text });
        return;
      case 'image':
        turn.uploads.push(this.image(conversation, turn, event.data, event.mediaType));
        this.changed(conversation);
        return;
    }
  }

  // A sub-agent's calls count only in the turn that holds the call that started it, and a call's later changes only in the turn that counted it.
  private called(conversation: Conversation, event: CallEvent): void {
    if (event.running === true) conversation.subagents.add(event.key);
    if (event.running === false) conversation.subagents.delete(event.key);
    const turn = conversation.turn;
    if (!event.first) {
      if (turn?.content.holds(event.key)) turn.content.call(event.key, event.parent, event.call);
      return;
    }
    if (event.parent !== null) {
      turn?.content.call(event.key, event.parent, event.call);
      return;
    }
    this.started(conversation).content.call(event.key, null, event.call);
  }

  private async image(conversation: Conversation, turn: Turn, data: string, mediaType: string): Promise<void> {
    const bytes = Buffer.from(data, 'base64');
    const name = `image-${++turn.images}.${mediaType.split('/')[1]}`;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    try {
      const declared = (await this.deliver(conversation, 'turns/images/declare', {
        ...turnOf(conversation, turn),
        name,
        media_type: mediaType,
        bytes: bytes.length,
        sha256,
      })) as { upload: UploadParts };
      const saved = await uploaded(declared.upload, {
        name,
        bytes: bytes.length,
        sha256,
        read: (start, end) => [bytes.subarray(start, end)],
        send: (url, start, end, headers) => sentPart(url, bytes.subarray(start, end), headers),
        finish: (upload, partSha256) =>
          this.kit.house.deliver('uploads/finish', { upload, part_sha256: partSha256 }) as Promise<Finished<SavedImage>>,
      });
      turn.content.arrived({ type: 'image', file: saved.path, name, media_type: mediaType });
    } catch (error) {
      const cause = error instanceof HouseRefusal ? (refusalOf(error.text)?.text ?? causeOf(error)) : causeOf(error);
      turn.content.arrived({ type: 'notice', kind: 'error', text: `${name} was not saved: ${cause}` });
    }
  }
}
