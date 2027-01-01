import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { text as textOf } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { parseRoomPath } from '@agentshouse/mdmodel';
import {
  downloaded,
  fileInfo,
  fileRange,
  mediaTypeOf,
  opened,
  sentPart,
  storeRefusal,
  uploaded,
  type UploadParts,
  type Way,
} from './files.ts';
import { BRIDGE_RETURNS, bridgeConnected, connected, KIT_BACK_MS, NAMED_OPERATIONS, OPERATION_HEADER } from './bridge-wait.ts';
import { ASIDE_PATH, BASES_PATH, DEFAULT_MAX_SIZE, keptCopyNamed, UPDATE_PATH, type Bases, type Updating } from './copies.ts';
import { ownerSocket } from './home.ts';
import { fileDigest } from './manifest.ts';
import { DISCONNECTED, environmentCall, HELP_META_KEY, rpc, tellsWaiting, UNANSWERED, unconfirmed, UNREACHABLE, type ToolResult } from './mcp.ts';
import { operationId } from './operation.ts';
import { refusalOf } from './refusals.ts';
import { throughProxy } from './proxy.ts';
import { parse } from 'yaml';

type Example = Record<string, unknown>;

interface OpHelp {
  inputSchema: Schema;
  example: Example;
}

type ToolHelp = { inputSchema: Schema; example: Example } | { inputSchema: Schema; ops: Record<string, OpHelp> };

interface Tool {
  name: string;
  title: string;
  description?: string;
  _meta: { [HELP_META_KEY]: ToolHelp };
}

