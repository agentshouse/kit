import { DESIRED_AGENT_ROUTE, DESIRED_AGENTS, HOUSE_ONE_WAY_CALLS, KIT_ACTS, KIT_CALLS, KIT_DOOR_ACTS, KIT_ONE_WAY_CALLS, type HouseOneWayCall, type KitCall } from '@agentshouse/kit-wire';
import { KIT_DOOR_ARGUMENTS, KIT_TOOL_ARGUMENTS, KIT_TOOLS } from '@agentshouse/kit-wire/arguments';
import { spawnSync } from 'node:child_process';
import { createReadStream, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { onTestFinished } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ZodType } from 'zod';

export interface Received {
  method: string;
  path: string;
  params: Record<string, string>;
  headers: IncomingHttpHeaders;
  body: unknown;
  port: number;
  at: number;
}

export interface Answer {
  status?: number;
  body?: unknown;
  bytes?: { type: string; content: Buffer | string };
  headers?: Record<string, string>;
  file?: string;
  partial?: Buffer;
  cut?: boolean;
  drop?: boolean;
}

export type Route = (request: Received) => Answer | Promise<Answer>;

export function idOf(received: Received, field: string): string {
  return (received.body as Record<string, string>)[field]!;
}

export function without(received: Received, ...fields: string[]): unknown {
  return Object.fromEntries(Object.entries(received.body as Record<string, unknown>).filter(([key]) => !fields.includes(key)));
}

export interface KitConnection {
  at: number;
  headers: IncomingHttpHeaders;
  protocol: string;
  oneWayCalls: Record<string, unknown>[];
  transport: WebSocket;
  send(frame: HouseOneWayCall | KitCall): void;
  close(code: number, reason: string): void;
}

export interface Certificate {
  key: string;
  cert: string;
  path: string;
}

export interface Proxy {
  origin: string;
  tunnels: string[];
  carried(received: { port: number }): boolean;
}

export function variables(proxy: Proxy): Record<string, string> {
  return { HTTPS_PROXY: proxy.origin, HTTP_PROXY: proxy.origin, https_proxy: proxy.origin, http_proxy: proxy.origin };
}

export interface House {
  origin: string;
  requests: Received[];
  refused: string[];
  connections: KitConnection[];
  route(method: string, path: string, handler: Route): void;
  refuseKit(answer: Answer | null): void;
  holdConnections(): () => void;
  leave(): Promise<() => Promise<void>>;
}

function matched(pattern: string, path: string): Record<string, string> | null {
  const expected = pattern.split('/');
  const actual = path.split('/');
  if (expected.length !== actual.length) return null;
  const params: Record<string, string> = {};
  for (const [index, segment] of expected.entries()) {
    if (segment.startsWith(':')) params[segment.slice(1)] = decodeURIComponent(actual[index]!);
    else if (segment !== actual[index]) return null;
  }
  return params;
}

const DOOR = '/kit/door/';

const KIT_TOOL = /^\/kit\/[a-z_]+$/u;

function routedAct(path: string, body: unknown): { readonly path: string; readonly body: unknown } {
  if (!KIT_TOOL.test(path) || body === null) return { path, body };
  const { op, ...request } = body as { readonly op?: unknown };
  return typeof op === 'string' ? { path: `${path}.${op}`, body: request } : { path, body };
}

function published<Name extends string>(names: readonly Name[], shapes: Readonly<Partial<Record<Name, ZodType>>>): ReadonlyMap<string, ZodType> {
  return new Map(
    names.map((name) => {
      const shape = shapes[name];
      if (shape === undefined) throw new Error(`@agentshouse/kit-wire publishes no arguments for ${name}; pin a kit-wire packed with House's argument shapes`);
      return [name, shape];
    }),
  );
}

const DOOR_ARGUMENTS = published(KIT_DOOR_ACTS, KIT_DOOR_ARGUMENTS);

const TOOL_ARGUMENTS = published(KIT_TOOLS, KIT_TOOL_ARGUMENTS);

interface ToolCall {
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown };
}

