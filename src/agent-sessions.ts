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
import { signInBefore, signInInitialized, type Agents, type SignIn } from './agents.ts';
import { finalRefusal, hold, HouseRefusal, type House } from './api.ts';
import { openBridge, type Bridge } from './bridge.ts';
import { HARNESSES } from './harnesses.ts';
import type { LocalCopies, Opening, Place } from './copies.ts';
import { Content } from './content.ts';
import { answeredFailure, readerFor, type CallEvent, type Event, type HarnessFailure, type Message, type Reader, type Spent, type Stop } from './events.ts';
import { linkedPaths, storeRefusal, uploaded, type Finished, type UploadParts } from './files.ts';
import { grokPlanAnswer, grokPlanForm, grokQuestionAnswer, grokQuestionForm, type GrokPlan, type GrokQuestions } from './grok.ts';
import { agentBase } from './home.ts';
import type { Calls } from './calls.ts';
import { copyInstructions, houseInstructions, shellDocument } from './instructions.ts';
import { activityOf, IDLE, idle, stoppable, type Activity } from './activity.ts';
import { PlaceRefused, refusalOf } from './refusals.ts';
import { unreached } from './hold.ts';
import { relayed } from './relay.ts';
import { killMarked } from './kill.ts';
import type { RunWaits } from './run-waits.ts';
import { holdSecretInput } from './secret-input.ts';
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

type AgentSessionCall = Extract<KitCall, { session_id: string }>;

type Said = Omit<KitCallOf<'message'>, 'kind' | 'message_id'> & { kind: 'message' | 'answer'; message_id: string | null };

type Chosen = Pick<KitCallOf<'option'>, 'model' | 'effort'>;

type Launching = Pick<KitCallOf<'open'>, 'harness' | 'api_key' | 'provider' | 'model' | 'effort' | 'mode' | 'afk'>;

interface LaunchRoute extends DesiredAgentRoute {
  harness: string;
  api_key?: true;
  provider?: string;
  model: string;
  effort: string | null;
  mode?: string | null;
  afk: boolean;
}

const EFFORT = 'thought_level';

function ranWith(running: Running, state: SessionState): LaunchRoute {
  const { route } = running;
  return { ...route, model: state.model ?? route.model, effort: state.effort ?? route.effort, mode: state.mode ?? route.mode };
}

function agentSessionRoute(route: DesiredAgentRoute, launching: Launching): LaunchRoute {
  return {
    ...route,
    harness: launching.harness,
    ...(launching.api_key === undefined ? {} : { api_key: launching.api_key }),
    ...(launching.provider === undefined ? {} : { provider: launching.provider }),
    model: launching.model,
    effort: launching.effort ?? null,
    ...(launching.mode === undefined ? {} : { mode: launching.mode }),
    afk: launching.afk === true,
  };
}

function signedInAs(route: LaunchRoute, signIn: SignIn): boolean {
  return signIn.signed_in && signIn.api_key === route.api_key && signIn.provider === route.provider;
}

function notSignedIn(route: LaunchRoute): string {
  const credential = route.api_key === true ? 'an API key' : 'its subscription';
  const endpoint = route.provider === undefined ? '' : ` for ${route.provider}`;
  return `the Agent's AI is not signed in with ${credential}${endpoint}; sign it in that way on the Agent's machine`;
}

type Failure = 'signed_out' | 'limit' | 'refused' | 'exited' | 'killed' | 'error';

interface Failed {
  failure: Failure;
  cause: string;
}

interface Errored extends Failed {
  notice: string;
  again: boolean;
}

const KILLED = 'the chat was killed';

const INTERRUPTED = 'the chat was interrupted';

const REFUSED = 'the harness refused the prompt';

const CONTINUE = 'The AI answered with an error. Continue where you stopped.';

const TRIES = 3;

const NO_CONNECTION = "the Agent's computer could not open this chat; try again";

const GONE = 'House no longer holds this chat; start a new one';

const RETIRED = "this chat's Agent is retired, so it cannot start";

const ENDED: Readonly<Record<string, string>> = {
  session_not_found: GONE,
  session_historical: RETIRED,
};

const NO_START = "the Agent's AI did not start";

const NO_COPY = "the Agent's computer could not copy this chat's Room; try again";

const NO_SESSION = "the Agent's AI did not open a session";

const NO_RESUME = "the Agent's AI could not resume this chat";

const NO_SETTINGS = "the Agent's AI refused the model, effort or mode it was to start in";

const UNSTEERED = "the Agent's AI did not take the message into its running turn";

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

function unopened(route: LaunchRoute, reason: string): (error: unknown) => string {
  return (error) => (signedOut(error) ? notSignedIn(route) : reason);
}

type Starting = NonNullable<KitOneWayCallOf<'starting'>['step']>;

type TurnAct = 'processes/end' | 'turns/start' | 'turns/activity/report' | 'turns/end' | 'turns/images/declare' | 'turns/not-saved/report' | 'agent_update.session_ask';

// A start-up step is shown only once it has lasted a second, so a quick start shows none of them.
const STARTING_SHOWN_AFTER_MS = 1_000;

// Ten seconds of reading idle confirm a process idle before its end, since Claude Code lists its last background task ended before it says the turn that answers it runs, and that turn shows far sooner on a loaded computer.
export const IDLE_SETTLED_MS = 10_000;