interface Schema {
  $ref?: string;
  type?: string | string[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
  const?: unknown;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
}

interface Description {
  bytes: number;
  sha256: string;
  media_type?: string;
}

type Finishing = { upload: UploadParts } | { text: string };

interface KitVerb {
  about: string;
  connection: boolean;
  run(args: string[]): Promise<void>;
}

const USAGE =
  "usage: house <tool> ['<arguments as JSON>'], or house <tool> - to read them from stdin; house help <tool>: its arguments or its ops; house help <tool> <op>: an op's arguments";
const WRITE_USAGE = 'usage: house write <path> <file>, <path> a Room path, rooms/<handle>/<path>, and <file> a local file of UTF-8 text';
const WRITE =
  'write: sends the text of the local file <file> as the whole text of the document at the Room path <path>, as one "write" change of house update, with the same answer; in a Room whose files Kit keeps here it creates or replaces the document, Kit naming the revision it holds, and the stored text is in the Room\'s file when the command ends, the answer naming a version it replaced that this Session did not write last; in any other Room it only creates; a "write" change of house update takes "file", a local file, in place of "content" too';
const UPLOAD_USAGE = `usage: house upload '{"file":"<local file>","path":"rooms/<handle>/<path>"}', adding "base", the revision it replaces, or house upload '{"path":"rooms/<handle>/<folder>"}' for the link where your User picks the files`;
const UPLOAD =
  'upload: sends one local file to the Room path it names, or with no "file" prints the link where your User picks the files for that folder';
const DOWNLOAD_FORM = `house download '{"path":"rooms/<handle>/<path>","file":"<local file>"}'`;
const DOWNLOAD_USAGE = `usage: house download [--with-attachments [rooms/<handle>[/<folder>]]] [--max-size <MB>], or ${DOWNLOAD_FORM}, with "path" "rooms/<handle>/<reference>" for a revision`;
const DOWNLOAD = `download: brings House's changes into every Room's Local copy at once; a copy holds the Room's documents and only the attachments asked for there, and a download brings no attachment nobody asked for and brings each one the copy holds that another writer changed at its new revision; --with-attachments brings each attachment the copy lacks, in the Room or folder named or else in every Room, up to --max-size megabytes, ${DEFAULT_MAX_SIZE} by default; with JSON, writes one attachment of a Room to the local file named by file`;
const AGENT_RUN =
  'agent run: writes each of "runs" as a Run document through update, prints the document and then its Session\'s name, and waits until every Run is idle, failed, stopped, not started, declined, withdrawn, deleted or no longer readable, printing each one\'s state and never its message; exits 0 only when every Run is idle; with "refs", each a Run document, it writes nothing and waits again, printing House\'s refusal of a ref beside the rest';
const MAX_SIZE = `--max-size takes a number of megabytes; ${DOWNLOAD_USAGE}`;
const MEGABYTES = /^\d+(?:\.\d+)?$/;
const ARGUMENTS = 'the arguments are one JSON object, in single quotes or on stdin after -';
const CLOSED = 'this House connection is closed; nothing to do from here';
const KIT_STOPPED = 'Kit, which keeps this Room\'s files here, is not running on this computer, so nothing was sent; house connect starts it';
const SANDBOXED = "your harness's sandbox kept house from House; run house directly, not through another program";
const REVOKED = 'this Session no longer has House access; nothing to do from here';
const NOT_LIVE = 'session_not_live';
const socketPath = process.env.HOUSE_BRIDGE;
const aside: string[] = [];
const INSIDE = 'does not run inside a Session or a function run; run it in your own terminal';
const WAY: Way = {
  ...(socketPath === undefined ? {} : { bridge: () => bridgeConnected(socketPath) }),
  unreached: (error) =>
    new Error(socketPath === undefined ? UNREACHABLE : error.code === 'EPERM' || error.code === 'EACCES' ? SANDBOXED : CLOSED),
  refused: (status) => storeRefusal('upload', status),
};

function said(text: string): string {
  return refusalOf(text)?.code === NOT_LIVE ? REVOKED : text;
}

function refused(path: string, status: number, text: string, local: boolean): string {
  if (status === 401) return DISCONNECTED;
  const refusal = refusalOf(text);
  if (refusal !== null) return said(refusal.text);
  if (status === 502 && local) return text;
  return path === '/' || path === UPDATE_PATH ? unconfirmed(status) : `${path} answered ${status}`;
}

function dropped(path: string, to: string | undefined, code: string | undefined): string {
  if (code === 'EPERM' || code === 'EACCES') return SANDBOXED;
  if (path !== UPDATE_PATH || to === socketPath) return CLOSED;
  return code === 'ENOENT' || code === 'ECONNREFUSED' ? KIT_STOPPED : UNANSWERED;
}

class Cut extends Error {}

const sendsAgain = socketPath !== undefined && process.env[BRIDGE_RETURNS] === NAMED_OPERATIONS;

async function bridged(path: string, body: unknown, to = socketPath!, operation = operationId()): Promise<string> {
  for (;;) {
    try {
      return await exchanged(path, body, to, operation);
    } catch (error) {
      if (!(error instanceof Cut) || !sendsAgain) throw error;
    }
    // A bridge that closed with the call in it is looked for again as one that is away is, and the call goes again as the same operation.
    await delay(KIT_BACK_MS);
  }
}

async function exchanged(path: string, body: unknown, to: string, operation: string): Promise<string> {
  const socket = await (to === socketPath ? bridgeConnected(to) : connected(to)).catch((error: NodeJS.ErrnoException) => {
    throw new Error(dropped(path, to, error.code));
  });
  return new Promise((resolve, reject) => {
    const cut = (error: NodeJS.ErrnoException) => reject(new Cut(dropped(path, to, error.code)));
    const headers = { 'content-type': 'application/json', [OPERATION_HEADER]: operation };
    const sent = request({ createConnection: () => socket, path, method: 'POST', headers }, (answer) => {
      answer.on('error', cut);
      const chunks: Buffer[] = [];
      answer.on('data', (chunk: Buffer) => chunks.push(chunk));
      answer.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (answer.statusCode === 200) resolve(text);
        else reject(new Error(refused(path, answer.statusCode!, text, answer.headers['content-type'] === undefined)));
      });
    });
    tellsWaiting(sent);
    sent.on('error', cut);
    sent.end(JSON.stringify(body));
  });
}

async function mcp<T>(method: string, params: Record<string, unknown>, operation?: string): Promise<T> {
  const message = rpc(method, params);
  const answer = JSON.parse(socketPath === undefined ? await environmentCall(message, operation) : await bridged('/', message, socketPath, operation)) as {
    result?: T;
    error?: { message: string };
  };
  if (answer.error !== undefined) throw new Error(said(answer.error.message));
  return answer.result!;
}

async function listing(): Promise<Tool[]> {
  return (await mcp<{ tools: Tool[] }>('tools/list', { _meta: { [HELP_META_KEY]: true } })).tools;
}

async function listed(name: string): Promise<Tool> {
  const tool = (await listing()).find((one) => one.name === name);
  if (tool === undefined) throw new Error(`${name} is no Tool; house help lists the Tools`);
  return tool;
}

