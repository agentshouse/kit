import { CONNECTION_SILENCE_MS } from '../src/connection.ts';
import { IDLE_SETTLED_MS } from '../src/conversations.ts';
import { SAVE_QUIET_MS } from '../src/saves.ts';

const later = globalThis.setTimeout;

const waitsForAnIdleEnd = (delay: number) => delay > CONNECTION_SILENCE_MS || (delay > SAVE_QUIET_MS && delay <= IDLE_SETTLED_MS);

// A test-only Kit wakes from a wait as long as an idle end's within a third of a second and reads its moved clock again, so a spec passes a window by moving the clock.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  later(callback, waitsForAnIdleEnd(delay ?? 0) ? 300 : delay, ...args)) as typeof setTimeout;
