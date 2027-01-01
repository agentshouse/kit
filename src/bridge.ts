import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { FUNCTION_RUN_META_KEY, SESSION_GIT_HEADER, SESSION_META_KEY } from '@agentshouse/kit-wire';
import { parse } from 'yaml';
import { finalRefusal, HouseRefusal, resendDelay, retrying } from './api.ts';
import { loginPath } from './harnesses.ts';
import { ASIDE_PATH, BASES_PATH, changedPaths, DEFAULT_MAX_SIZE, UPDATE_PATH, withLines, writtenLines, type Caller, type Change, type LocalCopies, type Updating, type Upload } from './copies.ts';
import { roomInstructions, revisionInfo, versionPath } from './files.ts';
import { installedHouse } from './placement.ts';
import { answered, carried, held, judgement, UNANSWERED_WAITS_MS, unsent, type Answer, type Pass } from './hold.ts';
import { readEnrolment, socketDirectory } from './home.ts';
import { callHouse, heardWaiting, kitRead, mcpBody, ownCall, readAgainWhileBusy, refusalIn, toolAnswer, UNANSWERED, UNCONNECTED, UNREACHABLE, UNSENT, Unsettled, type Forwarded, type Message, type ToolResult } from './mcp.ts';
import { operationId } from './operation.ts';
import { namedWait, REFUSAL_HEADER, refusalOf, retryable, type Refusal } from './refusals.ts';
import { listens, listensApart } from './ports.ts';
import type { RunWaits } from './run-waits.ts';
import { WAIT_PATH } from './agent-run.ts';
import { BRIDGE_RETURNS, NAMED_OPERATIONS, OPERATION_HEADER } from './bridge-wait.ts';

interface BridgePlace {
  socket: string;
  port: number;
  secret: string;
}

export interface Bridge {
  env: Record<string, string>;
  place: BridgePlace;
  caller: Caller;
  tool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): void;
}

interface Holder {
  key: string;
  agentSession: string | null;
  named: Record<string, string>;
  git: Record<string, string>;
  path: string | null;
}

const MCP_REQUEST_BYTES = 4_000_000;

const open = new Set<Bridge>();

const ENVIRONMENT: Holder = { key: 'owner', agentSession: null, named: {}, git: {}, path: null };

export async function received(request: IncomingMessage): Promise<string> {
  let text = '';
  request.setEncoding('utf8');
  for await (const chunk of request) text += chunk;
  return text;
}

function relay(request: IncomingMessage, response: ServerResponse, house: URL, called?: { headers: Record<string, string>; pass: Pass }): void {
  let settled = called === undefined;
  const settle = (answer: Answer | null) => {
    if (!settled) answered(called!.pass, answer);
    settled = true;
  };
  const send = house.protocol === 'https:' ? httpsRequest : httpRequest;
  const forwarded = send(
    house,
    {
      method: request.method,
      headers: { ...request.headers, host: house.host, ...called?.headers },
    },
    (answer) => {
      const status = answer.statusCode!;
      const refusal = answer.headers[REFUSAL_HEADER];
      settle(judgement(status, answer.headers['retry-after'] ?? null, typeof refusal === 'string' ? refusal : null));
      response.writeHead(status, answer.headers);
      answer.pipe(response);
    },
  );
  forwarded.on('error', () => {
    settle(null);
    response.destroy();
  });
  request.pipe(forwarded);
}

function basic(password: string): string {
  return `Basic ${Buffer.from(`house:${password}`).toString('base64')}`;
}

function same(given: string | undefined, kept: string): boolean {
  const [one, other] = [given ?? '', kept].map((text) => createHash('sha256').update(text).digest());
  return timingSafeEqual(one!, other!);
}

function pendingSeconds(forwarded: Forwarded): number | null {
  if (forwarded.status !== 200) return null;
  const { result } = JSON.parse(forwarded.text) as { result?: ToolResult };
  if (result === undefined || result.isError === true) return null;
  const text = result.content.map((content) => content.text).join('\n');
  if (!text.startsWith('{"pending":')) return null;
  const seconds = (JSON.parse(text) as { pending: { retry_after?: unknown } }).pending.retry_after;
  return typeof seconds === 'number' ? seconds : null;
}

