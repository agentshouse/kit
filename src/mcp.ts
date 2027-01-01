import { KIT_WIRE, KIT_WIRE_HEADER } from '@agentshouse/kit-wire';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ClientRequest, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { parseDocument } from 'yaml';
import { retryDelay } from './api.ts';
import { KIT_RELEASE } from './harnesses.ts';
import { carried, doubled, resent, retryAt, Unreached } from './hold.ts';
import { readEnrolment } from './home.ts';
import { operationId } from './operation.ts';
import { busyWait, namedWait, refusalOf, retryable, type Refusal } from './refusals.ts';
import { throughProxy } from './proxy.ts';

export interface Message {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export interface Forwarded {
  status: number;
  text: string;
  admits?: number;
}

export interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

const MCP_PROTOCOL_VERSION = '2026-07-28';

export const HELP_META_KEY = 'agents.house/help';
// A read the Kit makes for itself carries this, so House can tell it from a call someone made.
const KIT_READ_META_KEY = 'agents.house/kit-read';

export const UNREACHABLE = 'House is unreachable; call again in a minute';
export const UNCONNECTED = 'this computer has no House connection; run house login';
export const DISCONNECTED = 'House no longer accepts this computer; run house login';
const UNCONFIRMED = 'with no result; a write may or may not have taken effect, so read before you repeat it';
export const UNSENT = 'House is unreachable, so this call was not sent and nothing was written; send it again once House answers';
export const UNANSWERED = `the call to House ended ${UNCONFIRMED}`;

export const BUSY: ReadonlySet<string> = new Set(['house_overloaded', 'reading_paused']);
// A read House ran out of time for: it was not answered, and asking it again at once would take as long.
const RAN_OUT = 'read_deadline_exceeded';

// A minute of busy answers outlasts a burst of reads, and past it the read fails rather than hold its caller.
const BUSY_MS = 60_000;
// A wait House names grows at each busy answer up to this, so a House that stays busy is asked less and less.
const BUSY_WAIT_CAP_MS = 30_000;

// A read House still answered busy when its time was up.
export class StillBusy extends Error {}

export class Unsettled extends Error {
  readonly after: number | null;

