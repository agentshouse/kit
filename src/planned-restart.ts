import type { DesiredAgentRoute } from '@agentshouse/kit-wire';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { kitHome } from './home.ts';

const RECORD = 'planned-restart';

export interface LaunchRoute extends DesiredAgentRoute {
  harness: string;
  api_key?: true;
  provider?: string;
  model: string;
  effort: string | null;
  mode?: string | null;
  afk: boolean;
}

export interface HandedOver {
  session: string;
  socket: string;
  interface: number;
  release: string;
  bridge: string;
  git_port: number;
  git_secret: string;
  turns: string[];
  acted: number;
  unconfirmed: string[];
  unanswered?: Record<string, object>;
  harness_session: string;
  directory: string;
  route: LaunchRoute;
}

let recording = false;
let opened = false;
let handedOver: HandedOver[] = [];

function recordPath(): string {
  return join(kitHome(), RECORD);
}

function written(): void {
  const temporary = `${recordPath()}.${process.pid}`;
  writeFileSync(temporary, handedOver.length === 0 ? '' : JSON.stringify(handedOver), { mode: 0o600 });
  renameSync(temporary, recordPath());
}

export function plannedRestart(): boolean {
  return existsSync(recordPath());
}

export function takeRecord(): { planned: boolean; handedOver: HandedOver[] } {
  if (!plannedRestart()) return { planned: false, handedOver: [] };
  recording = true;
  const text = readFileSync(recordPath(), 'utf8');
  return { planned: true, handedOver: text === '' ? [] : (JSON.parse(text) as HandedOver[]) };
}

export function recordRestarts(): void {
  if (opened) return;
  opened = recording = true;
  rmSync(recordPath(), { force: true });
}

export function recordPlannedRestart(sessions = handedOver): void {
  handedOver = sessions;
  if (recording) written();
}
