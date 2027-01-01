import {
  client,
  RequestError,
  type AvailableCommand,
  type ClientApp,
  type ContentBlock,
  type CreateElicitationRequest,
  type InitializeResponse,
  type NewSessionResponse,
  type PromptResponse,
  type ResumeSessionRequest,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import type {
  DesiredAgentRoute,
  HouseOneWayCallOf,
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
import { isPart, type Background as BackgroundContent, type Operation, type Part, type PartOf, type SessionState, type Tokens, type Turn as TurnContent } from '@agentshouse/session-content';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay, setImmediate as settled } from 'node:timers/promises';
import { unlessAborted } from './abort.ts';
import { connected, heldProcess, signedOut, startAdapter, type Adapter } from './acp.ts';
import { signInBefore, signInInitialized, values, type Agents, type SignIn } from './agents.ts';
import { finalRefusal, hold, HouseRefusal, type House } from './api.ts';
import { Background, filled } from './background.ts';
import { openBridge, openBridgeAgain, type Bridge } from './bridge.ts';
import { HARNESSES, holdsAnswers } from './harnesses.ts';
import { endHolder, HeldProcess, ownEntries, type OwnEntry } from './held-process.ts';
import { takenOver, type Repeat } from './held-stream.ts';
import { HOLDER_INTERFACE } from './holder-interface.ts';
import type { LocalCopies, Opening, Place } from './copies.ts';
import { Content } from './content.ts';
import { answeredFailure, readerFor, type CallEvent, type Event, type HarnessFailure, type JobEvent, type Message, type OutputEvent, type Reader, type SaidEvent, type Spent, type Stop } from './events.ts';
import { skipping, type Unread } from './messages.ts';
import { linkedPaths, storeRefusal, uploaded, type Finished, type UploadParts } from './files.ts';
import { grokQuestionAnswer, grokQuestionForm, type GrokQuestions } from './grok.ts';
import { asksOwner, leaveGiven, PLAN_APPROVED } from './leave.ts';
import type { Calls, Carried } from './calls.ts';
import { folderThenHead, shellDocument } from './instructions.ts';
import { activityOf, IDLE, idle, stoppable, type Activity } from './activity.ts';
import { commandOf, JobWindows, type HeldJob } from './job-windows.ts';
import { PlaceRefused, refusalOf } from './refusals.ts';
import { ReadWait } from './refused.ts';
import { unreached } from './hold.ts';
import { killMarked } from './kill.ts';
import type { HandedOver, LaunchRoute } from './planned-restart.ts';
import { ENDING_MS, type RunWaits } from './run-waits.ts';
import { asksSecret, formProperties, holdSecretInput } from './secret-input.ts';
import { unserved } from './wire.ts';
import { workFor, type Work } from './work.ts';

export interface Kit {
  house: House;
  agents: Agents;
  copies: LocalCopies;
  calls: Calls;
  waits: RunWaits;
  send(oneWayCall: KitOneWayCall): boolean;
  changed(): void;
}

type AgentSessionCall = Extract<KitCall, { session_id: string }>;

type Said = Omit<KitCallOf<'message'>, 'kind' | 'message_id'> & { kind: 'message' | 'answer'; message_id: string | null };

type Launching = Pick<KitCallOf<'open'>, 'harness' | 'api_key' | 'provider' | 'model' | 'effort' | 'afk' | 'auto_compact'>;

const EFFORT = 'thought_level';

function ranWith(running: Running, state: SessionState): LaunchRoute {
  const { route } = running;
  return { ...route, model: state.model ?? route.model, effort: state.effort ?? route.effort };
}

function agentSessionRoute(route: DesiredAgentRoute, launching: Launching): LaunchRoute {
  return {
    ...route,
    harness: launching.harness,
    ...(launching.api_key === undefined ? {} : { api_key: launching.api_key }),
    ...(launching.provider === undefined ? {} : { provider: launching.provider }),
    model: launching.model,
    effort: launching.effort ?? null,
    ...(launching.auto_compact === undefined ? {} : { auto_compact: launching.auto_compact }),
    afk: launching.afk === true,
  };
}

const SIGNED_OUT = 'the Agent’s AI is signed out; sign it in on its server';

function signInRefusal(route: LaunchRoute, signIn: SignIn): string | null {
  if (!signIn.signed_in) return SIGNED_OUT;
  if (signIn.api_key === route.api_key && signIn.provider === route.provider) return null;
  const credential = route.api_key === true ? 'an API key' : 'its subscription';
  const endpoint = route.provider === undefined ? '' : ` for ${route.provider}`;
  return `the Agent’s AI is not signed in with ${credential}${endpoint}; sign it in that way on its server`;
}

type Failure = 'signed_out' | 'limit' | 'refused' | 'exited' | 'killed' | 'error';

interface Failed {
  failure: Failure;
  cause: string;
}

interface Errored extends Failed {
  notice: string;
  again: boolean;
  unheard?: ContentBlock[];
}

const KILLED = 'the chat was killed';

const ENGINE_LEFT = 'the chat goes on with another Engine';

const INTERRUPTED = 'the chat was interrupted';

const REFUSED = 'the harness refused the prompt';

const CONTINUE = 'The AI answered with an error. Continue where you stopped.';

const TRIES = 3;
const SESSION_UNKNOWN = -32002;
const LOST_SESSION = /session has ended|process exited unexpectedly/;

const NO_CONNECTION = 'the Agent’s server could not open this chat; try again';

const GONE = 'this chat is gone; start a new one';

const RETIRED = 'the Agent was deleted';

const ENDED: Readonly<Record<string, string>> = {
  session_not_found: GONE,
  session_historical: RETIRED,
};

const NO_START = 'the Agent’s AI did not start';

// A harness that has not opened its session ten minutes after its process started is hung, and while a chat starts the Kit does not restart for an update.
export const START_MS = 10 * 60_000;

const NO_FOLDER = 'the Agent’s server could not copy this chat’s Room; try again';

const NO_RESUME = 'the Agent’s AI could not continue this chat';

const UNSTEERED = 'the Agent’s AI did not take the message while it worked';

const UNTAKEN: KitCallResult = { untaken: true };

const TAKEN_OUT = 'the message was taken out before it started';

const JOB_UNKNOWN = 'the Agent’s server no longer knows it';

const JOB_NOT_ALONE = 'the Agent’s AI cannot stop it alone';

const JOB_NOT_STOPPED = 'the Agent’s AI did not stop it';

const JOB_UNANSWERED = 'the Agent’s AI did not answer';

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
  suggestion: null,
  running: [],
};

function reportedState(held: Record<string, unknown>): SessionState {
  return Object.fromEntries(Object.entries(QUIET).map(([field, quiet]) => [field, held[field] ?? quiet])) as unknown as SessionState;
}

// A reader tells a working run from a stopped one by the minute, and House keeps no finer figure, so a run reports no oftener.
const ACTIVITY_REPORT_MS = 60_000;
// Ten internal errors on one report take over a minute of the resend curve, longer than a passing fault lasts: then a turn's end is asked for beside the chat's later reports, and any other report is given up.
const UNSTORED_ANSWERS = 10;
// Codex's adapter sets no limit of its own, so a stopped turn its harness never ends would hold the next message for good.
export const STOPPED_MS = 61_000;
// House gives up on the stop of one job after twenty seconds, so a harness that says nothing for fifteen is told of while House still listens.
const JOB_STOP_MS = 15_000;

function valueOf(options: SessionConfigOption[], category: string): string | null {
  const value = options.find((option) => option.category === category)?.currentValue;
  return value === undefined ? null : String(value);
}

function settingsRefused(harness: string): string {
  return `the Agent’s AI refused its model or effort. Update ${HARNESSES[harness]!.name} on the Agent’s server, or pick another model.`;
}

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
  return error instanceof PlaceRefused ? error.message : NO_FOLDER;
}

function unopened(error: unknown): string {
  return signedOut(error) ? SIGNED_OUT : NO_START;
}

type Starting = NonNullable<KitOneWayCallOf<'starting'>['step']>;

type TurnAct = 'processes/end' | 'turns/start' | 'turns/activity/report' | 'turns/end' | 'turns/images/declare' | 'agent_update.session_ask';

interface Reported<Act extends TurnAct> {
  readonly delivered: Promise<KitActAnswer<Act>>;
  readonly passed: Promise<void>;
}

// A start-up step is shown only once it has lasted a second, so a quick start shows none of them.
const STARTING_SHOWN_AFTER_MS = 1_000;

// Ten seconds of reading idle confirm a process idle before its end, since Claude Code lists its last background task ended before it says the turn that answers it runs, and that turn shows far sooner on a loaded computer.
export const IDLE_SETTLED_MS = 10_000;

// A second lets the Kit read a turn's end its harness had already said when the change of its Engine came, and a harness that hangs keeps its process no longer.
const HEARD_OUT_MS = 1_000;

async function heardOut({ work }: Running): Promise<void> {
  await settled();
  await Promise.race([work.caughtUp(), delay(HEARD_OUT_MS, undefined, { ref: false })]);
  await settled();
}

function offers(options: SessionConfigOption[], category: string, value: string): boolean {
  return options.some((option) => option.type === 'select' && option.category === category && values(option.options).includes(value));
}

function turnOf(agentSession: AgentSession, turn: Turn): { session: string; turn: string } {
  return { session: agentSession.id, turn: turn.id };
}

function unbridged(error: unknown): string {
  return (finalRefusal(error) ? ENDED[refusalOf(error.text)?.code ?? ''] : undefined) ?? NO_CONNECTION;
}

const GROK_QUESTION = {
  parse(value: unknown): GrokQuestions {
    return value as GrokQuestions;
  },
};

