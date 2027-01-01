import { SESSION_META_KEY, KIT_WIRE, KIT_WIRE_HEADER } from '@agentshouse/kit-wire';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { settle, until, type Received } from './double.ts';
import { holdersOf, stopped } from './holders.ts';
import { alive, runKit, temporaryDirectory } from './kit.ts';
import {
  appRemote,
  bridgeOf,
  directed,
  hostKit,
  lastCall,
  opened,
  runs,
  type McpCall,
} from './environment.ts';
import { HELP_META } from './listing.ts';
import { uploadTool } from './store.ts';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPERATION = 'agents.house/agent-operation';

const called = (received: Received) => received.body as McpCall;

it("reaches House under the Kit credential naming each process's own Session, and never shows the credential to the harness", async () => {
  const hosted = await hostKit([{}, { harness: 'claude-agent-acp' }]);
  await opened(hosted);
  await opened(hosted, 'agent-session-2', 'agent-2');

  directed(hosted, '@house search {"query":"one"}');
  directed(hosted, '@house search {"query":"two"}', 'agent-session-2', 'agent-2');

  expect((await runs(hosted, 2)).map((ran) => ran.status)).toEqual([0, 0]);
  const presented = Object.fromEntries(
    hosted.mcp.map((received) => [
      called(received).params.arguments!.query,
      [received.headers.authorization, called(received).params._meta[SESSION_META_KEY]],
    ]),
  );
  expect(presented).toEqual({
    one: ['Bearer ahk_held', 'agent-session-1'],
    two: ['Bearer ahk_held', 'agent-session-2'],
  });
  expect(hosted.house.requests.filter((received) => received.path.startsWith('/kit/agent_update.credentials'))).toEqual([]);
  const seen = JSON.stringify([await hosted.adapterLog(), hosted.connection.oneWayCalls]);
  expect(seen).not.toContain('ahk_held');
});

it("holds a Session's house call while its Kit restarts, and answers it as that Session's once a bridge listens at its path again", async () => {
  const hosted = await hostKit();
  await opened(hosted);
  const bridge = await bridgeOf(hosted);
  await writeFile(join(hosted.home, 'planned-restart'), '');
  await rename(bridge, `${bridge}.away`);

  directed(hosted, '@house search {"query":"held"}');
  await settle();
  expect(hosted.mcp).toEqual([]);
  await rename(`${bridge}.away`, bridge);

  expect((await runs(hosted, 1)).map(({ status, stdout, stderr }) => ({ status, stdout, stderr }))).toEqual([{ status: 0, stdout: 'search answered\n', stderr: '' }]);
  expect(hosted.mcp.map((received) => called(received).params._meta[SESSION_META_KEY])).toEqual(['agent-session-1']);
});

it("holds a house call of a process that outlived its Session's Kit until the next Kit is connected, and then ends it, since no bridge comes back", async () => {
  const hosted = await hostKit();
  await opened(hosted);
  await bridgeOf(hosted);
  const { env } = (await hosted.adapterLog()).find((entry) => (entry.env as Record<string, string> | undefined)?.HOUSE_BRIDGE !== undefined)!;
  await stopped(hosted);
  await chmod(holdersOf(hosted.home)[0]!.log, 0o000);

  const late = runKit(['search', '{"query":"late"}'], env as Record<string, string>);
  await settle();
  expect(alive(late.pid)).toBe(true);
  expect(late.stdout() + late.stderr()).toBe('');
  await hosted.restart();

  expect(await late.exited).toBe(1);
  expect(late.stdout()).toBe('');
  expect(late.stderr()).toBe('house: this House connection is closed; nothing to do from here\n');
  expect(hosted.mcp).toEqual([]);
});

it.each([60, 120])("opens a Session and answers its house calls under a Kit home %i characters deeper than a temporary directory", async (deeper) => {
  const home = join(await temporaryDirectory(), 'k'.repeat(deeper), '.agents', 'house');
  await mkdir(home, { recursive: true });
  const hosted = await hostKit([{}], { home, skills: [] });

  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  directed(hosted, '@house search {"query":"one"}');
  expect((await runs(hosted, 1)).map((ran) => ran.status)).toEqual([0]);
});