function resendAfter(forwarded: Forwarded | null, attempt: number): number | null {
  if (forwarded === null) return resendDelay(null, attempt);
  if (forwarded.status === 401) return null;
  if (forwarded.status !== 200) {
    return retryable(forwarded.text) === false ? null : (namedWait(forwarded.text) ?? resendDelay(null, attempt));
  }
  const seconds = pendingSeconds(forwarded);
  return seconds === null ? null : seconds * 1000;
}

function agentSessionHolder(agentSessionId: string, path: string | null): Holder {
  return {
    key: `conversation:${agentSessionId}`,
    agentSession: agentSessionId,
    named: { [SESSION_META_KEY]: agentSessionId },
    git: { [SESSION_GIT_HEADER]: agentSessionId },
    path,
  };
}

export function closeBridges(): void {
  for (const bridge of open) bridge.close();
}

export async function openBridge(copies: LocalCopies, waits: RunWaits, agentSessionId: string): Promise<Bridge> {
  return bridgeFor(copies, waits, agentSessionHolder(agentSessionId, [dirname(installedHouse()), dirname(process.execPath), await loginPath()].join(delimiter)));
}

export async function openBridgeAgain(copies: LocalCopies, waits: RunWaits, agentSessionId: string, place: BridgePlace): Promise<Bridge> {
  await rm(place.socket, { force: true });
  return bridgeFor(copies, waits, agentSessionHolder(agentSessionId, null), place);
}

export function openRunBridge(copies: LocalCopies, waits: RunWaits, run: string): Promise<Bridge> {
  return bridgeFor(copies, waits, { key: `function-run:${run}`, agentSession: null, named: { [FUNCTION_RUN_META_KEY]: run }, git: {}, path: null });
}

export async function environmentWrite(copies: LocalCopies | null, updating: Updating): Promise<Forwarded> {
  const enrolment = await readEnrolment();
  if (enrolment === null) throw new Error(UNCONNECTED);
  return written(labelled(ENVIRONMENT, enrolment.house, enrolment.credential, null), copies, updating);
}

async function written({ caller, write }: Labelled, copies: LocalCopies | null, { message, bases }: Updating, operation = operationId()): Promise<Forwarded> {
  if (copies === null) {
    const forwarded = await write(message, operation);
    return withLines(forwarded, writtenLines(message, forwarded));
  }
  // Two terminals of one person look alike to Kit, so a call outside a Session and a run names no writer.
  const by = caller.key === ENVIRONMENT.key ? null : caller.key;
  const based = await copies.based(message, bases);
  const before = await copies.recorded(based);
  const replaced = await copies.replacing(message, based, by);
  const forwarded = await write(based, operation);
  copies.wrote(based, forwarded, by);
  const answer = await copies.updated(based, forwarded, before);
  return withLines(answer, writtenLines(based, forwarded, replaced));
}

interface Labelled {
  caller: Caller;
  forward(text: string, operation?: string): Promise<Forwarded>;
  write: Sends;
}

type Sends = (message: Message, operation: string) => Promise<Forwarded>;