function cliForm(name: string, example: Example): string {
  return `house ${name} '${JSON.stringify(example).replaceAll("'", "'\\''")}'`;
}

async function exampleOf(name: string): Promise<string> {
  const help = (await listed(name))._meta[HELP_META_KEY];
  return cliForm(name, 'ops' in help ? Object.values(help.ops)[0]!.example : help.example);
}

function unreadable(path: string, error: unknown): Error {
  return new Error(
    (error as NodeJS.ErrnoException).code === 'EISDIR'
      ? `${path} is a folder; upload one file at a time`
      : `${path} is not a readable file`,
  );
}


async function download(args: string[]): Promise<string> {
  const valued = args.indexOf('--max-size');
  const size = valued === -1 ? undefined : args[valued + 1];
  const rest = valued === -1 ? args : args.filter((_arg, index) => index !== valued && index !== valued + 1);
  const { flags, positionals: [argument] } = accepted(rest, ['--help', '--with-attachments'], 1, DOWNLOAD_USAGE);
  if (flags.has('--help')) return `${DOWNLOAD_USAGE}\n${DOWNLOAD}`;
  const attachments = flags.has('--with-attachments');
  if (argument === undefined || attachments) {
    if (argument !== undefined && parseRoomPath(argument) === null) throw new Error(`${argument} names no Room or folder; ${DOWNLOAD_USAGE}`);
    if (valued !== -1 && !MEGABYTES.test(size ?? '')) throw new Error(MAX_SIZE);
    const maxSize = size === undefined ? DEFAULT_MAX_SIZE : Number(size);
    return copyVerb('/copy/download', { attachments, max_size: maxSize, ...(argument === undefined ? {} : { under: argument }) });
  }
  if (valued !== -1) throw unexpected('--max-size', DOWNLOAD_USAGE);
  const { file, ...selected } = await argumentsOf(argument, async () => DOWNLOAD_FORM);
  if (typeof file !== 'string' || file === '') throw new Error('download needs "file", the local file to write');
  const written = resolve(file);
  await downloaded(
    async () => {
      const file = fileInfo(await called('info', selected));
      if (file === null) throw new Error(`${String(selected.path)} holds no binary file; ${String(selected.path).includes('?key=') ? 'house info prints' : 'shell reads'} its text`);
      return file;
    },
    async (url) => {
      const answer = await opened(url, 'GET', {}, WAY);
      return { status: answer.statusCode!, body: answer };
    },
    written,
    String(selected.path),
  );
  return written;
}

async function described(file: string): Promise<Description> {
  let held: { sha256: string; bytes: number };
  try {
    held = await fileDigest(file);
  } catch (error) {
    throw unreadable(file, error);
  }
  const mediaType = mediaTypeOf(file);
  return { bytes: held.bytes, sha256: held.sha256, ...(mediaType === undefined ? {} : { media_type: mediaType }) };
}

async function finished(upload: string, path: unknown, partSha256: string[], operation: string): Promise<Finishing> {
  const text = await called('upload', { upload, path, part_sha256: partSha256 }, operation);
  const answer = parse(text) as object | null;
  return answer !== null && 'upload' in answer ? (answer as Finishing) : { text };
}

async function upload({ file, ...destination }: Record<string, unknown>): Promise<string> {
  if (file === undefined) return called('upload', destination);
  if (typeof file !== 'string' || file === '') throw new Error('upload needs "file", a local file');
  const description = await described(file);
  const answer = await called('upload', { ...destination, ...description });
  const declared = parse(answer) as { upload?: UploadParts } | null;
  if (declared?.upload === undefined) return answer;
  const accepted = await uploaded(declared.upload, {
    name: file,
    bytes: description.bytes,
    sha256: description.sha256,
    read: (start, end) => fileRange(file, start, end, (error) => unreadable(file, error)),
    send: (url, start, end, headers) => sentPart(url, file, start, end, headers, WAY),
    finish: (id, partSha256, operation) => finished(id, destination.path, partSha256, operation),
  });
  return accepted.text;
}

function unexpected(argument: string, usage: string): Error {
  return new Error(`unexpected argument ${argument}; ${usage}`);
}

function accepted(args: string[], flags: string[], positionals: number, usage: string): { flags: Set<string>; positionals: string[] } {
  const given = { flags: new Set<string>(), positionals: [] as string[] };
  for (const arg of args) {
    if (flags.includes(arg)) given.flags.add(arg);
    else if ((arg === '-' || !arg.startsWith('-')) && given.positionals.length < positionals) given.positionals.push(arg);
    else throw unexpected(arg, usage);
  }
  return given;
}

