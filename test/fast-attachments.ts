import { ATTACHMENT_MS } from '../src/binaries.ts';

const later = globalThis.setTimeout;

// A test-only Kit gives the store one second for an attachment, so that a spec need not wait twenty minutes for it to give up.
globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  later(callback, delay === ATTACHMENT_MS ? 1_000 : delay, ...args)) as typeof setTimeout;
