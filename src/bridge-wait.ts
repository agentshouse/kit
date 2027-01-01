import { connect, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolled } from './home.ts';
import { PLACEMENT_MS } from './placement.ts';
import { plannedRestart } from './planned-restart.ts';

export const BRIDGE_RETURNS = 'HOUSE_BRIDGE_RETURNS';

// A bridge that says so sends a Tool call under the operation its command names, so the command may send a call the bridge was cut in again.
export const NAMED_OPERATIONS = '2';
export const OPERATION_HEADER = 'house-operation';

// A quarter second finds the Kit soon after it starts again, and costs only a local connect.
export const KIT_BACK_MS = 250;

let gone = false;

export function connected(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function absent(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'ENOENT' || code === 'ECONNREFUSED';
}

export async function bridgeConnected(path: string): Promise<Socket> {
  if (process.env[BRIDGE_RETURNS] === undefined) return connected(path);
  const bound = AbortSignal.timeout(PLACEMENT_MS);
  for (;;) {
    try {
      return await connected(path);
    } catch (error) {
      if (!absent(error)) throw error;
      gone ||= bound.aborted;
      if (gone) throw error;
    }
    if (!enrolled() || !plannedRestart()) return connected(path);
    await delay(KIT_BACK_MS);
  }
}