it("serves House's listed tools as the house verbs with House's help", async () => {
  const hosted = await hostKit();
  await opened(hosted);

  directed(hosted, '@house --help\n@house info --help\n@house search {"query":"notes"}');

  const [help, toolHelp, search] = await runs(hosted, 3);
  expect(help!.stdout.split('\n').slice(0, 6)).toEqual([
    "usage: house <tool> ['<arguments as JSON>'], or house <tool> - to read them from stdin; house help <tool>: its arguments or its ops; house help <tool> <op>: an op's arguments",
    'shell: Read Rooms',
    'info: Show details',
    'update: Change documents',
    'guide: Read the Guide',
    'agent_update: Change Agents and Sessions',
  ]);
  expect(toolHelp!.stdout).toBe(
    [
      'info: Details of whatever `path` names.',
      '  path (at least 1 character): Any link or reference.',
      '  history: `true` lists its revisions, newest first.',
      '  cursor (1 to 4096 characters): The `next_cursor` of the answer before.',
      '  long: `true` raises the limit of a cut answer from 2 KB to 100 KB.',
      `example: house info '{"path":"rooms/team-notes/plan.md"}'`,
    ].join('\n') + '\n',
  );
  expect(search!.stdout).toBe('search answered\n');
  expect(hosted.mcp.map((received) => [received.headers['mcp-method'], called(received).params.name])).toEqual([
    ['tools/list', undefined],
    ['tools/list', undefined],
    ['tools/call', 'search'],
  ]);
  expect(hosted.mcp.map((received) => called(received).params._meta[HELP_META])).toEqual([true, true, undefined]);
  expect(called(hosted.mcp[2]!).params.arguments).toEqual({ query: 'notes' });
});

it("names the Kit's wire in a header on every call a Session's bridge relays to House's MCP door", async () => {
  const hosted = await hostKit();
  await opened(hosted);

  directed(hosted, '@house --help\n@house search {"query":"notes"}');

  await runs(hosted, 2);
  expect(hosted.mcp.length).toBeGreaterThan(1);
  expect(hosted.mcp.map((received) => received.headers[KIT_WIRE_HEADER])).toEqual(hosted.mcp.map(() => KIT_WIRE));
});

it('attaches a fresh operation id to every Tool call, a read included, and never asks House which Tools write', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  const record = '{"room_ref":"r_room","source_ref":"s_source","body":"hello"}';

  const changes = '{"changes":[{"op":"mkdir","path":"rooms/notes/drafts"}]}';

  directed(
    hosted,
    `@house records_append ${record}\n@house records_append ${record}\n@house update ${changes}\n@house search {"query":"hello"}`,
  );

  await runs(hosted, 4);
  const operations = hosted.mcp.map((received) => called(received).params._meta[OPERATION]);
  expect(operations).toEqual(Array(4).fill(expect.stringMatching(UUID_V7)));
  expect(new Set(operations).size).toBe(4);
  expect(hosted.mcp.map((received) => Object.hasOwn(called(received).params.arguments!, 'long'))).toEqual(Array(4).fill(false));
  expect(hosted.house.requests.filter((received) => received.path.startsWith('/kit/tools/'))).toEqual([]);
});

it('resends a write House answers pending, and one whose answer is lost, as the same request until its outcome arrives', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  let calls = 0;
  hosted.tools.records_append = (_args, request) => {
    calls++;
    if (calls === 1) {
      const operation = called(request).params._meta[OPERATION];
      return { content: [{ type: 'text', text: JSON.stringify({ pending: { retry_after: 1, operation_id: operation } }) }] };
    }
    return calls === 2 ? null : { content: [{ type: 'text', text: 'record: ep_1' }] };
  };

  directed(hosted, '@house records_append {"room_ref":"r_room","source_ref":"s_source","body":"hello"}');

  expect((await runs(hosted, 1))[0]).toMatchObject({ status: 0, stdout: 'record: ep_1\n', stderr: '' });
  expect(hosted.mcp).toHaveLength(3);
  expect(hosted.mcp.map((received) => received.body)).toEqual(Array(3).fill(hosted.mcp[0]!.body));
  expect(called(hosted.mcp[0]!).params._meta[OPERATION]).toMatch(UUID_V7);
});