const KIT_ACT_DECLARATIONS: Readonly<Record<string, { readonly ids: readonly string[]; readonly body: ZodType }>> = KIT_ACTS;

function invalidRequest(message: string): Answer {
  return { status: 400, body: { error: { code: 'invalid_request', message, retryable: false } } };
}

function shapeOf(declared: ZodType): Record<string, ZodType> | undefined {
  return (declared as { shape?: Record<string, ZodType> }).shape;
}

function shapesOf(declared: ZodType): Record<string, ZodType>[] {
  const { options } = declared as { options?: ZodType[] };
  return options === undefined ? [shapeOf(declared)!] : options.flatMap(shapesOf);
}

function refusedNames(name: string, fields: readonly string[], shape: Record<string, ZodType>): string | null {
  const unknown = fields.filter((field) => !Object.hasOwn(shape, field));
  const missing = Object.keys(shape).filter((field) => !fields.includes(field) && !shape[field]!.safeParse(undefined).success);
  const said = [...(unknown.length === 0 ? [] : [`names no ${unknown.join(', ')}`]), ...(missing.length === 0 ? [] : [`needs ${missing.join(', ')}`])];
  return said.length === 0 ? null : `${name} ${said.join(' and ')}`;
}

function refusedActNames(path: string, body: unknown): Answer | null {
  const name = path.slice('/kit/'.length);
  if (!path.startsWith('/kit/') || !Object.hasOwn(KIT_ACT_DECLARATIONS, name)) return null;
  const { ids, body: declared } = KIT_ACT_DECLARATIONS[name]!;
  const shape = shapeOf(declared);
  if (shape === undefined) return null;
  const { operation_id: _operation, ...given } = (body ?? {}) as Record<string, unknown>;
  const refused = refusedNames(name, Object.keys(given).filter((field) => !ids.includes(field)), shape);
  return refused === null ? null : invalidRequest(refused);
}

function sentFields(value: object): string[] {
  return Object.keys(JSON.parse(JSON.stringify(value)) as object);
}

const SENT_CALLS: Readonly<Record<string, ZodType>> = KIT_CALLS;

const SENT_ONE_WAY_CALLS: Readonly<Record<string, ZodType>> = HOUSE_ONE_WAY_CALLS;

const TAKEN_ONE_WAY_CALLS: Readonly<Record<string, ZodType>> = KIT_ONE_WAY_CALLS;

function refusedOneWayCall(declared: Readonly<Record<string, ZodType>>, frame: Record<string, unknown>): string | null {
  const type = String(frame.type);
  if (!Object.hasOwn(declared, type)) return null;
  const refusals = shapesOf(declared[type]!).map((shape) => refusedNames(`the ${type} call`, sentFields(frame), shape));
  return refusals.includes(null) ? null : refusals.join(' or ');
}

function refusedCall(frame: HouseOneWayCall | KitCall): string | null {
  if (frame.type !== 'input') return refusedOneWayCall(SENT_ONE_WAY_CALLS, frame as unknown as Record<string, unknown>);
  if (!Object.hasOwn(SENT_CALLS, frame.kind)) return null;
  return refusedNames(`the ${frame.kind} call`, sentFields(frame), shapeOf(SENT_CALLS[frame.kind]!)!);
}

function refusedAnswer({ path }: Received, answer: Answer): string | null {
  if (path !== '/kit/agents/desired/list' || (answer.status ?? 200) !== 200 || typeof answer.body !== 'object' || answer.body === null) return null;
  const listed = refusedNames('agents/desired/list', sentFields(answer.body), DESIRED_AGENTS.shape);
  if (listed !== null) return listed;
  const { routes } = answer.body as { routes: object[] };
  return routes.map((route) => refusedNames('the route', sentFields(route), DESIRED_AGENT_ROUTE.shape)).find((refused) => refused !== null) ?? null;
}

