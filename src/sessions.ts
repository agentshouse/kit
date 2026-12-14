import { lstat, mkdir, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { mayRule, type Named } from './claude-rules.ts';
import type { KeptRoom, LocalCopies, OwnCopy, SessionOf } from './copies.ts';
import { houseInstructions } from './instructions.ts';
import { workTreeOn } from './manifest.ts';
import { commandsOf, type Commands, type Word } from './shell-words.ts';
import { quoted } from './shell.ts';
import { physical, within } from './workspace.ts';

type Input = Record<string, unknown>;

type Harness = SessionOf['harness'];

export interface SessionCall extends SessionOf {
  cwd: string;
  home: string;
  mode: string;
  project: string | null;
  tool: string;
  input: Input;
  cut: boolean;
}

export interface SessionAnswer {
  input?: Input;
  allow?: true;
  told?: string;
  refused?: string;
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

interface Place {
  was: string;
  now: string;
}

export const SESSION_CALL_PATH = '/session/call';

const MARKERS = 'it holds conflict markers';
const CUT = ' [truncated]';
const TOO_LONG = 'this command is too long for House to see where it works: write its long text to a file with the write tool, then run a shorter command';

const PATHS: Record<Harness, Record<string, string>> = {
  claude: { Read: 'file_path', Write: 'file_path', Edit: 'file_path', NotebookEdit: 'notebook_path', Glob: 'path', Grep: 'path' },
  codex: {},
  grok: { read_file: 'target_file', list_dir: 'target_directory', grep: 'path', write: 'file_path', search_replace: 'file_path' },
};
const SHELLS: Record<Harness, string> = { claude: 'Bash', codex: 'Bash', grok: 'run_terminal_command' };
const PATCH = 'apply_patch';
const PATCH_FILES = ['*** Add File: ', '*** Delete File: ', '*** Update File: '];
const UPDATE = PATCH_FILES[2]!;
const MOVE = '*** Move to: ';
const SEARCHES = new Set(['Glob', 'Grep', 'grep']);
const READS = new Set(['Read', 'Glob', 'Grep']);
const ASKS_NOTHING = 'bypassPermissions';
const EDITS_UNASKED = 'acceptEdits';
const READ_ONLY = new Set(['ls', 'cat', 'echo', 'pwd', 'head', 'tail', 'grep', 'wc', 'stat', 'du']);
const TAKE_PATHS = new Set(['cd', 'mkdir', 'touch', 'cp', 'mv', 'tee', 'install']);
const QUOTED_CLIMB = /^(['"])[./]*\1$/;
const PLAIN_WORD = /^[\w@%+=:,./-]+$/;
const GLOB = /[*?[{]/;

function spelled(path: string): string {
  return PLAIN_WORD.test(path) ? path : quoted(path);
}

function climbs(path: string): boolean {
  return path === '..' || path.startsWith('../');
}

async function there(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) !== null;
}

async function naming(path: string): Promise<Named> {
  return { path, folder: (await stat(path).catch(() => null))?.isDirectory() === true };
}

class Routing {
  readonly touched = new Map<string, KeptRoom>();
  private readonly copies: LocalCopies;
  private readonly call: SessionCall;
  private readonly rooms: readonly KeptRoom[];
  private readonly connected: boolean;
  private readonly own: OwnCopy | null;
  private readonly made = new Map<string, Promise<string | null>>();

  constructor(copies: LocalCopies, call: SessionCall, rooms: readonly KeptRoom[], connected: boolean, own: OwnCopy | null) {
    this.copies = copies;
    this.call = call;
    this.rooms = rooms;
    this.connected = connected;
    this.own = own;
  }

  private async copyOf(room: KeptRoom): Promise<string | null> {
    if (room.ref === this.own?.room) return this.own.path;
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
    const folder = this.copies.sessionFolder(this.call);
    if (folder === undefined) return null;
    const own = await physical(folder);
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

  async follows({ was }: Place, named: string): Promise<boolean> {
    const here = await physical(was);
    const held = await this.roomHolding(here);
    if (held === null) return false;
    const real = await physical(resolve(was, named));
    const outside = [real, resolve(here, named)].some((path) => climbs(relative(held.room.folder, path)));
    return !outside && !(await this.roomHolding(real))!.tree;
  }

  async names(path: string): Promise<boolean> {
    if (await there(path)) return true;
    const held = await this.roomHolding(await physical(path));
    const copy = held === null ? null : held.room.ref === this.own?.room ? this.own.path : await this.copies.standingCopy(this.call, held.room.ref);
    return copy !== null && there(`${copy}${held!.rest}`);
  }

  ruled(kind: 'read' | 'write' | 'shell', named: readonly Named[], commands: readonly string[] = []): Promise<boolean> {
    return mayRule({ home: this.call.home, anchors: [this.call.project!, this.call.cwd], kind, named, commands });
  }
}

async function fileCall(routing: Routing, call: SessionCall): Promise<Omit<SessionAnswer, 'told'>> {
  const { harness, tool, input, mode } = call;
  const field = PATHS[harness][tool]!;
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
  if (harness !== 'claude') return { input: { ...input, ...changed } };
  const unasked = READS.has(tool) ? mode !== ASKS_NOTHING : mode === EDITS_UNASKED;
  const kept = await Promise.all(named.map(async ({ from, target }) => (await routing.started(from)) && (await routing.stays(target))));
  const ruled = async () => routing.ruled(READS.has(tool) ? 'read' : 'write', await Promise.all(named.map(({ from }) => naming(from))));
  return { input: { ...input, ...changed }, ...(unasked && kept.every(Boolean) && !(await ruled()) ? { allow: true as const } : {}) };
}

function replaced(source: string, word: Word, path: string): string {
  if (word.whole) return spelled(path);
  const { raw, quote } = word.folder!;
  return `${spelled(path.endsWith('/') ? path : `${path}/`)}${quote}${source.slice(raw, word.end)}`;
}

async function readsOnly(routing: Routing, call: SessionCall, { plain }: Commands, from: Target | null): Promise<boolean> {
  if (plain === null || call.harness !== 'claude' || call.mode === ASKS_NOTHING) return false;
  const read: Named[] = [];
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
      read.push(await naming(path));
    }
  }
  return (await routing.started(call.cwd)) && !(await routing.ruled('shell', read, plain.map(([command]) => command!.value)));
}

async function meant(routing: Routing, source: string, word: Word, named: string, place: Place | null): Promise<Place> {
  const was = resolve(place?.was ?? '/', named);
  const now = resolve(place?.now ?? '/', named);
  if (place !== null && place.was !== place.now && !named.startsWith('/') && (await routing.follows(place, named))) return { was, now };
  const path = word.role === 'target' || (word.role === 'operand' && TAKE_PATHS.has(word.of!));
  if (!path && word.spaced && !word.whole) return { was, now };
  if (!path && /\s/.test(named) && !(await routing.names(was))) return { was, now };
  const target = await routing.target(was);
  if (target !== null) return { was, now: target.path };
  if (was === now) return { was, now };
  const climbed = !QUOTED_CLIMB.test(source.slice(word.start, word.end)) && (await there(`${place!.was}/${named}`));
  return { was, now: path || climbed ? was : now };
}

function writtenRoomPath(words: readonly Word[], at: number): boolean {
  const [command, verb, path] = words.slice(Math.max(0, at - 2), at + 1);
  return path?.role === 'operand' && verb?.role === 'operand' && verb.value === 'write' && command?.role === 'command' && basename(command.value) === 'house';
}

async function shellCall(routing: Routing, call: SessionCall): Promise<Omit<SessionAnswer, 'told'>> {
  const { input, cwd, home } = call;
  if (typeof input.command !== 'string') return {};
  const source = input.command;
  const working = await routing.target(cwd);
  if (call.cut && source.endsWith(CUT)) return { refused: TOO_LONG };
  const read = commandsOf(source, home);
  const here = await physical(cwd);
  const inside = await routing.roomHolding(here);
  const from = working?.moved ? working : null;
  const edits: { word: Word; text: string }[] = [];
  const start: Place = { was: cwd, now: from?.path ?? cwd };
  const places = new Map<Word, Place>();
  for (const [at, word] of read.complete ? read.words.entries() : []) {
    if ((word.role === 'command' && !word.value.includes('/')) || writtenRoomPath(read.words, at)) continue;
    const named = word.whole ? word.value : word.value.slice(0, word.folder?.value ?? 0);
    const place = word.after === 'start' ? start : word.after === 'unknown' ? null : (places.get(word.after) ?? null);
    if (named === '' || (place === null && !named.startsWith('/'))) continue;
    const landed = await meant(routing, source, word, named, place);
    places.set(word, landed);
    if (landed.now === resolve(place?.now ?? '/', named)) continue;
    const slash = named.endsWith('/') && landed.now !== '/' ? '/' : '';
    edits.push({ word, text: replaced(source, word, `${landed.now}${slash}`) });
  }
  if (from === null && edits.length === 0) return {};
  let command = source;
  for (const { word, text } of edits.reverse()) command = `${command.slice(0, word.start)}${text}${command.slice(word.end)}`;
  const allow = await readsOnly(routing, call, read, from);
  if (from !== null && inside !== null) {
    await mkdir(from.path, { recursive: true });
    const back = `house_status=$? house_copy=${spelled(from.copy)}; case $PWD/ in "$house_copy"/*) cd ${spelled(inside.room.folder)}"\${PWD#"$house_copy"}" 2>/dev/null;; esac; (exit $house_status)`;
    const returns = call.harness === 'claude' && read.complete && (allow || call.mode === ASKS_NOTHING);
    command = returns ? `cd ${spelled(from.path)} || exit\n${command}\n${back}` : `cd ${spelled(from.path)}\n${command}`;
  }
  return { input: { ...input, command }, ...(allow ? { allow: true as const } : {}) };
}

async function patchCall(routing: Routing, call: SessionCall): Promise<Omit<SessionAnswer, 'told'>> {
  const { input, cwd } = call;
  if (typeof input.command !== 'string') return {};
  const lines = input.command.split('\n');
  let updating = false;
  let moving = false;
  let changed = false;
  for (const [at, line] of lines.entries()) {
    const header: string = updating ? line.trimEnd() : line.trim();
    const marker: string | undefined = PATCH_FILES.find((one) => header.startsWith(one)) ?? (moving && header.startsWith(MOVE) ? MOVE : undefined);
    moving = marker === UPDATE;
    if (marker === undefined) continue;
    updating = marker === UPDATE || marker === MOVE;
    const named = header.slice(marker.length);
    const target = await routing.target(resolve(cwd, named));
    if (!target?.moved) continue;
    const from = line.indexOf(marker) + marker.length;
    lines[at] = `${line.slice(0, from)}${target.path}${line.slice(from + named.length)}`;
    changed = true;
  }
  return changed ? { input: { ...input, command: lines.join('\n') } } : {};
}

export async function routed(copies: LocalCopies, call: SessionCall, reaching: Reaching): Promise<SessionAnswer> {
  const shell = call.tool === SHELLS[call.harness];
  const patch = call.harness === 'codex' && call.tool === PATCH;
  if (!shell && !patch && !Object.hasOwn(PATHS[call.harness], call.tool)) return {};
  if (call.agentSession !== undefined && copies.sessionFolder(call) === undefined) return {};
  const own = call.agentSession === undefined ? null : copies.ownCopy(call.agentSession);
  const rooms = await copies.keptRooms();
  const routing = new Routing(copies, call, rooms, reaching.connected(), own);
  const answer = rooms.length === 0 ? {} : await (shell ? shellCall(routing, call) : patch ? patchCall(routing, call) : fileCall(routing, call));
  const told = await copies.sessionTold(call, [...routing.touched.keys()], reaching.listening);
  const unsaved = await copies.sessionUnsaved(call, reaching.listening);
  const lines = [
    ...(told.instructions ? [houseInstructions(), ''] : []),
    ...told.copies.map(({ ref, path }) => `your work in ${routing.touched.get(ref)!.handle} happens in your copy ${path}`),
    ...(unsaved.length === 0 ? [] : ['Not saved:', ...unsaved.map((file) => `- ${file.path}: ${file.refused ?? MARKERS}`)]),
  ];
  if (answer.refused !== undefined) return { refused: [...lines, answer.refused].join('\n') };
  return { ...answer, ...(lines.length === 0 ? {} : { told: lines.join('\n') }) };
}
