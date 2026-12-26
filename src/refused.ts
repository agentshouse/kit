import { HouseRefusal } from './api.ts';
import { BUSY, RanOut, saysWaiting, Unsettled } from './mcp.ts';
import { busyWait, namedWait, refusalOf, retryable } from './refusals.ts';

// What House gave no answer to, or refused with no time named, is asked again no sooner than this.
const RETRY_FIRST_MS = 15_000;
// Sooner where somebody waits for the call or House told of the change.
const SOON_MS = 1_000;
// The longest the wait after no answer grows, so a House that is back is asked within it.
const RETRY_CAP_MS = 5 * 60_000;
// The longest the wait of a House too busy for every call grows, the quarter that spreads the Kits included.
const BUSY_CAP_MS = 30_000;
// A turn or an opening waits half a minute in all for what House reads, long enough for a busy House to be asked again after the few seconds it names.
const READ_WAIT_MS = 30_000;
// So many calls failed one after the other, with none answered between, say that House is busy or away for all of them, not for one.
const FAILURES_IN_A_ROW = 3;
// A Room House goes on refusing may be one it always refuses, so it waits at least this part of the time since its first refusal.
const REFUSED_PART = 1 / 8;

// What a call that failed says of the next one: whether House is busy, and the time it named, if any.
export interface Wait {
  busy: boolean;
  named: number | null;
}

// Null where House answered.
export function againAfter(error: unknown): Wait | null {
  if (error instanceof SkillsUnanswered) return againAfter(error.cause);
  const text = error instanceof HouseRefusal ? error.text : error instanceof Error ? error.message : String(error);
  const refusal = refusalOf(text);
  const said = refusal === null ? null : busyWait(refusal);
  const busy = refusal !== null && BUSY.has(refusal.code);
  const wait = (named: number | null) => ({ busy: busy || named !== null, named });
  if (error instanceof Unsettled) return wait(error.after ?? said);
  // The connection failed, or the answer broke off on its way.
  if (error instanceof TypeError || error instanceof SyntaxError) return wait(null);
  if (error instanceof HouseRefusal) return (retryable(text) ?? error.status >= 500) ? wait(namedWait(text) ?? said) : null;
  return busy ? wait(said) : null;
}

function unansweredWait(gone: number): number {
  return Math.min(RETRY_CAP_MS, Math.max(RETRY_FIRST_MS, gone));
}

// Where House named no time, each further wait is twice the one before.
function waitOf({ named }: Wait, first: number, tried: number): number {
  return named === null ? Math.min(RETRY_CAP_MS, first * 2 ** tried) : spread(named);
}

// Up to a quarter more than House names, so the Kits one busy moment refused do not return together.
export function spread(named: number): number {
  return named * (1 + Math.random() / 4);
}

export class SkillsUnanswered extends Error {}

// A call not sent, since those before it say that House takes none.
export class Held extends Error {
  readonly busy: boolean;
  readonly until: number;

  constructor({ cause, busy, until }: Pick<Line, 'cause' | 'busy' | 'until'>) {
    super(cause);
    [this.busy, this.until] = [busy, until];
  }
}

// Calls to House judged together: failures in a row hold back all that goes by the line until a time, and then until the call that goes first, where there is one, is answered.
export class Line {
  cause = '';
  busy = false;
  until = 0;
  held = false;
  private failures = 0;
  private rounds = 0;
  private since: number | null = null;
  private timer: NodeJS.Timeout | undefined;
  private opened = Promise.withResolvers<void>();
  private readonly first: () => Promise<unknown>;
  private readonly changed: () => void;

  constructor(first: () => Promise<unknown> = async () => undefined, changed: () => void = () => undefined) {
    this.first = first;
    this.changed = changed;
  }

  // Resolves once a call may go, for an asker who waits until the time given.
  async turn(patience: number): Promise<void> {
    while (this.held) {
      if (!this.busy || this.until > patience) throw new Held(this);
      saysWaiting();
      await this.opened.promise;
    }
  }

