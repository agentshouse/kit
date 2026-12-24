#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, openSync, readSync, rmSync, writeSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import type { HarnessEnd } from './holder-interface.ts';
import { lines } from './lines.ts';

const CHUNK_BYTES = 1 << 16;

const [streamPath, socketPath, logPath, command, ...args] = process.argv.slice(2) as [string, string, string, string, ...string[]];
const log = openSync(logPath, 'wx+', 0o600);
const following = new Set<() => void>();
let size = 0;
let ended = false;
let stream: Socket | null = null;

function append(line: string): void {
  const bytes = Buffer.from(`${line}\n`);
  for (let written = 0; written < bytes.length; ) written += writeSync(log, bytes, written, bytes.length - written, size + written);
  size += bytes.length;
  for (const follow of following) follow();
}

function came(kind: string, text = ''): void {
  if (!ended) append(`${kind}${Date.now()} ${text}`);
}

function wrote(kind: string): (chunk: string) => void {
  return lines((line) => came(kind, line.slice(0, -1)));
}

function end(how: HarnessEnd): void {
  if (ended) return;
  append(`x${Date.now()} ${JSON.stringify(how)}`);
  ended = true;
}

async function listens(path: string, connected: (socket: Socket) => void): Promise<void> {
  await once(createServer(connected).listen(path), 'listening');
  chmodSync(path, 0o600);
}

if (streamPath !== '') await listens(streamPath, streams);
await listens(socketPath, serve);
const harness = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
harness.on('error', (error) => end({ unstarted: error.message }));
harness.on('exit', (code, signal) => end({ exited: code ?? signal! }));
harness.stdin.on('error', () => undefined);
harness.stdout.setEncoding('utf8').on('data', wrote('<'));
harness.stderr.setEncoding('utf8').on('data', wrote('!'));
process.send!('listening');
process.disconnect();

function streams(launcher: Socket): void {
  stream = launcher;
  came('o');
  launcher.on('error', () => undefined);
  launcher.on('close', () => came('c'));
  launcher.setEncoding('utf8').on('data', wrote('('));
}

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
    for (const path of [streamPath, socketPath, logPath]) if (path !== '') rmSync(path, { force: true });
    process.exit(0);
  }
  if (ended) return;
  const kind = frame[0]!;
  const message = frame.slice(frame.indexOf(' ') + 1);
  const acted = frame.slice(1, frame.indexOf(' '));
  const logged = kind === '*' ? JSON.stringify({ jsonrpc: '2.0', id: (JSON.parse(message) as { id: unknown }).id }) : message;
  append(`${kind === '*' ? '>' : kind}${Date.now()} ${acted} ${logged}`);
  if (kind === ')') stream?.write(`${message}\n`);
  else if (kind !== 'n') harness.stdin.write(`${message}\n`);
}
