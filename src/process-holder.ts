#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { chmodSync, openSync, readSync, rmSync, writeSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { HOLDER_INTERFACE, type HarnessEnd } from './holder-interface.ts';
import { lines } from './lines.ts';

const CHUNK_BYTES = 1 << 16;

const [socketPath, logPath, command, ...args] = process.argv.slice(2) as [string, string, string, ...string[]];
const log = openSync(logPath, 'wx+', 0o600);
const following = new Set<() => void>();
let size = 0;
let ended = false;

function append(line: string): void {
  const bytes = Buffer.from(`${line}\n`);
  for (let written = 0; written < bytes.length; ) written += writeSync(log, bytes, written, bytes.length - written, size + written);
  size += bytes.length;
  for (const follow of following) follow();
}

function wrote(kind: string): (line: string) => void {
  return (line) => {
    if (!ended) append(`${kind}${Date.now()} ${line.slice(0, -1)}`);
  };
}

function end(how: HarnessEnd): void {
  if (ended) return;
  append(`x${Date.now()} ${JSON.stringify(how)}`);
  ended = true;
}

append(JSON.stringify({ interface: HOLDER_INTERFACE }));

const server = createServer((kit) => serve(kit));
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600);
  const harness = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  harness.on('error', (error) => end({ unstarted: error.message }));
  harness.on('exit', (code, signal) => end({ exited: code ?? signal! }));
  harness.stdin.on('error', () => undefined);
  harness.stdout.setEncoding('utf8').on('data', lines(wrote('<')));
  harness.stderr.setEncoding('utf8').on('data', lines(wrote('!')));
  written = (message) => harness.stdin.write(`${message}\n`);
  process.send!('listening');
  process.disconnect();
});

let written: (message: string) => void;

function serve(kit: Socket): void {
  let sent = 0;
  let full = false;
  const follow = () => {
    while (!full && sent < size) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - sent));
      const read = readSync(log, chunk, 0, chunk.length, sent);
      sent += read;
      full = !kit.write(chunk.subarray(0, read));
    }
  };
  following.add(follow);
  kit.on('drain', () => {
    full = false;
    follow();
  });
  kit.on('error', () => undefined);
  kit.on('close', () => following.delete(follow));
  kit.setEncoding('utf8').on('data', lines((line) => take(line.slice(0, -1))));
  follow();
}

function take(frame: string): void {
  if (frame === 'x') {
    rmSync(logPath, { force: true });
    rmSync(socketPath, { force: true });
    process.exit(0);
  }
  if (ended) return;
  const kind = frame[0];
  const message = frame.slice(frame.indexOf(' ') + 1);
  const acted = frame.slice(1, frame.indexOf(' '));
  const logged = kind === '*' ? JSON.stringify({ jsonrpc: '2.0', id: (JSON.parse(message) as { id: unknown }).id }) : message;
  append(`${kind === 'n' ? 'n' : '>'}${Date.now()} ${acted} ${logged}`);
  if (kind !== 'n') written(message);
}
