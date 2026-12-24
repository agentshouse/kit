import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { kitHome } from './home.ts';
import { killDescendants, killMarked } from './kill.ts';

export const STARTED_BY = 'HOUSE_KIT_PROCESS';

function recordPath(): string {
  return join(kitHome(), 'kit-process');
}

export function endLeftRunning(): void {
  if (!existsSync(recordPath())) return;
  killMarked(`${STARTED_BY}=${readFileSync(recordPath(), 'utf8')}`);
  rmSync(recordPath());
}

let marks = false;

export function markStarted(): void {
  const id = randomUUID();
  writeFileSync(recordPath(), id, { mode: 0o600 });
  process.env[STARTED_BY] = id;
  marks = true;
}

export function leaveNoneRunning(): void {
  killDescendants();
  if (marks) rmSync(recordPath(), { force: true });
}
