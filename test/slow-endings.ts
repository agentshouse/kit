const set = globalThis.setTimeout;

// A Kit whose wait before it tells an end never runs out shows what a call, and an end the Kit caused, do about that wait.
globalThis.setTimeout = ((handler: (...args: unknown[]) => void, timeout?: number, ...rest: unknown[]) => set(handler, timeout === 1_250 ? 600_000 : timeout, ...rest)) as typeof setTimeout;
