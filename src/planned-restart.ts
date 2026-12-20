import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { kitHome } from './home.ts';

const RECORD = 'planned-restart';

let recording = false;

export function plannedRestart(): boolean {
  return existsSync(join(kitHome(), RECORD));
}

export function recordRestarts(): void {
  if (recording) return;
  recording = true;
  rmSync(join(kitHome(), RECORD), { force: true });
}

export function recordPlannedRestart(): void {
  if (recording) writeFileSync(join(kitHome(), RECORD), '', { mode: 0o600 });
}