it("uploads the local file named by file to its path in the Room, filling its size, digest and media type as House's argument schema takes them", async () => {
  const hosted = await hostKit();
  const content = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
  await mkdir(join(hosted.workingDirectory, 'messenger-evidence'));
  await writeFile(join(hosted.workingDirectory, 'messenger-evidence', 'messenger-light.jpg'), content);
  const uploads = uploadTool(hosted.store, 64);
  hosted.tools.upload = (args) => uploads.answer(args);
  await opened(hosted);

  directed(
    hosted,
    '@house upload {"file":"messenger-evidence/messenger-light.jpg","path":"rooms/porting/evidence/messenger-next-light.jpg"}',
  );

  expect((await runs(hosted, 1))[0]).toMatchObject({
    status: 0,
    stdout: 'path: rooms/porting/evidence/messenger-next-light.jpg\nrevision: v_1.1.x\n',
    stderr: '',
  });
  const [declared] = hosted.mcp;
  expect(hosted.mcp).toHaveLength(3);
  expect(declared!.headers.authorization).toBe('Bearer ahk_held');
  expect(called(declared!).params._meta[SESSION_META_KEY]).toBe('agent-session-1');
  expect(called(declared!).params.name).toBe('upload');
  expect(called(declared!).params.arguments).toEqual({
    path: 'rooms/porting/evidence/messenger-next-light.jpg',
    bytes: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    media_type: 'image/jpeg',
  });
  expect(hosted.store.requests.map((received) => [received.method, received.bytes, received.status])).toEqual([['PUT', content.length, 200]]);
});

it("prints House's own line for a refused call, and no route, status or body", async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.workingDirectory, 'report.txt'), 'numbers\n');
  hosted.tools.search = () => ({
    isError: true,
    content: [{ type: 'text', text: 'room_not_found: you have no Room with that room_ref; pass an r_… ref from rooms_list, not a handle\n' }],
  });
  await opened(hosted);
  hosted.house.route('POST', '/', (request) => {
    const message = request.body as McpCall & { id: string };
    if (message.params.name !== 'info') {
      return { body: { jsonrpc: '2.0', id: message.id, result: hosted.tools.search!(message.params.arguments ?? {}, request) } };
    }
    return {
      status: 500,
      body: {
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32000,
          message: 'internal_error: House failed on this call; call again once',
          data: { code: 'internal_error', retryable: false },
        },
      },
    };
  });

  directed(hosted, '@house search {"query":"one"}\n@house info {"path":"rooms/private"}');

  expect((await runs(hosted, 2)).map((ran) => [ran.status, ran.stderr])).toEqual([
    [1, 'house: room_not_found: you have no Room with that room_ref; pass an r_… ref from rooms_list, not a handle\n'],
    [1, 'house: internal_error: House failed on this call; call again once\n'],
  ]);
});

it("prints House's own line for a refused query, whose code holds a hyphen", async () => {
  const hosted = await hostKit();
  hosted.tools.search = () => ({
    isError: true,
    content: [{ type: 'text', text: 'invalid-query: query.where names no field of the type\n' }],
  });
  await opened(hosted);
  hosted.house.route('POST', '/', (request) => {
    const message = request.body as McpCall & { id: string };
    if (message.params.name !== 'info') {
      return { body: { jsonrpc: '2.0', id: message.id, result: hosted.tools.search!(message.params.arguments ?? {}, request) } };
    }
    return {
      status: 400,
      body: {
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32000,
          message: 'unknown-type: no type named task in rooms/private',
          data: { code: 'unknown-type', retryable: false },
        },
      },
    };
  });

  directed(hosted, '@house search {"query":"one"}\n@house info {"path":"rooms/private"}');

  expect((await runs(hosted, 2)).map((ran) => [ran.status, ran.stderr])).toEqual([
    [1, 'house: invalid-query: query.where names no field of the type\n'],
    [1, 'house: unknown-type: no type named task in rooms/private\n'],
  ]);
});

it("says the Session no longer has House access when House refuses its label as no longer live", async () => {
  const hosted = await hostKit();
  hosted.tools.search = () => ({
    isError: true,
    content: [{ type: 'text', text: 'session_not_live: this Session no longer acts on this Environment\n' }],
  });
  await opened(hosted);

  directed(hosted, '@house search {"query":"one"}');

  expect((await runs(hosted, 1)).map((ran) => [ran.status, ran.stderr])).toEqual([
    [1, 'house: this Session no longer has House access; nothing to do from here\n'],
  ]);
});

it("prints House's refusal of an upload's finishing call as House words it", async () => {
  const hosted = await hostKit();
  await writeFile(join(hosted.workingDirectory, 'report.txt'), 'numbers\n');
  const uploads = uploadTool(hosted.store, 64);
  hosted.tools.upload = (args) =>
    args.upload === undefined
      ? uploads.answer(args)
      : { isError: true, content: [{ type: 'text', text: 'upload_expired: this upload is gone; run the same command again to start a new one\n' }] };
  await opened(hosted);

  directed(hosted, '@house upload {"file":"report.txt","path":"rooms/room/report.txt"}');

  expect((await runs(hosted, 1))[0]).toMatchObject({
    status: 1,
    stderr: 'house: upload_expired: this upload is gone; run the same command again to start a new one\n',
  });
});

