import { HouseRefusal } from './api.ts';
import { BUSY, Unsettled } from './mcp.ts';
import { busyWait, namedWait, refusalOf, retryable } from './refusals.ts';

// What House refused with no time named is asked again no sooner than this.
export const RETRY_FIRST_MS = 15_000;
// The longest that wait grows, so a House that is back is read within it.
const RETRY_CAP_MS = 5 * 60_000;

export function againAfter(error: unknown): number | null | undefined {
  if (error instanceof SkillsUnanswered) return againAfter(error.cause);
  const text = error instanceof HouseRefusal ? error.text : error instanceof Error ? error.message : String(error);
  const refusal = refusalOf(text);
  const said = refusal === null ? null : busyWait(refusal);
  if (error instanceof Unsettled) return error.after ?? said;
  if (error instanceof HouseRefusal) return retryable(text) === true ? (namedWait(text) ?? said) : undefined;
  return refusal !== null && BUSY.has(refusal.code) ? said : undefined;
}

export class SkillsUnanswered extends Error {}

export class Quieted extends Error {
  readonly until: number;

  constructor({ cause, until }: Quiet) {
    super(cause);
    this.until = until;
  }
}

export class Quiet {
  until = 0;
  cause = '';
  patience = 0;

  get lasts(): boolean {
    return Date.now() < this.until;
  }

  keep(cause: string, wait: number): void {
    const until = Date.now() + wait;
    if (until > this.until) [this.until, this.cause] = [until, cause];
  }
}

export class Refused {
  since: number | null = null;
  last = 0;
  soonest = 0;
  again = 0;
  cause = '';

  noted(cause: string, wait: number): void {
    const now = Date.now();
    this.since ??= now;
    this.last = now;
    this.cause = cause;
    this.soonest = now + wait;
    this.again = Math.max(this.soonest, now + Math.min(RETRY_CAP_MS, now - this.since));
  }

  putOff(until: number): void {
    this.last = Date.now();
    this.again = Math.max(this.again, until);
  }

  over(): void {
    this.since = null;
    this.soonest = this.again = 0;
  }
}
