import { existsSync } from 'node:fs';
import { join } from 'node:path';

const held = join(process.env.HOME ?? '/tmp', '.agents', 'house', 'held-kills');
const kill = process.kill.bind(process);

process.kill = ((pid: number, signal?: string | number) => {
  if (signal !== 'SIGKILL' || pid === process.pid || !existsSync(held)) return kill(pid, signal);
  // Twenty milliseconds kills a held harness as soon as the spec removes its file.
  const waiting = setInterval(() => {
    if (existsSync(held)) return;
    clearInterval(waiting);
    try {
      kill(pid, signal);
    } catch {}
  }, 20);
  return true;
}) as typeof process.kill;