it("sends upload with no file to House as given and prints House's answer, the link", async () => {
  const hosted = await hostKit();
  const link = 'path: rooms/room/scans\nurl: https://agents.house/rooms/room/scans?upload\n';
  hosted.tools.upload = () => ({ content: [{ type: 'text', text: link }] });
  await opened(hosted);

  directed(hosted, '@house upload {"path":"rooms/room/scans"}');

  expect((await runs(hosted, 1))[0]).toMatchObject({ status: 0, stdout: `${link}\n` });
  expect(hosted.mcp.map(called).filter((sent) => sent.method === 'tools/call').map((sent) => sent.params)).toEqual([
    expect.objectContaining({ name: 'upload', arguments: { path: 'rooms/room/scans' } }),
  ]);
});

it('refuses arguments that are no JSON object and a file it cannot read in one line each', async () => {
  const hosted = await hostKit();
  await opened(hosted);

  directed(
    hosted,
    [
      '@house shell invoice',
      '@house agent_update ["invoice"]',
      '@house upload {"file":"","path":"rooms/room/report.txt"}',
      '@house upload {"file":"absent.txt","path":"rooms/room/absent.txt"}',
      '@house upload {"file":".","path":"rooms/room/folder"}',
      '@house agents/list --help',
    ].join('\n'),
  );

  const form = 'house: the arguments are one JSON object, in single quotes or on stdin after -, like';
  expect((await runs(hosted, 6)).map((ran) => ran.stderr)).toEqual([
    `${form} house shell '{"command":"rg -n \\"deadline\\" rooms/team-notes"}'\n`,
    `${form} house agent_update '{"op":"create","environment":"0199c5fd-aeeb-7757-a9fa-e923d5a4fd12","harness":"claude-agent-acp","model":"opus"}'\n`,
    'house: upload needs "file", a local file\n',
    'house: absent.txt is not a readable file\n',
    'house: . is a folder; upload one file at a time\n',
    'house: agents/list is no Tool; house help lists the Tools\n',
  ]);
  expect(hosted.mcp.filter((received) => called(received).method === 'tools/call')).toEqual([]);
});

it('gives every call it sends its own request id', async () => {
  const hosted = await hostKit();
  await opened(hosted);

  directed(hosted, '@house search {"query":"one"}\n@house search {"query":"two"}\n@house --help');

  await runs(hosted, 3);
  const ids = hosted.mcp.map((received) => (received.body as { id: unknown }).id);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(ids.length);
});

it('carries the Kit credential and names the Session on a Git call to a House App source remote', async () => {
  const hosted = await hostKit();
  const commit = 'a'.repeat(40);
  const credentials = appRemote(hosted.house, commit);
  await opened(hosted);

  directed(hosted, `@git ls-remote ${hosted.house.origin}/app/a_app.git`);

  const [ran] = await runs(hosted, 1);
  expect(ran).toMatchObject({ status: 0, stdout: `${commit}\tHEAD\n${commit}\trefs/heads/main\n` });
  expect(credentials).toEqual([{ credential: 'ahk_held', agentSession: 'agent-session-1' }]);
});

it("answers at a bridge's Git port the Session the bridge was opened for, by the header its Git sends there: a call without that header, with another Session's, with an Origin or to another Host ends at 403, and House gets none of them", async () => {
  const hosted = await hostKit([{}, {}]);
  const presented = appRemote(hosted.house, 'a'.repeat(40));
  await opened(hosted);
  await opened(hosted, 'agent-session-2', 'agent-2');
  const [first, second] = (await hosted.adapterLog())
    .map((entry) => (entry.env ?? {}) as Record<string, string>)
    .filter((env) => env.HOUSE_BRIDGE !== undefined)
    .map(gitPort);

  expect(await refsAt(first!, {})).toBe(403);
  expect(await refsAt(first!, { authorization: second!.authorization! })).toBe(403);
  expect(await refsAt(first!, { authorization: first!.authorization!, origin: 'https://example.com' })).toBe(403);
  expect(await refsAt(first!, { authorization: first!.authorization!, host: `localhost:${first!.port}` })).toBe(403);
  expect(presented).toEqual([]);

  expect(await refsAt(first!, { authorization: first!.authorization! })).toBe(200);
  expect(await refsAt(second!, { authorization: second!.authorization! })).toBe(200);
  expect(presented).toEqual(['agent-session-1', 'agent-session-2'].map((agentSession) => ({ credential: 'ahk_held', agentSession })));
});

