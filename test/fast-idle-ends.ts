import { CONNECTION_SILENCE_MS } from '../src/connection.ts';
import { IDLE_SETTLED_MS } from '../src/agent-sessions.ts';
import { SAVE_QUIET_MS } from '../src/saves.ts';

const later = globalThis.setTimeout;

const waitsForAnIdleEnd = (delay: number) => delay > CONNECTION_SILENCE_MS || (delay > SAVE_QUIET_MS && delay <= IDLE_SETTLED_MS);

// A test-only Kit reads its moved clock every tenth of a second during a wait as long as an idle end's and wakes once that clock has passed the wait it armed, so a spec passes a window by moving the clock and a wrong wait never ends.
const READ_MS = 100;

globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
  if (!waitsForAnIdleEnd(delay ?? 0)) return later(callback, delay, ...args);
  const due = Date.now() + delay!;
  const reading = setInterval(() => {
    if (Date.now() < due) return;
    clearInterval(reading);
    callback(...args);
  }, READ_MS);
  return reading;
}) as typeof setTimeout;
