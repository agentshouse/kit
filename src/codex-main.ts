#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { lines } from './lines.ts';

const KIT_ANSWER = '"house-kit-';
const SYNC = 'house-kit/sync';
const TURN = 'turn/start';
const SETTINGS = 'thread/settings/update';
const NOT_ALLOWED = 'is not in the allowed set';
const INVALID_REQUEST = -32600;
const NO_PLAN = 'an AFK chat never asks, so it has no Plan mode';

interface Request {
  id?: unknown;
  method?: unknown;
  params?: { approvalPolicy?: unknown; collaborationMode?: { mode?: unknown } | null };
}

interface Answer {
  id?: unknown;
  method?: unknown;
  error?: { message?: unknown };
}

function answerOf(line: string): Answer {
  try {
    const message = JSON.parse(line) as Answer;
    return message.method === undefined ? message : {};
  } catch {
    return {};
  }
}

function answersKit(line: string): boolean {
  if (!line.includes(KIT_ANSWER)) return false;
  const { id } = answerOf(line);
  return typeof id === 'string' && id.startsWith(KIT_ANSWER.slice(1));
}

const turns = new Map<unknown, Request>();
let limited = false;
let asksLeave = false;

function asCodexAllows(turn: Request): string {
  return `${JSON.stringify({ ...turn, params: { ...turn.params, approvalPolicy: undefined, approvalsReviewer: undefined, sandboxPolicy: undefined } })}\n`;
}

function toCodex(line: string): string | null {
  if (!line.includes(TURN) && !line.includes(SETTINGS)) return line;
  const request = JSON.parse(line) as Request;
  if (request.method === TURN) asksLeave = request.params?.approvalPolicy !== 'never';
  if (request.method === TURN && limited) return asCodexAllows(request);
  if (request.method === TURN) turns.set(request.id, request);
  if (!afk || request.method !== SETTINGS || request.params?.collaborationMode?.mode !== 'plan') return line;
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: INVALID_REQUEST, message: NO_PLAN } })}\n`);
  return null;
}

function refusesFullAccess(line: string): boolean {
  if (turns.size === 0) return false;
  const { id, error } = answerOf(line);
  const turn = turns.get(id);
  turns.delete(id);
  if (turn === undefined || !String(error?.message).includes(NOT_ALLOWED)) return false;
  limited = true;
  codex.stdin.write(asCodexAllows(turn));
  return true;
}

interface Said {
  method?: unknown;
  params?: {
    threadId: string;
    turn?: { status: string };
    item?: { type: string; agentThreadId?: string; agentPath?: string; receiverThreadIds?: string[] };
  };
}

const ROOT = /^\/?root\/?$/;
const SUBAGENTS = /"(?:turn\/started|turn\/completed|subAgentActivity|collabAgentToolCall)"/;

const chats = new Set<string>();
const helpers = new Set<string>();
const working = new Map<string, object>();

function startedIn(thread: string, started: string[]): void {
  for (const helper of started) helpers.add(helper);
  if (started.length > 0 && !helpers.has(thread)) chats.add(thread);
}

// The adapter answers a prompt only once every sub-agent has ended, and holds the next prompt until then. So at the end of a chat's answer it is told that those still at work have ended too, and the Kit reads them on from Codex's own stream. Where Codex asks for leave the adapter is told nothing, since it would refuse what an ended sub-agent asks.
function endedForAdapter(line: string): string[] {
  if (!SUBAGENTS.test(line)) return [];
  const { method, params } = JSON.parse(line) as Said;
  if (params === undefined) return [];
  const { threadId, turn, item } = params;
  if (item?.type === 'subAgentActivity' && !ROOT.test(item.agentPath!)) startedIn(threadId, [item.agentThreadId!]);
  if (item?.type === 'collabAgentToolCall') startedIn(threadId, item.receiverThreadIds!);
  if (method === 'turn/started') working.set(threadId, turn!);
  if (method !== 'turn/completed') return [];
  working.delete(threadId);
  if (limited || asksLeave || !chats.has(threadId) || turn!.status !== 'completed') return [];
  return [...working].flatMap(([helper, held]) =>
    helpers.has(helper) ? [`${JSON.stringify({ jsonrpc: '2.0', method, params: { threadId: helper, turn: { ...held, status: 'completed' } } })}\n`] : [],
  );
}

const args = process.argv.slice(2);
const serving = args[0] === 'app-server';
const afk = process.env.HOUSE_KIT_AFK === '1' && serving;
const codex = spawn(process.env.HOUSE_KIT_CODEX!, args, { stdio: ['pipe', 'pipe', 'inherit'] });
const stream = serving ? connect(process.env.HOUSE_KIT_CODEX_STREAM!) : null;
stream?.on('error', () => undefined);

process.stdin.setEncoding('utf8').on(
  'data',
  lines((line) => {
    const passed = serving ? toCodex(line) : line;
    if (passed !== null) codex.stdin.write(passed);
  }),
);
process.stdin.on('end', () => codex.stdin.end());
stream?.setEncoding('utf8').on(
  'data',
  lines((line) => {
    const message = JSON.parse(line) as { id: string; method: string };
    if (message.method === SYNC) stream!.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`);
    else codex.stdin.write(line);
  }),
);
codex.stdout.setEncoding('utf8').on(
  'data',
  lines((line) => {
    if (refusesFullAccess(line)) return;
    stream?.write(line);
    if (answersKit(line) || process.stdout.write([line, ...(serving ? endedForAdapter(line) : [])].join(''))) return;
    codex.stdout.pause();
    process.stdout.once('drain', () => codex.stdout.resume());
  }),
);
codex.stdin.on('error', () => undefined);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => codex.kill(signal));
codex.on('exit', (code, signal) => {
  if (signal === null) process.exit(code ?? 1);
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
});
