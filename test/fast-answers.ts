import { ANSWERING_MS } from '../src/scripts.ts';

const later = globalThis.setTimeout;

// A test-only Kit gives House twenty seconds to take the answers of a stop, so that what a spec does meanwhile fits on a loaded computer.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  later(callback, delay === ANSWERING_MS ? 20_000 : delay, ...args)) as typeof setTimeout;