const UNREAD_REQUEST = {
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

// How an adapter refuses a prompt whose session it lost, before the prompt or before its AI began on it.
function lostSession(error: unknown): boolean {
  const { code, data } = (error ?? {}) as { code?: unknown; data?: { errorKind?: unknown } };
  return code === SESSION_UNKNOWN || data?.errorKind === 'transport_lost' || LOST_SESSION.test(causeOf(error));
}

function errorOf(error: unknown): Errored {
  return { ...answeredWith(error), notice: harnessSaid(error), again: !signedOut(error) };
}

function failedWith(failure: HarnessFailure): Errored {
  return { failure: failure.limit ? 'limit' : 'error', cause: failure.title, notice: failure.title, again: failure.again };
}

function answerMessage(request: unknown, response: unknown): string {
  return `The User answered a question you asked earlier.\nQuestion: ${JSON.stringify(request)}\nAnswer: ${JSON.stringify(response)}`;
}

interface SavedImage {
  path: string;
}

async function sentPart(url: string, bytes: Buffer, headers: Record<string, string>): Promise<void> {
  const answer = await fetch(url, { method: 'PUT', headers, body: bytes }).catch((error: unknown) => Promise.reject(unreached(error)));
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
  if (agentSession.kills > 0) return agentSession.engineLeft ? ENGINE_LEFT : KILLED;
  const cause = error instanceof Error && error.cause !== undefined ? `${error.message}: ${causeOf(error.cause)}` : causeOf(error);
  logged(new Error(`Session ${agentSession.id} did not start: ${cause}`));
  return causeOf(error);
}

function unstarted(agentSession: AgentSession, { message_id }: Pick<Said, 'message_id'>, error: unknown): KitCallResult {
  if (!agentSession.engineLeft || message_id === null) return { refused: refusal(agentSession, error) };
  agentSession.untaken.add(message_id);
  return { untaken: true };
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
  readonly id: string;
  readonly content: Content;
  readonly background: Background;
  backgroundQueued = false;
  questions = 0;
  secrets = 0;
  prompted = false;
  takesNoMessage = false;
  unheard = false;
  steered = false;
  stopped = false;
  over = false;
  tries = 0;
  asking = false;
  failure: HarnessFailure | null = null;
  taken: (() => void) | null = null;
  ended = false;
  quietUntil = Infinity;
  images = 0;
  readonly unsaved = new Map<number, string>();
  readonly uploads: Promise<unknown>[] = [];
  readonly returns: Promise<unknown>[] = [];
  reported: Promise<unknown> = Promise.resolve();

  constructor(id: string, emit: (operation: Operation) => void, settled: () => void, parts?: readonly Part[], background?: BackgroundContent) {
    this.id = id;
    this.content = new Content(emit, parts);
    this.background = new Background(emit, settled, background);
  }
}

interface Running {
  adapter: Adapter;
  bridge: Bridge;
  sessionId: string;
  killed: boolean;
  forced?: true;
  reader: Reader;
  work: Work;
  route: LaunchRoute;
  directory: string;
  holds: boolean;
  setBefore?: Map<string, Promise<void>>;
  ending?: Ending;
}

interface Ending {
  waited: Promise<void>;
  now(): void;
}

type Fields = Record<string, any>;

interface PendingImage {
  arrived(): void;
  upload(): void;
}

interface Repeating {
  own: OwnEntry[];
  reached: Fields[];
  unconfirmed: string[];
  turns: Map<string, Turn>;
  images: Map<string, PendingImage>;
  steering: PromiseWithResolvers<unknown>[];
  sets: string | null;
  setting: Map<Fields, (error: Fields | undefined) => void>;
}

type Steered = Pick<Waiting, 'settle'> & { call: Pick<Said, 'input_id' | 'message_id' | 'first' | 'harness_session_id'> };

interface Waiting {
  call: Said;
  order: number;
  command: boolean;
  route: LaunchRoute;
  content: ContentBlock[];
  settle(result: KitCallResult): void;
}

interface Launch {
  opens: boolean;
  bridge: Promise<Bridge>;
  session: Promise<string>;
}

interface Steering {
  opened: Promise<string | null>;
  claim(turn: Turn): void;
}

interface Entering {
  message: string | null;
  id: string | null;
  cancelled: boolean;
  errored: Errored | null;
  began(taken: { turn: Turn; joined: boolean } | null): void;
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
  arrived = 0;
  moves = 0;
  unsteeredAt = -1;
  sending: Promise<void> | null = null;
  readonly background = new Map<string, Background>();
  readonly jobs: Map<string, HeldJob>;
  latest: Turn | null = null;
  readonly early: Event[] = [];
  opening: Bridge | null = null;
  steering: Steering | null = null;
  entering: Entering | null = null;
  launch: Launch | null = null;
  unopened: Opening | null = null;
  prompted: string | null = null;
  kills = 0;
  killed = new AbortController();
  reads = new ReadWait();
  engineLeft = false;
  cutByChange = false;
  readonly untaken = new Set<string>();
  readonly returning = new Set<Promise<void>>();
  interrupts = 0;
  interrupted = new AbortController();
  readonly turns = new Set<Turn>();
  queue: Promise<unknown> = Promise.resolve();
  reports: Promise<unknown> = Promise.resolve();
  readonly unstored = new Map<string, Promise<unknown>>();
  starting: Starting | null = null;
  preparing: Starting | null = null;
  told: Starting | null = null;
  untold = false;
  shown: ReturnType<typeof setTimeout> | null = null;
  activity: Activity = IDLE;
  reported: string | null = JSON.stringify(IDLE);
  restedAt = 0;
  idleSince = 0;
  idleEnd: ReturnType<typeof setTimeout> | null = null;
  held: HeldProcess | null = null;
  repeating: Repeating | null = null;
  readonly unconfirmed: string[] = [];
  readonly saying = new Map<string, () => object>();
  reporting = 0;
  readonly reportedRestart = Promise.withResolvers<void>();
  adopted: Promise<unknown> = Promise.resolve();
  readonly released = new AbortController();

  constructor(id: string, jobs = new Map<string, HeldJob>()) {
    this.id = id;
    this.jobs = jobs;
  }
}

function noted(repeating: Repeating, key: string): Fields {
  const reached = repeating.reached.findIndex((note) => key in note);
  if (reached !== -1) return repeating.reached.splice(reached, 1)[0]!;
  const ahead = repeating.own.findIndex((one) => 'note' in one && key in one.note);
  if (ahead === -1) throw new Error(`its log names no ${key}`);
  return (repeating.own.splice(ahead, 1)[0] as { note: Fields }).note;
}

function imageName(image: number, mediaType: string): string {
  return `image-${image}.${mediaType.split('/')[1]}`;
}

function unsavedImages(turn: Turn): PartOf<'notice'>[] {
  return [...turn.unsaved.values()].map((name) => ({ type: 'notice', kind: 'error', text: `${name} was not saved: Kit restarted before House took it` }));
}

function askAct(interactionId: string): string {
  return `agent_update.session_ask ${interactionId}`;
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

export class AgentSessions {
  private readonly kit: Kit;
  private readonly agentSessions = new Map<string, AgentSession>();
  private readonly questions = new Map<string, Question>();
  private readonly returns = new Map<string, Promise<void>>();
  private readonly given = new Set<string>();
  private readonly unanswered = new Map<string, () => void>();
  private readonly givenBack: (Promise<void> | undefined)[] = [];
  private readonly allTakenOver = Promise.withResolvers<void>();
  private readonly windows: JobWindows;
  private watched = false;
  private leaving = false;
  private stopping = false;
  private idleWindowMs: number | null = null;

  constructor(kit: Kit) {
    this.kit = kit;
    this.windows = new JobWindows((part) => this.kit.send(part));
  }

  call(call: AgentSessionCall): void {
    if (this.leaving || this.stopping) {
      if (call.kind === 'message' && !this.given.has(call.input_id)) this.givenBack.push(this.kit.calls.carry(call.input_id, async () => ({ result: UNTAKEN })));
      return;
    }
    const agentSession = this.agentSession(call.session_id);
    const returned = this.kit.calls.carry(call.input_id, () => {
      if (call.kind === 'stop_job') return this.afterEnd(agentSession, () => this.stopJob(agentSession, call.job).then((result) => ({ result })));
      if (call.kind === 'change_engine') {
        const returning = [...agentSession.returning];
        return this.afterEnd(agentSession, () => this.leaveEngine(agentSession, returning).then(() => ({ result: {} })));
      }
      if (call.kind === 'kill') {
        this.cease(agentSession, new Error(KILLED));
        this.halt(agentSession);
      }
      if (call.kind === 'interrupt') {
        agentSession.interrupts++;
        agentSession.interrupted.abort();
        // The cancel ends every turn the harness holds, so a Stop that names one of them stops them all.
        const named = [...agentSession.turns].some((turn) => turn.id === call.turn_id);
        for (const turn of named ? agentSession.turns : []) {
          if (turn.stopped) continue;
          turn.stopped = true;
          this.note(agentSession, { stopped: turn.id });
        }
      }
      const carried = () => (this.leaving || this.stopping ? never<{ result: Promise<KitCallResult> }>() : this.carry(agentSession, call));
      const handled = agentSession.queue.then(() => (call.kind === 'take_out' ? carried() : this.afterEnd(agentSession, carried)));
      agentSession.queue = handled.catch(() => undefined);
      const answered = handled.then(async ({ result }) => ({ result: await result }));
      return call.kind === 'message' ? this.unlessGivenBack(call.input_id, answered) : answered;
    }, agentSession.adopted);
    agentSession.returning.add(returned);
    void returned.finally(() => {
      agentSession.returning.delete(returned);
      this.kit.changed();
    });
    if (call.kind !== 'message' || this.returns.has(call.input_id)) return;
    this.returns.set(call.input_id, returned);
    void returned.finally(() => this.returns.delete(call.input_id));
  }

  private unlessGivenBack(inputId: string, answered: Promise<Carried>): Promise<Carried> {
    const { promise, resolve } = Promise.withResolvers<Carried>();
    this.unanswered.set(inputId, () => resolve({ result: UNTAKEN }));
    return Promise.race([answered, promise]).finally(() => {
      this.unanswered.delete(inputId);
      this.given.delete(inputId);
    });
  }

  private givesBack(inputId: string): void {
    const giveBack = this.unanswered.get(inputId);
    if (giveBack === undefined || this.given.has(inputId)) return;
    giveBack();
    this.givenBack.push(this.returns.get(inputId));
  }

  private notGiven(inputId: string, { adapter }: Running): void {
    if (this.leaving && adapter.connection.signal.aborted) return;
    this.given.delete(inputId);
    if (this.leaving) this.givesBack(inputId);
  }

  messagesReturned(): Promise<unknown> {
    return Promise.all(this.givenBack).then(() => Promise.all(this.givenBack));
  }

  stoppable(): boolean {
    return [...this.agentSessions.values()].every(({ activity, reporting }) => reporting === 0 && stoppable(activity));
  }

  idle(): boolean {
    return this.stoppable() && [...this.agentSessions.values()].every(({ activity }) => idle(activity));
  }

  handsOver(keepsProcesses: boolean): boolean {
    return [...this.agentSessions.values()].every(({ engineLeft, running, launch, sending, steering, entering, returning, reporting, turns }) => {
      if (engineLeft || running?.killed === true) return false;
      if (launch !== null || (sending !== null && steering === null && entering === null) || [...turns].some((turn) => turn.asking)) return false;
      return running === null ? returning.size === 0 && reporting === 0 : keepsProcesses;
    });
  }

  turnMayRun(): boolean {
    return [...this.agentSessions.values()].some(({ activity, released }) => released.signal.aborted || (!this.stopping && activity.turn !== 'ended'));
  }

  runsWaits(id: string): number {
    return this.agentSessions.get(id)?.running?.work.runsWaits() ?? 0;
  }

  waited(id: string): void {
    const agentSession = this.agentSessions.get(id);
    if (agentSession !== undefined) this.changed(agentSession);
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
      !this.leaving &&
      agentSession.running !== null &&
      agentSession.sending === null &&
      agentSession.waiting.length === 0 &&
      idle(agentSession.activity)
    );
  }

  private async endIfIdle(agentSession: AgentSession): Promise<void> {
    this.tellActivity(agentSession, false);
    if (!this.endable(agentSession)) return;
    await this.stop(agentSession);
    await this.deliver(agentSession, 'processes/end', null, () => ({ session: agentSession.id }));
  }

  leaves(): void {
    this.leaving = true;
    for (const inputId of this.unanswered.keys()) this.givesBack(inputId);
  }

  stopped(): void {
    this.stopping = true;
    for (const agentSession of this.agentSessions.values()) {
      if (agentSession.running !== null && !agentSession.released.signal.aborted) this.process(agentSession, false);
    }
  }

  async letGo(): Promise<void> {
    const held = [...this.agentSessions.values()].filter(({ held, running }) => held !== null && running?.killed === false);
    for (const { released } of held) released.abort();
    await settled();
    await Promise.all(held.map((agentSession) => agentSession.held!.letGo()));
    for (const agentSession of held) for (const turn of agentSession.turns) this.hears(turn);
    this.kit.calls.keepUnreturned();
  }

  handedOver(): HandedOver[] {
    return [...this.agentSessions.values()].flatMap(({ id, held, running, released, turns, unconfirmed, saying }) => {
      if (held === null || running === null || !released.signal.aborted) return [];
      const unanswered = [...new Set(unconfirmed)].flatMap((name) => (saying.has(name) ? [[name, saying.get(name)!()] as const] : []));
      return [
        {
          session: id,
          socket: held.holder.socket,
          interface: HOLDER_INTERFACE,
          release: held.holder.release,
          bridge: running.bridge.place.socket,
          git_port: running.bridge.place.port,
          git_secret: running.bridge.place.secret,
          turns: [...turns].map((turn) => turn.id),
          acted: held.acted,
          unconfirmed: [...new Set(unconfirmed)],
          ...(unanswered.length === 0 ? {} : { unanswered: Object.fromEntries(unanswered) }),
          harness_session: running.sessionId,
          directory: running.directory,
          route: running.route,
        },
      ];
    });
  }

  async takeOver(handedOver: readonly HandedOver[]): Promise<string[]> {
    const taken: string[] = [];
    for (const handed of handedOver) if (await this.takesOver(handed)) taken.push(handed.session);
    this.allTakenOver.resolve();
    return taken;
  }

  private async takesOver(handed: HandedOver): Promise<boolean> {
    const holder = { socket: handed.socket, release: handed.release };
    const agentSession = new AgentSession(handed.session);
    this.agentSessions.set(handed.session, agentSession);
    try {
      await this.repeated(agentSession, handed);
      return true;
    } catch (error) {
      logged(new Error(`Session ${handed.session} was not taken over: ${causeOf(error)}`));
      this.agentSessions.delete(handed.session);
      for (const [id, question] of this.questions) if (question.agentSession === agentSession) this.questions.delete(id);
      agentSession.running?.adapter.retire();
      agentSession.running?.work.close();
      await endHolder(holder);
      this.kit.waits.leave(handed.session, true).catch(logged);
      return false;
    }
  }

  runningOn(): ReadonlySet<string> {
    return new Set([...this.agentSessions.values()].filter(({ released }) => released.signal.aborted).map(({ id }) => id));
  }

  reportedRestart(): void {
    for (const { reportedRestart } of this.agentSessions.values()) reportedRestart.resolve();
  }

  private async repeated(agentSession: AgentSession, handed: HandedOver): Promise<void> {
    if (handed.interface !== HOLDER_INTERFACE) throw new Error(`its process holder speaks interface ${handed.interface}, and this Kit ${HOLDER_INTERFACE}`);
    const holder = { socket: handed.socket, release: handed.release };
    const { own, logged: lines } = await ownEntries(holder);
    if (handed.acted > lines) throw new Error('its process holder’s log ends before what the earlier Kit read of it');
    const repeating: Repeating = { own, reached: [], unconfirmed: [...handed.unconfirmed], turns: new Map(), images: new Map(), steering: [], sets: null, setting: new Map() };
    agentSession.repeating = repeating;
    const left: [string, object][] = [];
    agentSession.reports = agentSession.reportedRestart.promise.then(() => this.sendLeft(agentSession, left));
    agentSession.session = handed.harness_session;
    const { route } = handed;
    const reader = readerFor(route.harness);
    agentSession.reader = reader;
    const unread = skipping(route.harness);
    const work = workFor(
      route.harness,
      handed.directory,
      reader,
      () => this.changed(agentSession),
      (message) => this.tapped(agentSession, reader, message),
      unread,
    );
    const held = await HeldProcess.attach(holder).catch((error: unknown) => {
      work.close();
      throw error;
    });
    agentSession.held = held;
    const repeat = this.repeat(agentSession, repeating);
    const taken = takenOver(held, own, lines, handed.acted, repeat, work, this.allTakenOver.promise);
    const heard = (message: Message) => this.heard(agentSession, reader, work, unread, message);
    const process = connected({ ...heldProcess(held, work), stream: taken.stream }, this.client(agentSession, route), heard);
    const adapter: Adapter = { ...process, held, initialized: {} as InitializeResponse };
    const running: Running = { adapter, bridge: null!, sessionId: handed.harness_session, killed: false, reader, work, route, directory: handed.directory, holds: true, setBefore: new Map() };
    agentSession.running = running;
    await held.answering(taken.repeated);
    const turns = [...agentSession.turns].map((turn) => turn.id);
    const untellable = repeating.unconfirmed.some((name) => name.startsWith('turns/') && handed.unanswered?.[name] === undefined);
    if (turns.join() !== handed.turns.join() || untellable) throw new Error('its process holder’s log does not lead to what the earlier Kit recorded');
    this.leftBehind(agentSession, repeating.unconfirmed, handed.unanswered ?? {}, left);
    running.bridge = await openBridgeAgain(this.kit.copies, this.kit.waits, agentSession.id, { socket: handed.bridge, port: handed.git_port, secret: handed.git_secret });
    void adapter.exited.then(() => running.bridge.close());
    await this.kit.copies.worksIn(agentSession.id, handed.directory);
    agentSession.repeating = null;
    agentSession.adopted = agentSession.reports;
    agentSession.restedAt = agentSession.idleSince = Date.now();
    for (const { upload } of repeating.images.values()) upload();
    await held.answering(taken.goOn());
    void adapter.lost.then((cause) => this.exited(agentSession, running, cause));
    this.endStopped(agentSession);
  }

  private leftBehind(agentSession: AgentSession, unreached: readonly string[], unanswered: Record<string, object>, left: [string, object][]): void {
    for (const name of unreached) {
      const body = unanswered[name];
      if (body === undefined) continue;
      left.push([name, body]);
      agentSession.saying.set(name, () => body);
      agentSession.reporting++;
    }
    agentSession.unconfirmed.unshift(...left.map(([name]) => name));
  }

  private async sendLeft(agentSession: AgentSession, left: readonly [string, object][]): Promise<void> {
    for (const [name, body] of left) {
      const act = name.slice(0, name.indexOf(' ')) as TurnAct;
      const { delivered, passed } = this.report(agentSession, act, name, () => body as KitActRequest<TurnAct>);
      void delivered
        .then((answer) => {
          const turn = [...agentSession.turns].find(({ id }) => name === `turns/start ${id}`);
          if (turn !== undefined && (answer as KitActAnswer<'turns/start'>).run === true) this.reportsRun(agentSession, turn);
        })
        .catch(logged);
      await passed;
    }
  }

  private report<Act extends TurnAct>(
    agentSession: AgentSession,
    act: Act,
    named: string | null,
    request: () => KitActRequest<Act> | Promise<KitActRequest<Act>>,
    current?: () => boolean,
    withdrawn?: AbortSignal,
  ): Reported<Act> {
    const { unstored } = agentSession;
    const ended = act === 'turns/end' ? named!.split(' ')[1]! : null;
    const before = ended === null ? undefined : unstored.get(ended);
    const { promise: passed, resolve: pass } = Promise.withResolvers<void>();
    let failures = 0;
    const failed = (error: unknown) => {
      if (error instanceof HouseRefusal && refusalOf(error.text)?.code === 'internal_error' && ++failures === UNSTORED_ANSWERS && ended !== null) letPass();
    };
    const kept = () => (ended !== null || failures < UNSTORED_ANSWERS) && current?.() !== false;
    const asked = async () => {
      await before;
      try {
        withdrawn?.throwIfAborted();
        return await this.kit.house.deliver(act, await request(), kept, failed, withdrawn);
      } catch (error) {
        if (unserved()) return never<KitActAnswer<Act>>();
        throw error;
      }
    };
    const delivered = asked();
    const answered = delivered
      .catch(() => undefined)
      .finally(() => {
        if (ended !== null && unstored.get(ended) === answered) unstored.delete(ended);
        this.answeredFor(agentSession, named);
        pass();
      });
    const letPass = () => {
      unstored.set(ended!, answered);
      pass();
    };
    if (before !== undefined) letPass();
    return { delivered, passed };
  }

  private answeredFor(agentSession: AgentSession, name: string | null): void {
    agentSession.reporting--;
    if (name !== null) {
      agentSession.unconfirmed.splice(agentSession.unconfirmed.indexOf(name), 1);
      if (!agentSession.unconfirmed.includes(name)) agentSession.saying.delete(name);
    }
    this.changed(agentSession);
  }

  private reportsRun(agentSession: AgentSession, turn: Turn): void {
    turn.quietUntil = Date.now() + ACTIVITY_REPORT_MS;
    this.note(agentSession, { run: turn.id });
  }

  private repeat(agentSession: AgentSession, repeating: Repeating): Repeat {
    const { reached, turns } = repeating;
    const running = () => agentSession.running!;
    return {
      note: (note) => {
        if ('state' in note) agentSession.state = reportedState(note.state);
        else if ('continues' in note) this.continues(agentSession, repeating, note);
        else if ('arrived' in note || 'run' in note || 'stopped' in note || 'ended' in note) {
          const turn = turns.get(note.turn ?? note.run ?? note.stopped ?? note.ended);
          if (turn === undefined) return;
          if ('arrived' in note) {
            const image = `${note.turn} ${note.image}`;
            turn.content.arrived(note.arrived);
            turn.unsaved.delete(note.image);
            repeating.images.get(image)?.arrived();
            repeating.images.delete(image);
          } else if ('run' in note) turn.quietUntil = Date.now() + ACTIVITY_REPORT_MS;
          else if ('stopped' in note) turn.stopped = true;
          else this.end(agentSession, turn, null);
        } else if ('asked' in note) {
          const untold = repeating.unconfirmed.indexOf(askAct(note.asked));
          if (untold !== -1) repeating.unconfirmed.splice(untold, 1);
        } else if ('sets' in note) repeating.sets = note.sets;
        else reached.push(note);
      },
      request: (method, params) => {
        if (method === 'initialize') running().holds = holdsAnswers(params.clientCapabilities._meta.jetbrains.air.capabilities);
        if (method === 'session/resume') running().reader.session = params.sessionId;
        if (method === 'session/set_config_option') this.setsBefore(agentSession, repeating, params);
        if (method === '_session/steering') this.steeredBefore(agentSession, repeating);
        if (method !== 'session/prompt') return;
        if (reached.some((note) => 'enters' in note)) return this.enteredBefore(agentSession, repeating, params.prompt);
        const begun = reached.find((note) => 'turn' in note);
        if (begun === undefined) this.prompted(agentSession, agentSession.turn!, params.prompt);
        else this.prompt(agentSession, params.prompt, begun.message, () => undefined);
      },
      answered: (method, params, { result, error }) => {
        if (method === 'initialize') running().adapter.initialized = result as InitializeResponse;
        if (method === 'session/new') running().reader.session = result!.sessionId;
        if (method === 'session/set_config_option' && error !== undefined) running().reader.refused(params.configId);
        repeating.setting.get(params)?.(error as Fields | undefined);
        if (method === '_session/steering') repeating.steering.shift()!.resolve(error ?? result?.outcome);
        if (result?.configOptions !== undefined) this.options(agentSession, result.configOptions);
      },
      asked: (method, params) => {
        const { route } = running();
        if (asksOwner(route.harness, method, params) && !route.afk) this.started(agentSession);
      },
    };
  }

  private continues(agentSession: AgentSession, repeating: Repeating, note: Fields): void {
    const { subagents = [], jobs = [] } = note;
    const turn = this.newTurn(agentSession, note.continues, note.parts.filter(isPart), { subagents, jobs });
    Object.assign(turn, { tries: note.tries, images: note.images, stopped: note.stopped, prompted: true, quietUntil: note.run ? Date.now() + ACTIVITY_REPORT_MS : Infinity });
    repeating.turns.set(turn.id, turn);
    agentSession.turns.add(turn);
    this.runs(agentSession, turn);
    agentSession.tokens = note.tokens;
  }

  private steeredBefore(agentSession: AgentSession, repeating: Repeating): void {
    const { steers: call } = noted(repeating, 'steers') as { steers: Steered['call'] };
    const answered = Promise.withResolvers<unknown>();
    repeating.steering.push(answered);
    const running = agentSession.running!;
    running.adapter.connection.signal.addEventListener('abort', () => answered.reject(new Error(INTERRUPTED)), { once: true });
    const { taken, settle } = this.carriedBefore(agentSession, call);
    const asked = async () => {
      const outcome = await answered.promise;
      if (outcome !== 'promptRequired') taken();
      return outcome;
    };
    this.sends(agentSession, this.steered(agentSession, running, { call, settle }, asked, () => this.notGiven(call.input_id, running)));
  }

  private enteredBefore(agentSession: AgentSession, repeating: Repeating, prompt: ContentBlock[]): void {
    const { enters: call } = noted(repeating, 'enters') as { enters: Steered['call'] };
    const { taken, settle } = this.carriedBefore(agentSession, call);
    const running = agentSession.running!;
    this.sends(agentSession, this.enters(agentSession, running, { call, settle }, prompt, taken, () => this.notGiven(call.input_id, running)));
  }

  private carriedBefore(agentSession: AgentSession, call: Steered['call']): { taken: () => void; settle: (result: KitCallResult) => void } {
    this.given.add(call.input_id);
    let sentAgain: Waiting | undefined;
    const taken = () => {
      const at = agentSession.waiting.findIndex((waiting) => waiting.call.input_id === call.input_id);
      if (at !== -1) sentAgain = agentSession.waiting.splice(at, 1)[0];
    };
    const settle = (result: KitCallResult) => {
      if (sentAgain !== undefined) sentAgain.settle(result);
      else if (agentSession.repeating === null) this.kit.calls.keepResult(call.input_id, result);
    };
    return { taken, settle };
  }

  private setsBefore(agentSession: AgentSession, repeating: Repeating, params: Fields): void {
    const { reader, adapter, setBefore } = agentSession.running!;
    reader.requested(params.configId, params.value);
    if (repeating.sets === null) return;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    promise.catch(() => undefined);
    setBefore!.set(repeating.sets, promise);
    repeating.setting.set(params, (error) => (error === undefined ? resolve() : reject(new RequestError(error.code, error.message))));
    adapter.connection.signal.addEventListener('abort', () => resolve(), { once: true });
    repeating.sets = null;
  }

  private note(agentSession: AgentSession, note: Fields): void {
    if (agentSession.repeating === null) agentSession.held?.note(note);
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

  openJob(call: HouseOneWayCallOf<'job_open'>): void {
    this.windows.open(call, this.agentSessions.get(call.session_id)?.jobs.get(call.job)).catch(logged);
  }

  closeJob(call: HouseOneWayCallOf<'job_close'>): void {
    this.windows.close(call);
  }

  closeJobs(): void {
    this.windows.closeAll();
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
    if (call.harness_session_id !== null) await this.kit.copies.resumes(agentSession.id, call.agent_id).catch(logged);
    if (call.kind === 'open') return this.open(agentSession, call);
    if (call.kind === 'message') return this.message(agentSession, call);
    if (call.kind === 'take_out') return { result: Promise.resolve(this.takeOut(agentSession, call.message_id)) };
    if (call.kind === 'steer') return { result: Promise.resolve(this.takes(agentSession, call.message_id)) };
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
        await this.kit.copies.deleted(agentSession.id);
        return { result: Promise.resolve({}) };
      }
    }
    if (call.kind === 'option') return { result: Promise.resolve(await this.option(agentSession, call)) };
    if (call.kind === 'answer') {
      const question = this.questions.get(call.interaction_id);
      if (question === undefined) {
        const text = answerMessage(call.request, call.response);
        return this.message(agentSession, { ...call, text, first: false, head: null, message_id: null });
      }
      question.answer(call.response);
    }
    return { result: Promise.resolve({}) };
  }

  private cease(agentSession: AgentSession, reason: Error): void {
    agentSession.kills++;
    agentSession.killed.abort(reason);
    for (const { call, settle } of agentSession.waiting.splice(0)) settle(unstarted(agentSession, call, reason));
  }

  private async leaveEngine(agentSession: AgentSession, returning: readonly Promise<void>[]): Promise<void> {
    agentSession.engineLeft = true;
    agentSession.cutByChange = agentSession.kills === 0;
    this.cease(agentSession, new Error(ENGINE_LEFT));
    if (agentSession.running !== null) await heardOut(agentSession.running);
    if (this.leaving) return never();
    const waitsLeft = this.kit.waits.leaveEvery(agentSession.id).catch(logged);
    this.halt(agentSession);
    await this.launched(agentSession);
    await this.kill(agentSession);
    if (this.leaving) return never();
    for (const turn of agentSession.turns) this.cut(agentSession, turn);
    await Promise.all([waitsLeft, ...returning]);
    for (let reports: unknown = null; reports !== agentSession.reports; ) await (reports = agentSession.reports);
    while (agentSession.unstored.size > 0) await Promise.all(agentSession.unstored.values());
    this.agentSessions.set(agentSession.id, new AgentSession(agentSession.id, agentSession.jobs));
  }

  private takeOut(agentSession: AgentSession, messageId: string): KitCallResult {
    const index = agentSession.waiting.findIndex((waiting) => waiting.call.message_id === messageId);
    if (index === -1) return agentSession.untaken.has(messageId) ? {} : { started: true };
    const [waiting] = agentSession.waiting.splice(index, 1);
    waiting!.settle({ refused: TAKEN_OUT });
    return {};
  }

  private takes(agentSession: AgentSession, messageId: string): KitCallResult {
    return agentSession.waiting.some((waiting) => waiting.call.message_id === messageId) ? {} : { started: true };
  }

  private async open(agentSession: AgentSession, call: KitCallOf<'open'>): Promise<{ result: Promise<KitCallResult> }> {
    await this.stop(agentSession);
    agentSession.reads = new ReadWait();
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
    session.then(
      () => {
        agentSession.unopened = null;
      },
      (error: unknown) => {
        if (opening === null) return;
        agentSession.unopened = opening;
        for (const { call, settle } of agentSession.waiting.splice(0)) settle(unstarted(agentSession, call, error));
      },
    );
    session.catch(async (error: unknown) => {
      failed(error);
      if (error instanceof NotStarted && error.message === SIGNED_OUT) this.kit.agents.startedSignedOut((await route).harness);
    });
    const launch: Launch = { opens: opening !== null, bridge, session };
    agentSession.launch = launch;
    void session
      .catch(() => undefined)
      .then(() => {
        if (agentSession.launch !== launch) return;
        agentSession.launch = null;
        this.goesOn(agentSession);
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
    let text: string;
    try {
      route = agentSessionRoute(await this.route(agentSession, call.agent_id), call);
      text = call.compact === true ? compactCommand(route.harness, call.text) : call.text;
      content.push({ type: 'text', text });
      if (call.message_id !== null) content.push(...(await this.transcribed(agentSession, call.message_id, text)));
      if (agentSession.kills > 0) throw new Error(KILLED);
    } catch (error) {
      this.prepares(agentSession, null);
      return { result: Promise.resolve(unstarted(agentSession, call, error)) };
    }
    agentSession.preparing = null;
    const { promise, resolve: settle } = Promise.withResolvers<KitCallResult>();
    agentSession.waiting.push({ call, order: ++agentSession.arrived, command: text.startsWith('/'), route, content, settle });
    this.next(agentSession);
    return { result: promise };
  }

  private putBack(agentSession: AgentSession, waiting: Waiting): void {
    const behind = agentSession.waiting.findIndex((held) => held.order > waiting.order);
    agentSession.waiting.splice(behind === -1 ? agentSession.waiting.length : behind, 0, waiting);
  }

  private steerable(agentSession: AgentSession): Running | null {
    const running = agentSession.running;
    if (running === null || running.adapter.connection.signal.aborted || !steers(running.adapter)) return null;
    if (agentSession.unsteeredAt === agentSession.moves) return null;
    return [...agentSession.turns].some((turn) => turn.asking || turn.stopped || turn.takesNoMessage) ? null : running;
  }

  private async composed(agentSession: AgentSession, { call, route, content }: Waiting): Promise<ContentBlock[]> {
    if (call.head === null) return content;
    const unread = HARNESSES[route.harness]!.reads === null ? this.kit.copies.roomFolderAt(agentSession.id) : null;
    return [{ type: 'text', text: unread === null ? call.head : await folderThenHead(unread, call.head) }, ...content];
  }

  private async steer(agentSession: AgentSession, running: Running, waiting: Waiting): Promise<void> {
    const prompt = await this.composed(agentSession, waiting);
    if (this.leaving) return;
    const { input_id, message_id, first, harness_session_id } = waiting.call;
    const call = { input_id, message_id, first, harness_session_id };
    this.given.add(input_id);
    this.note(agentSession, { steers: call });
    const asked = () => this.injected(running, prompt);
    const putBack = () => {
      this.putBack(agentSession, waiting);
      this.notGiven(input_id, running);
    };
    await this.steered(agentSession, running, waiting, asked, () => {
      if (!this.runsOwnTurn(agentSession, running)) return putBack();
      this.note(agentSession, { enters: call });
      return this.enters(agentSession, running, { call, settle: waiting.settle }, prompt, () => undefined, putBack);
    });
  }

  private async injected(running: Running, prompt: ContentBlock[]): Promise<unknown> {
    const params = { sessionId: running.sessionId, prompt, _meta: { steering: { idleBehavior: 'promptRequired' } } };
    return (await running.adapter.connection.agent.request<{ outcome?: unknown }>('_session/steering', params)).outcome;
  }

  private runsOwnTurn(agentSession: AgentSession, running: Running): boolean {
    if (this.leaving || agentSession.running !== running || running.adapter.connection.signal.aborted || agentSession.kills > 0) return false;
    if (!HARNESSES[running.route.harness]!.promptJoinsOwnTurn || agentSession.turn === null) return false;
    return [...agentSession.turns].every((turn) => !turn.prompted && !turn.asking && !turn.stopped);
  }

  private async enters(agentSession: AgentSession, running: Running, { call, settle }: Steered, prompt: ContentBlock[], taken: () => void, untaken: () => void): Promise<void> {
    const { promise: began, resolve } = Promise.withResolvers<{ turn: Turn; joined: boolean } | null>();
    const entering: Entering = { message: call.message_id, id: null, cancelled: false, errored: null, began: resolve };
    agentSession.entering = entering;
    agentSession.prompted = running.sessionId;
    const { agent, signal } = running.adapter.connection;
    const asked = agent.request('session/prompt', { sessionId: running.sessionId, prompt });
    asked.then(
      ({ stopReason }) => {
        if (stopReason !== 'cancelled') return;
        entering.cancelled = true;
        if (agentSession.turn === null || entering.errored !== null) resolve(null);
      },
      () => resolve(null),
    );
    const entered = await began;
    if (entered !== null) {
      const { turn, joined } = entered;
      if (turn.prompted) this.answers(agentSession, running, turn, prompt, asked);
      taken();
      this.took(agentSession, running, { call, settle }, joined ? [turn] : [], turn.reported);
      return;
    }
    agentSession.entering = null;
    agentSession.unsteeredAt = agentSession.moves;
    if (agentSession.kills > 0) settle(unstarted(agentSession, call, new Error(KILLED)));
    else untaken();
    if (entering.errored !== null && agentSession.turn !== null && !signal.aborted) this.errored(agentSession, agentSession.turn, entering.errored, null);
  }

  private prompts(agentSession: AgentSession, id: string, state: string): void {
    const { entering } = agentSession;
    if (entering === null) return;
    if (state === 'queued') entering.id ??= id;
    if (state !== 'started' || entering.id !== id) return;
    agentSession.entering = null;
    const joined = agentSession.turn !== null;
    const turn = agentSession.turn ?? this.begin(agentSession, entering.message);
    turn.prompted = !entering.cancelled;
    if (entering.errored !== null) {
      this.triesAgain(turn, entering.errored);
      void this.injected(agentSession.running!, [{ type: 'text', text: CONTINUE }])
        .then((outcome) => (turn.steered ||= outcome === 'injected'))
        .catch(logged);
    }
    agentSession.moves++;
    entering.began({ turn, joined });
  }

  private async steered(agentSession: AgentSession, running: Running, steered: Steered, asked: () => Promise<unknown>, untaken: () => Promise<void> | void): Promise<void> {
    const { call } = steered;
    const moves = agentSession.moves;
    const opened = Promise.withResolvers<string | null>();
    const claimed = Promise.withResolvers<Turn>();
    const steering: Steering = { opened: opened.promise, claim: claimed.resolve };
    agentSession.steering = steering;
    let outcome: unknown;
    try {
      outcome = await asked();
    } catch (error) {
      outcome = error;
    }
    const took = outcome === 'injected';
    const lost = !took && agentSession.kills === 0 && running.adapter.connection.signal.aborted;
    opened.resolve(took ? call.message_id : null);
    const begun = agentSession.steering !== steering;
    if (!begun) agentSession.steering = null;
    if (outcome === 'promptRequired' || lost) {
      if (!lost) agentSession.unsteeredAt = moves;
      await untaken();
    } else if (took) {
      for (const turn of agentSession.turns) turn.steered ||= turn.prompted;
      if (begun) this.took(agentSession, running, steered, [], claimed.promise.then((turn) => turn.reported));
      else this.took(agentSession, running, steered, [...agentSession.turns]);
    } else {
      const cause = outcome instanceof Error ? outcome : new Error(`the harness answered ${JSON.stringify(outcome)}`);
      steered.settle(unstarted(agentSession, call, new NotStarted(UNSTEERED, { cause })));
    }
  }

  private took(agentSession: AgentSession, running: Running, { call, settle }: Steered, joined: readonly Turn[], reported: Promise<unknown> = Promise.all(joined.map((turn) => turn.reported))): void {
    const result: KitCallResult = call.first === true && running.sessionId !== call.harness_session_id ? { harness_session_id: running.sessionId } : {};
    if (agentSession.repeating === null) this.kit.calls.keepResult(call.input_id, result);
    const returned = this.returns.get(call.input_id);
    if (returned !== undefined) for (const turn of joined) turn.returns.push(returned);
    void reported.then(() => settle(result));
  }

  private next(agentSession: AgentSession): void {
    if (this.leaving || agentSession.sending !== null) return;
    if (agentSession.turns.size > 0) {
      this.steerNext(agentSession);
      return;
    }
    const waiting = agentSession.waiting.shift();
    if (waiting === undefined) {
      const step = agentSession.preparing ?? (agentSession.launch === null ? null : 'harness_session');
      if (agentSession.starting !== step) this.starts(agentSession, step);
      return;
    }
    this.sends(agentSession, this.send(agentSession, waiting));
  }

  private goesOn(agentSession: AgentSession): void {
    this.next(agentSession);
    this.kit.changed();
  }

  private steerNext(agentSession: AgentSession): void {
    const running = this.steerable(agentSession);
    const index = agentSession.waiting.findIndex((waiting) => !waiting.command);
    if (running === null || index === -1) return;
    const [waiting] = agentSession.waiting.splice(index, 1);
    this.sends(agentSession, this.steer(agentSession, running, waiting!));
  }

  private sends(agentSession: AgentSession, sending: Promise<void>): void {
    agentSession.sending = sending.finally(() => {
      agentSession.sending = null;
      this.goesOn(agentSession);
      this.timeIdleEnd(agentSession);
    });
  }

  private async send(agentSession: AgentSession, waiting: Waiting): Promise<void> {
    const { call } = waiting;
    let result: KitCallResult = {};
    let started = false;
    let prompt: ContentBlock[];
    agentSession.reads = new ReadWait();
    try {
      if (agentSession.running !== null) {
        this.starts(agentSession, 'harness_session');
        await this.kit.copies.instructionsCurrent(agentSession.id, agentSession.killed.signal, agentSession.reads);
      }
      if (agentSession.running?.adapter.gone() === true) await this.afterEnd(agentSession, async () => undefined);
      if (agentSession.running === null) {
        this.starts(agentSession, 'harness_session');
        if (agentSession.launch?.opens === true) await agentSession.launch.session;
        else await this.launched(agentSession);
      }
      if (agentSession.running === null) {
        const stored = agentSession.session ?? call.harness_session_id;
        const empty = call.first === true && agentSession.prompted !== stored;
        const launch = this.launch(agentSession, Promise.resolve(waiting.route), stored, empty, agentSession.unopened);
        started = (await launch.session) !== stored;
      }
      const session = agentSession.running!.sessionId;
      if (started || (call.first === true && session !== call.harness_session_id)) {
        result = { harness_session_id: session };
      }
      prompt = await this.composed(agentSession, waiting);
      if (agentSession.kills > 0) throw new Error(KILLED);
    } catch (error) {
      this.starts(agentSession, null);
      if (started) {
        agentSession.session = null;
        await this.kill(agentSession);
      }
      const resumeRefused = call.kind === 'message' && agentSession.kills === 0 && error instanceof ResumeRefused;
      waiting.settle(resumeRefused ? { refused: refusal(agentSession, error), resume_refused: true } : unstarted(agentSession, call, error));
      return;
    }
    this.starts(agentSession, null);
    if (this.leaving) return;
    this.given.add(call.input_id);
    const turn = this.prompt(agentSession, prompt, call.message_id, () =>
      this.kit.calls.keepResult(call.input_id, result),
    );
    void turn.reported.then(() => waiting.settle(result));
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
    agentSession.untold = !this.tells(agentSession, { type: 'starting', session_id: agentSession.id, step: agentSession.told });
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
    if (turn === undefined || [...agentSession.turns].every((held) => held.over)) return;
    await this.cancel(agentSession);
    if (turn.prompted || agentSession.running?.work.runsTurn() !== false) return this.endStopped(agentSession);
    this.note(agentSession, { ended: turn.id });
    this.end(agentSession, turn, null);
  }

  // Ends the process of a stopped turn still open after the time given it, not as a kill: the turn ends stopped and the chat resumes. The process stays while work it runs in the background goes on.
  private endStopped(agentSession: AgentSession): void {
    const running = agentSession.running;
    const open = [...agentSession.turns].filter((turn) => turn.stopped);
    if (running === null || open.length === 0) return;
    setTimeout(() => {
      if (this.leaving || agentSession.running !== running || open.every((turn) => turn.ended || turn.over)) return;
      if ([...agentSession.jobs.values()].some(({ over }) => !over)) return this.endStopped(agentSession);
      running.forced = true;
      running.adapter.kill();
    }, STOPPED_MS).unref();
  }

  private async stopJob(agentSession: AgentSession, key: string): Promise<KitCallResult> {
    const { running, jobs } = agentSession;
    const held = jobs.get(key);
    if (held === undefined) return { refused: JOB_UNKNOWN };
    if (held.over) return {};
    if (!held.alone) return { refused: JOB_NOT_ALONE };
    if (running === null) return { refused: JOB_NOT_STOPPED };
    const { method, params, stopped } = running.reader.stops(key);
    const unanswered = AbortSignal.timeout(JOB_STOP_MS);
    const asked = running.adapter.connection.agent.request<Fields>(method, params).then(stopped);
    const done = await unlessAborted(asked, unanswered).catch(() => false);
    if (done || jobs.get(key)!.over) return {};
    return { refused: unanswered.aborted ? JOB_UNANSWERED : JOB_NOT_STOPPED };
  }

  private async cancel(agentSession: AgentSession): Promise<void> {
    const { running } = agentSession;
    if (running === null) return;
    await running.adapter.connection.agent.notify('session/cancel', { sessionId: running.sessionId, ...HARNESSES[running.route.harness]!.cancel });
  }

  private halt(agentSession: AgentSession): void {
    if (agentSession.opening !== null) killMarked(marker(agentSession.opening));
    if (agentSession.running === null) return;
    agentSession.running.killed = true;
    agentSession.running.adapter.kill();
    agentSession.running.ending?.now();
  }

  private async kill(agentSession: AgentSession): Promise<void> {
    const running = agentSession.running;
    this.halt(agentSession);
    await running?.adapter.exited;
  }

  private async option(agentSession: AgentSession, chosen: KitCallOf<'option'>): Promise<KitCallResult> {
    while (agentSession.running === null && agentSession.sending !== null) await agentSession.sending;
    const running = agentSession.running;
    if (running === null) return {};
    const before = agentSession.options ?? [];
    for (const [category, value] of [['model', chosen.model], [EFFORT, chosen.effort]] as const) {
      if (value === undefined) continue;
      const sets = `${chosen.input_id} ${category}`;
      try {
        await (running.setBefore?.get(sets) ?? this.sets(agentSession, running, category, value, () => this.note(agentSession, { sets })));
      } catch (error) {
        logged(error);
        if (!(error instanceof RequestError)) return {};
        await this.setsBack(agentSession, running, before).catch(logged);
        return { refused: settingsRefused(running.route.harness) };
      }
    }
    return {};
  }

  private async sets(agentSession: AgentSession, running: Running, category: string, value: string, writes?: () => void): Promise<void> {
    const options = await this.setOption(running, agentSession.options ?? [], category, value, writes);
    if (options !== null) this.options(agentSession, options);
  }

  private async setsBack(agentSession: AgentSession, running: Running, before: SessionConfigOption[]): Promise<void> {
    for (const category of ['model', EFFORT]) {
      const was = valueOf(before, category);
      if (was !== null && was !== valueOf(agentSession.options ?? [], category)) await this.sets(agentSession, running, category, was);
    }
  }

  private async setOption(running: Running, options: SessionConfigOption[], category: string, value: string, writes: () => void = () => undefined): Promise<SessionConfigOption[] | null> {
    const option = options.find((candidate) => candidate.category === category);
    if (option === undefined && category === EFFORT) return null;
    const configId = option?.id ?? category;
    running.reader.requested(configId, value);
    writes();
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
    return route;
  }

  private client(agentSession: AgentSession, route: LaunchRoute): ClientApp {
    const { afk } = route;
    const unanswered = (method: string) =>
      faulted(new Error(`Session ${agentSession.id}: ${HARNESSES[route.harness]!.name} sent ${method} from an AFK session, which starts unable to ask`));
    return client({ name: '@agentshouse/kit' })
      .onRequest('session/request_permission', ({ params, signal }) => {
        if (!asksOwner(route.harness, 'session/request_permission', params)) return leaveGiven(params);
        if (afk) throw unanswered('session/request_permission');
        return this.ask(agentSession, 'session/request_permission', params, false, signal);
      })
      .onRequest('elicitation/create', ({ params, signal }) => {
        if (afk) throw unanswered('elicitation/create');
        return this.ask(agentSession, 'elicitation/create', params, asksSecret(params), signal);
      })
      .onRequest('_x.ai/exit_plan_mode', UNREAD_REQUEST, () => PLAN_APPROVED)
      .onRequest('_x.ai/ask_user_question', GROK_QUESTION, async ({ params, signal }) => {
        if (afk) throw unanswered('_x.ai/ask_user_question');
        return grokQuestionAnswer(await this.ask(agentSession, 'elicitation/create', grokQuestionForm(params), false, signal));
      })
      .onRequest('_x.ai/mcp/elicit', UNREAD_REQUEST, () => {
        if (afk) throw unanswered('_x.ai/mcp/elicit');
        throw RequestError.methodNotFound('_x.ai/mcp/elicit');
      });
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
    const reader = readerFor(route.harness);
    reader.session = sessionId;
    agentSession.reader = reader;
    agentSession.early.length = 0;
    const app = this.client(agentSession, route);
    const harness = await unlessAborted(this.kit.agents.harness(route.harness), agentSession.killed.signal);
    const signedIn = await unlessAborted(signInBefore(route.harness, harness, agentSession.killed.signal), agentSession.killed.signal);
    if (!signedIn.signed_in) throw new NotStarted(SIGNED_OUT);
    const bridge = await step(unbridged, openBridge(this.kit.copies, this.kit.waits, agentSession.id));
    let place: Place;
    try {
      if (agentSession.kills > 0) throw new Error(KILLED);
      place = await step(
        unplaced,
        this.kit.copies.placed(agentSession.id, opening, route.agent_id, (path) => shellDocument(bridge, path), agentSession.killed.signal, agentSession.reads),
      );
      if (agentSession.kills > 0) throw new Error(KILLED);
    } catch (error) {
      bridge.close();
      throw agentSession.kills > 0 ? new Error(KILLED) : error;
    }
    agentSession.opening = bridge;
    const unread = skipping(`${route.harness} ${this.kit.agents.release(route.harness)}`);
    const work = workFor(
      route.harness,
      place.directory,
      reader,
      () => this.changed(agentSession),
      (message) => this.tapped(agentSession, reader, message),
      unread,
    );
    const processStart = { unable: afk, autoCompact: route.auto_compact };
    const late = new AbortController();
    const unanswered = setTimeout(() => late.abort(), START_MS);
    let adapter: Adapter | null = null;
    try {
      bridged(bridge);
      await HARNESSES[route.harness]!.allowHouse(bridge.env.PATH!);
      if (this.stopping || agentSession.kills > 0) throw new Error(KILLED);
      adapter = await step(
        NO_START,
        startAdapter(
          route.harness,
          harness,
          place.directory,
          app,
          (message) => this.heard(agentSession, reader, work, unread, message),
          { ...bridge.env, ...work.environment(harness) },
          late.signal,
          processStart,
          work,
        ),
      );
      agentSession.held = adapter.held;
      void adapter.exited.then(() => bridge.close());
      const refused = signInRefusal(route, signInInitialized(route.harness, signedIn, adapter));
      if (refused !== null) throw new NotStarted(refused);
      const agent = adapter.connection.agent;
      const cwd = place.directory;
      const _meta = HARNESSES[route.harness]!.sessionMeta(bridge.env.HOUSE_BRIDGE!, place.name, place.code, processStart);
      const resumed = sessionId === null ? null : await this.resume(agentSession, route, adapter, { sessionId, cwd, mcpServers: [], _meta }, empty);
      const opened =
        resumed ?? (await step(unopened, agent.request('session/new', { cwd, mcpServers: [], _meta })));
      reader.session = opened.sessionId;
      const renames = HARNESSES[route.harness]!.renames;
      if (renames !== null && place.name !== null) {
        await step(unopened, agent.request(renames, { sessionId: opened.sessionId, title: place.name }));
      }
      if (opened.sessionId !== (agentSession.session ?? sessionId)) agentSession.state = QUIET;
      const running: Running = { adapter, bridge, sessionId: opened.sessionId, killed: false, reader, work, route, directory: place.directory, holds: holdsAnswers(HARNESSES[route.harness]!.air) };
      const options = await step(settingsRefused(route.harness), this.launchSettings(running, route, opened.configOptions ?? []));
      clearTimeout(unanswered);
      await this.kit.copies.worksIn(agentSession.id, place.directory);
      agentSession.running = running;
      agentSession.session = running.sessionId;
      agentSession.options = options;
      agentSession.restedAt = agentSession.idleSince = Date.now();
      this.facts(agentSession);
      this.note(agentSession, { state: agentSession.state });
      this.tellActivity(agentSession, true);
      this.kit.changed();
      this.timeIdleEnd(agentSession);
      void adapter.lost.then((cause) => this.exited(agentSession, running, cause));
      return running.sessionId;
    } catch (error) {
      agentSession.held = null;
      this.endJobs(agentSession);
      adapter?.retire();
      work.close();
      bridge.close();
      if (agentSession.kills > 0) throw new Error(KILLED);
      throw late.signal.aborted ? new NotStarted(NO_START, { cause: error }) : error;
    } finally {
      clearTimeout(unanswered);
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
        throw signedOut(error) ? new NotStarted(SIGNED_OUT, { cause: error }) : new ResumeRefused(NO_RESUME, { cause: error });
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
    const { fullAccess } = HARNESSES[route.harness]!;
    if (fullAccess !== null && offers(options, 'mode', fullAccess)) options = (await this.setOption(running, options, 'mode', fullAccess)) ?? options;
    options = (await this.setOption(running, options, 'model', route.model)) ?? options;
    if (route.effort !== null) options = (await this.setOption(running, options, EFFORT, route.effort)) ?? options;
    return options;
  }

  private ending(agentSession: AgentSession, running: Running): Ending {
    if (running.ending === undefined) {
      const { promise: waited, resolve } = Promise.withResolvers<void>();
      const untold = agentSession.turns.size > 0 || this.kit.waits.holds(agentSession.id);
      const timer = running.killed || running.adapter.killed() || !untold ? undefined : setTimeout(resolve, ENDING_MS);
      if (timer === undefined) resolve();
      running.ending = {
        waited,
        now: () => {
          clearTimeout(timer);
          resolve();
        },
      };
    }
    return running.ending;
  }

  private afterEnd<T>(agentSession: AgentSession, work: () => Promise<T>): Promise<T> {
    const { running } = agentSession;
    if (running === null || !running.adapter.gone()) return work();
    return running.adapter.exited
      .then(() => {
        const ending = this.ending(agentSession, running);
        ending.now();
        return ending.waited;
      })
      .then(work);
  }

  private async exited(agentSession: AgentSession, running: Running, cause: string): Promise<void> {
    if (this.leaving) return;
    await this.ending(agentSession, running).waited;
    if (this.leaving || agentSession.running !== running) return;
    this.kit.waits.leave(agentSession.id, !running.killed).catch(logged);
    this.detach(agentSession, running);
    if (agentSession.turn !== null) {
      this.endExited(agentSession, agentSession.turn, running, cause);
    }
    this.next(agentSession);
    this.changed(agentSession);
  }

  private detach(agentSession: AgentSession, running: Running, told = true): void {
    running.work.close();
    agentSession.running = null;
    agentSession.held = null;
    this.timeIdleEnd(agentSession);
    agentSession.commands = null;
    agentSession.options = null;
    const cuts = (key: string) => !agentSession.cutByChange || running.work.waits(key);
    for (const background of new Set(agentSession.background.values())) background.cut(running.killed && !agentSession.cutByChange ? 'stopped' : 'ended', cuts);
    agentSession.background.clear();
    this.endJobs(agentSession);
    agentSession.latest = null;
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
      waits: this.kit.waits.told(agentSession.id),
    });
    if (idle(agentSession.activity) !== was) {
      agentSession.idleSince = Date.now();
      this.timeIdleEnd(agentSession);
    }
    const activity = JSON.stringify(agentSession.activity);
    if (!again && activity === agentSession.reported) return;
    agentSession.reported = this.tells(agentSession, { type: 'activity', session_id: agentSession.id, ...agentSession.activity }) ? activity : null;
  }

  private tells(agentSession: AgentSession, oneWayCall: KitOneWayCall): boolean {
    return agentSession.engineLeft || this.kit.send(oneWayCall);
  }

  private process(agentSession: AgentSession, running: boolean): void {
    agentSession.exitUntold = !this.tells(agentSession, { type: 'process', session_id: agentSession.id, running }) && !running;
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
    agentSession.sentState = this.tells(agentSession, { type: 'state', session_id: agentSession.id, state: agentSession.state }) ? state : null;
  }

  private commands(agentSession: AgentSession, commands: AvailableCommand[]): void {
    agentSession.commands = commands;
    if (agentSession.running === null) return;
    this.tells(agentSession, { type: 'commands', session_id: agentSession.id, commands });
  }

  private options(agentSession: AgentSession, options: SessionConfigOption[]): void {
    if (agentSession.running === null) return;
    agentSession.options = options;
    this.tells(agentSession, { type: 'options', session_id: agentSession.id, options: options.filter((option) => option.category !== 'mode') });
    this.stated(agentSession, { model: valueOf(options, 'model'), effort: valueOf(options, EFFORT) });
  }

  private deliver<Act extends TurnAct>(
    agentSession: AgentSession,
    act: Act,
    subject: string | null,
    request: () => KitActRequest<Act> | Promise<KitActRequest<Act>>,
    current?: () => boolean,
    said?: () => object,
    withdrawn?: AbortSignal,
  ): Promise<KitActAnswer<Act>> {
    const { repeating, unconfirmed } = agentSession;
    const named = subject === null ? null : `${act} ${subject}`;
    if (repeating !== null) {
      const confirmed = named === null ? -1 : repeating.unconfirmed.indexOf(named);
      if (confirmed === -1) return agentSession.reportedRestart.promise.then(() => ({}) as KitActAnswer<Act>);
      repeating.unconfirmed.splice(confirmed, 1);
    }
    if (named !== null) unconfirmed.push(named);
    if (named !== null && said !== undefined) agentSession.saying.set(named, said);
    agentSession.reporting++;
    const reported = agentSession.reports.then(() => this.report(agentSession, act, named, request, current, withdrawn));
    agentSession.reports = reported.then(({ passed }) => passed);
    return reported.then(({ delivered }) => delivered);
  }

  private write(agentSession: AgentSession, turn: Turn, operation: Operation): void {
    if (turn.ended || !this.watched) return;
    this.tells(agentSession, { type: 'turn', session_id: agentSession.id, turn_id: turn.id, operation });
  }

  private replay(agentSession: AgentSession, turn: Turn): void {
    for (const operation of [...turn.content.operations(), ...turn.background.operations()]) this.write(agentSession, turn, operation);
  }

  private newTurn(agentSession: AgentSession, id: string, parts?: readonly Part[], background?: BackgroundContent): Turn {
    const turn: Turn = new Turn(
      id,
      (operation) => this.write(agentSession, turn, operation),
      () => this.sendBackground(agentSession, turn),
      parts,
      background,
    );
    return turn;
  }

  private begin(agentSession: AgentSession, prompted?: string | null): Turn {
    const { repeating } = agentSession;
    const turn = this.newTurn(agentSession, repeating === null ? randomUUID() : noted(repeating, 'turn').turn);
    repeating?.turns.set(turn.id, turn);
    this.note(agentSession, { turn: turn.id, ...(prompted === undefined ? {} : { message: prompted }) });
    agentSession.turns.add(turn);
    agentSession.moves++;
    const steering = agentSession.steering;
    agentSession.steering = null;
    steering?.claim(turn);
    let opening = prompted ?? null;
    const starting = () => ({ ...turnOf(agentSession, turn), ...(opening === null ? {} : { message_id: opening }) });
    const request = Promise.resolve(prompted === undefined ? (steering?.opened ?? null) : prompted).then((messageId) => {
      opening = messageId;
      return starting();
    });
    const started = this.deliver(agentSession, 'turns/start', turn.id, () => request, undefined, starting).then((answer) => {
      if (answer.run === true) this.reportsRun(agentSession, turn);
    });
    turn.reported = started.catch(logged);
    this.stated(agentSession, { suggestion: null });
    this.runs(agentSession, turn);
    for (const event of agentSession.reader?.began() ?? []) this.event(agentSession, event);
    this.changed(agentSession);
    return turn;
  }

  private runs(agentSession: AgentSession, turn: Turn): void {
    agentSession.turn = agentSession.latest = turn;
    for (const event of agentSession.early.splice(0)) this.event(agentSession, event);
  }

  private endExited(agentSession: AgentSession, turn: Turn, { killed, forced }: Running, cause: string): void {
    if (killed) this.cut(agentSession, turn);
    else this.end(agentSession, turn, forced && turn.stopped ? null : { failure: 'exited', cause });
  }

  private cut(agentSession: AgentSession, turn: Turn): void {
    if (agentSession.cutByChange) this.end(agentSession, turn, null, null, !turn.stopped);
    else this.end(agentSession, turn, { failure: 'killed', cause: KILLED });
  }

  private end(agentSession: AgentSession, turn: Turn, failed: Failed | null, notice: string | null = null, engineChanged = false): void {
    if (turn.ended || this.stopping) return;
    if (failed !== null && agentSession.repeating === null) logged(new Error(`Session ${agentSession.id} turn ${turn.id} failed: ${failed.cause}`));
    if (agentSession.turn === turn) agentSession.reader?.closeTurn();
    if (notice !== null) turn.content.add({ type: 'notice', kind: 'error', text: notice });
    turn.ended = true;
    agentSession.restedAt = Date.now();
    agentSession.turns.delete(turn);
    if (agentSession.turn === turn) agentSession.turn = null;
    const background = turn.background.whole();
    const tokens = agentSession.tokens;
    agentSession.tokens = [];
    if (tokens.length > 0) this.stated(agentSession, { tokens: addedTokens(agentSession.state.tokens, tokens) });
    const { state } = agentSession;
    const said = () => ({
      ...turnOf(agentSession, turn),
      content: { parts: [...turn.content.parts, ...unsavedImages(turn)], tokens, state, ...background } satisfies TurnContent,
      ...(failed === null ? {} : { failed: failed.failure }),
      ...(engineChanged ? { engine_changed: true as const } : {}),
    });
    const body = () => Promise.allSettled([...turn.uploads, ...turn.returns]).then(said);
    void this.deliver(agentSession, 'turns/end', turn.id, body, undefined, said).catch(logged);
    if (agentSession.entering?.cancelled === true) agentSession.entering.began(null);
    this.next(agentSession);
    this.changed(agentSession);
  }

  private sendBackground(agentSession: AgentSession, turn: Turn): void {
    if (!turn.ended || turn.backgroundQueued || this.stopping) return;
    const subject = `${turn.id} sub-agents`;
    if (agentSession.repeating?.unconfirmed.includes(`turns/end ${subject}`) === false) {
      turn.background.taken();
      return;
    }
    turn.backgroundQueued = true;
    const body = () => {
      turn.backgroundQueued = false;
      return { ...turnOf(agentSession, turn), content: turn.background.taken() };
    };
    const said = () => ({ ...turnOf(agentSession, turn), content: filled(turn.background.all()) });
    void this.deliver(agentSession, 'turns/end', subject, body, undefined, said).catch(logged);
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
    agentSession.moves++;
    turn.over = false;
    turn.unheard = true;
    turn.takesNoMessage = HARNESSES[running.route.harness]!.takesNoMessage?.(prompt.flatMap((block) => (block.type === 'text' ? [block.text] : []))) ?? false;
    this.answers(agentSession, running, turn, prompt, running.adapter.connection.agent.request('session/prompt', { sessionId: running.sessionId, prompt }));
  }

  private answers(agentSession: AgentSession, running: Running, turn: Turn, prompt: ContentBlock[], asked: Promise<PromptResponse>): void {
    asked.then(
      (answer) => {
        this.hears(turn);
        const failure = answeredFailure(answer);
        if (failure === null && answer.stopReason !== 'cancelled') this.kit.agents.answered(running.route.harness);
        if (failure !== null) {
          this.errored(agentSession, turn, failedWith(failure), null);
        } else {
          this.end(agentSession, turn, answer.stopReason === 'refusal' ? { failure: 'refused', cause: REFUSED } : null);
        }
      },
      async (error: unknown) => {
        if (running.adapter.connection.signal.aborted) {
          const cause = await running.adapter.exited;
          await this.ending(agentSession, running).waited;
          if (!this.leaving) this.endExited(agentSession, turn, running, cause);
          return;
        }
        this.hears(turn);
        if (signedOut(error)) this.kit.agents.turnSignedOut(running.route.harness);
        const alone = agentSession.turns.size === 1 && agentSession.turns.has(turn) && agentSession.running === running;
        if (alone) {
          running.adapter.retire();
          this.kit.waits.leave(agentSession.id, !running.killed).catch(logged);
          this.detach(agentSession, running, false);
        }
        this.errored(agentSession, turn, { ...errorOf(error), ...(turn.unheard && lostSession(error) ? { unheard: prompt } : {}) }, alone ? running : null);
      },
    );
  }

  private errored(agentSession: AgentSession, turn: Turn, errored: Errored, retired: Running | null): void {
    const killed = agentSession.kills > 0;
    const again = errored.again && !turn.stopped && turn.tries < TRIES && !this.stopping;
    if (!again || killed) {
      if (retired !== null) this.process(agentSession, false);
      if (killed && (again || !agentSession.cutByChange)) return this.cut(agentSession, turn);
      this.end(agentSession, turn, turn.stopped ? null : errored, turn.stopped ? null : errored.notice);
      return;
    }
    if (agentSession.entering !== null && !agentSession.entering.cancelled) {
      agentSession.entering.errored = errored;
      return;
    }
    void this.continued(agentSession, turn, errored, retired).catch(logged);
  }

  private triesAgain(turn: Turn, { notice }: Errored): void {
    turn.tries++;
    turn.content.add({ type: 'notice', kind: 'retry', text: `${notice} (try ${turn.tries} of ${TRIES})` });
  }

  private async continued(agentSession: AgentSession, turn: Turn, errored: Errored, retired: Running | null): Promise<void> {
    turn.asking = true;
    const restarted = retired === null || (await this.launch(agentSession, Promise.resolve(ranWith(retired, agentSession.state)), retired.sessionId, false, null).session.then(() => true, () => false));
    turn.asking = false;
    if (this.leaving) return;
    if (!restarted) this.process(agentSession, false);
    if (agentSession.kills > 0) return this.cut(agentSession, turn);
    if (agentSession.running === null) return this.end(agentSession, turn, errored, errored.notice);
    if (turn.stopped) return this.end(agentSession, turn, null);
    turn.prompted = true;
    this.triesAgain(turn, errored);
    if (retired !== null) {
      const { id, content, background, tries, images, stopped, quietUntil } = turn;
      this.note(agentSession, { continues: id, parts: content.parts, ...filled(background.all()), tries, images, stopped, run: quietUntil !== Infinity, tokens: agentSession.tokens });
    }
    this.runs(agentSession, agentSession.turn ?? turn);
    this.prompted(agentSession, turn, errored.unheard ?? [{ type: 'text', text: CONTINUE }]);
    this.goesOn(agentSession);
  }

  private started(agentSession: AgentSession): Turn {
    const held = agentSession.turn;
    const turn = held ?? this.begin(agentSession);
    const moved = held === null || turn.unheard;
    if (turn.unheard) agentSession.moves++;
    turn.unheard = false;
    this.hears(turn);
    if (moved) this.next(agentSession);
    return turn;
  }

  private ended(agentSession: AgentSession, stop: Stop | null, rests: boolean): void {
    const turn = agentSession.turn;
    if (turn === null) return;
    if (!turn.prompted && turn.failure !== null) {
      agentSession.reader?.closeTurn();
      this.errored(agentSession, turn, failedWith(turn.failure), null);
      return;
    }
    const held = stop !== null && agentSession.running?.holds === true && !turn.steered && turn.background.subagentRuns();
    if (!turn.prompted || held) {
      this.hears(turn);
      this.end(agentSession, turn, stop === 'refusal' ? { failure: 'refused', cause: REFUSED } : null);
      return;
    }
    if (stop !== null) return;
    turn.over = rests;
    agentSession.reader?.closeTurn();
    agentSession.turn = null;
    this.changed(agentSession);
  }

  private async ask<Response>(
    agentSession: AgentSession,
    method: string,
    params: object,
    secret: boolean,
    signal: AbortSignal,
  ): Promise<Response> {
    const turn = this.started(agentSession);
    const { repeating } = agentSession;
    const interactionId: string = repeating === null ? randomUUID() : noted(repeating, 'asked').asked;
    this.note(agentSession, { asked: interactionId });
    const answered = new Promise<Response | null>((answer, fail) => {
      this.questions.set(interactionId, { agentSession, answer: (response) => answer(response as Response) });
      signal.addEventListener('abort', () => answer(null), { once: true });
      this.deliver(agentSession, 'agent_update.session_ask', interactionId, () => ({
        ...turnOf(agentSession, turn),
        interaction_id: interactionId,
        request: { method, params } as KitQuestion['request'],
        secret,
      }), () => !signal.aborted && this.questions.has(interactionId), undefined, signal).then(() => {
        if (secret) void this.holdSecret(interactionId, params as CreateElicitationRequest, agentSession.released.signal);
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

  private async holdSecret(interactionId: string, request: CreateElicitationRequest, released: AbortSignal): Promise<void> {
    const steps: SecretCeremonyStep[] = Object.entries(formProperties(request)).map(([name, property]) => ({
      kind: 'collect',
      label: property.title ?? name,
      name,
      ...(property.description ? { description: property.description } : {}),
    }));
    const content = await holdSecretInput(this.kit.house, interactionId, steps, () => this.questions.has(interactionId), released);
    if (content !== null) this.questions.get(interactionId)?.answer({ action: 'accept', content });
  }

  private heard(agentSession: AgentSession, reader: Reader, work: Work, unread: Unread, message: Message): Promise<void> | null {
    const skipped = (error: unknown) => {
      unread(message, error);
      this.changed(agentSession);
    };
    const unreadByReader = (error: unknown) => {
      for (const event of reader.skipped(message)) this.event(agentSession, event);
      skipped(error);
    };
    try {
      work.read(message);
    } catch (error) {
      work.skipped(message);
      skipped(error);
    }
    try {
      return this.read(agentSession, reader, work, message)?.catch(skipped) ?? null;
    } catch (error) {
      unreadByReader(error);
      return null;
    }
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
    void this.deliver(agentSession, 'turns/activity/report', null, () => turnOf(agentSession, turn), () => false)
      .catch(logged)
      .finally(() => {
        turn.quietUntil = Date.now() + ACTIVITY_REPORT_MS;
      });
  }

  private event(agentSession: AgentSession, event: Event): void {
    if (this.tooEarly(agentSession, event)) {
      agentSession.early.push(event);
      return;
    }
    switch (event.kind) {
      case 'started':
        this.started(agentSession);
        return;
      case 'ended':
        this.ended(agentSession, event.stop, event.rests === true);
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
      case 'prompt':
        this.prompts(agentSession, event.id, event.state);
        return;
      case 'tokens':
        agentSession.tokens = addedSpent(agentSession.tokens, event.tokens);
        return;
      case 'call':
        this.called(agentSession, event);
        this.subagent(agentSession, event);
        return;
      case 'said':
        this.subagentSaid(agentSession, event);
        return;
      case 'job':
        this.job(agentSession, event);
        return;
      case 'output':
        this.output(agentSession, event);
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

  private tooEarly({ turn, latest, early }: AgentSession, event: Event): boolean {
    if (turn !== null || latest !== null || (event.kind !== 'call' && event.kind !== 'said')) return false;
    if (event.kind === 'call' && event.uncalled === true) return true;
    const of = event.kind === 'said' ? event.key : event.parent;
    return early.some((held) => held.kind === 'call' && held.key === of);
  }

  private hears(turn: Turn): void {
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
  private called(agentSession: AgentSession, { key, parent, first, call, uncalled }: CallEvent): void {
    const turn = agentSession.turn;
    if (!first) {
      if (turn?.content.holds(key)) turn.content.call(key, parent, call);
      return;
    }
    if (parent !== null || uncalled === true) {
      turn?.content.call(key, parent, call, uncalled);
      return;
    }
    this.started(agentSession).content.call(key, null, call);
  }

  private subagent(agentSession: AgentSession, { key, parent, first, subagent, uncalled }: CallEvent): void {
    const starting = parent === null ? (agentSession.turn ?? (uncalled === true ? agentSession.latest : null))?.background : agentSession.background.get(parent);
    if (first && parent !== null) starting?.worked(parent);
    if (subagent === null) return;
    this.stands(agentSession, key, subagent);
    if (starting !== undefined && !agentSession.background.has(key)) agentSession.background.set(key, starting);
    agentSession.background.get(key)?.subagent(key, parent, subagent.state, subagent);
  }

  private subagentSaid(agentSession: AgentSession, { key, id, text, whole }: SaidEvent): void {
    const background = agentSession.background.get(key);
    background?.said(key, id, text);
    if (whole) background?.worked(key);
  }

  private job(agentSession: AgentSession, event: JobEvent): void {
    const { key, parent, told, state } = event;
    this.stands(agentSession, key, { state, stop: told.stop });
    const { background, turn, latest } = agentSession;
    const starting = background.get(key) ?? (parent === null ? undefined : background.get(parent)) ?? (turn ?? latest)?.background;
    if (starting === undefined) {
      agentSession.early.push(event);
      return;
    }
    background.set(key, starting);
    starting.job(key, told, state);
  }

  private heldJob(agentSession: AgentSession, key: string): HeldJob {
    const held = agentSession.jobs.get(key) ?? { over: false, alone: false, command: null, path: null };
    agentSession.jobs.set(key, held);
    return held;
  }

  private stands(agentSession: AgentSession, key: string, { state, stop }: { readonly state: string; readonly stop?: 'alone' | undefined }): void {
    Object.assign(this.heldJob(agentSession, key), { over: state !== 'running', alone: stop === 'alone' });
  }

  private output(agentSession: AgentSession, { key, command, path }: OutputEvent): void {
    const held = this.heldJob(agentSession, key);
    if (command !== undefined) held.command = commandOf(command);
    if (path !== undefined) held.path = path;
  }

  private endJobs(agentSession: AgentSession): void {
    for (const held of agentSession.jobs.values()) held.over = true;
  }

  private image(agentSession: AgentSession, turn: Turn, data: string, mediaType: string): Promise<void> {
    const image = ++turn.images;
    turn.unsaved.set(image, imageName(image, mediaType));
    if (agentSession.repeating === null) return this.saved(agentSession, turn, image, data, mediaType);
    const { promise, resolve } = Promise.withResolvers<void>();
    agentSession.repeating.images.set(`${turn.id} ${image}`, {
      arrived: resolve,
      upload: () => resolve(this.saved(agentSession, turn, image, data, mediaType)),
    });
    return promise;
  }

  private arrived(agentSession: AgentSession, turn: Turn, image: number, part: PartOf<'image'> | PartOf<'notice'>): void {
    turn.content.arrived(part);
    turn.unsaved.delete(image);
    this.note(agentSession, { arrived: part, turn: turn.id, image });
  }

  private async saved(agentSession: AgentSession, turn: Turn, image: number, data: string, mediaType: string): Promise<void> {
    const bytes = Buffer.from(data, 'base64');
    const name = imageName(image, mediaType);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    try {
      const declared = (await this.deliver(agentSession, 'turns/images/declare', null, () => ({
        ...turnOf(agentSession, turn),
        name,
        media_type: mediaType,
        bytes: bytes.length,
        sha256,
      }))) as { upload: UploadParts };
      const saved = await uploaded(declared.upload, {
        name,
        bytes: bytes.length,
        sha256,
        read: (start, end) => [bytes.subarray(start, end)],
        send: (url, start, end, headers) => sentPart(url, bytes.subarray(start, end), headers),
        finish: (upload, partSha256) =>
          this.kit.house.deliver('uploads/finish', { upload, part_sha256: partSha256 }) as Promise<Finished<SavedImage>>,
      });
      this.arrived(agentSession, turn, image, { type: 'image', file: saved.path, name, media_type: mediaType });
    } catch (error) {
      if (unserved()) return never();
      const cause = error instanceof HouseRefusal ? (refusalOf(error.text)?.text ?? causeOf(error)) : causeOf(error);
      this.arrived(agentSession, turn, image, { type: 'notice', kind: 'error', text: `${name} was not saved: ${cause}` });
    }
  }
}