function turnOf(agentSession: AgentSession, turn: Turn): { session: string; turn: string } {
  return { session: agentSession.id, turn: turn.id };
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

function harnessSaid(error: unknown): string {
  const details = (error as { data?: { details?: unknown } } | null)?.data?.details;
  return typeof details === 'string' && details !== '' ? `${causeOf(error)}: ${details}` : causeOf(error);
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function answeredWith(error: unknown): Failed {
  return { failure: signedOut(error) ? 'signed_out' : 'error', cause: causeOf(error) };
}

function errorOf(error: unknown): Errored {
  return { ...answeredWith(error), notice: harnessSaid(error), again: !signedOut(error) };
}

function failedWith(failure: HarnessFailure): Errored {
  return { failure: failure.limit ? 'limit' : 'error', cause: failure.title, notice: failure.title, again: failure.again };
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
  const answer = await fetch(relayed(url), { method: 'PUT', headers, body: bytes }).catch((error: unknown) => Promise.reject(unreached(error)));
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

function refusal(agentSession: AgentSession, error: unknown): string {
  if (agentSession.kills > 0) return KILLED;
  const cause = error instanceof Error && error.cause !== undefined ? `${error.message}: ${causeOf(error.cause)}` : causeOf(error);
  logged(new Error(`Session ${agentSession.id} did not start: ${cause}`));
  return causeOf(error);
}

function marker(bridge: Bridge): string {
  return `HOUSE_BRIDGE=${bridge.env.HOUSE_BRIDGE}`;
}

function compactCommand(kind: string, text: string): string {
  return HARNESSES[kind]!.compactWords ? text : text.split(' ', 1)[0]!;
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
  stopped = false;
  tries = 0;
  asking = false;
  failure: HarnessFailure | null = null;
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
  bridge: Bridge;
  sessionId: string;
  killed: boolean;
  reader: Reader;
  work: Work;
  route: LaunchRoute;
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
  agentSession: AgentSession;
  answer(response: unknown): void;
}

class AgentSession {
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

export class AgentSessions {
  private readonly kit: Kit;
  private readonly agentSessions = new Map<string, AgentSession>();
  private readonly questions = new Map<string, Question>();
  private reporting = 0;
  private watched = false;
  private stopping = false;
  private idleWindowMs: number | null = null;

  constructor(kit: Kit) {
    this.kit = kit;
  }

  call(call: AgentSessionCall): void {
    void this.kit.calls.carry(call.input_id, () => {
      const agentSession = this.agentSession(call.session_id);
      if (call.kind === 'kill') {
        agentSession.kills++;
        agentSession.killed.abort(new Error(KILLED));
        for (const waiting of agentSession.waiting.splice(0)) waiting.settle({ refused: KILLED });
        this.halt(agentSession);
      }
      if (call.kind === 'interrupt') {
        agentSession.interrupts++;
        agentSession.interrupted.abort();
        for (const turn of agentSession.turns) turn.stopped ||= turn.id === call.turn_id;
      }
      const handled = agentSession.queue.then(() => this.carry(agentSession, call));
      agentSession.queue = handled.catch(() => undefined);
      return handled.then(async ({ result }) => ({ result: await result }));
    });
  }

  stoppable(): boolean {
    return this.reporting === 0 && !this.saveHolds() && [...this.agentSessions.values()].every(({ activity }) => stoppable(activity));
  }

  idle(): boolean {
    return this.stoppable() && [...this.agentSessions.values()].every(({ activity }) => idle(activity));
  }

  turnRuns(): boolean {
    return this.saveHolds() || [...this.agentSessions.values()].some(({ activity }) => activity.turn !== 'ended');
  }

  holdsProcess(id: string): boolean {
    const agentSession = this.agentSessions.get(id);
    return agentSession !== undefined && (agentSession.running !== null || agentSession.launch !== null);
  }

  runsIn(directory: string): boolean {
    return [...this.agentSessions.values()].some(
      (agentSession) => (agentSession.running !== null || agentSession.launch !== null) && agentSession.place?.directory === directory,
    );
  }

  private saveHolds(): boolean {
    return [...this.agentSessions.values()].some(
      (agentSession) => (agentSession.running !== null || agentSession.launch !== null) && this.saving(agentSession),
    );
  }

  private saving(agentSession: AgentSession): boolean {
    return (
      (agentSession.place !== null && this.kit.copies.saving(agentSession.place.directory)) ||
      this.kit.copies.sessionSaving(agentSession.id)
    );
  }

  idleEnd(seconds: number): void {
    this.idleWindowMs = seconds * 1000;
    this.timeIdleEnds();
  }

  timeIdleEnds(): void {
    for (const agentSession of this.agentSessions.values()) this.timeIdleEnd(agentSession);
  }

  private timeIdleEnd(agentSession: AgentSession): void {
    if (agentSession.idleEnd !== null) clearTimeout(agentSession.idleEnd);
    agentSession.idleEnd = null;
    const left = this.idleEndIn(agentSession);
    if (left === null) return;
    // An idle process ends when the window House handed has passed since its Session's last turn ended.
    agentSession.idleEnd = setTimeout(() => {
      agentSession.idleEnd = null;
      agentSession.queue = agentSession.queue.then(() => this.idleEndCame(agentSession)).catch(logged);
    }, Math.max(0, left));
  }

  private async idleEndCame(agentSession: AgentSession): Promise<void> {
    const left = this.idleEndIn(agentSession);
    if (left !== null && left <= 0) await this.endIfIdle(agentSession);
    else this.timeIdleEnd(agentSession);
  }

  private idleEndIn(agentSession: AgentSession): number | null {
    if (this.idleWindowMs === null || !this.endable(agentSession)) return null;
    return Math.max(agentSession.restedAt + this.idleWindowMs, agentSession.idleSince + IDLE_SETTLED_MS) - Date.now();
  }

  private endable(agentSession: AgentSession): boolean {
    return (
      !this.stopping &&
      agentSession.running !== null &&
      agentSession.sending === null &&
      agentSession.waiting.length === 0 &&
      idle(agentSession.activity) &&
      !this.saving(agentSession)
    );
  }

  private async endIfIdle(agentSession: AgentSession): Promise<void> {
    this.tellActivity(agentSession, false);
    if (!this.endable(agentSession)) return;
    await this.stop(agentSession);
    await this.deliver(agentSession, 'processes/end', { session: agentSession.id });
  }

  stopped(): void {
    this.stopping = true;
    for (const agentSession of this.agentSessions.values()) {
      if (agentSession.running !== null) this.process(agentSession, false);
    }
  }

  opened(): void {
    this.watched = false;
    for (const agentSession of this.agentSessions.values()) {
      if (agentSession.running !== null) {
        this.facts(agentSession);
        this.stateChanged(agentSession, true);
      } else if (agentSession.exitUntold) this.process(agentSession, false);
      if (agentSession.running !== null || agentSession.reported === null) this.tellActivity(agentSession, true);
      if (agentSession.untold || agentSession.told !== null) this.retell(agentSession);
    }
  }

  watching(watched: boolean): void {
    const resend = watched && !this.watched;
    this.watched = watched;
    if (!resend) return;
    for (const agentSession of this.agentSessions.values()) {
      if (agentSession.turn !== null) this.replay(agentSession, agentSession.turn);
    }
  }

  private agentSession(id: string): AgentSession {
    let agentSession = this.agentSessions.get(id);
    if (agentSession === undefined) {
      agentSession = new AgentSession(id);
      this.agentSessions.set(id, agentSession);
    }
    return agentSession;
  }

  private async carry(agentSession: AgentSession, call: AgentSessionCall): Promise<{ result: Promise<KitCallResult> }> {
    if (call.kind === 'open') return this.open(agentSession, call);
    if (call.kind === 'message') return this.message(agentSession, call);
    if (call.kind === 'take_out') return { result: Promise.resolve(this.takeOut(agentSession, call.message_id)) };
    if (call.kind === 'steer') return { result: Promise.resolve(await this.steered(agentSession, call.message_id)) };
    await this.launched(agentSession);
    if (call.kind === 'interrupt') {
      if (--agentSession.interrupts === 0) agentSession.interrupted = new AbortController();
      await this.interrupt(agentSession, call.turn_id);
    }
    if (call.kind === 'kill') {
      await this.kill(agentSession);
      await agentSession.sending;
      if (--agentSession.kills === 0) agentSession.killed = new AbortController();
      if (call.deleted === true) {
        const kept = await this.kit.copies.deleted(agentSession.id);
        const result: KitCallResult = kept.length === 0 ? {} : { kept };
        return { result: Promise.resolve(result) };
      }
    }
    if (call.kind === 'option') await this.option(agentSession, call);
    if (call.kind === 'answer') {
      const question = this.questions.get(call.interaction_id);
      if (question === undefined) {
        const text = answerMessage(call.request, call.response);
        return this.message(agentSession, { ...call, text, first: false, message_id: null });
      }
      question.answer(call.response);
    }
    return { result: Promise.resolve({}) };
  }

  private takeOut(agentSession: AgentSession, messageId: string): KitCallResult {
    const index = agentSession.waiting.findIndex((waiting) => waiting.call.message_id === messageId);
    if (index === -1) return { started: true };
    const [waiting] = agentSession.waiting.splice(index, 1);
    waiting!.settle({ refused: TAKEN_OUT });
    return {};
  }

  private async steered(agentSession: AgentSession, messageId: string): Promise<KitCallResult> {
    const index = agentSession.waiting.findIndex((waiting) => waiting.call.message_id === messageId);
    if (index === -1) return { started: true };
    const [waiting] = agentSession.waiting.splice(index, 1);
    waiting!.atOnce = true;
    if (agentSession.turns.size > 0) await this.atOnce(agentSession, waiting!);
    else this.ahead(agentSession, waiting!);
    this.next(agentSession);
    return {};
  }

  private async open(agentSession: AgentSession, call: KitCallOf<'open'>): Promise<{ result: Promise<KitCallResult> }> {
    await this.stop(agentSession);
    const opening: Opening = { room_ref: call.room_ref, name: call.name, ...(call.run === undefined ? {} : { run: call.run }) };
    const launch =
      agentSession.launch ??
      this.launch(agentSession, this.route(agentSession, call.agent_id).then((route) => agentSessionRoute(route, call)), null, true, opening);
    return {
      result: launch.session.then(
        (session) => ({ harness_session_id: session }),
        (error: unknown) => ({ refused: refusal(agentSession, error) }),
      ),
    };
  }

  private async stop(agentSession: AgentSession): Promise<void> {
    const running = agentSession.running;
    running?.adapter.kill();
    await running?.adapter.exited;
  }

  private launch(
    agentSession: AgentSession,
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
    const session = this.start(agentSession, route, sessionId, empty, opened, opening);
    session.catch(failed);
    const launch: Launch = { bridge, session };
    agentSession.launch = launch;
    void session
      .catch(() => undefined)
      .then(() => {
        if (agentSession.launch !== launch) return;
        agentSession.launch = null;
        this.next(agentSession);
      });
    this.next(agentSession);
    return launch;
  }

  private async launched(agentSession: AgentSession): Promise<void> {
    while (agentSession.launch !== null) await agentSession.launch.session.catch(() => undefined);
  }

  private async message(agentSession: AgentSession, call: Said): Promise<{ result: Promise<KitCallResult> }> {
    const content: ContentBlock[] = call.recent === undefined ? [] : [{ type: 'text', text: call.recent }];
    let route: LaunchRoute;
    try {
      route = agentSessionRoute(await this.route(agentSession, call.agent_id), call);
      const text = call.compact === true ? compactCommand(route.harness, call.text) : call.text;
      content.push({ type: 'text', text });
      if (call.message_id !== null) content.push(...(await this.transcribed(agentSession, call.message_id, text)));
      if (agentSession.kills > 0) throw new Error(KILLED);
    } catch (error) {
      this.prepares(agentSession, null);
      return { result: Promise.resolve({ refused: refusal(agentSession, error) }) };
    }
    agentSession.preparing = null;
    const { promise, resolve: settle } = Promise.withResolvers<KitCallResult>();
    const waiting: Waiting = { call, atOnce: call.at_once === true, route, content, settle };
    if (call.at_once === true && agentSession.turns.size > 0) await this.atOnce(agentSession, waiting);
    else agentSession.waiting.push(waiting);
    this.next(agentSession);
    return { result: promise };
  }

  private async atOnce(agentSession: AgentSession, waiting: Waiting): Promise<void> {
    while (agentSession.sending !== null) await agentSession.sending;
    if ([...agentSession.turns].some((turn) => turn.asking)) {
      this.ahead(agentSession, waiting);
      return;
    }
    const running = agentSession.running;
    if (running !== null && agentSession.turns.size > 0 && steers(running.adapter)) {
      agentSession.sending = this.steer(agentSession, running, waiting);
      await agentSession.sending;
      agentSession.sending = null;
      this.timeIdleEnd(agentSession);
      return;
    }
    this.ahead(agentSession, waiting);
    if (agentSession.turns.size > 0) await this.cancel(agentSession);
  }

  private ahead(agentSession: AgentSession, waiting: Waiting): void {
    const behind = agentSession.waiting.findIndex((held) => !held.atOnce);
    agentSession.waiting.splice(behind === -1 ? agentSession.waiting.length : behind, 0, waiting);
  }

  private async steer(agentSession: AgentSession, running: Running, waiting: Waiting): Promise<void> {
    const opened = Promise.withResolvers<string | null>();
    const claimed = Promise.withResolvers<Turn>();
    const steering: Steering = { opened: opened.promise, claim: claimed.resolve };
    agentSession.steering = steering;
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
    if (agentSession.steering === steering && outcome === 'startedNewTurn' && agentSession.turn === null) this.begin(agentSession);
    const begun = agentSession.steering !== steering;
    if (!begun) agentSession.steering = null;
    if (outcome === 'promptRequired') {
      this.ahead(agentSession, waiting);
    } else if (took) {
      if (outcome === 'injected') {
        for (const turn of agentSession.turns) turn.steered ||= turn.prompted;
      }
      this.kit.calls.keepResult(waiting.call.input_id, {});
      if (begun) void claimed.promise.then((turn) => turn.reported).then(() => waiting.settle({}));
      else waiting.settle({});
    } else {
      const cause = outcome instanceof Error ? outcome : new Error(`the harness answered ${JSON.stringify(outcome)}`);
      waiting.settle({ refused: refusal(agentSession, new NotStarted(UNSTEERED, { cause })) });
    }
  }

  private next(agentSession: AgentSession): void {
    if (this.stopping || agentSession.sending !== null || agentSession.turns.size > 0) return;
    const waiting = agentSession.waiting.shift();
    if (waiting === undefined) {
      const step = agentSession.preparing ?? (agentSession.launch === null ? null : 'harness_session');
      if (agentSession.starting !== step) this.starts(agentSession, step);
      return;
    }
    agentSession.sending = this.send(agentSession, waiting).finally(() => {
      agentSession.sending = null;
      this.next(agentSession);
      this.timeIdleEnd(agentSession);
    });
  }

  private async send(agentSession: AgentSession, waiting: Waiting): Promise<void> {
    const { call } = waiting;
    let result: KitCallResult = {};
    let started = false;
    const prompt: ContentBlock[] = [];
    try {
      if (agentSession.running === null) {
        this.starts(agentSession, 'harness_session');
        await this.launched(agentSession);
      }
      if (agentSession.running === null) {
        const stored = agentSession.session ?? call.harness_session_id;
        const empty = call.first === true && agentSession.prompted !== stored;
        const launch = this.launch(agentSession, Promise.resolve(waiting.route), stored, empty, null);
        started = (await launch.session) !== stored;
      }
      const session = agentSession.running!.sessionId;
      if (started || (call.first === true && session !== call.harness_session_id)) {
        result = { harness_session_id: session };
      }
      const place = agentSession.place!;
      if (call.first === true) {
        const reads = HARNESSES[waiting.route.harness]!.reads !== null;
        prompt.push({ type: 'text', text: place.copy ? await copyInstructions(place.directory, reads) : houseInstructions() });
      }
      if (agentSession.kills > 0) throw new Error(KILLED);
    } catch (error) {
      this.starts(agentSession, null);
      if (started) {
        agentSession.session = null;
        await this.kill(agentSession);
      }
      const refused = refusal(agentSession, error);
      const resumeRefused = call.kind === 'message' && agentSession.kills === 0 && error instanceof ResumeRefused;
      waiting.settle(resumeRefused ? { refused, resume_refused: true } : { refused });
      return;
    }
    this.starts(agentSession, null);
    const line = call.text.startsWith('/') ? null : await this.unsavedText(agentSession);
    const said: ContentBlock[] = line === null ? [] : [{ type: 'text', text: line }];
    const turn = this.prompt(agentSession, [...prompt, ...waiting.content, ...said], call.message_id, () =>
      this.kit.calls.keepResult(call.input_id, result),
    );
    void turn.reported.then(() => waiting.settle(result));
  }

  private async unsavedText(agentSession: AgentSession): Promise<string | null> {
    const unsaved = agentSession.unsaved;
    agentSession.unsaved = null;
    if (unsaved === null) return null;
    const still = new Set(await this.kit.copies.unsaved(unsaved.directory));
    const [said, ...lines] = unsaved.text.split('\n');
    const kept = unsaved.paths.flatMap((path, index) => (still.has(path) && lines[index] !== undefined ? [lines[index]] : []));
    return kept.length === 0 ? null : [said, ...kept].join('\n');
  }

  private notSaved(agentSession: AgentSession, turn: Turn): void {
    const running = agentSession.running;
    const place = agentSession.place;
    if (running === null || running.killed || running.adapter.connection.signal.aborted || place === null || !place.copy || !place.synced) return;
    this.reporting++;
    void this.kit.copies
      .ended(place.directory)
      .then(async (files) => {
        if (files === null) return;
        if (files.length === 0) {
          agentSession.unsaved = null;
          return;
        }
        const reported = files.slice(0, KIT_NOT_SAVED_FILES_MAX);
        const { text } = await this.deliver(agentSession, 'turns/not-saved/report', { ...turnOf(agentSession, turn), files: reported });
        agentSession.unsaved = { directory: place.directory, text, paths: reported.map((file) => file.path) };
      })
      .catch(logged)
      .finally(() => {
        this.reporting--;
        this.changed(agentSession);
      });
  }

  private starts(agentSession: AgentSession, step: Starting | null): void {
    agentSession.starting = step;
    if (agentSession.shown !== null) clearTimeout(agentSession.shown);
    agentSession.shown = null;
    if (step === null || agentSession.told !== null) {
      this.tell(agentSession, step);
      return;
    }
    agentSession.shown = setTimeout(() => {
      agentSession.shown = null;
      if (agentSession.starting === step) this.tell(agentSession, step);
    }, STARTING_SHOWN_AFTER_MS);
  }

  private prepares(agentSession: AgentSession, step: Starting | null): void {
    agentSession.preparing = step;
    this.next(agentSession);
  }

  private tell(agentSession: AgentSession, step: Starting | null): void {
    if (agentSession.told === step && !agentSession.untold) return;
    agentSession.told = step;
    this.retell(agentSession);
  }

  private retell(agentSession: AgentSession): void {
    agentSession.untold = !this.kit.send({ type: 'starting', session_id: agentSession.id, step: agentSession.told });
  }

  private async transcribed(agentSession: AgentSession, messageId: string, text: string): Promise<ContentBlock[]> {
    const paths = linkedPaths(text);
    if (paths.length === 0) return [];
    const interrupted = agentSession.interrupted.signal;
    const signal = AbortSignal.any([agentSession.killed.signal, interrupted]);
    this.prepares(agentSession, 'transcription');
    const blocks: ContentBlock[] = [];
    try {
      for (const path of paths) {
        const linked = { session: agentSession.id, message: messageId, path };
        const asked = hold(this.kit.house, 'agent_update.transcript_make', linked, (answer) => answer.outcome === 'released', () => !signal.aborted, signal);
        const made = await step(unbridged, asked);
        if (made === null) throw signal.reason;
        if (made.outcome === 'refused') throw new NotStarted(made.cause);
        if (made.outcome === 'transcript') blocks.push({ type: 'text', text: `${path}\nTranscript: ${made.text}` });
      }
    } catch (error) {
      if (interrupted.aborted && agentSession.kills === 0) throw new NotStarted(INTERRUPTED, { cause: error });
      throw error;
    }
    return blocks;
  }

  private async interrupt(agentSession: AgentSession, turnId: string): Promise<void> {
    const turn = [...agentSession.turns].find((held) => held.id === turnId);
    if (turn === undefined) return;
    await this.cancel(agentSession);
    if (!turn.prompted && agentSession.running?.work.runsTurn() === false) this.end(agentSession, turn, null);
  }

  private async cancel(agentSession: AgentSession): Promise<void> {
    if (agentSession.running === null) return;
    await agentSession.running.adapter.connection.agent.notify('session/cancel', {
      sessionId: agentSession.running.sessionId,
    });
  }

  private halt(agentSession: AgentSession): void {
    if (agentSession.opening !== null) killMarked(marker(agentSession.opening));
    if (agentSession.running === null) return;
    agentSession.running.killed = true;
    agentSession.running.adapter.kill();
  }

  private async kill(agentSession: AgentSession): Promise<void> {
    const running = agentSession.running;
    this.halt(agentSession);
    await running?.adapter.exited;
  }

  private async option(agentSession: AgentSession, chosen: Chosen): Promise<void> {
    while (agentSession.running === null && agentSession.sending !== null) await agentSession.sending;
    const running = agentSession.running;
    if (running === null) return;
    for (const [category, value] of [['model', chosen.model], [EFFORT, chosen.effort]] as const) {
      if (value === undefined) continue;
      try {
        const options = await this.setOption(running, agentSession.options ?? [], category, value);
        if (options === null) continue;
        this.options(agentSession, options);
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

  private async route(agentSession: AgentSession, agentId: string): Promise<DesiredAgentRoute> {
    const signal = agentSession.killed.signal;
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
    agentSession: AgentSession,
    routed: Promise<LaunchRoute>,
    sessionId: string | null,
    empty: boolean,
    bridged: (bridge: Bridge) => void,
    opening: Opening | null,
  ): Promise<string> {
    const route = await routed;
    const { afk } = route;
    const unanswered = (method: string) =>
      faulted(new Error(`Session ${agentSession.id}: ${HARNESSES[route.harness]!.name} sent ${method} from an AFK session, which starts unable to ask`));
    const reader = readerFor(route.harness);
    reader.session = sessionId;
    agentSession.reader = reader;
    const app = client({ name: '@agentshouse/kit' })
      .onRequest('session/request_permission', ({ params, signal }) => {
        if (afk) throw unanswered('session/request_permission');
        return this.ask(agentSession, 'session/request_permission', params, false, signal);
      })
      .onRequest('elicitation/create', ({ params, signal }) => {
        if (afk) throw unanswered('elicitation/create');
        return this.ask(agentSession, 'elicitation/create', params, asksSecret(params), signal);
      })
      .onRequest('_x.ai/exit_plan_mode', GROK_PLAN, async ({ params, signal }) => {
        if (afk) throw unanswered('_x.ai/exit_plan_mode');
        return grokPlanAnswer(await this.askForm(agentSession, grokPlanForm(params), signal));
      })
      .onRequest('_x.ai/ask_user_question', GROK_QUESTION, async ({ params, signal }) => {
        if (afk) throw unanswered('_x.ai/ask_user_question');
        return grokQuestionAnswer(await this.askForm(agentSession, grokQuestionForm(params), signal));
      })
      .onRequest('_x.ai/mcp/elicit', GROK_MCP_FORM, () => {
        if (afk) throw unanswered('_x.ai/mcp/elicit');
        throw RequestError.methodNotFound('_x.ai/mcp/elicit');
      });
    const harness = await unlessAborted(this.kit.agents.harness(route.harness), agentSession.killed.signal);
    const signedIn = await unlessAborted(signInBefore(route.harness, harness, agentSession.killed.signal), agentSession.killed.signal);
    if (!signedIn.signed_in) throw new NotStarted(notSignedIn(route));
    const bridge = await step(unbridged, openBridge(this.kit.copies, this.kit.waits, agentSession.id, () => this.kit.connected()));
    let place: Place;
    try {
      if (agentSession.kills > 0) throw new Error(KILLED);
      place = await step(
        unplaced,
        this.kit.copies.placed(agentSession.id, opening, bridge.caller, route.working_directory, (path) => shellDocument(bridge, path)),
      );
      if (agentSession.kills > 0) throw new Error(KILLED);
    } catch (error) {
      bridge.close();
      throw agentSession.kills > 0 ? new Error(KILLED) : error;
    }
    agentSession.place = place;
    agentSession.opening = bridge;
    const work = workFor(
      route.harness,
      place.directory,
      () => this.changed(agentSession),
      (message) => this.tapped(agentSession, reader, message),
    );
    const processStart = { unable: afk, autoCompact: route.auto_compact };
    let adapter: Adapter | null = null;
    try {
      bridged(bridge);
      await HARNESSES[route.harness]!.allowHouse(bridge.env.PATH!);
      const streamed = await step(NO_CONNECTION, work.open(harness));
      if (this.stopping) throw new Error(KILLED);
      adapter = await step(
        NO_START,
        startAdapter(
          route.harness,
          harness,
          place.directory,
          app,
          (message) => {
            work.read(message);
            return this.read(agentSession, reader, work, message);
          },
          { ...bridge.env, ...streamed },
          undefined,
          route.mode === null,
          processStart,
        ),
      );
      void adapter.exited.then(() => bridge.close());
      if (!signedInAs(route, signInInitialized(route.harness, signedIn, adapter))) throw new NotStarted(notSignedIn(route));
      const agent = adapter.connection.agent;
      const cwd = place.directory;
      const _meta = HARNESSES[route.harness]!.sessionMeta(bridge.env.HOUSE_BRIDGE!, place.name, place.code, processStart);
      const resumed = sessionId === null ? null : await this.resume(agentSession, route, adapter, { sessionId, cwd, mcpServers: [], _meta }, empty);
      const opened =
        resumed ?? (await step(unopened(route, NO_SESSION), agent.request('session/new', { cwd, mcpServers: [], _meta })));
      reader.session = opened.sessionId;
      const renames = HARNESSES[route.harness]!.renames;
      if (renames !== null && place.name !== null) {
        await step(unopened(route, NO_SESSION), agent.request(renames, { sessionId: opened.sessionId, title: place.name }));
      }
      if (opened.sessionId !== agentSession.session) agentSession.state = QUIET;
      const running: Running = { adapter, bridge, sessionId: opened.sessionId, killed: false, reader, work, route };
      const options = await step(NO_SETTINGS, this.launchSettings(running, route, opened.configOptions ?? []));
      agentSession.running = running;
      agentSession.session = running.sessionId;
      agentSession.options = options;
      agentSession.restedAt = agentSession.idleSince = Date.now();
      this.facts(agentSession);
      this.changed(agentSession);
      this.timeIdleEnd(agentSession);
      void adapter.lost.then((cause) => this.exited(agentSession, running, cause));
      return running.sessionId;
    } catch (error) {
      adapter?.retire();
      work.close();
      bridge.close();
      throw agentSession.kills > 0 ? new Error(KILLED) : error;
    } finally {
      agentSession.opening = null;
    }
  }

  private async resume(
    agentSession: AgentSession,
    route: LaunchRoute,
    adapter: Adapter,
    request: ResumeSessionRequest,
    empty: boolean,
  ): Promise<NewSessionResponse | null> {
    try {
      return { ...(await adapter.connection.agent.request('session/resume', request)), sessionId: request.sessionId };
    } catch (error) {
      if (!empty || agentSession.kills > 0 || !HARNESSES[route.harness]!.unknownSession(error)) {
        throw signedOut(error) ? new NotStarted(notSignedIn(route), { cause: error }) : new ResumeRefused(NO_RESUME, { cause: error });
      }
      logged(new Error(`Session ${agentSession.id} opens a new harness session: ${NO_RESUME}: ${causeOf(error)}`));
      return null;
    }
  }

  private async launchSettings(
    running: Running,
    route: LaunchRoute,
    offered: SessionConfigOption[],
  ): Promise<SessionConfigOption[]> {
    let options = offered;
    const mode = route.mode === undefined ? null : (route.mode ?? HARNESSES[route.harness]!.fullAccess);
    if (mode !== null) options = (await this.setOption(running, options, 'mode', mode)) ?? options;
    options = (await this.setOption(running, options, 'model', route.model)) ?? options;
    if (route.effort !== null) options = (await this.setOption(running, options, EFFORT, route.effort)) ?? options;
    return options;
  }

  private exited(agentSession: AgentSession, running: Running, cause: string): void {
    const quiet = idle(agentSession.activity);
    this.detach(agentSession, running);
    if (agentSession.turn !== null) {
      this.end(agentSession, agentSession.turn, exitedWith(running, cause));
    }
    this.next(agentSession);
    this.changed(agentSession);
    if (quiet) this.idleRun(agentSession);
  }

  private idleRun(agentSession: AgentSession): void {
    if (agentSession.place?.copy === true) this.kit.copies.idleRun(agentSession.id, (id) => this.holdsProcess(id)).catch(logged);
  }

  private detach(agentSession: AgentSession, running: Running, told = true): void {
    running.work.close();
    agentSession.running = null;
    this.timeIdleEnd(agentSession);
    agentSession.commands = null;
    agentSession.options = null;
    agentSession.subagents.clear();
    this.stated(agentSession, { running: [] });
    for (const [id, question] of this.questions) {
      if (question.agentSession === agentSession) this.questions.delete(id);
    }
    if (told) this.process(agentSession, false);
  }

  private changed(agentSession: AgentSession): void {
    this.tellActivity(agentSession, false);
    this.kit.changed();
  }

  private tellActivity(agentSession: AgentSession, again: boolean): void {
    const turn = agentSession.turn;
    const was = idle(agentSession.activity);
    agentSession.activity = activityOf({
      turns: agentSession.turns.size,
      asking: turn === null || turn.questions === 0 ? null : { secret: turn.secrets > 0 },
      work: agentSession.running?.work ?? null,
    });
    if (idle(agentSession.activity) !== was) {
      agentSession.idleSince = Date.now();
      this.timeIdleEnd(agentSession);
      if (!was) this.idleRun(agentSession);
    }
    const activity = JSON.stringify(agentSession.activity);
    if (!again && activity === agentSession.reported) return;
    agentSession.reported = this.kit.send({ type: 'activity', session_id: agentSession.id, ...agentSession.activity }) ? activity : null;
  }

  private process(agentSession: AgentSession, running: boolean): void {
    agentSession.exitUntold = !this.kit.send({ type: 'process', session_id: agentSession.id, running }) && !running;
  }

  private facts(agentSession: AgentSession): void {
    this.process(agentSession, true);
    if (agentSession.commands !== null) this.commands(agentSession, agentSession.commands);
    if (agentSession.options !== null) this.options(agentSession, agentSession.options);
  }

  private stated(agentSession: AgentSession, change: Partial<SessionState>): void {
    agentSession.state = { ...agentSession.state, ...change };
    this.stateChanged(agentSession, false);
  }

  private stateChanged(agentSession: AgentSession, again: boolean): void {
    const state = JSON.stringify(agentSession.state);
    if (!again && state === agentSession.sentState) return;
    agentSession.sentState = this.kit.send({ type: 'state', session_id: agentSession.id, state: agentSession.state }) ? state : null;
  }

  private commands(agentSession: AgentSession, commands: AvailableCommand[]): void {
    agentSession.commands = commands;
    if (agentSession.running === null) return;
    this.kit.send({ type: 'commands', session_id: agentSession.id, commands });
  }

  private options(agentSession: AgentSession, options: SessionConfigOption[]): void {
    if (agentSession.running === null) return;
    agentSession.options = options;
    this.kit.send({ type: 'options', session_id: agentSession.id, options: options.filter((option) => option.category !== 'mode') });
    const chosen = (category: string) => {
      const value = options.find((option) => option.category === category)?.currentValue;
      return value === undefined ? null : String(value);
    };
    this.stated(agentSession, { model: chosen('model'), effort: chosen(EFFORT), mode: chosen('mode') });
  }

  private deliver<Act extends TurnAct>(
    agentSession: AgentSession,
    act: Act,
    request: KitActRequest<Act> | Promise<KitActRequest<Act>>,
    current?: () => boolean,
  ): Promise<KitActAnswer<Act>> {
    this.reporting++;
    const delivered = agentSession.reports.then(async () => this.kit.house.deliver(act, await request, current));
    agentSession.reports = delivered
      .catch(() => undefined)
      .finally(() => {
        this.reporting--;
        this.changed(agentSession);
      });
    return delivered;
  }

  private write(agentSession: AgentSession, turn: Turn, operation: Operation): void {
    if (turn.ended || !this.watched) return;
    this.kit.send({ type: 'turn', session_id: agentSession.id, turn_id: turn.id, operation });
  }

  private replay(agentSession: AgentSession, turn: Turn): void {
    for (const operation of turn.content.operations()) this.write(agentSession, turn, operation);
  }

  private begin(agentSession: AgentSession, prompted?: string | null): Turn {
    const turn: Turn = new Turn((operation) => this.write(agentSession, turn, operation));
    agentSession.turns.add(turn);
    const steering = agentSession.steering;
    agentSession.steering = null;
    steering?.claim(turn);
    const request = Promise.resolve(prompted === undefined ? (steering?.opened ?? null) : prompted).then((messageId) => ({
      ...turnOf(agentSession, turn),
      ...(messageId === null ? {} : { message_id: messageId }),
    }));
    const started = this.deliver(agentSession, 'turns/start', request).then((answer) => {
      if (answer.run === true) turn.quietUntil = Date.now() + ACTIVITY_REPORT_MS;
    });
    turn.reported = started.catch(logged);
    agentSession.turn = turn;
    this.stated(agentSession, { suggestion: null });
    for (const event of agentSession.reader?.began() ?? []) this.event(agentSession, event);
    this.changed(agentSession);
    return turn;
  }

  private end(agentSession: AgentSession, turn: Turn, failed: Failed | null, notice: string | null = null): void {
    if (turn.ended || this.stopping) return;
    if (failed !== null) logged(new Error(`Session ${agentSession.id} turn ${turn.id} failed: ${failed.cause}`));
    if (agentSession.turn === turn) agentSession.reader?.closeTurn();
    if (notice !== null) turn.content.add({ type: 'notice', kind: 'error', text: notice });
    turn.ended = true;
    agentSession.restedAt = Date.now();
    agentSession.turns.delete(turn);
    if (agentSession.turn === turn) agentSession.turn = null;
    const tokens = agentSession.tokens;
    agentSession.tokens = [];
    if (tokens.length > 0) this.stated(agentSession, { tokens: addedTokens(agentSession.state.tokens, tokens) });
    const body = Promise.allSettled(turn.uploads).then(() => ({
      ...turnOf(agentSession, turn),
      content: { parts: turn.content.parts, tokens, state: agentSession.state } satisfies TurnContent,
      ...(failed === null ? {} : { failed: failed.failure }),
    }));
    void this.deliver(agentSession, 'turns/end', body).catch(logged);
    if (agentSession.place?.copy === true) this.kit.copies.turnEnded(agentSession.place.directory).catch(logged);
    this.notSaved(agentSession, turn);
    this.next(agentSession);
    this.changed(agentSession);
  }

  private prompt(agentSession: AgentSession, prompt: ContentBlock[], messageId: string | null, taken: () => void): Turn {
    const turn = this.begin(agentSession, messageId);
    turn.prompted = true;
    turn.taken = taken;
    this.prompted(agentSession, turn, prompt);
    return turn;
  }

  private prompted(agentSession: AgentSession, turn: Turn, prompt: ContentBlock[]): void {
    const running = agentSession.running!;
    agentSession.prompted = running.sessionId;
    running.adapter.connection.agent.request('session/prompt', { sessionId: running.sessionId, prompt }).then(
      (answer) => {
        this.took(turn);
        const failure = answeredFailure(answer);
        if (failure !== null) {
          this.errored(agentSession, turn, failedWith(failure), null);
        } else {
          this.end(agentSession, turn, answer.stopReason === 'refusal' ? { failure: 'refused', cause: REFUSED } : null);
        }
      },
      async (error: unknown) => {
        if (running.adapter.connection.signal.aborted) {
          this.end(agentSession, turn, exitedWith(running, await running.adapter.exited));
          return;
        }
        this.took(turn);
        const alone = agentSession.turns.size === 1 && agentSession.turns.has(turn) && agentSession.running === running;
        if (alone) {
          running.adapter.retire();
          this.detach(agentSession, running, false);
        }
        this.errored(agentSession, turn, errorOf(error), alone ? running : null);
      },
    );
  }

  private errored(agentSession: AgentSession, turn: Turn, errored: Errored, retired: Running | null): void {
    const killed = agentSession.kills > 0;
    const again = errored.again && !turn.stopped && turn.tries < TRIES && !killed && !this.stopping;
    if (!again) {
      if (retired !== null) this.process(agentSession, false);
      if (killed) return this.end(agentSession, turn, { failure: 'killed', cause: KILLED });
      this.end(agentSession, turn, turn.stopped ? null : errored, turn.stopped ? null : errored.notice);
      return;
    }
    turn.tries++;
    void this.continued(agentSession, turn, errored, retired).catch(logged);
  }

  private async continued(agentSession: AgentSession, turn: Turn, errored: Errored, retired: Running | null): Promise<void> {
    turn.asking = true;
    const restarted = retired === null || (await this.launch(agentSession, Promise.resolve(ranWith(retired, agentSession.state)), retired.sessionId, false, null).session.then(() => true, () => false));
    turn.asking = false;
    if (!restarted) this.process(agentSession, false);
    if (agentSession.kills > 0) return this.end(agentSession, turn, { failure: 'killed', cause: KILLED });
    if (agentSession.running === null) return this.end(agentSession, turn, errored, errored.notice);
    const atOnce = agentSession.waiting[0]?.atOnce === true;
    if (turn.stopped || (atOnce && !steers(agentSession.running.adapter))) return this.end(agentSession, turn, null);
    agentSession.turn ??= turn;
    turn.prompted = true;
    turn.content.add({ type: 'notice', kind: 'retry', text: `${errored.notice} (try ${turn.tries} of ${TRIES})` });
    this.prompted(agentSession, turn, [{ type: 'text', text: CONTINUE }]);
    const held: Waiting[] = [];
    while (agentSession.waiting[0]?.atOnce === true) held.push(agentSession.waiting.shift()!);
    for (const waiting of held) await this.atOnce(agentSession, waiting);
  }

  private started(agentSession: AgentSession): Turn {
    const turn = agentSession.turn ?? this.begin(agentSession);
    this.took(turn);
    return turn;
  }

  private ended(agentSession: AgentSession, stop: Stop | null): void {
    const turn = agentSession.turn;
    if (turn === null) return;
    if (!turn.prompted && turn.failure !== null) {
      agentSession.reader?.closeTurn();
      this.errored(agentSession, turn, failedWith(turn.failure), null);
      return;
    }
    const held = stop !== null && !turn.steered && [...agentSession.subagents].some((key) => turn.content.holds(key));
    if (!turn.prompted || held) {
      this.took(turn);
      this.end(agentSession, turn, stop === 'refusal' ? { failure: 'refused', cause: REFUSED } : null);
      return;
    }
    if (stop !== null) return;
    agentSession.reader?.closeTurn();
    agentSession.turn = null;
    this.changed(agentSession);
  }

  private askForm(agentSession: AgentSession, form: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse> {
    return this.ask(agentSession, 'elicitation/create', form, false, signal);
  }

  private async ask<Response>(
    agentSession: AgentSession,
    method: string,
    params: object,
    secret: boolean,
    signal: AbortSignal,
  ): Promise<Response> {
    const turn = this.started(agentSession);
    const interactionId = randomUUID();
    const answered = new Promise<Response | null>((answer, fail) => {
      this.questions.set(interactionId, { agentSession, answer: (response) => answer(response as Response) });
      signal.addEventListener('abort', () => answer(null), { once: true });
      this.deliver(agentSession, 'agent_update.session_ask', {
        ...turnOf(agentSession, turn),
        interaction_id: interactionId,
        request: { method, params } as KitQuestion['request'],
        secret,
      }).then(() => {
        if (secret) void this.holdSecret(interactionId, params as CreateElicitationRequest);
      }, fail);
    });
    turn.questions++;
    if (secret) turn.secrets++;
    this.changed(agentSession);
    try {
      const response = await answered;
      if (response === null) throw signal.reason;
      return response;
    } finally {
      this.questions.delete(interactionId);
      turn.questions--;
      if (secret) turn.secrets--;
      this.changed(agentSession);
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

  private read(agentSession: AgentSession, reader: Reader, work: Work, message: Message): Promise<void> | null {
    const events = reader.read(message);
    const apply = () => {
      for (const event of events) this.event(agentSession, event);
      this.reportActivity(agentSession);
    };
    const held = message.method === undefined || events.some((event) => event.kind === 'ended') ? work.caughtUp() : null;
    if (held === null) {
      apply();
      return null;
    }
    return held.then(apply);
  }

  private tapped(agentSession: AgentSession, reader: Reader, message: Message): void {
    for (const event of reader.tap(message)) this.event(agentSession, event);
  }

  private reportActivity(agentSession: AgentSession): void {
    const turn = agentSession.turn;
    if (turn === null || Date.now() < turn.quietUntil) return;
    turn.quietUntil = Infinity;
    void this.deliver(agentSession, 'turns/activity/report', turnOf(agentSession, turn), () => false)
      .catch(logged)
      .finally(() => {
        turn.quietUntil = Date.now() + ACTIVITY_REPORT_MS;
      });
  }

  private event(agentSession: AgentSession, event: Event): void {
    switch (event.kind) {
      case 'started':
        this.started(agentSession);
        return;
      case 'ended':
        this.ended(agentSession, event.stop);
        return;
      case 'commands':
        this.commands(agentSession, event.commands);
        return;
      case 'options':
        this.options(agentSession, event.options);
        return;
      case 'state':
        this.stated(agentSession, event.state);
        return;
      case 'tokens':
        agentSession.tokens = addedSpent(agentSession.tokens, event.tokens);
        return;
      case 'call':
        this.called(agentSession, event);
        return;
      case 'failure':
        if (agentSession.turn !== null) agentSession.turn.failure = event.failure;
        return;
      case 'notice':
      case 'image':
        if (agentSession.turn === null) return;
        break;
    }
    this.apply(agentSession, this.started(agentSession), event);
  }

  private took(turn: Turn): void {
    const taken = turn.taken;
    turn.taken = null;
    taken?.();
  }

  private apply(agentSession: AgentSession, turn: Turn, event: Event): void {
    switch (event.kind) {
      case 'text':
        turn.content.write(event.id, event.text);
        return;
      case 'notice':
        turn.content.add({ type: 'notice', kind: event.notice, text: event.text });
        return;
      case 'image':
        turn.uploads.push(this.image(agentSession, turn, event.data, event.mediaType));
        this.changed(agentSession);
        return;
    }
  }

  // A sub-agent's calls count only in the turn that holds the call that started it, and a call's later changes only in the turn that counted it.
  private called(agentSession: AgentSession, event: CallEvent): void {
    if (event.running === true) agentSession.subagents.add(event.key);
    if (event.running === false) agentSession.subagents.delete(event.key);
    const turn = agentSession.turn;
    if (!event.first) {
      if (turn?.content.holds(event.key)) turn.content.call(event.key, event.parent, event.call);
      return;
    }
    if (event.parent !== null) {
      turn?.content.call(event.key, event.parent, event.call);
      return;
    }
    this.started(agentSession).content.call(event.key, null, event.call);
  }

  private async image(agentSession: AgentSession, turn: Turn, data: string, mediaType: string): Promise<void> {
    const bytes = Buffer.from(data, 'base64');
    const name = `image-${++turn.images}.${mediaType.split('/')[1]}`;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    try {
      const declared = (await this.deliver(agentSession, 'turns/images/declare', {
        ...turnOf(agentSession, turn),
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