function refusedArguments({ method, path, body }: Received): Answer | null {
  if (method !== 'POST') return null;
  const act = refusedActNames(path, body);
  if (act !== null) return act;
  if (path.startsWith(DOOR)) {
    const parsed = DOOR_ARGUMENTS.get(path.slice(DOOR.length))?.safeParse(body ?? {});
    if (parsed === undefined || parsed.success) return null;
    return invalidRequest(parsed.error.message);
  }
  const call = body as ToolCall | null;
  if (path !== '/' || call?.method !== 'tools/call') return null;
  const { long, ...rest } = (call.params?.arguments ?? {}) as Record<string, unknown>;
  const parsed = TOOL_ARGUMENTS.get(String(call.params?.name))?.safeParse(typeof long === 'boolean' ? rest : (call.params?.arguments ?? {}));
  if (parsed === undefined || parsed.success) return null;
  const text = `invalid_arguments: ${parsed.error.issues.map((issue) => issue.message).join('\n')}\n`;
  return { body: { jsonrpc: '2.0', id: call.id, result: { isError: true, content: [{ type: 'text', text }] } } };
}

function bodyOf(chunks: Buffer[], type: string | undefined): unknown {
  const bytes = Buffer.concat(chunks);
  if (bytes.length === 0) return null;
  return type?.startsWith('application/json') ? JSON.parse(bytes.toString('utf8')) : bytes;
}

let issued: Certificate | null = null;