async function copyVerb(path: string, body: Record<string, unknown>): Promise<string> {
  const answer = JSON.parse(await bridged(path, body, socketPath ?? ownerSocket())) as { refused: boolean; text: string };
  if (answer.refused) throw new Error(answer.text);
  return answer.text;
}

async function uploadVerb(args: string[]): Promise<string> {
  const { flags, positionals: [argument] } = accepted(args, ['--help'], 1, UPLOAD_USAGE);
  if (flags.has('--help')) return `${UPLOAD_USAGE}\n${UPLOAD}`;
  if (argument === undefined) throw new Error(UPLOAD_USAGE);
  return upload(await argumentsOf(argument, () => exampleOf('upload')));
}

async function draftText(file: string): Promise<string> {
  const bytes = await readFile(resolve(file)).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === 'EISDIR' ? `${file} is a folder, not a text file; nothing was sent` : `${file} is not a readable file; nothing was sent`);
  });
  if (!isUtf8(bytes)) throw new Error(`${file} holds bytes that are no UTF-8 text; nothing was sent, and house upload sends an attachment`);
  return bytes.toString('utf8');
}

async function drafted(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!Array.isArray(args.changes)) return args;
  const changes: unknown[] = [];
  for (const [index, change] of (args.changes as (Record<string, unknown> | null)[]).entries()) {
    if (change?.op !== 'write' || change.file === undefined) {
      changes.push(change);
      continue;
    }
    const { file, ...rest } = change;
    if (typeof file !== 'string' || file === '') throw new Error(`changes[${index}]: "file" names a local file; nothing was sent`);
    if (rest.content !== undefined) throw new Error(`changes[${index}] names both "file", ${file}, and "content"; send one of them; nothing was sent`);
    changes.push({ ...rest, content: await draftText(file) });
  }
  return { ...args, changes };
}

async function writeVerb(args: string[]): Promise<string> {
  const { flags, positionals: [path, file] } = accepted(args, ['--help'], 2, WRITE_USAGE);
  if (flags.has('--help')) return `${WRITE_USAGE}\n${WRITE}`;
  if (path === undefined || file === undefined) throw new Error(WRITE_USAGE);
  return changed('update', { changes: [{ op: 'write', path, content: await draftText(file) }] });
}

