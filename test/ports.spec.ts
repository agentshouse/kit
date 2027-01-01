import { readFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import { listensApart } from '../src/ports.ts';

async function apart(): Promise<number> {
  const server = createServer();
  onTestFinished(() => void server.close());
  await listensApart(server);
  return (server.address() as AddressInfo).port;
}

it('takes another port outside the range of outgoing connections where one it would take is held', async () => {
  const [low, high] = (await readFile('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')).trim().split(/\s+/u).map(Number) as [number, number];
  const drawn = vi.spyOn(Math, 'random').mockReturnValue(0.4);
  onTestFinished(() => drawn.mockRestore());
  const first = await apart();
  drawn.mockReturnValueOnce(0.4).mockReturnValue(0.6);

  const second = await apart();

  expect(second).not.toBe(first);
  for (const port of [first, second]) expect(port < low || port > high, `${port} is between ${low} and ${high}`).toBe(true);
});