it("listens for a Session's Git at a port the system gives to no outgoing connection", async () => {
  const hosted = await hostKit();
  await opened(hosted);
  const env = await until(async () => (await hosted.adapterLog()).map((entry) => (entry.env ?? {}) as Record<string, string>).find((entry) => entry.HOUSE_BRIDGE !== undefined));
  const [low, high] = (await readFile('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')).trim().split(/\s+/u).map(Number) as [number, number];

  const { port } = gitPort(env);

  expect(port < low || port > high, `${port} is between ${low} and ${high}`).toBe(true);
});

it("runs a Session's Git in a repository found by its .git, and in a bare one only where the call names it", async () => {
  const hosted = await hostKit();
  await opened(hosted);
  const folder = hosted.workingDirectory;
  const plain = join(await temporaryDirectory(), 'plain');
  for (const args of [['--bare', folder], [plain]]) expect(spawnSync('git', ['init', '--quiet', ...args]).status).toBe(0);

  directed(hosted, `@git rev-parse --git-dir\n@git --git-dir=${folder} rev-parse --is-bare-repository\n@git -C ${plain} rev-parse --git-dir`);

  const [found, named, ordinary] = await runs(hosted, 3);
  expect(found).toMatchObject({ status: 128, stdout: '', stderr: expect.stringContaining('safe.bareRepository') });
  expect(named).toMatchObject({ status: 0, stdout: 'true\n' });
  expect(ordinary).toMatchObject({ status: 0, stdout: '.git\n' });
});

it('holds no other call after a refusal House writes to a Git call, though it names a Retry-After', async () => {
  const hosted = await hostKit();
  hosted.house.route('GET', '/app/:app/info/refs', () => ({
    status: 503,
    headers: { 'Retry-After': '60', 'X-House-Refusal': JSON.stringify({ error: { code: 'house_overloaded', retryable: true } }) },
    bytes: { type: 'text/plain; charset=utf-8', content: 'house_overloaded: House is busy and changed nothing; call again in 60 s\n' },
  }));
  await opened(hosted);

  directed(hosted, `@git ls-remote ${hosted.house.origin}/app/a_app.git\n@house search {"query":"one"}`);

  const ran = await runs(hosted, 2);
  expect(ran.find((entry) => entry.git !== undefined)?.status).not.toBe(0);
  expect(ran.find((entry) => entry.house !== undefined)).toMatchObject({ status: 0 });
});

it("closes the process's socket and Git proxy when the process exits", async () => {
  const hosted = await hostKit();
  await opened(hosted);
  const started = (await hosted.adapterLog()).find(
    (entry) => entry.method === 'initialize' && (entry.env as Record<string, string>).HOUSE_BRIDGE !== undefined,
  )!;
  const env = started.env as Record<string, string>;
  const proxy = /^url\.(.+)\/app\/\.insteadOf$/.exec(env.GIT_CONFIG_KEY_0!)![1]!;
  expect(env.GIT_CONFIG_VALUE_0).toBe(`${hosted.house.origin}/app/`);
  expect(await answers(env.HOUSE_BRIDGE!)).toBe(true);

  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());

  await until(() => !existsSync(env.HOUSE_BRIDGE!));
  expect(await answers(env.HOUSE_BRIDGE!)).toBe(false);
  await expect(fetch(`${proxy}/app/a_app.git/info/refs`)).rejects.toThrow();
});

interface GitPort {
  port: number;
  authorization: string | undefined;
}

function gitPort(env: Record<string, string>): GitPort {
  const settings = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, index) => [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]));
  const proxy = Object.keys(settings).flatMap((name) => /^url\.(.+)\/app\/\.insteadOf$/.exec(name)?.[1] ?? [])[0]!;
  return { port: Number(new URL(proxy).port), authorization: settings[`http.${proxy}/.extraHeader`]?.replace(/^Authorization: /, '') };
}

function refsAt({ port }: GitPort, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path: '/app/a_app.git/info/refs?service=git-upload-pack', headers }, (answer) => {
      answer.resume();
      resolve(answer.statusCode!);
    });
    sent.on('error', reject);
    sent.end();
  });
}

function answers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sent = request({ socketPath, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (answer) => {
      answer.resume();
      resolve(true);
    });
    sent.on('error', () => resolve(false));
    sent.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  });
}