async function argumentsOf(argument: string | undefined, like: () => Promise<string>): Promise<Record<string, unknown>> {
  if (argument === undefined) return {};
  const given = argument === '-' ? await textOf(process.stdin) : argument;
  let parsed: unknown;
  try {
    parsed = JSON.parse(given);
  } catch {
    parsed = null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${ARGUMENTS}, like ${await like()}`);
  return parsed as Record<string, unknown>;
}

// The schema a $ref points to inside the Tool's own inputSchema, or an empty one when it points elsewhere.
function resolved(schema: Schema, root: Schema): Schema {
  if (schema.$ref === undefined) return schema;
  if (!schema.$ref.startsWith('#')) return {};
  let found: unknown = root;
  for (const key of schema.$ref.split('/').slice(1)) {
    found = typeof found === 'object' && found !== null ? (found as Record<string, unknown>)[key.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined;
  }
  return typeof found === 'object' && found !== null ? (found as Schema) : {};
}

// The schema a $ref resolves to, with that $ref added to the open ones, or null when it is open already,
// so a schema that holds itself is expanded once.
function expanded(schema: Schema, root: Schema, refs: ReadonlySet<string>): { schema: Schema; refs: ReadonlySet<string> } | null {
  if (schema.$ref === undefined) return { schema, refs };
  return refs.has(schema.$ref) ? null : { schema: resolved(schema, root), refs: new Set([...refs, schema.$ref]) };
}

function bounded(least: number | undefined, most: number | undefined, unit: string): string[] {
  const of = (count: number) => `${count} ${unit}${count === 1 ? '' : 's'}`;
  if (least !== undefined && most !== undefined) return [`${least} to ${of(most)}`];
  if (least !== undefined) return [`at least ${of(least)}`];
  return most === undefined ? [] : [`at most ${of(most)}`];
}

function ranged({ minimum, maximum, exclusiveMinimum, exclusiveMaximum }: Schema): string[] {
  if (minimum !== undefined && maximum !== undefined) return [`${minimum} to ${maximum}`];
  return [
    ...(minimum !== undefined ? [`at least ${minimum}`] : exclusiveMinimum !== undefined ? [`more than ${exclusiveMinimum}`] : []),
    ...(maximum !== undefined ? [`at most ${maximum}`] : exclusiveMaximum !== undefined ? [`less than ${exclusiveMaximum}`] : []),
  ];
}

function valuesOf(schema: Schema): unknown[] {
  return schema.const !== undefined ? [schema.const] : (schema.enum ?? []);
}

function limitsOf(schema: Schema): string[] {
  return [...bounded(schema.minLength, schema.maxLength, 'character'), ...bounded(schema.minItems, schema.maxItems, 'item'), ...ranged(schema)];
}

function scalars(schema: Schema, root: Schema, refs: ReadonlySet<string>): Schema[] {
  const value = expanded(schema, root, refs);
  if (value === null || value.schema.properties !== undefined) return [];
  const alternatives = value.schema.oneOf ?? value.schema.anyOf ?? [];
  return [value.schema, ...alternatives.flatMap((alternative) => scalars(alternative, root, value.refs))];
}

function spoken(values: unknown[]): string {
  return [...new Set(values.map((one) => JSON.stringify(one)))].join(' | ');
}

function declared(schema: Schema, root: Schema, refs: ReadonlySet<string>): { values: unknown[]; limits: string[] } {
  const own = scalars(schema, root, refs);
  const items = own.flatMap((one) => (one.items === undefined ? [] : scalars(one.items, root, refs)));
  const each = [...(items.some((one) => valuesOf(one).length > 0) ? [spoken(items.flatMap(valuesOf))] : []), ...items.flatMap(limitsOf)];
  return { values: own.flatMap(valuesOf), limits: [...new Set([...own.flatMap(limitsOf), ...each.map((limit) => `each ${limit}`)])] };
}

// One line per argument: its name, its value when it has one or a few, whether it is required, its limits
// and its description, then the arguments its value holds.
function argumentLines(schema: Schema, root = schema, indent = '  ', refs: ReadonlySet<string> = new Set()): string[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).flatMap(([name, property]) => {
    const value = resolved(property, root);
    const { values, limits } = declared(property, root, refs);
    const marks = [...(required.has(name) ? ['required'] : []), ...limits];
    const words = [name, ...(values.length === 0 ? [] : [spoken(values)]), ...(marks.length === 0 ? [] : [`(${marks.join(', ')})`])];
    const description = property.description ?? value.description;
    const line = `${indent}${words.join(' ')}${description === undefined ? '' : `: ${description}`}`;
    return [line, ...held(property, root, `${indent}  `, refs)];
  });
}

// The arguments a value holds: its own, its items', and those of each alternative of a oneOf or anyOf,
// each alternative a "- " entry when more than one has arguments.
function held(schema: Schema, root: Schema, indent: string, refs: ReadonlySet<string>): string[] {
  const value = expanded(schema, root, refs);
  if (value === null) return [];
  const alternatives = (value.schema.oneOf ?? value.schema.anyOf ?? [])
    .map((alternative) => held(alternative, root, indent, value.refs))
    .filter((lines) => lines.length > 0);
  return [
    ...argumentLines(value.schema, root, indent, value.refs),
    ...(value.schema.items === undefined ? [] : held(value.schema.items, root, indent, value.refs)),
    ...(alternatives.length === 1
      ? alternatives[0]!
      : alternatives.flatMap((lines) => lines.map((line, index) => (index === 0 ? `${indent}- ${line.slice(indent.length)}` : `  ${line}`)))),
  ];
}

function opLine(op: string, schema: Schema): string {
  const required = new Set(schema.required ?? []);
  return ['  ', op, ...Object.keys(schema.properties ?? {}).map((name) => (required.has(name) ? ` ${name}` : ` [${name}]`))].join('');
}

async function houseHelp(): Promise<string> {
  const tools = (await listing()).filter((tool) => !LOCAL.has(tool.name)).map((tool) => `${tool.name}: ${tool.title}`);
  return [USAGE, ...tools, ...[...KIT_VERBS].map(([name, { about }]) => `${name}: ${about}`), WRITE, UPLOAD, DOWNLOAD, AGENT_RUN].join('\n');
}

async function toolHelp(name: string): Promise<string> {
  const tool = await listed(name);
  const help = tool._meta[HELP_META_KEY];
  const head = `${name}: ${tool.description ?? tool.title}`;
  if (!('ops' in help)) return [head, ...argumentLines(help.inputSchema), `example: ${cliForm(name, help.example)}`].join('\n');
  const own = help.inputSchema.properties?.op === undefined ? argumentLines(help.inputSchema) : [];
  return [head, ...own, ...Object.entries(help.ops).map(([op, { inputSchema }]) => opLine(op, inputSchema))].join('\n');
}

async function opHelp(name: string, op: string): Promise<string> {
  const help = (await listed(name))._meta[HELP_META_KEY];
  if (!('ops' in help) || !Object.hasOwn(help.ops, op)) throw new Error(`${name} has no op ${op}; house help ${name} lists what it takes`);
  const { inputSchema, example } = help.ops[op]!;
  return [`${name} ${op}`, ...argumentLines(inputSchema), `example: ${cliForm(name, example)}`].join('\n');
}

async function house(args: string[]): Promise<string | undefined> {
  const { flags, positionals: [verb, argument, op] } = accepted(args, ['--help'], 3, USAGE);
  if (flags.has('--help') && argument !== undefined) throw unexpected('--help', USAGE);
  if (op !== undefined && (verb !== 'help' || LOCAL.has(argument!))) throw unexpected(op, USAGE);
  // house help <name> runs as house <name> --help, so both forms answer alike.
  if (verb === 'help' && argument !== undefined) return op === undefined ? run([argument, '--help']) : opHelp(argument, op);
  if (verb === undefined || verb === 'help') return houseHelp();
  if (flags.has('--help')) return toolHelp(verb);
  const given = await argumentsOf(argument, () => exampleOf(verb));
  if (verb === 'update') return changed(verb, await drafted(given));
  return verb === 'room_update' ? changed(verb, given) : called(verb, given);
}

async function asideOf(args: Record<string, unknown>): Promise<string[]> {
  const { line } = JSON.parse(await bridged(ASIDE_PATH, args, socketPath ?? ownerSocket())) as { line: string | null };
  return line === null ? [] : [line];
}

async function asideAfter<T>(args: Record<string, unknown>, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } finally {
    aside.push(...(await asideOf(args).catch(() => [])));
  }
}

function called(name: string, args: Record<string, unknown>, operation?: string): Promise<string> {
  return asideAfter(args, async () => toolText(await mcp<ToolResult>('tools/call', { name, arguments: args }, operation)));
}

function toolText(result: ToolResult): string {
  const text = result.content.map((content) => content.text).join('\n');
  if (result.isError === true) throw new Error(said(text.replace(/\n+$/, '')));
  return text;
}

async function sentDirectly(updating: Updating): Promise<string> {
  throughProxy();
  const { environmentWrite } = await import('./bridge.ts');
  const { status, text } = await environmentWrite(null, updating);
  if (status !== 200) throw new Error(refused(UPDATE_PATH, status, text, false));
  return text;
}

async function basesOf({ name, arguments: given }: { name: string; arguments: Record<string, unknown> }): Promise<Bases> {
  const { changes, ...rest } = given;
  if (!Array.isArray(changes)) return [];
  const bare = (changes as (Record<string, unknown> | null)[]).map((change) => (change === null ? null : { op: change.op, path: change.path, base: change.base }));
  return JSON.parse(await bridged(BASES_PATH, rpc('tools/call', { name, arguments: { ...rest, changes: bare } }))) as Bases;
}

async function changed(name: 'update' | 'room_update', args: Record<string, unknown>): Promise<string> {
  const updating: Updating = { message: rpc('tools/call', { name, arguments: args }), cwd: process.cwd() };
  if (sendsAgain) updating.bases = await basesOf({ name, arguments: args });
  const through = socketPath ?? ((await keptCopyNamed(updating)) ? ownerSocket() : undefined);
  return asideAfter(args, async () => {
    const answer = JSON.parse(through === undefined ? await sentDirectly(updating) : await bridged(UPDATE_PATH, updating, through)) as {
      result?: ToolResult;
      error?: { message: string };
    };
    if (answer.error !== undefined) throw new Error(said(answer.error.message));
    return toolText(answer.result!);
  });
}

function counted(usage: string, about: string, operands: number, args: string[], verb: (operands: string[]) => Promise<void>): Promise<void> {
  const { values, positionals } = parseArgs({ args, options: { help: { type: 'boolean', default: false } }, allowPositionals: true });
  if (positionals.length > operands) throw unexpected(positionals[operands]!, usage);
  if (!values.help) return verb(positionals);
  process.stdout.write(`${usage}\n  ${about}\n`);
  return Promise.resolve();
}

const LOGOUT = 'disconnects this computer and stops the Kit process';
const RESIDENT = "keeps this Environment connected; Kit's service runs it";
const SETTINGS = "prints Kit's settings, or changes which skills Kit installs or where its workspace is";
const GIT_CREDENTIAL = "answers git with this computer's House credential; git runs it";
const KIT_VERBS = new Map<string, KitVerb>([
  [
    'login',
    {
      about: 'connects this computer to House as an Environment, by a link you confirm',
      connection: true,
      run: async (args) => (await import('./login.ts')).login(args),
    },
  ],
  [
    'logout',
    {
      about: LOGOUT,
      connection: true,
      run: async (args) => counted('usage: house logout', LOGOUT, 0, args, (await import('./logout.ts')).logout),
    },
  ],
  [
    'connect',
    {
      about: "connects this computer, keeping the Environment it has, and starts Kit's service; the install runs it",
      connection: true,
      run: async (args) => (await import('./connect.ts')).connect(args),
    },
  ],
  [
    'resident',
    {
      about: RESIDENT,
      connection: true,
      run: async (args) => counted('usage: house resident', RESIDENT, 0, args, (await import('./resident.ts')).resident),
    },
  ],
  [
    'settings',
    {
      about: SETTINGS,
      connection: true,
      run: async (args) => {
        const { kitSettings, SETTINGS_USAGE } = await import('./settings.ts');
        return counted(SETTINGS_USAGE, SETTINGS, Number.POSITIVE_INFINITY, args, kitSettings);
      },
    },
  ],
  [
    'git-credential',
    {
      about: GIT_CREDENTIAL,
      connection: false,
      run: async (args) => {
        const { answerGitCredential } = await import('./app-git.ts');
        return counted('usage: house git-credential <get|store|erase>', GIT_CREDENTIAL, 1, args, ([operation]) => answerGitCredential(operation));
      },
    },
  ],
]);

const LOCAL: ReadonlySet<string> = new Set([...KIT_VERBS.keys(), 'write', 'upload', 'download', 'help']);

async function kitVerb(name: string, verb: KitVerb, args: string[]): Promise<undefined> {
  if (verb.connection && socketPath !== undefined && !args.includes('--help')) throw new Error(`house ${name} ${INSIDE}`);
  throughProxy();
  await verb.run(args);
  return undefined;
}

async function agentRunVerb(args: string[]): Promise<undefined> {
  const { agentRun } = await import('./agent-run.ts');
  await agentRun(args, { call: (name, args) => called(name, args), socket: socketPath ?? ownerSocket(), inside: socketPath !== undefined }, AGENT_RUN);
  return undefined;
}

function run(argv: string[]): Promise<string | undefined> {
  const named = argv.findIndex((arg) => !arg.startsWith('-'));
  const rest = argv.filter((_arg, index) => index !== named);
  const verb = KIT_VERBS.get(argv[named] ?? '');
  if (verb !== undefined) return kitVerb(argv[named]!, verb, rest);
  if (argv[named] === 'help' && argv[named + 1] === 'agent' && argv[named + 2] === 'run' && argv.length === 3) return agentRunVerb(['--help']);
  if (argv[named] === 'agent' && argv[named + 1] === 'run') return agentRunVerb(argv.filter((_arg, index) => index !== named && index !== named + 1));
  if (argv[named] === 'write') return writeVerb(rest);
  if (argv[named] === 'upload') return uploadVerb(rest);
  if (argv[named] === 'download') return download(rest);
  return house(argv);
}

const argv = process.argv.slice(2);
run(argv).then(
  (text) => {
    for (const line of [...(text === undefined ? [] : [text]), ...aside]) process.stdout.write(`${line}\n`);
    if (argv[0] === 'shell' && text !== undefined) process.exitCode = Number(/^exit: (\d+)(?:\n|$)/.exec(text)?.[1] ?? 0);
  },
  (error: unknown) => {
    for (const line of [`house: ${error instanceof Error ? error.message : String(error)}`, ...aside]) process.stderr.write(`${line}\n`);
    process.exitCode = 1;
  },
);