export function certificate(): Certificate {
  if (issued !== null) return issued;
  const directory = mkdtempSync(join(tmpdir(), 'kit-tls-'));
  const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
  const made = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=house', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ]);
  if (made.status !== 0) throw new Error(`openssl did not issue the test certificate: ${made.stderr}`);
  issued = { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8'), path: cert };
  return issued;
}

export async function startProxy(): Promise<Proxy> {
  const tunnels: string[] = [];
  const ports = new Set<number>();
  const open = new Set<Duplex>();
  const server = createServer((_request, response) => response.writeHead(403).end());
  server.on('connect', (request: IncomingMessage, client: Duplex, head: Buffer) => {
    tunnels.push(request.url!);
    const { hostname, port } = new URL(`http://${request.url}`);
    const upstream = connect(Number(port), hostname, () => {
      ports.add(upstream.localPort!);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const socket of [client, upstream]) {
      open.add(socket);
      socket.on('close', () => open.delete(socket));
    }
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(async () => {
    for (const socket of open) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tunnels,
    carried: (received) => ports.has(received.port),
  };
}

export async function startHouse(tls?: Certificate): Promise<House> {
  const routes: { method: string; pattern: string; handler: Route }[] = [];
  const requests: Received[] = [];
  const refused: string[] = [];
  const connections: KitConnection[] = [];
  let refusingKit: Answer | null = null;
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', async () => {
      const method = request.method ?? 'GET';
      const { path, body } = routedAct(new URL(request.url ?? '/', 'http://house').pathname, bodyOf(chunks, request.headers['content-type']));
      const route = routes.find((candidate) => candidate.method === method && matched(candidate.pattern, path) !== null);
      const received: Received = {
        method,
        path,
        params: route === undefined ? {} : matched(route.pattern, path)!,
        headers: request.headers,
        body,
        port: request.socket.remotePort!,
        at: Date.now(),
      };
      requests.push(received);
      const answered: Answer =
        (path.startsWith('/kit/') ? refusingKit : null) ??
        refusedArguments(received) ??
        (route === undefined ? { status: 404, body: { error: { code: 'not_found', retryable: false } } } : await route.handler(received));
      const unsent = refusedAnswer(received, answered);
      if (unsent !== null) refused.push(unsent);
      const answer: Answer =
        unsent === null ? answered : { status: 500, body: { error: { code: 'internal', message: `the House double answers nothing outside the pinned wire: ${unsent}`, retryable: false } } };
      if (answer.drop === true) {
        response.destroy();
        return;
      }
      if (answer.file !== undefined) {
        response.writeHead(answer.status ?? 200, { 'content-type': 'application/octet-stream', 'content-length': statSync(answer.file).size });
        createReadStream(answer.file).pipe(response);
        return;
      }
      if (answer.partial !== undefined) {
        response.writeHead(answer.status ?? 200, { 'content-type': 'application/octet-stream', 'content-length': answer.partial.length * 2 });
        response.write(answer.partial, () => {
          if (answer.cut === true) response.destroy();
        });
        return;
      }
      if (answer.bytes !== undefined) {
        response.writeHead(answer.status ?? 200, { 'content-type': answer.bytes.type, ...answer.headers });
        response.end(answer.bytes.content);
        return;
      }
      response.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
      response.end(answer.body === undefined ? '{}' : JSON.stringify(answer.body));
    });
  };
  const server = tls === undefined ? createServer(serve) : createTlsServer({ key: tls.key, cert: tls.cert }, serve);
  const connectionServer = new WebSocketServer({ noServer: true, handleProtocols: (offered) => [...offered][0] ?? false });
  let connectionsHeld = Promise.resolve();
  server.on('upgrade', async (request, duplex, head) => {
    if (new URL(request.url ?? '/', 'http://house').pathname !== '/kit/stream') {
      duplex.destroy();
      return;
    }
    const received: Received = {
      method: 'UPGRADE',
      path: '/kit/stream',
      params: {},
      headers: request.headers,
      body: null,
      port: request.socket.remotePort!,
      at: Date.now(),
    };
    requests.push(received);
    const refusing = routes.find((candidate) => candidate.method === 'UPGRADE');
    const refusal = refusingKit ?? (refusing === undefined ? undefined : await refusing.handler(received));
    if (refusal?.status !== undefined) {
      const body = JSON.stringify(refusal.body ?? {});
      duplex.end(
        [
          `HTTP/1.1 ${refusal.status} ${STATUS_CODES[refusal.status]}`,
          'Connection: close',
          ...Object.entries(refusal.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
          ...(refusal.body === undefined ? [] : [`X-House-Refusal: ${body}`]),
          'Content-Type: application/json',
          `Content-Length: ${Buffer.byteLength(body)}`,
          '',
          body,
        ].join('\r\n'),
      );
      return;
    }
    await connectionsHeld;
    connectionServer.handleUpgrade(request, duplex, head, (transport) => {
      const connection: KitConnection = {
        at: Date.now(),
        headers: request.headers,
        protocol: transport.protocol,
        oneWayCalls: [],
        transport,
        send: (frame) => {
          const unsent = refusedCall(frame);
          if (unsent !== null) throw new Error(`the House double sends nothing outside the pinned wire: ${unsent}`);
          transport.send(JSON.stringify(frame));
        },
        close: (code, reason) => transport.close(code, reason),
      };
      transport.on('message', (data) => {
        const oneWayCall = JSON.parse(String(data)) as Record<string, unknown>;
        const untaken = refusedOneWayCall(TAKEN_ONE_WAY_CALLS, oneWayCall);
        if (untaken !== null) refused.push(untaken);
        connection.oneWayCalls.push(oneWayCall);
      });
      connections.push(connection);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  onTestFinished(async () => {
    for (const connection of connections) connection.transport.terminate();
    connectionServer.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (refused.length > 0) throw new Error(`the House double answered nothing outside the pinned wire, refusing: ${refused.join('; ')}`);
  });
  return {
    origin: `${tls === undefined ? 'http' : 'https'}://127.0.0.1:${port}`,
    requests,
    refused,
    connections,
    route: (method, pattern, handler) => {
      routes.unshift({ method, pattern, handler });
    },
    refuseKit: (answer) => {
      refusingKit = answer;
    },
    holdConnections: () => {
      let release!: () => void;
      connectionsHeld = new Promise<void>((resolve) => {
        release = resolve;
      });
      onTestFinished(release);
      return release;
    },
    leave: async () => {
      for (const connection of connections) connection.transport.terminate();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      return () => new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    },
  };
}

export async function until<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  // Ten seconds outlasts any one step of a real Kit process on a loaded runner and still fails a lost step inside the spec's deadline.
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    // Twenty milliseconds notices a met condition at once without starving the doubles that share this event loop.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Half a second outlasts the Kit's reaction to what a spec just did, so what it has not done by then it is not doing.
export const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