function labelled(holder: Holder, origin: string, credential: string, closed: AbortSignal | null): Labelled {
  const { named } = holder;
  const sent = (message: Message, operation: string | null): Promise<Forwarded> =>
    callHouse(origin, credential, message, { operation, named, ...(closed === null ? {} : { signal: closed }) });

  const send = async (message: Message, operation: string | null, until?: number): Promise<Forwarded> => {
    if (operation === null) return sent(message, null);
    for (let attempt = 0; ; attempt++) {
      const forwarded = await sent(message, operation).catch((error: unknown) => {
        if (closed === null || closed.aborted) throw error;
        return null;
      });
      const after = resendAfter(forwarded, attempt);
      if (after === null) return forwarded!;
      // A read a pass gives a time is not sent again past it; every other call keeps being sent.
      if (until !== undefined && Date.now() + after > until) throw forwarded === null ? new Unsettled(UNREACHABLE) : new Unsettled(refusalIn(forwarded.text, forwarded.status).text, namedWait(forwarded.text));
      // A Tool call House did not settle is sent again after the wait House names for a refused or a pending one, else on the jittered curve.
      await delay(after, undefined, closed === null ? undefined : { signal: closed });
    }
  };

  const write: Sends = async (message, operation) => {
    const { changes, ...rest } = message.params.arguments as { changes?: Change[]; mount?: unknown };
    const inline = holder.agentSession === null || !Array.isArray(changes) || rest.mount !== undefined;
    if (inline || Buffer.byteLength(mcpBody(message, { operation, named })) <= MCP_REQUEST_BYTES) return writing(message, operation);
    const upload = await staged(operation, changes, writing).catch((error: unknown) => {
      throw closed?.aborted === true ? error : new Error(UNSENT);
    });
    if ('refused' in upload) {
      const result: ToolResult = { isError: true, content: [{ type: 'text', text: upload.refused.text }] };
      return { status: 200, text: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) };
    }
    return writing({ ...message, params: { ...message.params, arguments: { ...rest, paths: changedPaths(changes), upload } } }, operation);
  };

  const writing: Sends = async (message, operation) => {
    let uncertain = false;
    for (let attempt = 0; ; attempt++) {
      const forwarded = await sent(message, operation).catch((error: unknown) => {
        if (closed?.aborted === true) throw error;
        if (!uncertain && unsent(error)) throw new Error(UNSENT);
        return null;
      });
      const unanswered = forwarded === null || (forwarded.status >= 500 && refusalOf(forwarded.text) === null);
      uncertain ||= unanswered;
      const after = closed === null ? (unanswered ? UNANSWERED_WAITS_MS[attempt] : undefined) : resendAfter(forwarded, attempt);
      if (after === undefined || after === null) {
        if (forwarded === null) throw new Error(UNANSWERED);
        return forwarded;
      }
      // A write whose answer was lost is sent again as the same operation: in a Session as every Tool call is, on the jittered curve until House answers, and outside one three times within four seconds, since nobody but the command holds it.
      await delay(after, undefined, closed === null ? undefined : { signal: closed });
    }
  };

  const staged = async (operation: string, changes: Change[], sends: Sends = send): Promise<Upload | { refused: Refusal }> => {
    const bytes = Buffer.from(JSON.stringify({ changes }));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const prepared = toolAnswer(
      await sends(
        ownCall('update', { op: 'stage', paths: changedPaths(changes), bytes: bytes.length, sha256 }),
        operation,
      ),
    );
    if ('refused' in prepared) return prepared;
    const { transfer } = parse(prepared.text) as { transfer: { url: string; operation: string } };
    let text: string;
    try {
      text = await retrying(async () => {
        const posted = await carried(transfer.url, {
          method: 'POST',
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: Buffer.concat([Buffer.from(`${transfer.operation}\n`), bytes]),
          ...(closed === null ? {} : { signal: closed }),
        });
        const answer = await posted.text();
        if (!posted.ok) throw new HouseRefusal('/', posted.status, answer);
        return answer;
      }, closed ?? undefined);
    } catch (error) {
      if (!finalRefusal(error)) throw error;
      return { refused: refusalIn(error.text, error.status) };
    }
    const held = (JSON.parse(text) as { transfer: { url: string; operation: string } }).transfer;
    return { url: held.url, operation: held.operation, bytes: bytes.length, sha256 };
  };

  const forward = (text: string, operation = operationId()): Promise<Forwarded> => {
    const message = JSON.parse(text) as Message;
    return send(message, message.method === 'tools/call' ? operation : null);
  };

  const info = (args: Record<string, unknown>, until?: number): Promise<string> => readAgainWhileBusy(() => send(kitRead('info', args), operationId(), until), until);

  const caller: Caller = {
    key: holder.key,
    revision: (handle, revision) => revisionInfo(info, handle, revision),
    located: (handle, revision) => versionPath(info, handle, revision),
    instructions: (root, until) => roomInstructions((args) => info(args, until), root),
  };
  return { caller, forward, write };
}

