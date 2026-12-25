import { INSTALL_MS } from '../src/harnesses.ts';

const later = globalThis.setTimeout;

// A test-only Kit gives what ran as it placed a release three seconds to end, long enough for a spec to see it still running.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  later(callback, delay === INSTALL_MS ? 3_000 : delay, ...args)) as typeof setTimeout;