  constructor(message: string, after: number | null = null) {
    super(message);
    this.after = after;
  }
}

// A read House ran out of its own time for.
export class RanOut extends Unsettled {}

export function rpc(method: string, params: Record<string, unknown>): Message {
  return { jsonrpc: '2.0', id: randomUUID(), method, params };
}

export interface Sending {
  operation?: string | null;
  named?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

export function ownCall(name: string, args: Record<string, unknown>): Message {
  return rpc('tools/call', { name, arguments: { ...args, long: true } });
}

export function kitRead(name: string, args: Record<string, unknown>): Message {
  const { params, ...message } = ownCall(name, args);
  return { ...message, params: { ...params, _meta: { [KIT_READ_META_KEY]: true } } };
}

export function mcpBody(message: Message, { operation = null, named = {} }: Sending = {}): string {
  const meta = message.params._meta as Record<string, unknown> | undefined;
  const help = meta?.[HELP_META_KEY];
  return JSON.stringify({
    ...message,
    params: {
      ...message.params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': { name: '@agentshouse/kit', version: KIT_RELEASE },
        'io.modelcontextprotocol/clientCapabilities': {},
        ...(help === undefined ? {} : { [HELP_META_KEY]: help }),
        ...(meta?.[KIT_READ_META_KEY] === true ? { [KIT_READ_META_KEY]: true } : {}),
        ...named,
        ...(operation === null ? {} : { 'agents.house/agent-operation': operation }),
      },
    },
  });
}

export async function callHouse(origin: string, credential: string, message: Message, sending: Sending = {}): Promise<Forwarded> {
  const tool = message.method === 'tools/call' ? String(message.params.name) : null;
  const answer = await carried(new URL('/', origin), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${credential}`,
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      'mcp-method': message.method,
      ...(tool === null ? {} : { 'mcp-name': tool }),
      [KIT_WIRE_HEADER]: KIT_WIRE,
    },
    body: mcpBody(message, sending),
    signal: sending.signal,
  });
  const admits = retryAt(answer.headers.get('retry-after'));
  const text = await answer.text().catch((error: unknown) => {
    throw error instanceof TypeError ? new Unreached(error) : error;
  });
  return { status: answer.status, text, ...(admits === null ? {} : { admits }) };
}

export function unconfirmed(status: number): string {
  return `House answered ${status} ${UNCONFIRMED}`;
}

export async function environmentCall(message: Message, operation = message.method === 'tools/call' ? operationId() : null): Promise<string> {
  const enrolment = await readEnrolment();
  if (enrolment === null) throw new Error(UNCONNECTED);
  throughProxy();
  const answer = await resent(null, () => callHouse(enrolment.house, enrolment.credential, message, { operation })).catch(() => {
    throw new Unsettled(UNREACHABLE);
  });
  if (answer.status === 200) return answer.text;
  if (answer.status === 401) throw new Error(DISCONNECTED);
  const refusal = refusalOf(answer.text)?.text ?? unconfirmed(answer.status);
  throw retryable(answer.text) === false ? new Error(refusal) : new Unsettled(refusal, namedWait(answer.text));
}

export function refusalIn(text: string, status: number): Refusal {
  return refusalOf(text) ?? { code: '', text: text === '' ? `House refused it with ${status}` : text, conflicts: [], detail: {} };
}

export function toolAnswer(forwarded: Forwarded): { text: string } | { refused: Refusal } {
  if (forwarded.status !== 200) return { refused: refusalIn(forwarded.text, forwarded.status) };
  const answer = JSON.parse(forwarded.text) as { result?: ToolResult; error?: { message: string } };
  if (answer.error !== undefined) return { refused: refusalIn(answer.error.message, forwarded.status) };
  const text = answer.result!.content.map((content) => content.text).join('\n');
  return answer.result!.isError === true ? { refused: refusalIn(text, forwarded.status) } : { text };
}

const waiting = new AsyncLocalStorage<() => void>();

export function saysWaiting(): void {
  waiting.getStore()?.();
}

export function heardWaiting<T>(response: ServerResponse, work: () => Promise<T>): Promise<T> {
  return waiting.run(() => {
    if (!response.headersSent) response.writeProcessing();
  }, work);
}

export function tellsWaiting(sent: ClientRequest): void {
  sent.once('information', () => process.stderr.write('house: House is busy; this waits and asks again\n'));
}

export async function readAgainWhileBusy(sent: () => Promise<Forwarded>, until = Date.now() + BUSY_MS): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const forwarded = await sent();
    const read = toolAnswer(forwarded);
    if (!('refused' in read)) return read.text;
    // An answer of the connection rather than of the read, that another try may mend, leaves the read unsettled.
    const answered = forwarded.status === 200 || read.refused.retryable === false;
    if (read.refused.code === RAN_OUT) throw new RanOut(read.refused.text);
    if (!BUSY.has(read.refused.code)) throw answered ? new Error(read.refused.text) : new Unsettled(read.refused.text);
    const named = busyWait(read.refused);
    const wait = named === null ? retryDelay(attempt) : Math.max(named, doubled(named, attempt, BUSY_WAIT_CAP_MS)) * (1 + Math.random() / 4);
    if (Date.now() + wait > until) throw new StillBusy(read.refused.text);
    saysWaiting();
    // A read House answered busy is sent again after the wait the answer names, doubled at each further one and up to a quarter more, else on the jittered curve, so the reads one busy moment refused do not return together.
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

export async function environmentTool(name: string, args: Record<string, unknown>, until?: number): Promise<string> {
  return readAgainWhileBusy(async () => ({ status: 200, text: await environmentCall(kitRead(name, args)) }), until);
}

export function answerDocument<T>(answer: string): T {
  const document = parseDocument(answer);
  if (document.errors.length > 0) throw new Error("House's answer could not be read");
  return document.toJS() as T;
}

export interface Page {
  next_cursor?: string;
}

export async function pagesOf<T extends Page>(read: (from: { cursor?: string }) => Promise<string>): Promise<T[]> {
  const pages: T[] = [];
  let cursor: string | undefined;
  do {
    const page = answerDocument<T>(await read(cursor === undefined ? {} : { cursor }));
    pages.push(page);
    cursor = page.next_cursor;
  } while (cursor !== undefined);
  return pages;
}