async function bridgeFor(copies: LocalCopies, waits: RunWaits, holder: Holder, again?: BridgePlace): Promise<Bridge> {
  const { path } = holder;
  const { house: origin, credential } = (await readEnrolment())!;

  const closed = new AbortController();
  const label = labelled(holder, origin, credential, closed.signal);
  const { caller, forward } = label;

  const local = async (path: string, text: string, operation?: string): Promise<Forwarded> => {
    if (path === '/copy/download') {
      const { attachments = false, max_size: maxSize = DEFAULT_MAX_SIZE, under } = JSON.parse(text) as { attachments?: boolean; max_size?: number; under?: string };
      return { status: 200, text: JSON.stringify(await copies.download(caller, { attachments, maxSize, under })) };
    }
    if (path === ASIDE_PATH) return { status: 200, text: JSON.stringify({ line: await copies.asideTold(JSON.parse(text)) }) };
    if (path === BASES_PATH) return { status: 200, text: JSON.stringify(await copies.bases(JSON.parse(text))) };
    if (path === UPDATE_PATH) return written(label, copies, JSON.parse(text) as Updating, operation);
    if (path !== '/') return { status: 404, text: '' };
    return forward(text, operation);
  };

  const socketPath = again?.socket ?? join(socketDirectory(), `${randomUUID()}.sock`);
  const calls = createServer(async (request, response) => {
    try {
      const path = request.url ?? '';
      if (URL.canParse(path)) {
        relay(request, response, new URL(path));
        return;
      }
      if (path === WAIT_PATH) {
        await waits.serve(holder.agentSession, request, response);
        return;
      }
      const text = await received(request);
      const operation = request.headers[OPERATION_HEADER] as string | undefined;
      const answered = await heardWaiting(response, () => local(path, text, operation));
      response.writeHead(answered.status, { 'content-type': 'application/json' }).end(answered.text);
    } catch (error) {
      if (error instanceof HouseRefusal) {
        response.writeHead(error.status, { 'content-type': 'application/json' }).end(error.text);
        return;
      }
      const verb = request.url === '/copy/download' || request.url === UPDATE_PATH;
      response.writeHead(502).end(verb && error instanceof Error ? error.message : UNREACHABLE);
    }
  });
  calls.listen(socketPath);
  await once(calls, 'listening');

  const app = new URL('/app/', origin).href;
  const presented = { ...holder.git, authorization: basic(credential) };
  const secret = again?.secret ?? randomBytes(32).toString('hex');
  const git = createServer(async (request, response) => {
    const { host, origin: page, authorization } = request.headers;
    if (page !== undefined || host !== address || !same(authorization, basic(secret))) {
      response.writeHead(403).end();
      return;
    }
    const target = new URL(request.url ?? '', app);
    if (!target.href.startsWith(app)) {
      response.writeHead(404).end();
      return;
    }
    relay(request, response, target, { headers: presented, pass: await held() });
  });
  await (again === undefined ? listensApart(git) : listens(git, again.port)).catch((error: unknown) => {
    calls.close();
    throw error;
  });
  const { port } = git.address() as AddressInfo;
  const address = `127.0.0.1:${port}`;
  const proxy = `http://${address}`;

  const bridge: Bridge = {
    env: {
      HOUSE_BRIDGE: socketPath,
      ...(holder.agentSession === null ? {} : { [BRIDGE_RETURNS]: NAMED_OPERATIONS }),
      ...(path === null ? {} : { PATH: path }),
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: `url.${proxy}/app/.insteadOf`,
      GIT_CONFIG_VALUE_0: app,
      GIT_CONFIG_KEY_1: `http.${proxy}/.extraHeader`,
      GIT_CONFIG_VALUE_1: `Authorization: ${basic(secret)}`,
      GIT_CONFIG_KEY_2: 'safe.bareRepository',
      GIT_CONFIG_VALUE_2: 'explicit',
    },
    place: { socket: socketPath, port, secret },
    caller,
    tool: async (name, args) => {
      const forwarded = await forward(JSON.stringify(ownCall(name, args)));
      if (forwarded.status !== 200) throw new Error(`House refused ${name} with ${forwarded.status}: ${forwarded.text}`);
      const answer = JSON.parse(forwarded.text) as { result?: ToolResult; error?: { message: string } };
      if (answer.error !== undefined) throw new Error(`House refused ${name}: ${answer.error.message}`);
      return answer.result!;
    },
    close: () => {
      open.delete(bridge);
      closed.abort();
      calls.close();
      calls.closeAllConnections();
      git.close();
      git.closeAllConnections();
    },
  };
  open.add(bridge);
  return bridge;
}
