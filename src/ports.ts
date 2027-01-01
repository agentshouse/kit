import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:net';

const HOST = '127.0.0.1';
const LOWEST = 10_000;
const HIGHEST = 65_535;
const TRIES = 20;
const MACOS_RANGE = [49_152, HIGHEST] as const;

export async function listens(server: Server, port: number): Promise<void> {
  server.listen(port, HOST);
  await once(server, 'listening');
}

async function outgoing(): Promise<readonly [number, number]> {
  if (process.platform === 'darwin') return MACOS_RANGE;
  const [low, high] = (await readFile('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')).trim().split(/\s+/u).map(Number);
  return [low!, high!];
}

export async function listensApart(server: Server): Promise<void> {
  const [low, high] = await outgoing();
  const below = Math.max(0, low - LOWEST);
  const apart = below + HIGHEST - high;
  for (let tried = 0; apart > 0 && tried < TRIES; tried++) {
    const at = Math.floor(Math.random() * apart);
    try {
      return await listens(server, at < below ? LOWEST + at : high + 1 + at - below);
    } catch {}
  }
  await listens(server, 0);
}