  async opens(): Promise<void> {
    while (this.held) await this.opened.promise;
  }

  heard(): void {
    [this.failures, this.rounds, this.since] = [0, 0, null];
    this.open();
  }

  failed(cause: string, wait: Wait): void {
    if (this.held) return;
    this.failures++;
    this.since ??= Date.now();
    if (this.failures < FAILURES_IN_A_ROW) return;
    this.held = true;
    this.opened = Promise.withResolvers();
    this.cause = cause;
    this.holds(wait);
  }

  private holds({ busy, named }: Wait): void {
    const now = Date.now();
    const time = named ?? RETRY_FIRST_MS;
    this.busy = busy;
    this.until = now + (busy ? spread(Math.max(time, Math.min((BUSY_CAP_MS * 4) / 5, time * 2 ** this.rounds))) : unansweredWait(now - this.since!));
    this.rounds++;
    this.timer = setTimeout(() => void this.goesFirst(), this.until - now).unref();
    this.changed();
  }

  // Its answer opens the line; only an answer to another call ends the spell.
  private async goesFirst(): Promise<void> {
    const wait = await this.first().then(() => null, againAfter);
    if (wait === null) this.open();
    else if (this.held) this.holds(wait);
  }

  private open(): void {
    if (!this.held) return;
    this.held = false;
    this.failures = 0;
    clearTimeout(this.timer);
    this.opened.resolve();
    this.changed();
  }
}

export class ReadWait {
  private left = READ_WAIT_MS;

  async of<T>(work: (readBy: number) => Promise<T>): Promise<T> {
    const began = Date.now();
    try {
      return await work(began + this.left);
    } finally {
      this.left -= Date.now() - began;
    }
  }
}

// What one Room waits for since House refused it.
export class Refused {
  cause = '';
  last = 0;
  // House told of the Room, or somebody waits for it, so it waits for its own time alone and not with the Kit.
  told = false;
  private named = false;
  private tried = 0;
  private since = 0;
  private next = 0;
  private grown = 0;

  // The grown wait holds back only what Kit asks for by itself.
  get again(): number {
    return this.told ? this.next : Math.max(this.next, this.grown);
  }

  noted(cause: string, wait: Wait, told: boolean): void {
    const now = Date.now();
    this.told ||= told;
    this.named = wait.named !== null;
    [this.cause, this.last] = [cause, now];
    if (this.tried === 0) this.since = now;
    this.next = now + waitOf(wait, this.told ? SOON_MS : RETRY_FIRST_MS, this.tried);
    this.grown = now + Math.min(RETRY_CAP_MS, (now - this.since) * REFUSED_PART);
    this.tried++;
  }

  // Only a time House named still holds it.
  wanted(): void {
    this.told = true;
    if (!this.named) this.over();
  }

  over(): void {
    this.tried = 0;
    this.next = 0;
    this.grown = 0;
  }
}

export interface Patience {
  // Until when a call House was too busy for is sent again; 0 for what Kit asks for by itself, which waits outside the call.
  patience: number;
  // Whether it is sent a last time when that time ends, however long House named.
  toTheEnd?: true;
}

// When a call that failed is sent again while its asker waits; null when it is not.
export function nextTry(error: unknown, { patience, toTheEnd }: Patience, tried: number): number | null {
  const now = Date.now();
  if (now >= patience) return null;
  if (error instanceof Held) return error.busy && error.until <= patience ? now : null;
  const wait = againAfter(error);
  if (wait === null) return null;
  // A call of a command that got no answer is sent once more at once, unless House spent its own time on it.
  if (!wait.busy && !toTheEnd) return tried === 0 && worthAnotherTry(error) ? now : null;
  const from = now + waitOf(wait, SOON_MS, tried);
  return from <= patience ? from : toTheEnd ? patience : null;
}

function worthAnotherTry(error: unknown): boolean {
  const cause = error instanceof SkillsUnanswered ? error.cause : error;
  return cause instanceof Unsettled && !(cause instanceof RanOut);
}
