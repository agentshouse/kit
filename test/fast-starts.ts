import { START_MS } from '../src/agent-sessions.ts';

const later = globalThis.setTimeout;

// A test-only Kit gives a harness two seconds to start, so that a spec need not wait ten minutes for a hung one to be ended.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  later(callback, delay === START_MS ? 2_000 : delay, ...args)) as typeof setTimeout;
