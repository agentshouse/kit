import { forgetRejected, recordPlannedRestart } from './home.ts';
import { installCommand } from './placement.ts';
import { killDescendants } from './kill.ts';

const REPLACED = 'another Kit process started for this Environment';

function exit(reason: string, status: number): never {
  process.stderr.write(`kit: ${reason}\n`);
  killDescendants();
  process.exit(status);
}

function ownStatus(): number {
  return process.env.HOUSE_KIT_RESIDENT === String(process.pid) ? 0 : 1;
}

export function end(reason: string): never {
  recordPlannedRestart();
  exit(reason, ownStatus());
}

export function replaced(): never {
  exit(REPLACED, ownStatus());
}

export function restart(reason: string): never {
  recordPlannedRestart();
  exit(reason, 1);
}

export function restartPlaced(release: string): never {
  restart(`Kit ${release} is placed; its supervisor starts it`);
}

export function updateLine(lead: string): string {
  const command = installCommand();
  return command === null ? `${lead}; install it again.` : `${lead}. Update it: ${command}`;
}

export function updateRequired(): never {
  end(updateLine("House does not serve this Kit's wire"));
}

export async function signInAgain(rejected: string): Promise<never> {
  await forgetRejected(rejected);
  restart('sign in again');
}
