import { ATTACHMENT_SILENCE_MS } from '../src/binaries.ts';

const later = globalThis.setTimeout;

// A test-only Kit gives the store five seconds for an attachment, so that a spec need not wait minutes for it to give up.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  later(callback, delay === ATTACHMENT_SILENCE_MS ? 5_000 : delay, ...args)) as typeof setTimeout;
