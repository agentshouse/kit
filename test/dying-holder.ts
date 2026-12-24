import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';

const [socketPath, logPath] = process.argv.slice(2) as [string, string];
const [first] = readFileSync(logPath, 'utf8').split('\n');

rmSync(socketPath);
createServer((kit) => {
  kit.write(`${first}\n`);
  // Half a second leaves the Kit the time to find the process that listens before it ends.
  setTimeout(() => process.exit(0), 500);
}).listen(socketPath, () => process.stdout.write('listening'));
