import { STOPPED_MS } from '../src/agent-sessions.ts';

const later = globalThis.setTimeout;

// A test-only Kit gives a stopped turn two seconds to end, so that a spec need not wait a minute for its process to be ended.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  later(callback, delay === STOPPED_MS ? 2_000 : delay, ...args)) as typeof setTimeout;
