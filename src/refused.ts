import { setTimeout as delay } from 'node:timers/promises';
import { HouseRefusal } from './api.ts';
import { BUSY, RanOut, saysWaiting, Unsettled } from './mcp.ts';
import { busyWait, namedWait, refusalOf, retryable } from './refusals.ts';

// What House gave no answer to, or refused with no time named, is asked again no sooner than this.
const RETRY_FIRST_MS = 15_000;
// The longest the wait after no answer grows, so a House that is back is asked within it.
const RETRY_CAP_MS = 5 * 60_000;
// The longest the wait of a House too busy for every call grows, the quarter that spreads the Kits included.
const BUSY_CAP_MS = 30_000;
// A turn or an opening waits half a minute in all for what House reads, long enough for a busy House to be asked again after the few seconds it names.
const READ_WAIT_MS = 30_000;
// So many calls failed one after the other, with none answered between, say that House is busy or away for all of them, not for one.
const FAILURES_IN_A_ROW = 3;

// How long after a failed call House may be asked again: the time a busy answer names, null where no answer came, undefined where House answered.
export function againAfter(error: unknown): number | null | undefined {
  if (error instanceof SkillsUnanswered) return againAfter(error.cause);
  const text = error instanceof HouseRefusal ? error.text : error instanceof Error ? error.message : String(error);
  const refusal = refusalOf(text);
  const busy = refusal !== null && BUSY.has(refusal.code);
  const said = refusal === null ? null : (busyWait(refusal) ?? (busy ? RETRY_FIRST_MS : null));
  if (error instanceof Unsettled) return error.after ?? said;
  // The connection failed, or the answer broke off on its way.
  if (error instanceof TypeError || error instanceof SyntaxError) return null;
  if (error instanceof HouseRefusal) return (retryable(text) ?? error.status >= 500) ? (namedWait(text) ?? said) : undefined;
  return busy ? said : undefined;
}

function unansweredWait(gone: number): number {
  return Math.min(RETRY_CAP_MS, Math.max(RETRY_FIRST_MS, gone));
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

// Calls to House judged together: after failures in a row all of them wait, then one goes first, and its success opens the rest.
export class Line {
  cause = '';
  busy = false;
  until = 0;
  private failures = 0;
  private since = 0;
  private trying = false;
  private turned = Promise.withResolvers<void>();
  private readonly changed: () => void;

  constructor(changed: () => void = () => undefined) {
    this.changed = changed;
  }

  // When the next call may go: at once, from a time, or not before the one that went first has ended.
  get opens(): number {
    if (!this.closed) return 0;
    return this.trying ? Number.POSITIVE_INFINITY : this.until;
  }

  get open(): boolean {
    return this.opens <= Date.now();
  }

  get closed(): boolean {
    return this.failures >= FAILURES_IN_A_ROW;
  }

  // Resolves once a call may go, for an asker who waits until the time given.
  async turn(patience: number): Promise<void> {
    while (!this.open) {
      if (patience <= Date.now() || !(this.busy && (this.trying || this.until <= patience))) throw new Held(this);
      saysWaiting();
      await this.changes();
    }
  }

  // Resolves at the next time a call may go or the line changes.
  async changes(): Promise<void> {
    await Promise.race([this.turned.promise, ...(this.trying ? [] : [delay(Math.max(0, this.until - Date.now()), undefined, { ref: false })])]);
  }

  // House told of something, so where no answer came the next call goes at once, first for the others.
  wanted(): void {
    if (!this.closed || this.busy || this.trying) return;
    this.until = Date.now();
    this.turns();
  }

  // Told for each call as it goes; whether it goes first, for all that wait.
  goes(): boolean {
    if (!this.closed) return false;
    this.trying = true;
    return true;
  }

  heard(): void {
    const { closed } = this;
    this.failures = 0;
    this.trying = false;
    if (closed) this.turns();
  }

  failed(cause: string, named: number | null, first: boolean): void {
    if (this.closed && !first) return;
    const now = Date.now();
    if (this.failures === 0) this.since = now;
    this.failures++;
    [this.cause, this.busy] = [cause, named !== null];
    if (!this.closed) return;
    const round = this.failures - FAILURES_IN_A_ROW;
    this.trying = false;
    this.until = now + (named === null ? unansweredWait(now - this.since) : spread(Math.max(named, Math.min((BUSY_CAP_MS * 4) / 5, named * 2 ** round))));
    this.turns();
  }

  private turns(): void {
    const { resolve } = this.turned;
    this.turned = Promise.withResolvers();
    resolve();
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
  again = 0;
  private busy = false;
  private since: number | null = null;

  noted(cause: string, named: number | null): void {
    const now = Date.now();
    this.busy = named !== null;
    this.since = named === null ? (this.since ?? now) : null;
    [this.cause, this.last] = [cause, now];
    this.again = now + (named === null ? unansweredWait(now - this.since!) : spread(named));
  }

  // House told of the Room, or somebody waits for it: only a time House named still holds it.
  wanted(): void {
    if (!this.busy) this.over();
  }

  over(): void {
    this.since = null;
    this.again = 0;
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
  const named = againAfter(error);
  if (named === undefined) return null;
  // A person's call that got no answer is sent once more at once, unless House spent its own time on it.
  if (named === null && !toTheEnd) return tried === 0 && worthAnotherTry(error) ? now : null;
  const from = now + spread(named ?? RETRY_FIRST_MS);
  return from <= patience ? from : toTheEnd ? patience : null;
}

function worthAnotherTry(error: unknown): boolean {
  const cause = error instanceof SkillsUnanswered ? error.cause : error;
  return cause instanceof Unsettled && !(cause instanceof RanOut);
}
