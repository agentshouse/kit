import { mkdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { KeptRoom, LocalCopies, SessionOf } from './copies.ts';
import { copiesFolder } from './home.ts';
import { workTreeOn } from './manifest.ts';
import { commandsOf, type Commands, type Word } from './shell-words.ts';
import { quoted } from './shell.ts';
import { physical, within } from './workspace.ts';

type Input = Record<string, unknown>;

export interface SessionCall extends SessionOf {
  cwd: string;
  home: string;
  mode: string;
  project: string | null;
  tool: string;
  input: Input;
}

export interface SessionAnswer {
  input?: Input;
  allow?: true;
  told?: string;
}

export interface Reaching {
  connected(): boolean;
  listening(): boolean;
}

interface Target {
  path: string;
  copy: string;
  moved: boolean;
}

export const SESSION_CALL_PATH = '/session/call';

const PATHS: Record<string, string> = { Read: 'file_path', Write: 'file_path', Edit: 'file_path', NotebookEdit: 'notebook_path', Glob: 'path', Grep: 'path' };
const SEARCHES = new Set(['Glob', 'Grep']);
const READS = new Set(['Read', 'Glob', 'Grep']);
const ASKS_NOTHING = 'bypassPermissions';
const EDITS_UNASKED = 'acceptEdits';
const READ_ONLY = new Set(['ls', 'cat', 'echo', 'pwd', 'head', 'tail', 'grep', 'wc', 'stat', 'du']);
const PLAIN_WORD = /^[\w@%+=:,./-]+$/;
const GLOB = /[*?[{]/;

function spelled(path: string): string {
  return PLAIN_WORD.test(path) ? path : quoted(path);
}

function climbs(path: string): boolean {
  return path === '..' || path.startsWith('../');
}

class Routing {
  readonly touched = new Map<string, KeptRoom>();
  private readonly copies: LocalCopies;
  private readonly call: SessionCall;
  private readonly rooms: readonly KeptRoom[];
  private readonly connected: boolean;
  private readonly made = new Map<string, Promise<string | null>>();

  constructor(copies: LocalCopies, call: SessionCall, rooms: readonly KeptRoom[], connected: boolean) {
    this.copies = copies;
    this.call = call;
    this.rooms = rooms;
    this.connected = connected;
  }

  private async copyOf(room: KeptRoom): Promise<string | null> {
    if (!this.made.has(room.ref)) this.made.set(room.ref, this.copies.sessionCopy(this.call, room, this.connected));
    const copy = await this.made.get(room.ref)!;
    if (copy !== null) this.touched.set(room.ref, room);
    return copy;
  }

  absolute(path: string): string {
    if (path === '~' || path.startsWith('~/')) return join(this.call.home, path.slice(1));
    return resolve(this.call.cwd, path);
  }

  async roomHolding(real: string): Promise<{ room: KeptRoom; rest: string; tree: boolean } | null> {
    const room = this.rooms.find(({ folder }) => within(real, folder));
    if (room === undefined) return null;
    const rest = real.slice(room.folder.length);
    return { room, rest, tree: rest !== '' && (await workTreeOn(room.folder, `${rest.slice(1)}/.`)) !== null };
  }

  async target(path: string): Promise<Target | null> {
    const real = await physical(path);
    const held = await this.roomHolding(real);
    if (held !== null) {
      const copy = held.tree ? null : await this.copyOf(held.room);
      return copy === null ? null : { path: `${copy}${held.rest}`, copy, moved: true };
    }
    const name = this.copies.sessionName(this.call);
    if (name === undefined) return null;
    const own = await physical(join(copiesFolder(), name));
    if (!within(real, own) || real === own) return null;
    const [handle, ...rest] = real.slice(own.length + 1).split('/');
    const room = this.rooms.find((one) => one.handle === handle);
    const copy = room === undefined ? null : await this.copyOf(room);
    if (copy === null) return null;
    const moved = (await physical(copy)) !== join(own, handle!);
    return { path: moved ? join(copy, ...rest) : path, copy, moved };
  }

  async started(path: string): Promise<boolean> {
    const { project, cwd } = this.call;
    if (project === null) return false;
    const folder = await physical(project);
    return within(await physical(cwd), folder) && within(await physical(path), folder);
  }

  async stays(target: Target): Promise<boolean> {
    return within(await physical(target.path), await physical(target.copy));
  }
}

async function fileCall(routing: Routing, call: SessionCall): Promise<Omit<SessionAnswer, 'told'>> {
  const { tool, input, mode } = call;
  const field = PATHS[tool]!;
  const named: { from: string; target: Target }[] = [];
  const changed: Input = {};
  const pattern = tool === 'Glob' && typeof input.pattern === 'string' && /^(?:\/|~\/)/.test(input.pattern) ? input.pattern : null;
  if (pattern !== null) {
    const from = pattern.slice(0, pattern.slice(0, GLOB.exec(pattern)?.index ?? pattern.length).lastIndexOf('/') + 1);
    const target = await routing.target(routing.absolute(from));
    if (target !== null) named.push({ from: routing.absolute(from), target });
    if (target?.moved) changed.pattern = `${target.path.replace(/\/$/, '')}/${pattern.slice(from.length)}`;
  }
  const given = typeof input[field] === 'string' ? (input[field] as string) : SEARCHES.has(tool) && pattern === null ? call.cwd : null;
  if (given !== null) {
    const target = await routing.target(routing.absolute(given));
    if (target !== null) named.push({ from: routing.absolute(given), target });
    if (target?.moved) changed[field] = target.path;
  }
  if (Object.keys(changed).length === 0) return {};
  const unasked = READS.has(tool) ? mode !== ASKS_NOTHING : mode === EDITS_UNASKED;
  const kept = await Promise.all(named.map(async ({ from, target }) => (await routing.started(from)) && (await routing.stays(target))));
  return { input: { ...input, ...changed }, ...(unasked && kept.every(Boolean) ? { allow: true as const } : {}) };
}

function replaced(source: string, word: Word, path: string): string {
  if (word.whole) return spelled(path);
  const { raw, quote } = word.folder!;
  return `${spelled(path.endsWith('/') ? path : `${path}/`)}${quote}${source.slice(raw, word.end)}`;
}

async function readsOnly(routing: Routing, call: SessionCall, { plain }: Commands, from: Target | null): Promise<boolean> {
  if (plain === null || call.mode === ASKS_NOTHING) return false;
  for (const [command, ...operands] of plain) {
    if (!command!.whole || !READ_ONLY.has(command!.value)) return false;
    for (const operand of operands) {
      if (!operand.whole && !operand.globbed) return false;
      if (operand.value.startsWith('-')) {
        if (operand.value.includes('/') || !operand.whole) return false;
        continue;
      }
      const named = operand.whole ? operand.value : operand.value.slice(0, operand.folder?.value ?? 0);
      const path = routing.absolute(named);
      if (!(await routing.started(path))) return false;
      const target = await routing.target(path);
      if (target !== null ? !(await routing.stays(target)) : from !== null && !named.startsWith('/')) return false;
    }
  }
  return routing.started(call.cwd);
}

async function shellCall(routing: Routing, call: SessionCall): Promise<Omit<SessionAnswer, 'told'>> {
  const { input, cwd, home } = call;
  if (typeof input.command !== 'string') return {};
  const source = input.command;
  const read = commandsOf(source, home);
  const here = await physical(cwd);
  const inside = await routing.roomHolding(here);
  const working = await routing.target(cwd);
  const from = working?.moved ? working : null;
  const edits: { word: Word; text: string }[] = [];
  for (const word of read.complete ? read.words : []) {
    if (word.command && !word.value.includes('/')) continue;
    const named = word.whole ? word.value : word.value.slice(0, word.folder?.value ?? 0);
    if (named === '') continue;
    const path = resolve(cwd, named);
    const slash = named.endsWith('/') && path !== '/' ? '/' : '';
    if (from !== null && inside !== null && !named.startsWith('/')) {
      const real = await physical(path);
      const stays = !climbs(relative(inside.room.folder, real)) && !climbs(relative(inside.room.folder, resolve(here, named)));
      if (stays && !(await routing.roomHolding(real))!.tree) continue;
      const target = await routing.target(path);
      edits.push({ word, text: replaced(source, word, `${target?.path ?? path}${slash}`) });
      continue;
    }
    const target = await routing.target(path);
    if (target?.moved) edits.push({ word, text: replaced(source, word, `${target.path}${slash}`) });
  }
  if (from === null && edits.length === 0) return {};
  let command = source;
  for (const { word, text } of edits.reverse()) command = `${command.slice(0, word.start)}${text}${command.slice(word.end)}`;
  const allow = await readsOnly(routing, call, read, from);
  if (from !== null && inside !== null) {
    await mkdir(from.path, { recursive: true });
    const back = `house_status=$? house_copy=${spelled(from.copy)}; case $PWD/ in "$house_copy"/*) cd ${spelled(inside.room.folder)}"\${PWD#"$house_copy"}" 2>/dev/null;; esac; (exit $house_status)`;
    const returns = read.complete && (allow || call.mode === ASKS_NOTHING);
    command = returns ? `cd ${spelled(from.path)} || exit\n${command}\n${back}` : `cd ${spelled(from.path)}\n${command}`;
  }
  return { input: { ...input, command }, ...(allow ? { allow: true as const } : {}) };
}

export async function routed(copies: LocalCopies, call: SessionCall, reaching: Reaching): Promise<SessionAnswer> {
  const shell = call.tool === 'Bash';
  if (!shell && !(call.tool in PATHS)) return {};
  const rooms = await copies.keptRooms();
  if (rooms.length === 0) return {};
  const routing = new Routing(copies, call, rooms, reaching.connected());
  const answer = await (shell ? shellCall(routing, call) : fileCall(routing, call));
  const told = await copies.sessionTold(call, [...routing.touched.keys()], reaching.listening);
  const lines = told.map(({ ref, path }) => `your work in ${routing.touched.get(ref)!.handle} happens in your copy ${path}`);
  return { ...answer, ...(lines.length === 0 ? {} : { told: lines.join('\n') }) };
}
