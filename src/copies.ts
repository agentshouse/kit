import type { KitBinaryChange, KitRun, LocalCopyRoom } from '@agentshouse/kit-wire';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseRoomPath, writeRoomPath } from '@agentshouse/mdmodel';
import { unlessAborted } from './abort.ts';
import { never, Pieces } from './pieces.ts';
import { HouseRefusal, retryDelay, type House } from './api.ts';
import { eachAtOnce, isDocument, receivedBinary } from './binaries.ts';
import { chunkEntries, stagedChunks, type Chunk, type Text } from './chunks.ts';
import { linkedFrom, linkedOut, paused, revisionInfo, roomInstructions, versionPath, type FileInfo, type RoomInstructions } from './files.ts';
import { doubled } from './hold.ts';
import { everyRoomInstructions, houseLines, sessionInstructions } from './instructions.ts';
import { agentFolder, kitHome, roomFolder, roomsFolder, sessionFolder, sessionsFolder, workspaceRoot } from './home.ts';
import {
  covered,
  digest,
  entriesIn,
  hashed,
  holding,
  keptFile,
  leaves,
  leftIn,
  MANIFEST,
  placed,
  readManifest,
  removed,
  scanned,
  scannedAt,
  writeManifest,
  written,
  type Entry,
  type Manifest,
  type Present,
  type Scan,
} from './manifest.ts';
import { answerDocument, environmentTool, saysWaiting, StillBusy, toolAnswer, Unsettled, type Forwarded, type Message, type ToolResult } from './mcp.ts';
import { asRoot, dropped, emptyDropped, folderMade, mark, put } from './read-only.ts';
import { attachRooms, heldAt, heldRooms, keepsCopies, shownAt } from './read-only-mount.ts';
import { PlaceRefused, refusalOf, type Refusal } from './refusals.ts';
import { againAfter, Held as HeldBack, Line, nextTry, type Patience, type ReadWait, Refused, SkillsUnanswered } from './refused.ts';
import { codeFolder, listedRef, REPOSITORIES } from './repositories.ts';
import { setAside, setAsideTold } from './set-aside.ts';
import {
  NO_ROOM_SKILLS,
  placeRoomSkills,
  removeRoomSkills,
  roomSkillsReading,
  SKILL_FOLDERS,
  type RoomSkillSet,
  type RoomSkillsReading,
  type RoomSkillsRecord,
} from './skills.ts';
import { keptName, present as found, removeFolder, rerooted, within } from './workspace.ts';

const ROOMS = 'rooms/';
const PLACES = 'places';
const NOT_READY = 'not ready yet; Kit copies it once House has built it';
const PROVENANCE = '_provenance';
const MEGABYTE = 1_000_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const ROOM_PATH_MAX = 4096;
const ROOM_PATHS = /(?<=')rooms\/[^']+(?=')|(?<=")rooms\/[^"]+(?=")|(?<![\w/])rooms\/[^\s'"`;|&<>()]+/g;
const KIT_IGNORES = ['.gitignore', '.ignore'];
const KIT_GIT = ['.git/refs/house/received', '.git/house-chunks', '.git/house-uploads', '.git/house-downloads'];
const KIT_FILES = ['AGENTS.md', 'CLAUDE.md'];
const INSTRUCTIONS_AT_ONCE = 2;
// A pass starts no further read of instructions after this long, so a busy House holds up the passes behind it for no longer.
const PASS_READS_MS = 60_000;
const READ_TOO_LONG = 'reading the instructions took a minute; the next download reads them';
const TURN_UNREAD = 'House did not answer within half a minute';
// What a turn or an opening asked for by the end of its half minute has this long to be answered.
const LAST_ANSWER_MS = 3_000;
// Rooms owed a read within this of each other are read by one wake, and the timer wakes no more often.
const WAKE_GAP_MS = 10_000;
// House may answer instructions from as far behind a change it told of as this.
const TOLD_LAG_MS = 10_000;
// The documents a Room's instructions are made from: its own, and the person's for every Room and for this one.
const ROOM_INSTRUCTIONS = 'settings/instructions.md';
const EVERY_ROOM = 'my-instructions-for-every-room.md';
const privateFor = (handle: string) => `rooms/${handle}/AGENTS.md`;
const IMPORTED = '@AGENTS.md\n';
const FOLDERS = 'folders.json';
// What the reads of the Rooms' instructions wait beside: the instructions in the folders of chats without a Room, and the Rooms' skills.
const OWN_FOLDERS = 'own folders';
const ROOMS_SKILLS = 'skills';
const LIST = 'list';
const PRIVATE = 'private';
const UNWRITTEN = 'unwritten';
const NOTHING_NEW = 'Nothing new from House.';
const NEXT = 'the next download';
const RECORDS = 'rooms';
const unreached = (what: string) => `this Environment does not reach the ${what}'s Room, so Kit has no folder to start it in`;
// A copy an earlier Kit kept whose conversion failed is tried again no sooner than a minute later, since each try reads its Room whole from House.
const CONVERSION_WAIT_MS = MINUTE_MS;
// Each further failure in a row doubles that wait up to an hour, so a conversion House keeps refusing reads its Room at most once an hour.
const CONVERSION_WAIT_CAP_MS = 60 * MINUTE_MS;
// A Session's start waits up to five minutes for its Room's folder, long enough for House to build a large Room's chunks and for Kit to copy them, so a folder that never comes still ends the start.
export const FOLDER_WAIT_MS = 5 * MINUTE_MS;
const unarrived = (folder: string) => `the Room’s folder ${folder} did not reach the Agent’s server within ${FOLDER_WAIT_MS / MINUTE_MS} minutes; try again`;

interface RoomFolder {
  name: string;
  lost?: true;
  generated?: Record<string, string>;
}

interface RoomIn {
  ref: string | null;
  handle: string;
}

export type Compared = Pick<Manifest, 'files' | 'kit' | 'skills' | 'generated'>;

interface Placed {
  session?: string;
  // The Room whose folder the Session works in.
  room?: string;
  // The Room of a Session that works in a folder of its own, since this Environment holds it below the Keep level.
  own?: string;
  run?: { code?: string };
}

export interface Place {
  directory: string;
  name: string | null;
  code: string | null;
}

export type Reader = (path: string) => Promise<string | null>;

export interface Opening {
  room_ref: string | null;
  name: string;
  run?: KitRun;
}

export interface Before {
  position: string;
  files: Manifest['files'];
}

interface Sent {
  op: string;
  path: string;
  to?: unknown;
  content?: unknown;
  base?: unknown;
}

export const UPDATE_PATH = '/copy/update';

export const BASES_PATH = '/copy/bases';

export const ASIDE_PATH = '/set-aside';
const UNSET_ASIDE = 'what stands there could not be set aside';

const FILLED = new Set(['write', 'delete']);

export type Bases = (string | null)[];

export interface Updating {
  message: Message;
  cwd: string;
  bases?: Bases;
}

function updateChanges({ params }: Message): Sent[] {
  const { changes } = params.arguments as { changes?: unknown };
  if (params.name !== 'update' || !Array.isArray(changes)) return [];
  return changes.filter((change: Partial<Sent> | null) => typeof change?.op === 'string' && typeof change.path === 'string') as Sent[];
}

function roomOf(path: unknown): string[] {
  const named = typeof path === 'string' ? parseRoomPath(path) : null;
  return named === null ? [] : [named.handle];
}

function restoredRoom(message: Message): string | null {
  const { op, room, ref } = message.params.arguments as { op?: unknown; room?: unknown; ref?: unknown };
  return message.params.name === 'room_update' && op === 'restore' && ref !== undefined && typeof room === 'string' ? room : null;
}

export async function keptCopyNamed({ message, cwd }: Updating): Promise<boolean> {
  const restored = restoredRoom(message);
  const rooms = new Set([...(restored === null ? [] : [restored]), ...updateChanges(message).flatMap(({ path, to }) => [...roomOf(path), ...roomOf(to)])]);
  if (rooms.size === 0) return false;
  const physical = await realpath(cwd).catch(() => cwd);
  const folder = join(kitHome(), 'local-copies', RECORDS);
  for (const name of (await readdir(folder).catch(() => [])).filter((held) => held.endsWith('.json'))) {
    const copy = JSON.parse(await readFile(join(folder, name), 'utf8').catch(() => 'null')) as Copied | null;
    if (copy === null || copy.unfollowed !== undefined) continue;
    if (rooms.has(copy.room_handle) || rooms.has(copy.room_ref) || within(physical, await realpath(shownAt(copy.repository)).catch(() => shownAt(copy.repository)))) return true;
  }
  return false;
}

export interface Replaced {
  path: string;
  revision: string;
  arrived: number | null;
}

function since(ms: number): string {
  const [count, unit] = ms < 2 * MINUTE_MS ? [ms / 1000, 'second'] : ms < 120 * MINUTE_MS ? [ms / MINUTE_MS, 'minute'] : ms < 2 * DAY_MS ? [ms / (60 * MINUTE_MS), 'hour'] : [ms / DAY_MS, 'day'];
  const whole = Math.max(1, Math.floor(count));
  return `${whole} ${unit}${whole === 1 ? '' : 's'} ago`;
}

// One line per document, since a script reads an answer's lines as YAML, which takes a name once.
export function writtenLines(message: Message, forwarded: Forwarded, replaced: readonly Replaced[] = []): string[] {
  const answer = message.params.name === 'update' ? updateAnswer(forwarded) : { accepted: [] };
  if ('refused' in answer) return [];
  return answer.accepted.flatMap(({ path, revision, content, proposal }) => {
    if (proposal !== undefined) return [];
    const over = revision === null ? undefined : replaced.find((one) => one.path === path && one.revision !== revision);
    const said = [...(typeof content === 'string' ? ['the stored text differs from what you sent'] : []), ...(over === undefined ? [] : [replacedVersion(over)])];
    return said.length === 0 ? [] : [`${path}: ${said.join('; ')}`];
  });
}

function replacedVersion({ path, revision, arrived }: Replaced): string {
  const version = arrived === null ? `version ${revision}` : `the version that came here ${since(Date.now() - arrived)}`;
  const { handle } = parseRoomPath(path)!;
  return `this replaced ${version}; if you did not start from it, house info '{"path":"${rootOf(handle)}/${revision}"}' shows its text and who saved it`;
}

export const DEFAULT_MAX_SIZE = 10;

export type Change =
  | { op: 'write'; path: string; content: string; base?: string }
  | { op: 'move'; path: string; to: string; base: string }
  | { op: 'delete'; path: string; base: string };

export interface Written {
  path: string;
  revision: string | null;
  content?: string | null;
  cut?: unknown;
  proposal?: unknown;
  from?: string;
  ref?: string;
}

export interface Upload {
  url: string;
  operation: string;
  bytes: number;
  sha256: string;
}

interface Copied {
  key: string;
  room_ref: string;
  room_handle: string;
  repository: string;
  position: string;
  log_epoch: string;
  write: string[];
  protected: string[];
  unfollowed?: 'unsaid' | 'said';
  levelled?: true;
}

type Copy = Copied;

interface Recorded {
  parent: string | null;
  files: Record<string, string | null>;
  binary?: Record<string, { bytes: number; sha256: string }>;
}

interface EarlierCopy extends Copied {
  house: string;
  read_only: string[];
  manifests: Record<string, Recorded>;
}

type Held = Copy | EarlierCopy;

type Version = string | { sha256: string; bytes: number };

interface RevisionsPage {
  revisions: { revision: string; content?: string | null; sha256: string; bytes: number }[];
}

interface Authority {
  room_ref: string;
  protected_paths: string[];
  operations: { write: string[] };
  position: string;
  log_epoch: string;
}

interface Discovery {
  bounds: { max_authored_file_bytes: number; max_prefixes: number };
  authorities: Authority[];
}

type Entered = Text | KitBinaryChange;

type Delta = Entered | { path: string; removed: true };

interface Enumerated {
  authority: string;
  position: string;
  log_epoch: string;
  changes: Delta[];
  next?: unknown;
}

type Listed =
  | { room_ref: string; ready: false }
  | { room_ref: string; ready: true; position: string; log_epoch: string; chunks: Chunk[]; models: Text[] };

interface Whole {
  position: string;
  log_epoch: string;
  entries: Iterable<Entered> | AsyncIterable<Entered>;
}

interface Wanted {
  key: string;
  handle: string;
  authority: Authority;
}

interface Scope {
  write: string[];
  protected: string[];
}

interface Report {
  touched: Map<string, string | null>;
  kept: Set<string>;
  followed: Map<string, string>;
}

export interface Fetching {
  attachments: boolean;
  maxSize: number;
  under?: string;
}

class NotHeld extends Error {}

// House answers `info` from a replica that may be ten seconds behind the list of changes, so a revision it has just listed may only be late.
const LATE_MS = 3_000;
const LATE_ASKS = 4;

async function shown(caller: Caller, handle: string, revision: string, asks: number): Promise<FileInfo | null | 'unheld'> {
  for (let left = asks; ; left--) {
    try {
      return await caller.revision(handle, revision);
    } catch (error) {
      if (refusalOf(error instanceof HouseRefusal ? error.text : causeOf(error))?.code !== 'not_found') throw error;
      if (left === 0) return 'unheld';
    }
    await paused(LATE_MS);
  }
}

interface Failures {
  lines: string[];
  inARow: number;
  across: { inARow: number };
}

function spent({ across }: Failures): boolean {
  return across.inARow >= FAILURES_IN_A_ROW_IN_ALL;
}

function stopped(failures: Failures): boolean {
  return failures.inARow >= FAILURES_IN_A_ROW || spent(failures);
}

function listed(lines: readonly string[]): string[] {
  const more = lines.length - FAILURES_NAMED;
  return [...lines.slice(0, FAILURES_NAMED), ...(more > 0 ? [`and ${more} more failed`] : [])];
}

interface Lacking {
  most: number;
  under: string;
}

// Whether a Room's record holds a newer revision of a file its folder still has at the earlier one.
async function owedIn(key: string): Promise<boolean> {
  const manifest = await readManifest(manifestOf(key)).catch(() => null);
  return Object.values(manifest?.files ?? {}).some((entry) => entry.due !== undefined);
}

interface DueRead {
  ref: string;
  root: string;
  // The Room's folder, or null where only Sessions in folders of their own read its instructions.
  folder: string | null;
  // Those folders, where the Room has none.
  own?: readonly string[];
  key: string | null;
}

interface Marked {
  from: string | null;
  again: number | null;
  asked: number | null;
}

interface Fetched {
  path: string;
  revision: string;
  file: string;
}

class NotReady extends Error {
  readonly rooms: readonly string[];

  constructor(rooms: readonly string[]) {
    super(NOT_READY);
    this.rooms = rooms;
  }
}

export type Submitted = { accepted: Written[] } | { refused: Refusal; admits?: number };

export function updateAnswer(forwarded: Forwarded): Submitted {
  const answer = toolAnswer(forwarded);
  if ('refused' in answer) return forwarded.admits === undefined ? answer : { ...answer, admits: forwarded.admits };
  const results = answerDocument<{ results?: (Omit<Written, 'revision'> & { revision?: string })[] } | null>(answer.text)?.results ?? [];
  return {
    accepted: results.flatMap(({ revision, ...written }) => [
      ...(written.from === undefined ? [] : [{ path: written.from, revision: null, content: null }]),
      { ...written, revision: revision ?? null },
    ]),
  };
}

export interface Caller {
  key: string;
  revision(handle: string, revision: string): Promise<FileInfo | null>;
  located(handle: string, revision: string): Promise<string | null>;
  instructions(root: string, until?: number): Promise<RoomInstructions>;
}

interface Asker extends Caller, Patience {
  // The calls this one is judged with; null for one that no earlier call holds back.
  line: Line | null;
}

// The Rooms a pass is about; null for every Room.
type Among = ReadonlySet<string> | null;

export interface Answered {
  refused: boolean;
  text: string;
}

// How many fetched files take the Room's lock, and write its record, together.
const PLACED_TOGETHER = 50;
// So many failed files in a row end a Room's fetching, and so many Rooms in a row that end so end it all, as a store out of order would take hours.
const FAILURES_IN_A_ROW = 20;
const ROOMS_IN_A_ROW = 2;
// Over all Rooms too, since a store out of order fails in Rooms that each hold too few files to end one.
const FAILURES_IN_A_ROW_IN_ALL = 40;
// The answer goes to an AI, which needs a few names and the count, not every one.
const FAILURES_NAMED = 10;

const HELD: Fetching = { attachments: false, maxSize: DEFAULT_MAX_SIZE };

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function overAt(readBy: number): AbortSignal {
  return AbortSignal.timeout(Math.max(0, readBy - Date.now()));
}

function houseCause(error: unknown): string {
  return error instanceof HouseRefusal ? (refusalOf(error.text)?.text ?? causeOf(error)) : causeOf(error);
}

function logged(error: unknown): void {
  process.stderr.write(`kit: ${causeOf(error)}\n`);
}

function shownIn(folders: readonly string[]): string[] {
  return folders.map((folder) => relative(workspaceRoot(), folder));
}

// The folders that hold a Room's instructions, as a message names them.
function namesOf({ root, own }: DueRead): string[] {
  return own === undefined ? [root] : shownIn(own);
}

function filesKept(names: readonly string[], cause: string): string {
  return `${names.join(', ')}: AGENTS.md kept as it was: ${cause}`;
}

function ownKept(folders: readonly string[], error: unknown): string {
  return filesKept(shownIn(folders), houseCause(error));
}

function skillsKept(root: string, error: unknown): string {
  return `${root}: its skills kept as they were: ${houseCause(error)}`;
}

function counted(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function revisedLine(root: string, paths: readonly string[]): string {
  return `${root}: ${paths.length === 1 ? 'attachment brought at its' : 'attachments brought at their'} new revision: ${paths.join(', ')}`;
}

function blankReport(): Report {
  return { touched: new Map<string, string | null>(), kept: new Set<string>(), followed: new Map<string, string>() };
}

function expiredAuthority(error: unknown): string | undefined {
  if (!(error instanceof HouseRefusal)) return undefined;
  try {
    const { error: refused } = JSON.parse(error.text) as { error?: { code?: unknown; authority?: unknown } };
    return refused?.code === 'expired' && typeof refused.authority === 'string' ? refused.authority : undefined;
  } catch {
    return undefined;
  }
}

function grouped<T>(items: readonly T[], size: number): T[][] {
  return items.flatMap((_, index) => (index % size === 0 ? [items.slice(index, index + size)] : []));
}

function covers(path: string, prefix: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
}

function sidecar(path: string): string {
  const segments = path.split('/');
  segments.splice(-1, 0, PROVENANCE);
  return segments.join('/');
}

function recordOf(key: string): string {
  return join(kitHome(), 'local-copies', `${key}.json`);
}

export function manifestOf(key: string): string {
  return join(kitHome(), 'local-copies', `${key}${MANIFEST}`);
}

function stagingPrefix(): string {
  return `.${createHash('sha256').update(kitHome()).digest('hex').slice(0, 16)}-`;
}

export async function sweptIn(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    if (name.startsWith(stagingPrefix())) await dropped(join(folder, name));
  }
}

function stagedIn(copy: string): string {
  return within(copy, kitHome()) ? kitHome() : workspaceRoot();
}

async function staging(copy: string): Promise<string> {
  const folder = join(stagedIn(copy), `${stagingPrefix()}work`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return `${folder}/`;
}

function rootOf(handle: string): string {
  return writeRoomPath({ handle, path: '' });
}

function placeOf(agentSession: string): string {
  return join(kitHome(), 'local-copies', PLACES, `${agentSession}.json`);
}

function kitsOwn(path: string): boolean {
  const named = path.toLowerCase();
  return (!path.includes('/') && KIT_FILES.some((name) => name.toLowerCase() === named)) || SKILL_FOLDERS.some((folder) => named.startsWith(`${folder}/`));
}

async function kitFiles(folder: string, text: string | null, stuck: readonly string[] = []): Promise<void> {
  const house = `${houseLines().join('\n')}\n`;
  const contents = new Map(text === null ? [] : [['AGENTS.md', text === '' ? house : `${house}\n${text}`], ['CLAUDE.md', IMPORTED]]);
  for (const name of KIT_FILES.filter((held) => !stuck.includes(held))) {
    const content = contents.get(name);
    const target = join(folder, name);
    if (content === undefined) await dropped(target);
    else if ((await readFile(target, 'utf8').catch(() => null)) !== content) {
      const temporary = `${await staging(folder)}${randomUUID()}`;
      await written(temporary, content, 0o444);
      await put(temporary, target);
    }
  }
}

function coversAny(names: readonly string[], path: string): boolean {
  return names.some((name) => covers(path, name));
}

function writtenUnhashed({ kit, skills, generated }: Compared, path: string): boolean {
  if (generated !== undefined) return false;
  return kit?.includes(path) === true || SKILL_FOLDERS.some((folder) => coversAny((skills?.names ?? []).map((name) => `${folder}/${name}`), path));
}

async function standing(folder: string, name: string, entry: Manifest['files'][string] | undefined, incoming: string | null): Promise<'absent' | 'same' | 'differs'> {
  const held = await found(join(folder, name)).catch(() => null);
  if (held === null) return 'absent';
  const sha256 = held.isFile() ? (await hashed(join(folder, name)).catch(() => null))?.sha256 : undefined;
  return sha256 !== undefined && (sha256 === incoming || entry?.sha256 === sha256) ? 'same' : 'differs';
}

export async function compared(folder: string, record: Compared, named: readonly string[] = ['']): Promise<{ held: string[]; strays: string[]; missing: string[]; trees: boolean; others: string[] }> {
  const held: string[] = [];
  const strays: string[] = [];
  const others: string[] = [];
  for (const from of named) {
    const found = await entriesIn(folder, from);
    strays.push(...found.others);
    others.push(...found.others);
    const { files } = found;
    for (const name of files) {
      const path = name.normalize('NFC');
      const entry = record.files[path];
      const sha256 = entry === undefined ? record.generated?.[path] : entry.sha256;
      const same = sha256 === undefined ? entry === undefined && writtenUnhashed(record, path) : await holding(folder, name, sha256).catch(() => false);
      (same ? held : strays).push(name);
    }
  }
  const kept = new Set(held.map((name) => name.normalize('NFC')));
  const recorded = [...Object.entries(record.files).flatMap(([path, entry]) => (entry.skipped ? [] : [path])), ...Object.keys(record.generated ?? {})];
  return { held, strays, missing: recorded.filter((path) => coversAny(named, path) && !kept.has(path)), trees: others.length > 0, others };
}

async function generatedIn(folder: string, record: Compared, names: readonly string[]): Promise<Record<string, string>> {
  const generated = Object.fromEntries(Object.entries(record.generated ?? {}).filter(([path]) => !coversAny(names, path)));
  for (const from of names) {
    for (const name of (await entriesIn(folder, from)).files) generated[name.normalize('NFC')] = (await hashed(join(folder, name)))!.sha256;
  }
  return generated;
}

function roomsNamed(args: unknown, key = '', named = new Map<string, Set<string>>()): Map<string, Set<string>> {
  if (typeof args === 'string') {
    const add = (room: string, path = '') => named.set(room, (named.get(room) ?? new Set()).add(path));
    const words = key === 'command' ? [...args.matchAll(ROOM_PATHS)].map(([word]) => word) : args.length > ROOM_PATH_MAX ? [] : [args];
    for (const path of words) {
      const parsed = parseRoomPath(path);
      if (parsed !== null) add(parsed.handle, parsed.path);
    }
    if (key === 'room' || key === 'rooms') add(args);
  } else if (Array.isArray(args)) for (const item of args) roomsNamed(item, key, named);
  else if (typeof args === 'object' && args !== null) for (const [name, value] of Object.entries(args)) roomsNamed(value, name, named);
  return named;
}

// House gave nothing to go on: it stayed busy, or did not answer the call.
function unanswered(error: unknown): boolean {
  return error instanceof StillBusy || error instanceof Unsettled;
}

async function asWritten(folder: string, { generated }: Compared): Promise<boolean> {
  for (const name of KIT_FILES) {
    const sha256 = generated?.[name];
    if (sha256 === undefined || !(await holding(folder, name, sha256).catch(() => false))) return false;
  }
  return true;
}

// Runs work on one Room's copy; told whether nobody held the Room's lock since the count given was taken.
type Section = <T>(key: string, since: number, work: (unmoved: boolean) => Promise<T>) => Promise<T>;

const HELD_ALREADY: Section = (_key, _since, work) => work(true);

function declaredWritable(path: string, copy: Scope): boolean {
  const deepest = (scopes: string[]) =>
    Math.max(-1, ...scopes.filter((scope) => covers(path, scope)).map((scope) => scope.length));
  return deepest(copy.write) > deepest(copy.protected);
}

function differing(left: string, right: string): number {
  const counts = new Map<string, number>();
  for (const line of left.split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1);
  let unmatched = 0;
  for (const line of right.split('\n')) {
    const held = counts.get(line) ?? 0;
    if (held > 0) counts.set(line, held - 1);
    else unmatched++;
  }
  return unmatched + [...counts.values()].reduce((sum, count) => sum + count, 0);
}

function sameBytes(file: { sha256: string; bytes: number }): string {
  return `${file.sha256}:${file.bytes}`;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

export function withLines(forwarded: Forwarded, lines: readonly string[]): Forwarded {
  if (lines.length === 0) return forwarded;
  const answer = JSON.parse(forwarded.text) as { result: ToolResult };
  return { ...forwarded, text: JSON.stringify({ ...answer, result: { ...answer.result, content: [...answer.result.content, { type: 'text', text: lines.join('\n') }] } }) };
}

function earlier(copy: Held): copy is EarlierCopy {
  return 'manifests' in copy;
}

function folderRecord({ generated }: RoomFolder): Compared {
  return { files: {}, ...(generated === undefined ? { kit: KIT_FILES } : { generated }) };
}

// Whether nothing stands at a Room's folder any more: it goes only while it is empty.
async function emptyGone(folder: string): Promise<boolean> {
  return (await emptyDropped(folder)) || !(await exists(folder));
}

async function emptiedFolders(folder: string): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await emptiedFolders(join(folder, entry.name));
  return emptyDropped(folder);
}

async function inTheWay(repository: string, path: string): Promise<string> {
  const segments = path.split('/');
  for (let count = 1; count < segments.length; count++) {
    const above = segments.slice(0, count).join('/');
    const standing = await found(join(repository, above));
    if (standing !== null && !standing.isDirectory()) return above;
  }
  return path;
}

function skillRecord(manifest: Manifest | null): RoomSkillsRecord | typeof UNWRITTEN | null {
  if (manifest === null) return null;
  return manifest.skills ?? (manifest.kit === undefined ? null : UNWRITTEN);
}

function changeSet(manifest: Manifest, scan: Scan): { added: string[]; changed: string[]; gone: string[]; adopted: string[] } {
  const { present, left } = scan;
  const unsent = (path: string) => kitsOwn(path) || leaves(left, path) || !covered(scan, path);
  const added: string[] = [];
  const changed: string[] = [];
  const adopted: string[] = [];
  for (const [path, file] of present) {
    const entry = manifest.files[path];
    if (unsent(path)) continue;
    if (entry === undefined) added.push(path);
    else if (entry.skipped && entry.sha256 === file.sha256) adopted.push(path);
    else if (entry.read_only) continue;
    else if (entry.sha256 !== file.sha256) changed.push(path);
  }
  const gone = Object.entries(manifest.files).flatMap(([path, entry]) => (!unsent(path) && !entry.read_only && !entry.skipped && !present.has(path) ? [path] : []));
  return { added, changed, gone, adopted };
}

function adopt(manifest: Manifest, paths: readonly string[]): void {
  for (const path of paths) {
    const { skipped: _skipped, ...held } = manifest.files[path]!;
    manifest.files[path] = held;
  }
}

export function changedPaths(changes: readonly Change[]): string[] {
  return [...new Set(changes.flatMap((change) => (change.op === 'move' ? [change.path, change.to] : [change.path])))].sort();
}

function recordedFiles(copy: EarlierCopy): Map<string, { revision: string; held?: { bytes: number; sha256: string } }> {
  const found = new Map<string, { revision: string; held?: { bytes: number; sha256: string } }>();
  const seen = new Set<string>();
  for (let manifest: Recorded | undefined = copy.manifests[copy.house]; manifest !== undefined; manifest = manifest.parent === null ? undefined : copy.manifests[manifest.parent]) {
    for (const [path, revision] of Object.entries(manifest.files)) {
      if (seen.has(path)) continue;
      seen.add(path);
      const held = manifest.binary?.[path];
      if (revision !== null) found.set(path, held === undefined ? { revision } : { revision, held });
    }
  }
  return found;
}

function recordedRevisions(copy: EarlierCopy, path: string): string[] {
  return [...new Set(Object.values(copy.manifests).flatMap((manifest) => (typeof manifest.files[path] === 'string' ? [manifest.files[path]] : [])))];
}

class Applying {
  private present = new Map<string, Present>();
  private left: string[] = [];
  private within: string[] | undefined;
  private readonly binaries: KitBinaryChange[] = [];
  private readonly leaving: string[] = [];

  private readonly repository: string;
  private readonly manifest: Manifest;
  private readonly scope: Scope;
  private readonly staging: string;
  private readonly report: Report;
  private readonly located: (revision: string) => Promise<string | null>;
  private readonly aside: (name: string) => Promise<boolean>;

  constructor(
    repository: string,
    manifest: Manifest,
    scope: Scope,
    staging: string,
    report: Report,
    located: (revision: string) => Promise<string | null>,
    aside: (name: string) => Promise<boolean>,
  ) {
    this.repository = repository;
    this.manifest = manifest;
    this.scope = scope;
    this.staging = staging;
    this.report = report;
    this.located = located;
    this.aside = aside;
  }

  async start(named?: readonly string[]): Promise<void> {
    const scan = named === undefined ? await scanned(this.repository) : await scannedAt(this.repository, named.flatMap((path) => [path, sidecar(path)]));
    this.present = scan.present;
    this.left = scan.left;
    this.within = scan.within;
    adopt(this.manifest, changeSet(this.manifest, scan).adopted);
  }

  private async seen(path: string): Promise<void> {
    if (this.within === undefined || this.within.includes(path)) return;
    const scan = await scannedAt(this.repository, [path]);
    for (const [name, file] of scan.present) this.present.set(name, file);
    this.left = [...new Set([...this.left, ...scan.left])].sort();
    this.within.push(path.normalize('NFC'));
  }

  private nameOf(path: string): string {
    return this.present.get(path)?.name ?? path;
  }

  private touch(path: string): void {
    if (!this.report.touched.has(path)) this.report.touched.set(path, this.present.get(path)?.sha256 ?? null);
  }

  private async untouched(path: string): Promise<boolean> {
    return ((await hashed(join(this.repository, this.nameOf(path))))?.sha256 ?? null) === (this.present.get(path)?.sha256 ?? null);
  }

  private async cleared(path: string, incoming: string | null): Promise<boolean> {
    const stands = await standing(this.repository, this.nameOf(path), this.manifest.files[path], incoming);
    if (stands === 'absent') {
      this.present.delete(path);
      return true;
    }
    if (stands === 'same') return true;
    if (!(await this.aside(this.nameOf(path)))) {
      this.report.kept.add(path);
      return false;
    }
    this.present.delete(path);
    return true;
  }

  private gone(path: string): boolean {
    return !this.present.has(path) && this.manifest.files[path]?.skipped !== true;
  }

  private async put(path: string, content: Buffer | string): Promise<void> {
    this.touch(path);
    await placed(this.staging, join(this.repository, this.nameOf(path)), content);
    this.present.set(path, { name: this.nameOf(path), sha256: digest(content), bytes: Buffer.byteLength(content) });
  }

  private async drop(path: string): Promise<void> {
    this.touch(path);
    await removed(this.repository, this.nameOf(path));
    this.present.delete(path);
  }

  private async readOnly(path: string, content: string, revision: string): Promise<void> {
    const sha256 = digest(content);
    if (!(await this.cleared(path, sha256))) return;
    if (this.present.get(path)?.sha256 !== sha256) await this.put(path, content);
    this.manifest.files[path] = { revision, sha256, bytes: Buffer.byteLength(content), read_only: true };
  }

  async text({ path, content, revision, provenance }: Text): Promise<void> {
    if (leaves(this.left, path)) return;
    if (provenance !== undefined) await this.readOnly(sidecar(path), provenance, revision);
    if (!declaredWritable(path, this.scope)) {
      await this.readOnly(path, content, revision);
      return;
    }
    const entry = this.manifest.files[path];
    const sha256 = digest(content);
    if (entry !== undefined && !entry.read_only && entry.revision === revision && entry.sha256 === sha256 && !this.gone(path)) return;
    if (!(await this.cleared(path, sha256))) return;
    if (this.present.get(path)?.sha256 !== sha256) await this.put(path, content);
    this.manifest.files[path] = { revision, sha256, bytes: Buffer.byteLength(content) };
  }

  binary(change: KitBinaryChange): void {
    if (!leaves(this.left, change.path)) this.binaries.push(change);
  }

  removal(path: string): void {
    if (!leaves(this.left, path)) this.leaving.push(path);
  }

  async finish(): Promise<void> {
    const leaving = new Map<string, string | null>();
    for (const path of this.leaving) {
      const entry = this.manifest.files[path];
      if (entry === undefined || entry.skipped || isDocument(path) || this.present.get(path)?.sha256 !== entry.sha256) continue;
      const moving = sameBytes(entry.due ?? entry);
      leaving.set(moving, leaving.has(moving) ? null : path);
    }
    const taken = new Set<string>();
    const movedFrom = (change: KitBinaryChange): string | undefined => {
      const from = leaving.get(sameBytes(change));
      if (from === undefined || from === null || taken.has(from)) return undefined;
      taken.add(from);
      return from;
    };
    for (const change of this.binaries) await this.attachment(change, movedFrom);
    for (const path of this.leaving) {
      if (taken.has(path)) continue;
      await this.removedHere(path);
      if (this.manifest.files[sidecar(path)]?.read_only) await this.removedHere(sidecar(path));
    }
  }

  private async attachment(change: KitBinaryChange, movedFrom: (change: KitBinaryChange) => string | undefined): Promise<void> {
    const { path, revision, bytes, sha256 } = change;
    const entry = this.manifest.files[path];
    if (entry !== undefined && entry.revision === revision && entry.sha256 === sha256 && !this.gone(path)) {
      delete entry.due;
      return;
    }
    if (!(await this.cleared(path, sha256))) return;
    const held: Entry = { revision, sha256, bytes, ...(declaredWritable(path, this.scope) ? {} : { read_only: true as const }) };
    const local = this.present.get(path);
    if (local?.sha256 === sha256) {
      this.manifest.files[path] = held;
      return;
    }
    const holds = entry !== undefined && !entry.skipped;
    if (!holds && local !== undefined) {
      this.report.kept.add(path);
      return;
    }
    const from = movedFrom(change);
    if (from !== undefined) {
      const target = join(this.repository, this.nameOf(path));
      this.touch(path);
      await put(join(this.repository, this.nameOf(from)), target);
      await removed(this.repository, this.nameOf(from));
      // A file still waiting for its newer bytes moves as it is, and goes on waiting at its new path.
      const { due, ...was } = this.manifest.files[from]!;
      const stands = due === undefined ? held : was;
      this.present.set(path, { name: this.nameOf(path), sha256: stands.sha256, bytes: stands.bytes });
      this.present.delete(from);
      delete this.manifest.files[from];
      this.manifest.files[path] = due === undefined ? held : { ...was, due: held };
      return;
    }
    if (holds && !entry.read_only && local !== undefined && !(await holding(this.repository, local.name, entry.sha256))) {
      this.report.kept.add(path);
      return;
    }
    // The new bytes of a held attachment are fetched after the pass, so that no Room waits for them.
    this.manifest.files[path] = holds ? { ...entry, due: held } : { ...held, skipped: true };
  }

  private async removedHere(path: string): Promise<void> {
    const entry = this.manifest.files[path];
    if (entry === undefined || !(await this.cleared(path, null))) return;
    const local = this.present.get(path);
    if (entry.skipped || local === undefined) {
      delete this.manifest.files[path];
      return;
    }
    if (!entry.read_only && (local.sha256 !== entry.sha256 || !(await this.untouched(path)))) {
      if (!(await this.followed(path, entry))) this.report.kept.add(path);
      return;
    }
    await this.drop(path);
    delete this.manifest.files[path];
  }

  private async followed(path: string, entry: Entry): Promise<boolean> {
    if (!(await this.untouched(path))) return false;
    const to = await this.located(entry.revision);
    if (to === null || to === path) return false;
    await this.seen(to);
    if (leaves(this.left, to)) return false;
    const there = this.manifest.files[to];
    if (there === undefined || there.read_only) return false;
    if ((there.skipped ? this.present.has(to) : this.present.get(to)?.sha256 !== there.sha256) || !(await this.untouched(to))) return false;
    const local = this.present.get(path)!;
    const target = join(this.repository, this.nameOf(to));
    this.touch(to);
    await put(join(this.repository, this.nameOf(path)), target);
    this.present.set(to, { name: this.nameOf(to), sha256: local.sha256, bytes: local.bytes });
    this.manifest.files[to] = { revision: entry.revision, sha256: entry.sha256, bytes: entry.bytes };
    await this.drop(path);
    delete this.manifest.files[path];
    this.report.followed.set(path, to);
    return true;
  }
}

function launchDirectory({ session, room }: Placed): string | null {
  return session === undefined || room !== undefined || within(session, sessionsFolder()) ? null : session;
}

export class LocalCopies {
  readonly owner: Asker;
  // Asks for what House told of, which waits for no call that Kit makes by itself.
  private readonly urgent: Asker;
  private readonly house: House;
  // The list of Rooms goes first: it is about no Room that House may keep refusing, and no pass waits behind it.
  private readonly line = new Line(() => this.selection(), () => this.goOn());
  private kept: Set<string> | null = null;
  private readonly copies = new Map<string, Held>();
  private readonly folders = new Map<string, RoomFolder>();
  private readonly places = new Map<string, Placed>();
  private readonly uncompared = new Set<string>();
  private readonly due = new Set<string>();
  private readonly first = new Set<string>();
  private readonly owed = new Map<string, Fetching>();
  private checking: string | null = null;
  // Whether a pass is making new copies, the Rooms whose changes are to be read beside it, and whether they are being read.
  private copying = false;
  private readonly beside = new Set<string>();
  private readsBeside = false;
  private sweeping = false;
  private readonly unread = new Set<string>();
  private readonly ahead = new Set<string>();
  // The turns and openings that wait for a Room's instructions, each until its time.
  private readonly awaited = new Map<string, Set<{ by: number }>>();
  private readonly readHere = new Set<string>();
  // The Rooms a turn waited for in vain, so none waits again until their instructions are read.
  private readonly inVain = new Set<string>();
  private readonly unreadable = new Map<string, string>();
  private readonly readers = { told: 0, own: 0 };
  private readTimer: NodeJS.Timeout | undefined;
  private readEnded = Promise.withResolvers<void>();
  private skillsReading: RoomSkillsReading | null = null;
  private asks = 0;
  private readonly newestAsk = new Map<string, number>();
  // The newest list of Rooms, and when it was asked for, or 0 where the next pass asks again.
  private chosen: LocalCopyRoom[] | null = null;
  private chosenAt = 0;
  private reached: ReadonlyMap<string, string> | null = null;
  // The Rooms House holds this Environment to at the Keep level, a copy of them kept here or not.
  private atKeep: ReadonlySet<string> = new Set();
  // The Rooms whose folder a Session is being started in, so that no pass takes it away meanwhile.
  private readonly starting = new Map<string, number>();
  // What House serves of the Rooms asked about last, kept so that what a pass left is not asked about again.
  private readonly authorities = new Map<string, Authority>();
  private prefixes = 1;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly pieces = new Pieces();
  // How often each lock was taken and given back.
  private readonly holds = new Map<string, number>();
  // How often and when House last told of each Room, and how often it connected, since this process started.
  private readonly told = new Map<string, number>();
  private readonly toldAt = new Map<string, number>();
  private connections = 0;
  // What each Room's instructions were last read against, and when to read them once more.
  private readonly instructedFrom = new Map<string, Marked>();
  private wake: NodeJS.Timeout | undefined;
  private wokeAt = 0;
  private passBegan = 0;
  // What a pass left, a Room or with null every Room, and when each may be gone on with.
  private readonly late = new Map<string | null, Refused>();
  private lateTimer: NodeJS.Timeout | undefined;
  private goingOn = false;
  private readonly unheard = new Map<string, Refused>();
  private readonly waiting = new Set<string>();
  private readonly asking = new Map<string | null, Promise<Answered>>();
  private passed = Promise.withResolvers<{ among: Among; refused: boolean }>();
  private readonly conversionWaits = new Map<string, { text: string; failures: number; until: number }>();
  private privateRoom: string | null = null;
  // The revision each document got from its last write through this Kit, and the Session or run that wrote it, null outside both.
  private readonly wroteLast = new Map<string, { revision: string; by: string | null }>();
  private answering: Promise<unknown> = Promise.resolve();
  private readonly skillRecords = new Map<string, RoomSkillsRecord | typeof UNWRITTEN | null>();
  private reskilling: Promise<void> = Promise.resolve();
  private reskill: Promise<void> | null = null;

  constructor(house: House) {
    this.house = house;
    this.owner = {
      key: 'owner',
      revision: (handle, revision) => revisionInfo((args) => environmentTool('info', args), handle, revision),
      located: (handle, revision) => versionPath((args) => environmentTool('info', args), handle, revision),
      instructions: (root, until) => roomInstructions((args) => environmentTool('info', args, until), root),
      line: this.line,
      patience: 0,
    };
    this.urgent = { ...this.owner, line: null };
  }

  async load(): Promise<void> {
    const home = join(kitHome(), 'local-copies');
    this.folders.clear();
    this.copies.clear();
    this.places.clear();
    this.due.clear();
    this.first.clear();
    this.owed.clear();
    this.instructedFrom.clear();
    this.unread.clear();
    this.ahead.clear();
    this.readHere.clear();
    this.inVain.clear();
    this.late.clear();
    this.authorities.clear();
    this.newestAsk.clear();
    this.chosen = this.reached = null;
    const folders = await readFile(join(home, FOLDERS), 'utf8').catch(() => null);
    if (folders !== null) for (const [ref, folder] of Object.entries(JSON.parse(folders) as Record<string, RoomFolder>)) this.folders.set(ref, folder);
    for (const name of (await readdir(join(home, RECORDS)).catch(() => [])).filter((held) => held.endsWith('.json'))) {
      const text = await readFile(join(home, RECORDS, name), 'utf8').catch(() => null);
      if (text === null) continue;
      const copy = JSON.parse(text) as Held;
      this.uncompared.add(copy.key);
      this.copies.set(copy.key, copy);
    }
    for (const name of (await readdir(join(home, PLACES)).catch(() => [])).filter((held) => held.endsWith('.json'))) {
      const text = await readFile(join(home, PLACES, name), 'utf8').catch(() => null);
      if (text !== null) this.places.set(name.slice(0, -'.json'.length), JSON.parse(text) as Placed);
    }
  }

  ended(): Promise<void> {
    return this.pieces.end();
  }

  async swept(): Promise<void> {
    for (const folder of new Set([roomsFolder(), workspaceRoot(), kitHome()])) await sweptIn(folder);
  }

  async guarded(): Promise<void> {
    if (asRoot()) {
      await attachRooms((folder) => this.unrecordedAside(folder, () => false));
    } else {
      await mkdir(roomsFolder(), { recursive: true, mode: 0o700 });
      await mark(roomsFolder(), true);
    }
  }

  async unrecordedMoved(): Promise<void> {
    const recorded = new Set([...(keepsCopies() ? this.roomCopies() : []).map((copy) => copy.repository), ...[...this.folders.values()].map(({ name }) => join(heldRooms(), name))]);
    await this.unrecordedAside(heldRooms(), (path) => recorded.has(path)).catch(logged);
    if (!keepsCopies()) for (const { key } of this.roomCopies()) this.copies.delete(key);
  }

  private async unrecordedAside(rooms: string, recorded: (path: string) => boolean): Promise<void> {
    for (const entry of await readdir(rooms, { withFileTypes: true })) {
      const path = join(rooms, entry.name);
      if (!recorded(path)) await this.folderAside(path, entry.isDirectory());
    }
  }

  private async folderAside(path: string, folder: boolean): Promise<void> {
    const handle = basename(path);
    if (!folder) {
      await this.asideIn({ ref: null, handle }, dirname(path), [handle]);
      return;
    }
    const { held, strays } = await compared(path, await this.recordAt(path));
    const stuck = await this.asideIn({ ref: null, handle }, path, strays);
    for (const name of held) await removed(path, name);
    if (stuck.length > 0 || !(await emptiedFolders(path))) throw new Error(`${path} holds what Kit could not set aside`);
  }

  private async recordAt(path: string): Promise<Compared> {
    const copy = this.roomCopies().find(({ repository }) => repository === path);
    const manifest = copy === undefined ? null : await readManifest(manifestOf(copy.key)).catch(() => null);
    if (manifest !== null) return manifest;
    const folder = [...this.folders.values()].find(({ name }) => name === basename(path));
    return folder === undefined ? { files: {} } : folderRecord(folder);
  }

  private async asideIn(room: RoomIn, folder: string, names: readonly string[]): Promise<string[]> {
    const moved = await setAside(room, folder, names);
    if (names.length > 0 && !asRoot()) await mark(folder, true);
    return names.filter((name) => !moved.includes(name));
  }

  private compares(key: string): boolean {
    const copy = this.copies.get(key);
    return copy !== undefined && !earlier(copy) && key.startsWith(ROOMS) && this.keeps(key) && !this.uncompared.has(key);
  }

  private async compared(key: string, named?: readonly string[]): Promise<{ documents: boolean; generated: boolean }> {
    const copy = this.copies.get(key) as Copy;
    const manifest = await readManifest(manifestOf(key)).catch(() => null);
    if (manifest === null || !(await exists(copy.repository))) return { documents: false, generated: false };
    const { strays, missing, trees } = await compared(copy.repository, manifest, named);
    await this.asideIn({ ref: copy.room_ref, handle: copy.room_handle }, copy.repository, strays);
    const generated = missing.filter(kitsOwn);
    if (generated.some((path) => !KIT_FILES.includes(path))) await this.unskilled(key, manifest);
    return { documents: trees || generated.length < missing.length, generated: generated.length > 0 };
  }

  private async unskilled(key: string, manifest: Manifest): Promise<void> {
    if (manifest.skills === undefined) return;
    const { approved: _approved, ...skills } = manifest.skills;
    manifest.skills = { ...skills, digest: '' };
    await this.marked(key, manifest);
  }

  // Brings back what a Room's folder misses; what kept House's text away, or null.
  private async refilled(key: string, asker: Asker): Promise<unknown> {
    const copy = this.copies.get(key) as Copy;
    try {
      const report = blankReport();
      const read = await this.save(await this.reread(copy, asker, report));
      await this.caughtUp([read], true, asker, new Map([[key, report]]), HELD_ALREADY);
      this.fetchAfter(Promise.resolve(), copy.room_ref);
      return null;
    } catch (error) {
      this.uncompared.add(key);
      this.leaves(copy.room_ref, error, asker);
      this.goOn();
      logged(`${rootOf(copy.room_handle)}: House's text is not back yet: ${houseCause(error)}`);
      return error;
    }
  }

  private async repaired(key: string, asker: Asker): Promise<unknown> {
    const { documents, generated } = await this.compared(key);
    const failed = documents ? await this.refilled(key, asker) : null;
    if (generated) this.lost(key.slice(ROOMS.length));
    if (failed === null) this.uncompared.delete(key);
    return failed;
  }

  private async compareDue(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (;;) {
        const key = [...this.first].find((held) => this.due.has(held)) ?? this.due.values().next().value;
        if (key === undefined) return;
        this.due.delete(key);
        this.first.delete(key);
        await this.checked(key).catch(logged);
      }
    } finally {
      this.sweeping = false;
    }
  }

  private async checked(key: string): Promise<void> {
    const standing = () => {
      const copy = this.copies.get(key);
      return this.uncompared.has(key) && this.keeps(key) && !earlier(copy!);
    };
    if (!standing()) return;
    this.checking = key;
    try {
      await this.exclusive(key, async () => {
        if (standing()) await this.repaired(key, this.owner);
      });
    } finally {
      this.checking = null;
      this.caughtAfter(key);
    }
  }

  private caughtAfter(key: string): void {
    const fetching = this.owed.get(key);
    if (fetching === undefined) return;
    this.owed.delete(key);
    const room = key.slice(ROOMS.length);
    // House may have refused the compare after it told of the Room.
    this.late.get(room)?.wanted();
    this.afterPass(this.answered(this.urgent, () => new Set([room]), (among) => this.fetched(false, this.urgent, fetching, among)), this.owner, fetching, room).then(({ refused, text }) => {
      if (refused) logged(text);
    }, logged);
  }

  private async entered(room: string, readBy: number): Promise<void> {
    const key = `${ROOMS}${room}`;
    const record = this.folders.get(room);
    if (this.compares(key)) {
      const asker = this.opening(this.inVain.has(room) ? 0 : readBy);
      await this.insisted(asker, async () => {
        const failed = this.keeps(key) ? await this.exclusive(key, () => this.repaired(key, { ...asker, patience: 0 })) : null;
        if (failed !== null) throw failed;
      });
    } else if (this.uncompared.has(key)) {
      this.first.add(key);
    } else if (!this.copies.has(key) && record !== undefined && record.lost !== true) {
      await this.exclusive(key, async () => {
        // A pass may have moved or copied the Room while this waited for its lock.
        const record = this.folders.get(room);
        if (this.copies.has(key) || record === undefined || record.lost === true) return;
        const folder = join(heldRooms(), record.name);
        const { strays, missing } = await compared(folder, folderRecord(record));
        if (strays.length + missing.length > 0) this.lost(room);
      });
    }
  }

  async asideTold(args: unknown): Promise<string | null> {
    const named = roomsNamed(args);
    if (named.size === 0) return null;
    for (const { key, room_handle: handle, room_ref: ref, repository } of this.roomCopies()) {
      const paths = [...new Set([handle, ref].flatMap((name) => [...(named.get(name) ?? [])]))].filter((path) => path !== '' && !kitsOwn(path));
      const documents: string[] = [];
      for (const path of paths) if (!(await found(join(repository, path)).catch(() => null))?.isDirectory()) documents.push(path);
      if (documents.length === 0 || !this.compares(key)) continue;
      await this.exclusive(key, async () => {
        if ((await this.compared(key, documents)).documents) await this.refilled(key, this.opening(0));
      }).catch(logged);
    }
    const handleOf = (ref: string) => this.copies.get(`${ROOMS}${ref}`)?.room_handle ?? this.folders.get(ref)?.name;
    return setAsideTold(({ room_ref: ref, handle }) => [handle, ...(ref === null ? [] : [ref, handleOf(ref)])].some((name) => name !== undefined && named.has(name)));
  }

  async connected(): Promise<void> {
    // House may have told of a change while no connection carried it.
    this.connections++;
    // A House that takes a new connection is asked afresh.
    for (const refused of [...this.late.values(), ...this.unheard.values()]) refused.over();
    this.prefixes = 1;
    this.line.heard();
    this.goOn();
    void this.caughtUpBeside(this.roomCopies().map((copy) => copy.room_ref));
    try {
      await this.selected(null);
    } finally {
      await this.reskilled();
    }
  }

  // A new Room may take minutes to copy, and a kept one waits for none of it. The pass that is to read a Room's changes still does, and says what this one could not bring.
  private async caughtUpBeside(rooms: readonly string[]): Promise<void> {
    if (!this.copying) return;
    for (const room of rooms) this.beside.add(room);
    if (this.readsBeside) return;
    this.readsBeside = true;
    while (this.copying && this.beside.size > 0) {
      const copies = [...this.beside].flatMap((room) => this.readableBeside(room));
      this.beside.clear();
      for (const group of grouped(copies, this.prefixes)) {
        const reports = new Map(group.map((copy) => [copy.key, blankReport()]));
        await this.caughtUp(group, false, this.urgent, reports, this.alone, []).catch(() => undefined);
      }
    }
    this.beside.clear();
    this.readsBeside = false;
  }

  private readableBeside(room: string): Copy[] {
    const copy = this.copies.get(`${ROOMS}${room}`);
    if (copy === undefined || earlier(copy) || copy.key === this.checking || !this.keeps(copy.key) || this.late.has(room) || !existsSync(copy.repository)) return [];
    return [copy];
  }

  isPrivate(room: string): boolean {
    return room === this.privateRoom;
  }

  async noticed(room: string): Promise<void> {
    this.told.set(room, (this.told.get(room) ?? 0) + 1);
    this.toldAt.set(room, Date.now());
    this.authorities.delete(room);
    for (const refused of [this.late, this.unheard]) refused.get(room)?.wanted();
    void this.caughtUpBeside([room]);
    try {
      await this.selected(room, this.urgent);
    } finally {
      if (room === this.privateRoom) await this.reskilled();
    }
  }

  download(caller: Caller, fetching: Fetching): Promise<Answered> {
    const asker = { ...caller, line: new Line(), patience: 0 };
    return this.afterPass(this.answered(asker, () => null, () => this.fetched(true, asker, fetching, null)), caller, fetching, null);
  }

  // Outside the chain of passes and a Room's lock, so a long fetch holds back no update, write or chat.
  private async afterPass(passing: Promise<Answered>, caller: Caller, fetching: Fetching, room: string | null): Promise<Answered> {
    const passed = await passing;
    const within = fetching.under === undefined ? null : parseRoomPath(fetching.under)!;
    const named = (copy: Held) => within === null || copy.room_handle === within.handle || copy.room_ref === within.handle;
    const copies = this.roomCopies().filter((copy) => this.keeps(copy.key) && !earlier(copy) && (room === null || copy.room_ref === room));
    const brought: string[] = [];
    const failed = room === null && within !== null && !copies.some(named) ? [`${fetching.under}: Kit keeps no copy of it here`] : [];
    const left: string[] = [];
    let leftInARow = 0;
    const across = { inARow: 0 };
    for (const copy of copies) {
      const { key, room_handle: handle } = copy;
      if (leftInARow === ROOMS_IN_A_ROW || across.inARow >= FAILURES_IN_A_ROW_IN_ALL) break;
      const lacking = fetching.attachments && named(copy) ? { most: fetching.maxSize, under: within?.path ?? '' } : null;
      // Read without the Room's lock, so that a Room that waits for nothing is not queued on.
      if (lacking === null && !(await owedIn(key))) continue;
      if (key === this.checking) {
        this.owe(key, fetching);
        continue;
      }
      const failures: Failures = { lines: failed, inARow: 0, across };
      let count = 0;
      try {
        // One fetch of a Room at a time, so that a download asked for again brings only what the one before it left.
        const { placed, revised } = await this.exclusive(`attachments ${key}`, () => this.attachmentsInto(key, caller, lacking, failures));
        count = placed;
        if (count > 0) brought.push(`${rootOf(handle)}: ${counted(count, 'file')} updated from House`);
        if (revised.length > 0) brought.push(revisedLine(rootOf(handle), revised.sort()));
      } catch (error) {
        failed.push(`${rootOf(handle)}: ${causeOf(error)}`);
      }
      if (failures.inARow >= FAILURES_IN_A_ROW) {
        leftInARow++;
        left.push(`${rootOf(handle)}: Kit left it after ${FAILURES_IN_A_ROW} failures in a row; download its attachments again`);
      } else if (count > 0) leftInARow = 0;
    }
    if (leftInARow === ROOMS_IN_A_ROW) left.push(`Kit stopped, as ${ROOMS_IN_A_ROW} Rooms in a row failed that way`);
    else if (across.inARow >= FAILURES_IN_A_ROW_IN_ALL) left.push(`Kit stopped after ${FAILURES_IN_A_ROW_IN_ALL} failures in a row; download the attachments again`);
    const lines = [...(passed.text === NOTHING_NEW ? [] : [passed.text]), ...brought, ...listed(failed), ...left];
    return { refused: passed.refused || failed.length > 0, text: lines.length === 0 ? NOTHING_NEW : lines.join('\n') };
  }

  private stops(failed: Failures): boolean {
    return stopped(failed) || this.pieces.signal.aborted;
  }

  private async attachmentsInto(key: string, caller: Caller, lacking: Lacking | null, failed: Failures): Promise<{ placed: number; revised: string[] }> {
    const asked = new Set<string>();
    let placed = 0;
    const revised: string[] = [];
    for (let passed = true; passed && !this.stops(failed); ) {
      const brought = await this.listedInto(key, caller, lacking, failed, asked);
      placed += brought.placed;
      revised.push(...brought.revised);
      passed = brought.passed;
    }
    return { placed, revised };
  }

  private async listedInto(key: string, caller: Caller, lacking: Lacking | null, failed: Failures, asked: Set<string>): Promise<{ placed: number; revised: string[]; passed: boolean }> {
    const { copy, wanted } = await this.exclusive(key, async () => {
      const copy = this.copies.get(key) as Copy;
      const skipped = lacking === null ? [] : await this.attached(copy, lacking.most, lacking.under);
      const { files } = await readManifest(manifestOf(key));
      const owed = Object.entries(files).flatMap(([path, { due }]) => (due === undefined ? [] : [{ path, revision: due.revision, asks: LATE_ASKS }]));
      const listed = [...owed, ...skipped.map(([path, { revision }]) => ({ path, revision, asks: 0 }))];
      return { copy, wanted: listed.filter(({ path, revision }) => !asked.has(`${revision} ${path}`)) };
    });
    for (const { path, revision } of wanted) asked.add(`${revision} ${path}`);
    let count = 0;
    let passed = false;
    const revised: string[] = [];
    for (const group of grouped(wanted, PLACED_TOGETHER)) {
      if (this.stops(failed)) break;
      const work = await staging(copy.repository);
      const files: Fetched[] = [];
      await eachAtOnce(group, async ({ path, revision, asks }) => {
        if (this.stops(failed)) return;
        const name = `${rootOf(copy.room_handle)}/${path}`;
        try {
          const file = await receivedBinary(work, name, async () => {
            const held = await this.pieces.answer(shown(caller, copy.room_handle, revision, asks));
            if (held === 'unheld') throw new NotHeld(`House holds no attachment at ${name}`);
            if (held === null) throw new Error(`House holds no attachment at ${name}`);
            return held;
          }, this.pieces.signal);
          files.push({ path, revision, file });
          failed.inARow = failed.across.inARow = 0;
        } catch (error) {
          // Only the store's trouble counts toward a limit: what House does not hold says nothing of the other files.
          if (!(error instanceof NotHeld)) {
            failed.inARow++;
            failed.across.inARow++;
          }
          const cause = causeOf(error);
          failed.lines.push(cause.includes(name) ? cause : `${name}: ${cause}`);
        }
      });
      const placed = await this.exclusive(key, () => this.fetchedInto(key, files, failed));
      count += placed.count;
      revised.push(...placed.revised);
      passed ||= placed.passed;
    }
    return { placed: count, revised, passed };
  }

  // The Room went on while its files were fetched, so only a file it still waits for at the same revision is put in place.
  private async fetchedInto(key: string, files: readonly Fetched[], failed: Failures): Promise<{ count: number; revised: string[]; passed: boolean }> {
    const copy = this.copies.get(key);
    const manifest = copy !== undefined && this.keeps(key) ? await readManifest(manifestOf(key)) : null;
    let count = 0;
    let passed = false;
    const revised: string[] = [];
    for (const { path, revision, file } of files) {
      const entry = manifest?.files[path];
      const at = copy === undefined ? '' : join(copy.repository, path);
      if (entry?.due?.revision === revision) {
        const local = (await hashed(at))?.sha256;
        const changed = local !== undefined && local !== entry.sha256 && local !== entry.due.sha256;
        if (changed && (await this.asideIn({ ref: copy!.room_ref, handle: copy!.room_handle }, copy!.repository, [path])).length > 0) {
          failed.lines.push(`${rootOf(copy!.room_handle)}/${path}: ${UNSET_ASIDE}, so House's change was not brought`);
        } else {
          await put(file, at);
          manifest!.files[path] = entry.due;
          revised.push(path);
          count++;
          continue;
        }
      } else if (entry?.skipped && entry.revision === revision && (await found(at)) === null) {
        const { skipped: _skipped, ...held } = entry;
        await put(file, at);
        manifest!.files[path] = held;
        count++;
        continue;
      } else if (manifest !== null && entry?.revision !== revision) passed = true;
      await rm(file, { force: true });
    }
    if (count > 0) await writeManifest(manifestOf(key), manifest!);
    return { count, revised, passed };
  }

  private selected(notice: string | null, asker = this.owner): Promise<Answered> {
    const queued = this.asking.get(notice);
    if (queued !== undefined && asker.toTheEnd === undefined) return queued;
    const asked = this.passing(() => {
      this.asking.delete(notice);
      return notice === null ? null : new Set([notice]);
    }, asker, notice);
    this.asking.set(notice, asked);
    return asked;
  }

  private passing(about: () => Among, asker: Asker, notice: string | null, goesOn = false): Promise<Answered> {
    const asked = this.answered(asker, about, async (among) => {
      const copied = await this.fetched(false, asker, HELD, among, goesOn);
      if (copied.refused && copied.text !== NOTHING_NEW) logged(copied.text);
      return copied;
    });
    this.fetchAfter(asked, notice);
    return asked;
  }

  // Fetches what a Room waits for, waited for by nobody; a refusal of the pass before it is logged where that pass is asked.
  private fetchAfter(passing: Promise<unknown>, room: string | null): void {
    const quiet = async () => {
      await this.line.opens();
      return { refused: false, text: NOTHING_NEW };
    };
    void this.afterPass(passing.then(quiet, quiet), this.owner, HELD, room).then(({ refused, text }) => {
      if (refused) logged(text);
    }, logged);
  }

  private async selection(): Promise<LocalCopyRoom[]> {
    const [asked, at] = [++this.asks, Date.now()];
    const { local_copy: answer } = await this.house.act('local-copies/selection/read', {});
    if (!this.newest(LIST, asked)) return this.chosen!;
    this.privateRoom = answer.rooms.find((room) => room.room_handle === PRIVATE)?.room_ref ?? null;
    const { rooms } = answer;
    this.atKeep = new Set(rooms.flatMap((room) => (room.level === 'keep' ? [room.room_ref] : [])));
    this.kept = keepsCopies() ? new Set(this.atKeep) : new Set();
    this.reached = new Map(rooms.map((room) => [room.room_ref, room.room_handle]));
    this.chosen = rooms;
    this.chosenAt = at;
    return rooms;
  }

  // Whether an answer was asked for after the last one taken of its kind, which it then replaces.
  private newest(kind: string, asked: number): boolean {
    if ((this.newestAsk.get(kind) ?? 0) > asked) return false;
    this.newestAsk.set(kind, asked);
    return true;
  }

  private answered(asker: Asker, about: () => Among, work: (among: Among) => Promise<Answered>): Promise<Answered> {
    let among: Among = null;
    const answered = this.answering.then(() => {
      this.passBegan = Date.now();
      among = about();
      return work(among);
    });
    const told = (refused: boolean) => {
      this.wakeForOwed();
      this.goOn();
      // A compare holds its Room while it waits for House, so it starts once the pass has written what it found.
      void this.compareDue();
      const { resolve } = this.passed;
      this.passed = Promise.withResolvers();
      resolve({ among, refused });
    };
    this.answering = answered.then(
      ({ refused }) => told(refused),
      (error: unknown) => {
        // A pass that threw may have reached no Room, so all it was about is gone on with, from the list of Rooms.
        this.chosenAt = 0;
        for (const work of among ?? [null]) this.leaves(work, error, asker, true);
        told(true);
      },
    );
    return answered;
  }

  // Kit goes on with it by itself: from the time House named, or from a wait of its own where no answer came.
  private leaves(work: string | null, error: unknown, asker: Asker, always = false): void {
    const held = this.late.get(work) ?? new Refused();
    if (!(error instanceof HeldBack)) {
      const wait = againAfter(error);
      if (wait === null && !always) {
        this.late.delete(work);
        return;
      }
      held.noted(houseCause(error), wait ?? { busy: false, named: null }, asker.line === null);
    }
    this.late.set(work, held);
  }

  // Goes on with all that waits for House, each from the time it may be asked for, and what House told of while the rest is held back too.
  private goOn(): void {
    this.readUnread();
    clearTimeout(this.lateTimer);
    const at = Math.min(...[...this.late.values()].filter(({ told }) => told || !this.line.held).map(({ again }) => again));
    if (this.goingOn || at === Number.POSITIVE_INFINITY) return;
    // One timer for all that passes left, at the earliest time one of it may be asked for.
    this.lateTimer = setTimeout(() => {
      this.goingOn = true;
      const due = (told: boolean) => [...this.late].flatMap(([work, held]) => (held.told === told && held.again <= Date.now() ? [work] : []));
      const told = due(true).length > 0;
      this.passing(() => {
        this.goingOn = false;
        const works = due(told);
        return works.includes(null) ? null : new Set(works as string[]);
      }, told ? this.urgent : this.owner, null, true).catch(logged);
    }, Math.max(0, at - Date.now())).unref();
  }

  // A pass that goes on with what others left asks for the list of Rooms, and for what House serves of each, only where House did not give it.
  private async fetched(refreshing: boolean, caller: Asker, fetching: Fetching, among: Among, goesOn = false): Promise<Answered> {
    if (refreshing) caller.patience = Date.now() + PASS_READS_MS;
    if (!goesOn) for (const ref of among ?? [...this.authorities.keys()]) this.authorities.delete(ref);
    const told = Math.max(0, ...[...(among ?? [])].map((ref) => this.toldAt.get(ref) ?? 0));
    const rooms = (goesOn && told < this.chosenAt ? this.chosen : null) ?? (await this.asked(caller, () => this.selection()));
    const about = (ref: string | null) => among === null || (ref !== null && among.has(ref));
    const reached = new Map(rooms.map((room) => [room.room_ref, room.room_handle]));
    const synced = new Map(rooms.filter((room) => room.level === 'keep' && keepsCopies()).map((room) => [`${ROOMS}${room.room_ref}`, room.room_handle]));
    const asked = new Map([...synced].filter(([key]) => about(key.slice(ROOMS.length))));
    const busy = this.leftOut(reached);
    if (busy !== null) {
      const ref = busy.slice(ROOMS.length);
      if (refreshing || about(ref) || about(this.privateRoom) || !synced.has(busy)) this.owe(busy, fetching);
    }
    // Each Room is locked only while the pass writes it, so whoever asks about another Room, or between two writes, waits for neither.
    const said: string[] = [];
    const ended: Held[] = [];
    let refused = false;
    const mark = refreshing ? 'said' : 'unsaid';
    for (const copy of this.roomCopies()) {
      if (copy.key === busy || synced.has(copy.key) || copy.unfollowed === 'said' || copy.unfollowed === mark) continue;
      await this.exclusive(copy.key, () => this.save({ ...this.copies.get(copy.key)!, unfollowed: mark }));
      ended.push(copy);
    }
    const current: Held[] = [];
    const wanted = new Map<string, string>();
    // What House refused, which Kit goes on with by itself, a person's download too; a Room whose time has not come stays for it.
    const left = new Set<string>();
    const leaves = (refs: readonly string[], error: unknown) => {
      refused = true;
      for (const ref of refs) {
        left.add(ref);
        this.leaves(ref, error, caller);
      }
    };
    for (const [key, handle] of asked) {
      if ((caller === this.owner || caller === this.urgent) && (this.late.get(key.slice(ROOMS.length))?.again ?? 0) > Date.now()) {
        left.add(key.slice(ROOMS.length));
        continue;
      }
      if (key === busy) {
        if (refreshing) said.push(`${rootOf(handle)}: still being checked against its folder; House’s changes follow`);
        continue;
      }
      try {
        const held = this.copies.get(key);
        if (held === undefined || !(await exists(held.repository)) || (!earlier(held) && !(await exists(manifestOf(key))))) {
          wanted.set(key, handle);
          continue;
        }
        const named = held.unfollowed === undefined && held.room_handle === handle ? held : await this.followedAs(key, handle);
        current.push(await this.renamed(named, busy));
      } catch (error) {
        refused = true;
        said.push(`${rootOf(handle)}: ${causeOf(error)}`);
      }
    }
    const unready: string[] = [];
    if (wanted.size > 0) {
      await this.discovered(new Map([...wanted].map(([key, handle]) => [key.slice(ROOMS.length), handle])), caller, (refs, error) => {
        if (refreshing) throw error;
        leaves(refs, error);
      });
      // A Room House refused goes last, so it holds back none of the others.
      const copying = [...wanted]
        .map(([key, handle]) => ({ key, handle, ref: key.slice(ROOMS.length) }))
        .filter(({ ref }) => !left.has(ref))
        .sort((one, other) => (this.late.get(one.ref)?.last ?? 0) - (this.late.get(other.ref)?.last ?? 0));
      this.copying = copying.length > 0;
      const waiting = [...this.asking.keys()].flatMap((room) => (room === null ? this.roomCopies().map((copy) => copy.room_ref) : [room]));
      void this.caughtUpBeside([...waiting, ...current.map((copy) => copy.room_ref)]);
      await this.each(copying, caller, 1, async ({ key, handle, ref }, { line, patience }) => {
        const authority = this.authorities.get(ref);
        if (authority === undefined) throw new Error('House serves nothing of it to copy');
        const room = { key, handle, authority };
        const copy = await this.copied(room, { ...this.owner, line, patience }, (whole) => this.materialized(room, whole, busy));
        said.push(`${rootOf(handle)}: copied to ${shownAt(copy.repository)}`);
      }, ({ handle, ref }, error) => {
        if (error instanceof NotReady) unready.push(...error.rooms);
        else leaves([ref], error);
        if (refreshing || !(error instanceof HeldBack)) said.push(`${rootOf(handle)}: ${causeOf(error)}`);
      }).finally(() => {
        this.copying = false;
      });
    }
    if (current.length > 0) {
      const reports = new Map<string, Report>(current.map((copy) => [copy.key, blankReport()]));
      const unconverted = new Map<string, string>();
      const causes = new Set<string>();
      await this.refreshed(current, unready, unconverted, caller, reports, (refs, error) => {
        leaves(refs, error);
        if (refreshing || !(error instanceof HeldBack)) causes.add(houseCause(error));
      });
      for (const copy of current) {
        const cause = unconverted.get(copy.key);
        if (cause !== undefined) {
          refused = true;
          left.add(copy.room_ref);
          this.late.delete(copy.room_ref);
          said.push(cause);
        } else if (unready.includes(copy.room_ref)) said.push(`${rootOf(copy.room_handle)}: ${NOT_READY}`);
        else said.push(...(await this.reported(this.copies.get(copy.key)!, reports.get(copy.key)!)));
      }
      said.push(...causes);
    }
    const unwritten = await this.foldered(rooms, new Set(synced.keys()), refreshing, caller, busy, caller.line === null ? (among ?? []) : []);
    const own = this.ownFolders();
    if (own.length > 0 && refreshing) {
      await this.ownInstructed(own, caller).catch((error: unknown) => {
        this.unanswered(OWN_FOLDERS, error);
        unwritten.push(ownKept(own, error));
      });
    } else if (own.length > 0 && about(this.privateRoom)) this.owes([OWN_FOLDERS]);
    if (refreshing) said.push(...unwritten);
    else unwritten.forEach(logged);
    if (refreshing) said.unshift(...ended.flatMap(({ key, room_handle: handle }) => (this.copies.has(key) ? [`${rootOf(handle)}: no longer followed; kept as it is`] : [])));
    for (const room of [...this.waiting]) if (about(room) && !unready.includes(room) && !left.has(room)) this.waiting.delete(room);
    for (const work of [...this.late.keys()]) if (about(work) && (work === null || !left.has(work))) this.late.delete(work);
    for (const room of unready) this.waiting.add(room);
    return { refused, text: said.length === 0 ? NOTHING_NEW : said.join('\n') };
  }

  private followedAs(key: string, handle: string): Promise<Held> {
    return this.exclusive(key, () => {
      const { unfollowed: _unfollowed, ...followed } = this.copies.get(key)!;
      return this.save({ ...followed, room_handle: handle });
    });
  }

  // A pass moves whatever stands where a Room's folder goes, so it waits for the compare where another Room takes the compared one's folder.
  private leftOut(reached: ReadonlyMap<string, string>): string | null {
    const busy = this.checking;
    const folder = busy === null ? undefined : this.copies.get(busy)?.repository;
    const taken = [...reached].some(([ref, handle]) => `${ROOMS}${ref}` !== busy && heldAt(roomFolder(handle)) === folder);
    return taken ? null : busy;
  }

  private owe(key: string, fetching: Fetching): void {
    const held = this.owed.get(key);
    const under = !held?.attachments ? fetching.under : !fetching.attachments || held.under === fetching.under ? held.under : undefined;
    this.owed.set(key, {
      ...(under === undefined ? {} : { under }),
      attachments: fetching.attachments || held?.attachments === true,
      maxSize: held?.attachments === true ? Math.max(held.maxSize, fetching.maxSize) : fetching.maxSize,
    });
  }

  private async reported(copy: Held, report: Report): Promise<string[]> {
    const root = rootOf(copy.room_handle);
    const moved = new Set([...report.followed].flat());
    let updated = 0;
    for (const [path, before] of report.touched) if (!moved.has(path) && ((await hashed(join(copy.repository, path)))?.sha256 ?? null) !== before) updated++;
    return [
      ...(updated === 0 ? [] : [`${root}: ${counted(updated, 'file')} updated from House`]),
      ...[...report.kept].sort().map((path) => `${root}/${path}: ${UNSET_ASIDE}, so House's change was not brought`),
      ...[...report.followed]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, to]) => `${root}/${path}: ${UNSET_ASIDE}, so House's move to ${root}/${to} was not brought`),
    ];
  }

  // The versions a call starts from, which its command keeps, so that a call sent again through the next Kit starts from the same ones.
  async bases(message: Message): Promise<Bases> {
    const given = (message.params.arguments as { changes?: unknown }).changes;
    if (!Array.isArray(given)) return [];
    const { changes } = (await this.based(message)).params.arguments as { changes: Sent[] };
    return changes.map((change, index) => (change === given[index] ? null : String(change.base)));
  }

  async based(message: Message, bases?: Bases): Promise<Message> {
    const given = message.params.arguments as { changes?: Sent[]; mount?: unknown };
    if (bases !== undefined) {
      if (bases.every((base) => base === null)) return message;
      const changes = given.changes!.map((change, index) => (bases[index] === null ? change : { ...change, base: bases[index] }));
      return { ...message, params: { ...message.params, arguments: { ...given, changes } } };
    }
    const unbased = new Set(given.mount === undefined ? updateChanges(message).filter(({ op, base }) => FILLED.has(op) && base === undefined) : []);
    if (unbased.size === 0) return message;
    const recorded = new Map<string, Manifest['files']>();
    for (const handle of new Set([...unbased].flatMap(({ path }) => roomOf(path)))) {
      const room = this.recordedRoom(handle);
      const key = room === null ? null : this.keptKey(room);
      const manifest = key === null ? null : await readManifest(manifestOf(key)).catch(() => null);
      if (manifest !== null) recorded.set(handle, manifest.files);
    }
    const filled = (change: Sent): Sent => {
      const named = unbased.has(change) ? parseRoomPath(change.path) : null;
      const revision = named === null ? undefined : recorded.get(named.handle)?.[named.path]?.revision;
      return revision === undefined ? change : { ...change, base: revision };
    };
    return { ...message, params: { ...message.params, arguments: { ...given, changes: given.changes!.map(filled) } } };
  }

  async replacing(message: Message, based: Message, by: string | null): Promise<Replaced[]> {
    const given = new Set(updateChanges(message));
    const replaced: Replaced[] = [];
    for (const change of updateChanges(based)) {
      if (given.has(change) || change.op !== 'write') continue;
      const { handle, path } = parseRoomPath(change.path)!;
      const copy = this.copies.get(this.keptKey(this.recordedRoom(handle)!) ?? '');
      if (copy === undefined) continue;
      const last = this.wroteLast.get(`${copy.key}/${path}`);
      if (by !== null && last?.by === by && last.revision === change.base) continue;
      const arrived = await stat(join(copy.repository, path)).then(({ mtimeMs }) => mtimeMs, () => null);
      replaced.push({ path: `${rootOf(copy.room_handle)}/${path}`, revision: String(change.base), arrived });
    }
    return replaced;
  }

  wrote(message: Message, forwarded: Forwarded, by: string | null): void {
    const answer = message.params.name === 'update' ? updateAnswer(forwarded) : { accepted: [] };
    if ('refused' in answer) return;
    for (const { path, revision } of answer.accepted) {
      const named = parseRoomPath(path);
      const room = named === null ? null : this.recordedRoom(named.handle);
      const key = room === null ? null : this.keptKey(room);
      if (key !== null && revision !== null) this.wroteLast.set(`${key}/${named!.path}`, { revision, by });
    }
  }

  async recorded(message: Message): Promise<Map<string, Before>> {
    const before = new Map<string, Before>();
    for (const handle of new Set(updateChanges(message).flatMap(({ path }) => roomOf(path)))) {
      const room = this.recordedRoom(handle);
      const key = room === null ? null : this.keptKey(room);
      const manifest = key === null ? null : await readManifest(manifestOf(key)).catch(() => null);
      if (manifest !== null) before.set(key!, { position: this.copies.get(key!)!.position, files: manifest.files });
    }
    return before;
  }

  async updated(message: Message, forwarded: Forwarded, before: ReadonlyMap<string, Before> = new Map()): Promise<Forwarded> {
    if (this.copies.size === 0 || 'refused' in toolAnswer(forwarded)) return forwarded;
    const restored = restoredRoom(message);
    const answer = message.params.name === 'update' ? updateAnswer(forwarded) : { accepted: [] };
    const accepted = 'refused' in answer ? [] : answer.accepted;
    const handles = new Set(restored === null ? accepted.flatMap(({ path }) => roomOf(path)) : [restored]);
    if (handles.size === 0) return forwarded;
    const asker = this.patient();
    const lines: string[] = [];
    for (const handle of handles) {
      let where = rootOf(handle);
      try {
        const room = this.recordedRoom(handle) ?? (await this.selectedRoom(handle, asker));
        const copy = room === null ? undefined : this.copies.get(this.keptKey(room) ?? '');
        if (copy === undefined) continue;
        where = shownAt(copy.repository);
        lines.push(...(await this.exclusive(copy.key, () => this.wroteInto(copy.key, handle, message, restored === null ? accepted : null, before.get(copy.key), asker))));
      } catch (error) {
        lines.push(`${where}: House accepted the update, but Kit could not write it here (${houseCause(error)}), so local integration is pending; the next notice brings House's text`);
      }
    }
    return withLines(forwarded, lines);
  }

  private recordedRoom(named: string): string | null {
    const given = [...(this.reached ?? [])].find(([, handle]) => handle === named)?.[0];
    if (given !== undefined) return given;
    const recordedIn = (copies: readonly Held[]) => copies.find((copy) => copy.unfollowed === undefined && (copy.room_handle === named || copy.room_ref === named))?.room_ref;
    const unkept = [...this.folders].find(([ref, folder]) => folder.lost !== true && (folder.name === named || ref === named))?.[0];
    return recordedIn(this.roomCopies()) ?? unkept ?? recordedIn([...this.copies.values()]) ?? null;
  }

  private async selectedRoom(handle: string, asker: Asker): Promise<string | null> {
    return (await this.asked(asker, () => this.selection())).find((room) => room.room_handle === handle)?.room_ref ?? null;
  }

  private async wroteInto(key: string, handle: string, message: Message, accepted: readonly Written[] | null, before: Before | undefined, asker: Asker): Promise<string[]> {
    const held = await this.converted(this.copies.get(key)!, asker);
    if (accepted === null) return this.broughtBack(held, asker);
    return this.wroteBack(held.room_handle === handle ? held : await this.save({ ...held, room_handle: handle }), updateChanges(message), accepted, before, asker);
  }

  private keptKey(room: string): string | null {
    const key = `${ROOMS}${room}`;
    return this.keeps(key) ? key : null;
  }

  private keeps(key: string): boolean {
    const copy = this.copies.get(key);
    return copy !== undefined && copy.unfollowed === undefined && (this.kept === null || this.kept.has(copy.room_ref));
  }

  private async broughtBack(copy: Copy, asker: Asker): Promise<string[]> {
    const report = blankReport();
    const [current] = await this.caughtUp([copy], true, asker, new Map([[copy.key, report]]), HELD_ALREADY);
    return this.reported(current!, { ...report, touched: new Map() });
  }

  private async wroteBack(copy: Copy, changes: readonly Sent[], accepted: readonly Written[], before: Before | undefined, asker: Asker): Promise<string[]> {
    const root = rootOf(copy.room_handle);
    const local = (path: string) => {
      const named = parseRoomPath(path);
      return named?.handle === copy.room_handle ? named.path : null;
    };
    const manifest = await readManifest(manifestOf(copy.key));
    const work = await staging(copy.repository);
    const { files } = manifest;
    let holed = false;
    const left = await leftIn(copy.repository);
    const lines: string[] = [];
    const pending = (path: string): void => {
      lines.push(`${root}/${path}: House accepted the update, but ${UNSET_ASIDE}, so local integration is pending`);
    };
    const cleared = async (path: string, incoming: string | null) =>
      (await standing(copy.repository, path, files[path], incoming)) !== 'differs' || (await this.asideIn({ ref: copy.room_ref, handle: copy.room_handle }, copy.repository, [path])).length === 0;
    const sent = (path: string) => {
      const named = changes.filter((change) => change.path === path);
      return named.length === 1 && named[0]!.op === 'write' && typeof named[0]!.content === 'string' ? named[0]!.content : undefined;
    };
    const deleting = changes.flatMap((change) => (change.op === 'delete' ? [local(change.path)].filter((path) => path !== null) : []));
    let changed = false;
    // A pass between the send and this write may have recorded something older or newer than it, so what it overtook is left as it is and asked of House again.
    let again = false;
    const overtaken = (path: string, revision: string | null) => {
      if (before === undefined) return false;
      const now = files[path]?.revision;
      if (now === revision) return false;
      const passed = now !== before.files[path]?.revision || (now === undefined && revision !== null && copy.position !== before.position);
      again ||= passed;
      return passed;
    };
    const dropped = async (path: string) => {
      if (overtaken(path, null)) return;
      if (!(await cleared(path, null))) {
        pending(path);
        return;
      }
      await removed(copy.repository, path);
      delete files[path];
      changed = true;
    };
    try {
      for (const written of accepted) {
        const path = local(written.path);
        const from = written.from === undefined ? null : local(written.from);
        if (written.ref !== undefined || [path, from].some((one) => one !== null && leaves(left, one))) continue;
        if (from !== null && files[from] !== undefined) {
          if (overtaken(from, null) || (path !== null && overtaken(path, written.revision))) continue;
          if (path === null) await dropped(from);
          else if (!(await cleared(from, null)) || !(await cleared(path, null))) pending(from);
          else {
            const { revision: _revision, ...entry } = files[from]!;
            if (entry.skipped !== true && !(await exists(join(copy.repository, from)))) holed = true;
            else if (entry.skipped !== true) {
              await put(join(copy.repository, from), join(copy.repository, path));
              await removed(copy.repository, from);
            }
            const moved = files[from]!;
            delete files[from];
            // A file still waiting for newer bytes keeps the revision of those it holds, so a later change is judged against what was seen.
            files[path] = moved.due === undefined ? { ...entry, revision: written.revision! } : { ...moved, due: { ...moved.due, revision: written.revision! } };
            changed = true;
          }
          continue;
        }
        if (path === null || path === '') continue;
        if (written.revision === null) {
          for (const held of Object.keys(files).filter((name) => !leaves(left, name) && deleting.some((gone) => covers(name, gone) && covers(name, path)))) await dropped(held);
          continue;
        }
        const entry = files[path];
        if (overtaken(path, written.revision) || (entry === undefined ? !isDocument(path) : entry.read_only === true || entry.skipped === true)) continue;
        const text = await this.textOf(written, sent(written.path), asker);
        if (!(await cleared(path, digest(text)))) {
          pending(path);
          continue;
        }
        await placed(work, join(copy.repository, path), text);
        files[path] = { revision: written.revision, sha256: digest(text), bytes: Buffer.byteLength(text) };
        changed = true;
      }
    } finally {
      if (changed) await writeManifest(manifestOf(copy.key), manifest);
    }
    if (holed) await this.refilled(copy.key, asker);
    if (again) lines.push(...(await this.broughtBack(this.copies.get(copy.key)!, asker)));
    return lines;
  }

  async placed(agentSession: string, opening: Opening | null, agentId: string, read: Reader, killed: AbortSignal, reads: ReadWait): Promise<Place> {
    const held = this.places.get(agentSession) ?? {};
    if (opening === null) {
      const code = held.run?.code ?? null;
      if (held.room === undefined) {
        if (held.own !== undefined) await this.ownStanding(held.session!, held.own, killed, reads);
        return { directory: held.session ?? agentFolder(agentId), name: null, code };
      }
      const { room } = held;
      await reads.of((readBy) => this.enteredBy(room, killed, readBy));
      const stands = () => this.standing(room, held.run !== undefined, killed, reads);
      await stands();
      await reads.of((readBy) => this.instructionsRead(room, killed, readBy));
      const directory = await this.settledIn(room, stands, async (directory) => {
        if (directory !== held.session) await this.savePlace(agentSession, { ...held, session: directory });
      });
      return { directory, name: null, code };
    }
    const reached = opening.room_ref === null ? null : await this.roomReached(opening.room_ref, opening.run !== undefined, killed, reads);
    if (reached?.level !== 'keep') return this.opened(agentSession, opening, reached, null, read, killed, reads);
    const { room_ref: ref } = reached;
    this.starting.set(ref, (this.starting.get(ref) ?? 0) + 1);
    try {
      return await this.opened(agentSession, opening, reached, ref, read, killed, reads);
    } finally {
      const left = this.starting.get(ref)! - 1;
      if (left === 0) this.starting.delete(ref);
      else this.starting.set(ref, left);
    }
  }

  // Opens in the folder of the Room named, or in a folder of the Session's own where none is.
  private async opened(agentSession: string, opening: Opening, reached: LocalCopyRoom | null, room: string | null, read: Reader, killed: AbortSignal, reads: ReadWait): Promise<Place> {
    const held = this.places.get(agentSession) ?? {};
    if (room !== null) {
      await reads.of((readBy) => this.enteredBy(room, killed, readBy));
      await this.arrived(reached!, killed);
      await reads.of((readBy) => this.instructionsRead(room, killed, readBy));
    }
    const alone = () => (reached === null ? reads.of((readBy) => this.ownFolder(opening.name, killed, readBy)) : this.ownFolderIn(agentSession, opening.name, reached, killed, reads));
    const own = room !== null ? null : ((reached === null ? launchDirectory(held) : null) ?? (await alone()));
    const repository = opening.run?.repository ?? null;
    const code =
      held.run?.code ??
      (repository === null
        ? undefined
        : await codeFolder(
            repository,
            opening.run!.name,
            () => reads.of((readBy) => unlessAborted(this.listed(opening.room_ref, repository.url, read, readBy), killed)),
            (key, work) => this.exclusive(key, work),
          ));
    if (code !== undefined && code !== held.run?.code) await this.exclusive(PLACES, () => this.savePlace(agentSession, { ...this.places.get(agentSession), run: { code } }));
    const stands = async () => own ?? (await this.standing(room!, opening.run !== undefined, killed, reads));
    const directory = await this.settledIn(room, stands, (directory) =>
      this.savePlace(agentSession, {
        session: directory,
        ...(room === null ? (reached === null ? {} : { own: reached.room_ref }) : { room }),
        ...(opening.run === undefined ? {} : { run: code === undefined ? {} : { code } }),
      }),
    );
    return { directory, name: opening.run?.name ?? opening.name, code: code ?? null };
  }

  private async standing(room: string, run: boolean, killed: AbortSignal, reads: ReadWait): Promise<string> {
    return (await this.roomFolderOf(room)) ?? (await this.arrived(await this.roomReached(room, run, killed, reads), killed));
  }

  private async settledIn(room: string | null, stands: () => Promise<string>, saved: (directory: string) => Promise<void>): Promise<string> {
    for (;;) {
      const directory = await stands();
      const held = await this.exclusive(PLACES, async () => {
        if (room !== null && (await this.roomFolderOf(room)) !== directory) return false;
        await saved(directory);
        return true;
      });
      if (held) return directory;
    }
  }

  async instructionsCurrent(agentSession: string, killed: AbortSignal, reads: ReadWait): Promise<void> {
    const { room, own } = this.places.get(agentSession) ?? {};
    const ref = room ?? own;
    if (ref !== undefined) await reads.of((readBy) => this.instructionsRead(ref, killed, readBy));
  }

  private async enteredBy(room: string, killed: AbortSignal, readBy: number): Promise<void> {
    await unlessAborted(this.entered(room, readBy), AbortSignal.any([killed, overAt(readBy + LAST_ANSWER_MS)])).catch((error: unknown) => {
      killed.throwIfAborted();
      logged(error);
    });
  }

  // The first turn in a Room since the start waits for its instructions; where that is in vain, those after it start at once until they are read.
  private async instructionsRead(ref: string, killed: AbortSignal, readBy: number): Promise<void> {
    if (this.readHere.has(ref) || this.inVain.has(ref)) return;
    const over = AbortSignal.any([killed, overAt(readBy + LAST_ANSWER_MS)]);
    let root = ref;
    const unread = (cause: string) => {
      this.inVain.add(ref);
      logged(`${root}: a turn starts on instructions Kit could not read again: ${cause}`);
    };
    const waiter = { by: readBy };
    this.awaited.set(ref, (this.awaited.get(ref) ?? new Set()).add(waiter));
    this.unreadable.delete(ref);
    this.unheard.get(ref)?.wanted();
    try {
      for (;;) {
        const { promise: ended } = this.readEnded;
        const room = await unlessAborted(this.exclusive(`${ROOMS}${ref}`, () => this.roomNow(ref)), over);
        if (room === null || this.readHere.has(ref)) return;
        root = namesOf(room).join(', ');
        const refused = this.unheard.get(ref);
        const cause = this.unreadable.get(ref) ?? (refused !== undefined && refused.last >= readBy ? refused.cause : null);
        if (cause !== null) return unread(cause);
        if ((this.instructedFrom.get(ref)?.asked ?? null) === null) this.unread.add(ref);
        this.readUnread();
        await unlessAborted(ended, over);
      }
    } catch (error) {
      if (killed.aborted || !over.aborted) throw error;
      unread(this.unheard.get(ref)?.cause ?? TURN_UNREAD);
    } finally {
      const waiters = this.awaited.get(ref)!;
      waiters.delete(waiter);
      if (waiters.size === 0) this.awaited.delete(ref);
    }
  }

  private async roomNow(ref: string): Promise<DueRead | null> {
    const handle = this.reached === null ? undefined : this.reached.get(ref);
    if (this.reached !== null && handle === undefined) return null;
    const key = `${ROOMS}${ref}`;
    const copy = this.copies.get(key);
    const stands = (folder: string, followed: boolean) => (this.reached === null && followed) || this.hasFolder(ref, folder);
    if (copy !== undefined && (await exists(copy.repository)) && stands(copy.repository, copy.unfollowed === undefined)) {
      return earlier(copy) ? null : { ref, root: rootOf(handle ?? copy.room_handle), folder: copy.repository, key };
    }
    const record = this.folders.get(ref);
    if (record !== undefined && record.lost !== true && stands(join(heldRooms(), record.name), true)) {
      return { ref, root: rootOf(handle ?? record.name), folder: join(heldRooms(), record.name), key: null };
    }
    const own = await this.ownFoldersIn(ref);
    return own.length === 0 ? null : { ref, root: rootOf(handle ?? basename(own[0]!)), folder: null, own, key: null };
  }

  // A Room below the Keep level has a folder only while a Session that opened there works in it.
  private hasFolder(ref: string, folder: string | null): boolean {
    if (this.atKeep.has(ref) || this.starting.has(ref)) return true;
    return [...this.places.values()].some(({ session, room }) => room === ref || (folder !== null && session !== undefined && within(session, shownAt(folder))));
  }

  private async ownFoldersIn(ref: string): Promise<string[]> {
    const folders = [...this.places.values()].flatMap(({ session, own }) => (own === ref && session !== undefined ? [session] : []));
    const standing = await Promise.all(folders.map(exists));
    return folders.filter((_, at) => standing[at]);
  }

  async resumes(agentSession: string, agentId: string): Promise<void> {
    if (this.placeless(agentSession) && (await exists(agentFolder(agentId)))) await this.worksIn(agentSession, agentFolder(agentId));
  }

  async worksIn(agentSession: string, directory: string): Promise<void> {
    await this.exclusive(PLACES, async () => {
      if (this.placeless(agentSession)) await this.savePlace(agentSession, { ...this.places.get(agentSession), session: directory });
    });
  }

  private placeless(agentSession: string): boolean {
    const held = this.places.get(agentSession);
    return held?.session === undefined && held?.room === undefined;
  }

  private async ownFolder(name: string, killed: AbortSignal, readBy: number): Promise<string> {
    const folder = sessionFolder(name);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const unwritten = await unlessAborted(this.ownInstructed([folder], this.opening(readBy)), AbortSignal.any([killed, overAt(readBy + LAST_ANSWER_MS)])).then(
      () => null,
      (failed: unknown) => {
        killed.throwIfAborted();
        const error = failed instanceof DOMException ? new Unsettled(TURN_UNREAD) : failed;
        this.unanswered(OWN_FOLDERS, error);
        this.readUnread();
        return ownKept([folder], error);
      },
    );
    if (unwritten !== null) {
      logged(unwritten);
      if (!(await exists(join(folder, 'AGENTS.md')))) await kitFiles(folder, '');
    }
    return folder;
  }

  // The place is kept before the Room's instructions are read, since they go into every folder a place names.
  private async ownFolderIn(agentSession: string, name: string, { room_ref: ref, room_handle: handle }: LocalCopyRoom, killed: AbortSignal, reads: ReadWait): Promise<string> {
    const folder = join(sessionFolder(name), handle);
    await this.exclusive(PLACES, async () => {
      const { session, own, run } = this.places.get(agentSession) ?? {};
      // A Session that opens anew goes on in the folder it had, under the name its Room has now, which is the one House tells it.
      if (own === ref && session !== undefined && session !== folder) await rename(session, folder).catch(() => undefined);
      await this.savePlace(agentSession, { session: folder, own: ref, ...(run === undefined ? {} : { run }) });
    });
    await this.ownStanding(folder, ref, killed, reads);
    return folder;
  }

  private async ownStanding(folder: string, ref: string, killed: AbortSignal, reads: ReadWait): Promise<void> {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const written = () => exists(join(folder, 'AGENTS.md'));
    if (!(await written())) {
      // Under the Room's lock, so that a read that did not see this folder is not taken for one that wrote into it.
      await this.exclusive(`${ROOMS}${ref}`, async () => {
        this.readHere.delete(ref);
        this.inVain.delete(ref);
      });
    }
    await reads.of((readBy) => this.instructionsRead(ref, killed, readBy));
    if (!(await written())) await kitFiles(folder, '');
  }

  private async ownInstructed(folders: readonly string[], asker: Asker | null): Promise<void> {
    let asked = ++this.asks;
    const read = () => {
      asked = ++this.asks;
      return everyRoomInstructions(0);
    };
    const everyRoom = this.privateRoom === null ? null : await (asker === null ? read() : this.asked(asker, read));
    for (const folder of folders) {
      await this.exclusive(folder, async () => {
        if (this.newest(folder, asked)) await kitFiles(folder, sessionInstructions(folder, everyRoom));
      });
    }
  }

  private ownFolders(): string[] {
    return [...new Set([...this.places.values()].flatMap(({ session, room, own }) => (room === undefined && own === undefined && session !== undefined && within(session, sessionsFolder()) ? [session] : [])))].sort();
  }

  roomFolderAt(agentSession: string): string | null {
    const { session, room, own } = this.places.get(agentSession) ?? {};
    return room === undefined && own === undefined ? null : session!;
  }

  private async roomFolderOf(room: string): Promise<string | null> {
    const copy = this.copies.get(`${ROOMS}${room}`);
    if (copy !== undefined && keepsCopies() && (await exists(copy.repository))) return shownAt(copy.repository);
    const record = this.folders.get(room);
    if (record === undefined || record.lost === true) return null;
    const folder = join(heldRooms(), record.name);
    return (await exists(folder)) ? shownAt(folder) : null;
  }

  private async roomReached(room: string, run: boolean, killed: AbortSignal, reads: ReadWait): Promise<LocalCopyRoom> {
    const reached = await reads.of((readBy) => unlessAborted(this.reachedRoom(room, readBy), killed));
    if (reached === null) throw new PlaceRefused(unreached(run ? 'Run' : 'chat'));
    return reached;
  }

  private async arrived({ room_ref: room, room_handle: handle }: LocalCopyRoom, killed: AbortSignal): Promise<string> {
    const waiting = AbortSignal.any([killed, AbortSignal.timeout(FOLDER_WAIT_MS)]);
    let refusals = 0;
    let asks = true;
    this.late.get(room)?.wanted();
    try {
      for (;;) {
        const { promise: passed } = this.passed;
        const directory = await this.roomFolderOf(room);
        if (directory !== null) return directory;
        if (asks) this.selected(room, this.opening(0)).catch(logged);
        const { among, refused } = await unlessAborted(passed, waiting);
        // What House refused of it Kit goes on with by itself, and House's notice asks for a Room it had not built yet; what else kept the Room out is tried again on the jittered curve.
        asks = refused && (among === null || among.has(room)) && !this.late.has(room);
        if (asks) await delay(retryDelay(refusals++), undefined, { signal: waiting });
      }
    } catch (error) {
      if (killed.aborted || !waiting.aborted) throw error;
      throw new PlaceRefused(unarrived(roomFolder(handle)));
    }
  }

  private async listed(room: string | null, url: string, read: Reader, readBy: number): Promise<string | null> {
    const reached = room === null ? null : await this.reachedRoom(room, readBy);
    if (reached === null) throw new PlaceRefused(`this Environment does not reach the Run's Room, so Kit cannot read its ${REPOSITORIES}`);
    return listedRef(await read(`${rootOf(reached.room_handle)}/${REPOSITORIES}`), url);
  }

  deleted(agentSession: string): Promise<void> {
    return this.exclusive(PLACES, async () => {
      await rm(placeOf(agentSession), { force: true });
      this.places.delete(agentSession);
    });
  }

  private roomCopies(): Held[] {
    return [...this.copies.values()].filter((copy) => copy.key.startsWith(ROOMS));
  }

  private async reachedRoom(room: string, readBy: number): Promise<LocalCopyRoom | null> {
    return (await this.asked(this.opening(readBy), () => this.selection())).find((one) => one.room_ref === room) ?? null;
  }

  private async savePlace(agentSession: string, place: Placed): Promise<void> {
    await keptFile(placeOf(agentSession), JSON.stringify(place));
    this.places.set(agentSession, place);
  }

  private async written({ ref, root, folder, key }: DueRead, caller: Caller, reading: RoomSkillsReading): Promise<string | null> {
    const started = Date.now();
    const asked = ++this.asks;
    const marks = () => this.instructedFrom.get(ref)?.asked === asked;
    let stands: Marked | null = null;
    this.instructedFrom.set(ref, { from: null, again: null, asked });
    try {
      // Taken before the read, so a change that lands while House answers is read again; a read that fails leaves no mark standing.
      const from = await this.madeFrom(ref, root.slice(ROOMS.length), folder);
      if (marks()) this.instructedFrom.set(ref, { from, again: null, asked });
      const { text: read, approved } = await caller.instructions(root, 0);
      const unskilled = await this.exclusive(`${ROOMS}${ref}`, async () => {
        const now = await this.roomNow(ref);
        if (now?.folder !== folder || now.key !== key) {
          if (now !== null) this.unread.add(ref);
          return null;
        }
        if (!this.newest(ref, asked)) return null;
        const document = { handle: root.slice(ROOMS.length), path: 'AGENTS.md' };
        for (const own of await this.ownFoldersIn(ref)) await kitFiles(own, linkedOut(document, own, read));
        const unskilled = folder === null ? null : await this.writtenInto({ ...now, folder }, linkedFrom(`${root}/AGENTS.md`, shownAt(folder), read), approved, reading);
        this.readHere.add(ref);
        this.inVain.delete(ref);
        if (unskilled === null) {
          const settles = Math.max(this.toldAt.get(ref) ?? 0, this.toldAt.get(this.privateRoom ?? '') ?? 0) + TOLD_LAG_MS;
          stands = { from, again: started < settles ? settles : null, asked: null };
        }
        return unskilled;
      });
      return unskilled;
    } finally {
      if (marks()) {
        if (stands === null) this.instructedFrom.delete(ref);
        else this.instructedFrom.set(ref, stands);
      }
      this.wakeForOwed();
      this.readEnds();
    }
  }

  private async writtenInto({ ref, root, folder, key }: DueRead & { folder: string }, text: string, approved: number | null, reading: RoomSkillsReading): Promise<string | null> {
    if (key === null) {
      const record = this.folders.get(ref)!;
      const stuck = await this.generatedAside({ ref, handle: record.name }, folder, folderRecord(record));
      await kitFiles(folder, text, stuck);
      this.folders.set(ref, { ...record, generated: await generatedIn(folder, { files: {} }, KIT_FILES.filter((name) => !stuck.includes(name))) });
      await this.savedFolders();
      return null;
    }
    const manifest = await readManifest(manifestOf(key));
    await this.kitMarked(folder, key, text, manifest);
    return this.skilled(folder, key, root, manifest, approved, reading);
  }

  private readEnds(): void {
    const { resolve } = this.readEnded;
    this.readEnded = Promise.withResolvers();
    resolve();
  }

  // What a turn or an opening asks for goes out at once, and again while it waits.
  private opening(patience: number): Asker {
    return { ...this.owner, line: null, patience, toTheEnd: true };
  }

  // One call to House, told to the line it is judged with and to that of Kit's own calls.
  private async sent<T>({ line, patience }: Asker, send: () => Promise<T>): Promise<T> {
    if (this.pieces.over()) return never();
    if (line?.held) await this.pieces.answer(line.turn(patience));
    const lines = new Set([this.line, line ?? this.line]);
    try {
      const answer = await send();
      for (const told of lines) told.heard();
      return answer;
    } catch (error) {
      const wait = againAfter(error);
      for (const told of lines) {
        if (wait === null) told.heard();
        else told.failed(houseCause(error instanceof SkillsUnanswered ? error.cause : error), wait);
      }
      throw error;
    }
  }

  private asked<T>(asker: Asker, send: () => Promise<T>): Promise<T> {
    return this.insisted(asker, () => this.sent(asker, send));
  }

  private async insisted<T>(asker: Asker, ask: () => Promise<T>): Promise<T> {
    for (let tried = 0; ; tried++) {
      try {
        return await ask();
      } catch (error) {
        const next = nextTry(error, asker, tried);
        if (next === null) throw error;
        saysWaiting();
        await this.pieces.answer(delay(Math.max(0, next - Date.now()), undefined, { ref: false }));
      }
    }
  }

  // Asks for each in turn. One House was too busy for goes behind the others, and is asked for again from the time it named while the asker waits.
  private async each<T>(items: readonly T[], asker: Asker, atOnce: number, ask: (item: T, once: Asker) => Promise<void>, left: (item: T, error: unknown) => void): Promise<void> {
    const once = { ...asker, patience: 0 };
    let turns = items.map((item) => ({ item, from: 0, tried: 0 }));
    while (turns.length > 0) {
      const again: typeof turns = [];
      await eachAtOnce(turns, async ({ item, from, tried }) => {
        try {
          if (from > Date.now()) {
            saysWaiting();
            await delay(from - Date.now(), undefined, { ref: false });
          }
          await asker.line?.turn(asker.patience);
          await ask(item, once);
        } catch (error) {
          const next = nextTry(error, asker, tried);
          if (next === null) left(item, error);
          else again.push({ item, from: next, tried: tried + 1 });
        }
      }, atOnce);
      turns = again.sort((one, other) => one.from - other.from);
    }
  }

  // Wakes for the Rooms read inside the lag, whose instructions House may still have answered from before a change.
  private wakeForOwed(): void {
    const lagging = [...this.instructedFrom.values()].flatMap(({ again }) => (again !== null && again > this.passBegan ? [again] : []));
    if (lagging.length === 0) return;
    clearTimeout(this.wake);
    const first = Math.max(Math.min(...lagging), this.wokeAt + WAKE_GAP_MS);
    const at = Math.max(first, ...lagging.filter((time) => time <= first + WAKE_GAP_MS));
    // One timer for the whole Kit, since one pass reads every Room that is due; the margin lets it fire a little early.
    this.wake = setTimeout(() => {
      this.wokeAt = Date.now();
      void this.selected(null).catch(logged);
    }, Math.max(0, at - Date.now()) + 100).unref();
  }

  private async madeFrom(ref: string, handle: string, folder: string | null): Promise<string> {
    const revision = async (room: string | null, path: string) => (room === null ? null : ((await readManifest(manifestOf(`${ROOMS}${room}`)).catch(() => null))?.files[path]?.revision ?? null));
    // Kit sees what changed in the private Room only while it follows a copy of it; without one, every notice of it may reach this Room.
    const own = this.privateRoom;
    const seen = own !== null && this.keeps(`${ROOMS}${own}`) && !earlier(this.copies.get(`${ROOMS}${own}`)!);
    return JSON.stringify([
      folder,
      this.connections,
      this.told.get(ref) ?? 0,
      await revision(ref, ROOM_INSTRUCTIONS),
      own,
      seen ? [await revision(own, EVERY_ROOM), await revision(own, privateFor(handle))] : (this.told.get(own ?? '') ?? 0),
    ]);
  }

  // A pass by notice reads a Room's instructions again where House told of the Room, a document they are made from changed, the folder moved, or the files Kit wrote no longer stand.
  private async outdated({ ref, root, folder }: DueRead, record: Compared): Promise<boolean> {
    const handle = root.slice(ROOMS.length);
    const mark = this.instructedFrom.get(ref);
    if (mark === undefined || (mark.again !== null && Date.now() >= mark.again)) return true;
    if (mark.asked !== null) return mark.from !== null && mark.from !== (await this.madeFrom(ref, handle, folder));
    return mark.from !== (await this.madeFrom(ref, handle, folder)) || (folder !== null && !(await asWritten(folder, record)));
  }

  private async skilled(folder: string, key: string, root: string, manifest: Manifest, approved: number | null, reading: RoomSkillsReading): Promise<string | null> {
    const held = manifest.skills;
    if (held !== undefined && held.approved === approved && held.digest !== '') return null;
    if (approved === null && skillRecord(manifest) === null) return null;
    try {
      await this.reskilledIn(folder, key, manifest, approved === null ? NO_ROOM_SKILLS : await this.pieces.answer(reading.of(manifest.room_ref)), approved);
      return null;
    } catch (error) {
      if (unanswered(error)) throw new SkillsUnanswered(skillsKept(root, error), { cause: error });
      return skillsKept(root, error);
    }
  }

  private async reskilledIn(folder: string, key: string, manifest: Manifest, set: RoomSkillSet, approved: number | null | undefined): Promise<void> {
    const held = manifest.skills;
    const record = async (names: string[], digest: string) => {
      manifest.skills = { ...(approved === undefined ? {} : { approved }), listed: set.listed, sources: set.sources, names, digest };
      await writeManifest(manifestOf(key), manifest);
      this.skillRecords.set(key, manifest.skills);
    };
    if (held?.digest === set.digest) {
      if (held.approved !== approved || JSON.stringify([held.listed, held.sources]) !== JSON.stringify([set.listed, set.sources])) await record(held.names, held.digest);
      return;
    }
    if (set.skills.length === 0 && (held?.names ?? []).length === 0) {
      await record([], set.digest);
      return;
    }
    const room = key.startsWith(ROOMS) ? (this.copies.get(key) as Copy) : null;
    if (room !== null && (await this.generatedAside({ ref: room.room_ref, handle: room.room_handle }, folder, manifest, SKILL_FOLDERS)).length > 0) {
      throw new Error('what stands beside them could not be set aside');
    }
    const names = await placeRoomSkills(folder, await staging(folder), set.skills, held?.names ?? [], (placing) => record(placing, ''));
    if (room !== null) manifest.generated = await generatedIn(folder, manifest, SKILL_FOLDERS);
    await record(names, set.digest);
  }

  private patient(): Asker {
    return { ...this.owner, line: null, patience: Date.now() + PASS_READS_MS };
  }

  skillsChosen(): Promise<void> {
    const chosen = this.reskilling.then(() => this.reskilledWhereChanged(this.patient()));
    this.reskilling = chosen.catch(() => undefined);
    return chosen;
  }

  reskilled(): Promise<void> {
    this.reskill ??= this.reskilling.then(() => {
      this.reskill = null;
      return this.reskilledWhereChanged(this.owner);
    });
    this.reskilling = this.reskill.catch(() => undefined);
    return this.reskill;
  }

  private async skillRecordOf(key: string): Promise<RoomSkillsRecord | typeof UNWRITTEN | null> {
    const known = this.skillRecords.get(key);
    if (known !== undefined) return known;
    const record = skillRecord(await readManifest(manifestOf(key)).catch(() => null));
    this.skillRecords.set(key, record);
    return record;
  }

  private async reskilledWhereChanged(asker: Asker): Promise<void> {
    const due: { copy: Copy; record: RoomSkillsRecord | typeof UNWRITTEN }[] = [];
    await eachAtOnce([...this.copies.values()], async (copy) => {
      if (earlier(copy)) return;
      const record = await this.skillRecordOf(copy.key);
      if (record === UNWRITTEN || (record !== null && record.listed.length > 0)) due.push({ copy, record });
    });
    if (due.length === 0) return;
    let reading = roomSkillsReading(0);
    let whole = true;
    const kept = (error: unknown) => {
      whole = false;
      this.unanswered(ROOMS_SKILLS, error);
      this.readUnread();
    };
    const listed = due.flatMap(({ record }) => (record === UNWRITTEN ? [] : record.listed));
    const sources = await this.asked(asker, () => (reading = roomSkillsReading(0)).sources(listed)).catch((error: unknown) => {
      kept(error);
      logged(`the Rooms' skills kept as they were: ${houseCause(error)}`);
      return null;
    });
    if (sources === null) return;
    await eachAtOnce(due, async ({ copy: { key, room_handle: handle }, record }) => {
      if (record !== UNWRITTEN && record.listed.every((name) => record.sources[name] === sources[name])) return;
      await this.exclusive(key, () => this.sent({ ...asker, patience: 0 }, () => this.reskilledHeld(key, reading))).catch((error: unknown) => {
        kept(error);
        logged(skillsKept(rootOf(handle), error));
      });
    });
    if (whole) this.heard(ROOMS_SKILLS);
  }

  private async reskilledHeld(key: string, reading: RoomSkillsReading): Promise<void> {
    const copy = this.copies.get(key);
    if (copy === undefined || earlier(copy)) return;
    const manifest = await readManifest(manifestOf(key)).catch(() => null);
    if (manifest === null || skillRecord(manifest) === null) return;
    await this.reskilledIn(copy.repository, key, manifest, await this.pieces.answer(reading.of(manifest.room_ref)), manifest.skills?.approved);
  }

  private async forgotten(key: string): Promise<void> {
    if (!this.copies.delete(key)) return;
    await rm(recordOf(key), { force: true });
    await rm(manifestOf(key), { force: true });
    this.skillRecords.delete(key);
  }

  private exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const counted = () => this.holds.set(key, (this.holds.get(key) ?? 0) + 1);
    const queued = (this.queues.get(key) ?? Promise.resolve()).then(() => {
      return this.pieces.run(() => {
        counted();
        return work().finally(counted);
      });
    });
    this.queues.set(
      key,
      queued.catch(() => undefined),
    );
    return this.pieces.unlessEnded(queued);
  }

  private readonly alone: Section = (key, since, work) => this.exclusive(key, () => work(this.holds.get(key) === since + 1));

  // A folder move reaches whatever stands in its way, so it holds every copy and Room folder but the one left out, for the move alone and with nothing read from House meanwhile.
  private moving<T>(busy: string | null, work: () => Promise<T>): Promise<T> {
    const keys = new Set([...this.roomCopies().map((copy) => copy.key), ...[...this.folders.keys()].map((ref) => `${ROOMS}${ref}`)]);
    if (busy !== null) keys.delete(busy);
    return this.holding([...keys].sort(), work);
  }

  // Every queue is joined at once, so two moves never each hold what the other waits for.
  private holding<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
    return this.pieces.unlessEnded(this.pieces.run(() => {
      const released = Promise.withResolvers<void>();
      const taken = keys.map(
        (key) =>
          new Promise<void>((took) => {
            void this.exclusive(key, () => {
              took();
              return released.promise;
            });
          }),
      );
      return Promise.all(taken).then(work).finally(released.resolve);
    }));
  }

  private async save<T extends Held>(copy: T): Promise<T> {
    await keptFile(recordOf(copy.key), JSON.stringify(copy));
    this.copies.set(copy.key, copy);
    return copy;
  }

  private door<T>(act: Parameters<House['door']>[0], body: object, caller: Asker): Promise<T> {
    return this.asked(caller, () => this.pieces.answer(this.house.door<T>(act, body)));
  }

  // Learns what House serves of each Room, a group at a time; a group House refuses is left, and the others go on.
  private async discovered(rooms: ReadonlyMap<string, string>, caller: Asker, left: (refs: readonly string[], error: unknown) => void): Promise<void> {
    const asking = [...rooms].filter(([ref]) => !this.authorities.has(ref));
    while (asking.length > 0) {
      const group = asking.splice(0, this.prefixes);
      try {
        const { bounds, authorities } = await this.door<Discovery>('rooms/discover', { prefixes: group.map(([, handle]) => rootOf(handle)) }, caller);
        this.prefixes = bounds.max_prefixes;
        for (const authority of authorities) this.authorities.set(authority.room_ref, authority);
      } catch (error) {
        left(group.map(([ref]) => ref), error);
      }
    }
  }

  private async chunked(root: string, room: string, directory: string, caller: Asker): Promise<Whole> {
    await mkdir(directory, { recursive: true });
    for (let renewed = false; ; renewed = true) {
      const { rooms } = await this.door<{ rooms: Listed[] }>('room-chunks/list', { prefixes: [root] }, caller);
      const list = rooms.find((entry) => entry.room_ref === room);
      if (list === undefined) throw new Error('House serves nothing of it to copy');
      if (!list.ready) throw new NotReady([room]);
      const held = new Set(await readdir(directory));
      const failure = await stagedChunks(directory, list.chunks.filter(({ hash }) => !held.has(hash)), this.pieces.signal);
      if (failure === undefined) {
        return { position: list.position, log_epoch: list.log_epoch, entries: chunkEntries(directory, list.chunks, list.models) };
      }
      if (renewed && (await readdir(directory)).length === held.size) throw failure;
    }
  }

  private chunksFolder(): string {
    return join(stagedIn(heldRooms()), `${stagingPrefix()}${randomUUID()}`);
  }

  private async vacated(path: string, own?: string): Promise<void> {
    const standing = await found(path);
    if (standing === null) return this.unrecorded(path, own);
    const recorded = [...this.copies.values()].some((copy) => copy.key !== own && within(copy.repository, path)) || [...this.folders.values()].some(({ name }) => join(heldRooms(), name) === path);
    if (!recorded && within(path, heldRooms())) {
      const [handle, ...inside] = path.slice(heldRooms().length + 1).split('/');
      if (inside.length === 0) await this.folderAside(path, standing.isDirectory());
      else if ((await this.asideIn({ ref: null, handle: handle! }, join(heldRooms(), handle!), [inside.join('/')])).length > 0) throw new Error(`${path} could not be set aside`);
      return;
    }
    const kept = await keptName(path);
    await this.unrecorded(kept, own);
    await put(path, kept);
    await this.placesMoved(path, kept);
    for (const copy of [...this.copies.values()]) if (within(copy.repository, path)) await this.save(rerooted(copy, path, kept));
    const named = [...this.folders].filter(([, folder]) => join(heldRooms(), folder.name) === path);
    for (const [ref, folder] of named) this.folders.set(ref, { ...folder, name: basename(kept) });
    if (named.length > 0) await this.savedFolders();
  }

  private async unrecorded(path: string, own?: string): Promise<void> {
    for (const { key, repository } of this.roomCopies()) if (key !== own && within(repository, path)) await this.forgotten(key);
    const gone = [...this.folders].filter(([, folder]) => join(heldRooms(), folder.name) === path);
    for (const [ref] of gone) this.folders.delete(ref);
    if (gone.length > 0) await this.savedFolders();
  }

  private savedFolders(): Promise<void> {
    return this.exclusive(FOLDERS, () => keptFile(join(kitHome(), 'local-copies', FOLDERS), JSON.stringify(Object.fromEntries(this.folders))));
  }

  // The Room's own folder, moved to its name: looked at without a lock where it already stands there.
  private async placedFolder(ref: string, handle: string, busy: string | null): Promise<string | null> {
    const record = this.folders.get(ref);
    if (record === undefined) return null;
    const target = heldAt(roomFolder(handle));
    if (record.lost !== true && join(heldRooms(), record.name) === target && (await found(target))?.isDirectory()) return target;
    return this.moving(busy, () => this.heldFolder(ref, handle));
  }

  private async heldFolder(ref: string, handle: string): Promise<string | null> {
    const record = this.folders.get(ref);
    const held = record === undefined ? null : join(heldRooms(), record.name);
    if (record === undefined || held === null || !(await found(held))?.isDirectory()) return null;
    const { lost: _lost, ...kept } = record;
    const target = heldAt(roomFolder(handle));
    if (held === target) {
      this.folders.set(ref, kept);
      return held;
    }
    await this.vacated(target);
    await put(held, target);
    await this.placesMoved(held, target);
    this.folders.set(ref, { ...kept, name: handle });
    await this.savedFolders();
    return target;
  }

  private async placedIn(staged: string, folder: string): Promise<void> {
    for (const name of await readdir(staged)) {
      await this.vacated(join(folder, name));
      await put(join(staged, name), join(folder, name));
    }
    await removeFolder(staged);
  }

  private async foldered(
    rooms: readonly LocalCopyRoom[],
    synced: ReadonlySet<string>,
    // A download a person asks for reads every Room's instructions, which mends what no notice told of.
    every: boolean,
    caller: Asker,
    busy: string | null,
    told: Iterable<string>,
  ): Promise<string[]> {
    const lines: string[] = [];
    const reached = new Map(rooms.map((room) => [room.room_ref, room.room_handle]));
    const stands = (ref: string, folder: string) => reached.has(ref) && this.hasFolder(ref, folder);
    for (const copy of this.roomCopies()) {
      const { key, room_ref: ref } = copy;
      if (key === busy || stands(ref, copy.repository) || earlier(copy)) continue;
      await this.exclusive(key, async () => {
        const manifest = await readManifest(manifestOf(key)).catch(() => null);
        const { repository } = this.copies.get(key)!;
        if (manifest === null || stands(ref, repository)) return;
        await this.left(repository, key, manifest);
        if (reached.has(ref) && (await emptyGone(repository))) await this.forgotten(key);
      });
    }
    for (const [ref, folder] of [...this.folders]) {
      if (stands(ref, join(heldRooms(), folder.name)) || (folder.lost === true && !reached.has(ref))) continue;
      await this.exclusive(`${ROOMS}${ref}`, async () => {
        const held = this.folders.get(ref);
        const at = join(heldRooms(), held?.name ?? '');
        if (held === undefined || stands(ref, at)) return;
        if (held.lost !== true) {
          // Only what the record shows Kit to have written is removed; the rest that bears those names is set aside.
          await kitFiles(at, null, await this.generatedAside({ ref, handle: held.name }, at, { files: {}, generated: held.generated ?? {} }, KIT_FILES));
          this.instructedFrom.delete(ref);
          this.readHere.delete(ref);
        }
        if (reached.has(ref) && (await emptyGone(at))) this.folders.delete(ref);
        else this.folders.set(ref, { ...held, lost: true, generated: {} });
      });
    }
    for (const { session, own } of [...this.places.values()]) {
      if (own === undefined || reached.has(own) || !(await exists(session!))) continue;
      await this.exclusive(`${ROOMS}${own}`, () => kitFiles(session!, ''));
      this.instructedFrom.delete(own);
      this.readHere.delete(own);
    }
    const due: DueRead[] = [];
    const queued = new Set<string>();
    const looked = async (room: DueRead, recorded: () => Promise<Compared>) => {
      if (!every) {
        const record = await recorded();
        if (this.unread.has(room.ref)) queued.add(room.ref);
        if (!(await this.outdated(room, record))) return;
      }
      due.push(room);
    };
    for (const [ref, handle] of reached) {
      const key = `${ROOMS}${ref}`;
      if (key === busy) continue;
      try {
        const copy = this.copies.get(key);
        const record = this.folders.get(ref);
        if (!this.hasFolder(ref, copy?.repository ?? (record === undefined ? null : join(heldRooms(), record.name)))) {
          const own = await this.ownFoldersIn(ref);
          if (own.length > 0) await looked({ ref, root: rootOf(handle), folder: null, own, key: null }, async () => ({ files: {} }));
          continue;
        }
        if (copy !== undefined && (await exists(copy.repository))) {
          if (earlier(copy)) continue;
          const named = copy.unfollowed === undefined || copy.room_handle === handle ? copy : await this.followedAs(key, handle);
          const current = copy.unfollowed === undefined ? named : await this.renamed(named, busy);
          await looked({ ref, root: rootOf(handle), folder: current.repository, key }, () => readManifest(manifestOf(key)).catch(() => ({ files: {} })));
          continue;
        }
        if (synced.has(key)) continue;
        const held = await this.placedFolder(ref, handle, busy);
        if (held !== null) {
          await looked({ ref, root: rootOf(handle), folder: held, key: null }, async () => folderRecord(this.folders.get(ref)!));
          continue;
        }
        const target = heldAt(roomFolder(handle));
        await this.moving(busy, async () => {
          await this.vacated(target);
          await folderMade(target, 0o700);
          this.folders.set(ref, { name: handle });
        });
        due.push({ ref, root: rootOf(handle), folder: target, key: null });
      } catch (error) {
        lines.push(`${rootOf(handle)}: ${causeOf(error)}`);
      }
    }
    await this.savedFolders();
    if (every) return [...lines, ...(await this.readNow(due, caller))];
    this.owes(due.map(({ ref }) => ref), told, queued);
    return lines;
  }

  private async readNow(due: DueRead[], caller: Asker): Promise<string[]> {
    for (const { ref } of due) if (!this.awaited.has(ref)) this.unread.delete(ref);
    const unread = new Map<string, string[]>();
    const unskilled: string[] = [];
    let reading = roomSkillsReading(0);
    // The minute of a download starts at its first read.
    caller.patience = Date.now() + PASS_READS_MS;
    // Rooms that got no answer go last, the longest unanswered first, so they hold back none of the others.
    due.sort((before, after) => (this.unheard.get(before.ref)?.last ?? 0) - (this.unheard.get(after.ref)?.last ?? 0));
    await this.each(due, caller, INSTRUCTIONS_AT_ONCE, async (room, once) => {
      if (Date.now() >= caller.patience) throw new HeldBack({ cause: READ_TOO_LONG, busy: false, until: 0 });
      const unwritable = await this.sent(once, () => this.written(room, caller, reading)).catch((error: unknown) => {
        // A reading of skills keeps what it was told, a failure too, so the next try starts its own.
        reading = roomSkillsReading(0);
        throw error;
      });
      this.heard(room.ref);
      if (unwritable !== null) unskilled.push(unwritable);
    }, (room, error) => {
      this.unanswered(room.ref, error);
      // The Room's instructions were written, and its skills were not answered for.
      if (error instanceof SkillsUnanswered) unskilled.push(error.message);
      else unread.set(houseCause(error), [...(unread.get(houseCause(error)) ?? []), ...namesOf(room)]);
    });
    this.readUnread();
    const lines = [...unread].map(([cause, names]) => filesKept(names.sort(), cause));
    return [...lines, ...unskilled.sort()];
  }

  private heard(ref: string): void {
    this.unheard.delete(ref);
    this.unreadable.delete(ref);
  }

  // Asked for again by Kit itself, unless House answered that it gives none.
  private unanswered(ref: string, error: unknown, told = false): void {
    if (!(error instanceof HeldBack)) {
      const wait = againAfter(error);
      const cause = houseCause(error instanceof SkillsUnanswered ? error.cause : error);
      if (wait === null) {
        this.heard(ref);
        this.unreadable.set(ref, cause);
        return;
      }
      const held = this.unheard.get(ref) ?? new Refused();
      held.noted(cause, wait, told || this.awaited.has(ref));
      this.unheard.set(ref, held);
    }
    this.unread.add(ref);
    if (told) this.ahead.add(ref);
  }

  private owes(refs: readonly string[], first: Iterable<string> = [], queued: ReadonlySet<string> = new Set()): void {
    if (refs.length === 0) return;
    for (const ref of refs) if (!queued.has(ref)) this.unread.add(ref);
    for (const ref of first) if (this.unread.has(ref)) this.ahead.add(ref);
    this.skillsReading = null;
    this.readUnread();
  }

  private lost(ref: string): void {
    this.readHere.delete(ref);
    this.owes([ref]);
  }

  private readFrom(ref: string): number {
    const { again = 0, last = 0 } = this.unheard.get(ref) ?? {};
    const waiters = this.awaited.get(ref);
    if (waiters === undefined) return this.line.held && !this.ahead.has(ref) ? Number.POSITIVE_INFINITY : again;
    // Where House named a time past the wait of a turn, the last try is made as that wait ends.
    const by = Math.min(...[...waiters].map((waiter) => waiter.by));
    return last < by ? Math.min(again, by) : again;
  }

  private nextUnread(now: number): string | undefined {
    const chats = new Set([...this.places.values()].map(({ room, own }) => room ?? own));
    const order = (ref: string) => [this.awaited.has(ref) ? 0 : 1, this.ahead.has(ref) ? 0 : 1, chats.has(ref) ? 0 : 1, this.unheard.get(ref)?.last ?? 0, this.instructedFrom.has(ref) ? 1 : 0];
    const before = (left: number[], right: number[]) => left.map((value, index) => value - right[index]!).find((difference) => difference !== 0) ?? 0;
    const free = (ref: string) => this.awaited.has(ref) || this.readers[this.ahead.has(ref) ? 'told' : 'own'] < INSTRUCTIONS_AT_ONCE;
    return [...this.unread]
      .filter((ref) => free(ref) && this.readFrom(ref) <= now)
      .map((ref) => ({ ref, place: order(ref) }))
      .sort((left, right) => before(left.place, right.place))[0]?.ref;
  }

  private readUnread(): void {
    clearTimeout(this.readTimer);
    const now = Date.now();
    for (let ref = this.nextUnread(now); ref !== undefined; ref = this.nextUnread(now)) {
      this.unread.delete(ref);
      const told = this.ahead.delete(ref);
      const kind = told ? 'told' : 'own';
      this.readers[kind]++;
      void this.readOwed(ref, told).finally(() => {
        this.readers[kind]--;
        this.readEnds();
        this.readUnread();
      });
    }
    if (this.unread.size === 0 && this.readers.told + this.readers.own === 0) this.skillsReading = null;
    const later = [...this.unread].map((ref) => this.readFrom(ref)).filter((time) => time > now && time < Number.POSITIVE_INFINITY);
    // The Rooms House refused are asked for again at the earliest time one of them may be.
    if (later.length > 0) this.readTimer = setTimeout(() => this.readUnread(), Math.min(...later) - now).unref();
  }

  private async readOwed(ref: string, told: boolean): Promise<void> {
    if (ref === ROOMS_SKILLS) return this.reskilled().catch(logged);
    let kept = (error: unknown) => ownKept(this.ownFolders(), error);
    const read = async () => {
      if (ref === OWN_FOLDERS) return this.ownInstructed(this.ownFolders(), null);
      this.instructedFrom.set(ref, { from: null, again: null, asked: 0 });
      const room = await this.roomNow(ref);
      if (room === null) {
        this.instructedFrom.delete(ref);
        return;
      }
      kept = (error) => (error instanceof SkillsUnanswered ? error.message : filesKept(namesOf(room), houseCause(error)));
      const unskilled = await this.written(room, this.owner, (this.skillsReading ??= roomSkillsReading(0)));
      if (unskilled !== null) logged(unskilled);
    };
    try {
      await this.sent(told || this.awaited.has(ref) ? this.urgent : this.owner, read);
      this.heard(ref);
    } catch (error) {
      this.skillsReading = null;
      this.unanswered(ref, error, told);
      logged(kept(error));
    }
  }

  private async generatedAside(room: RoomIn, folder: string, record: Compared, named?: readonly string[]): Promise<string[]> {
    return this.asideIn(room, folder, (await compared(folder, record, named)).strays);
  }

  private async kitMarked(folder: string, key: string, text: string, manifest: Manifest): Promise<void> {
    const room = this.copies.get(key) as Copy;
    const stuck = await this.generatedAside({ ref: room.room_ref, handle: room.room_handle }, folder, manifest, KIT_FILES);
    const before = JSON.stringify([manifest.kit, manifest.generated]);
    await kitFiles(folder, text, stuck);
    manifest.kit = [...KIT_FILES];
    manifest.generated = await this.generatedNow(folder, manifest, KIT_FILES.filter((name) => !stuck.includes(name)));
    if (JSON.stringify([manifest.kit, manifest.generated]) !== before) await this.marked(key, manifest);
  }

  private async generatedNow(folder: string, manifest: Manifest, names: readonly string[]): Promise<Record<string, string>> {
    const unhashed = manifest.generated === undefined ? SKILL_FOLDERS.flatMap((skills) => (manifest.skills?.names ?? []).map((name) => `${skills}/${name}`)) : [];
    return generatedIn(folder, manifest, [...names, ...unhashed]);
  }

  private async left(folder: string, key: string, manifest: Manifest): Promise<void> {
    if (manifest.kit === undefined && manifest.skills === undefined) return;
    const room = this.copies.get(key) as Copy;
    const stuck = await this.generatedAside({ ref: room.room_ref, handle: room.room_handle }, folder, manifest, [...KIT_FILES, ...SKILL_FOLDERS]);
    if (manifest.kit !== undefined) await kitFiles(folder, null, stuck);
    if (!stuck.some((name) => !KIT_FILES.includes(name))) await removeRoomSkills(folder, manifest.skills?.names ?? []);
    delete manifest.kit;
    delete manifest.skills;
    manifest.generated = {};
    this.readHere.delete(room.room_ref);
    await this.marked(key, manifest);
  }

  private async marked(key: string, manifest: Manifest): Promise<void> {
    await writeManifest(manifestOf(key), manifest);
    this.skillRecords.set(key, skillRecord(manifest));
  }

  async laidOut(earlier: string, rooms: string): Promise<boolean> {
    const folders = (await readdir(earlier, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => join(earlier, entry.name));
    const held = (folder: string) => [...this.copies.values()].find((copy) => copy.repository === folder);
    const followed = (folder: string) => held(folder)?.unfollowed === undefined && held(folder) !== undefined;
    await mkdir(rooms, { recursive: true, mode: 0o700 });
    for (const source of [...folders.filter(followed), ...folders.filter((folder) => !followed(folder))]) {
      const copy = held(source);
      let target: string;
      if (copy !== undefined && copy.unfollowed === undefined) {
        target = join(rooms, copy.room_handle);
        await this.vacated(target);
      } else {
        target = await keptName(join(rooms, basename(source)));
      }
      await put(source, target);
      if (copy !== undefined) await this.save(rerooted(copy, source, target));
    }
    await sweptIn(earlier);
    await removeFolder(earlier);
    await removeFolder(dirname(earlier));
    return folders.length > 0;
  }

  private async renamed<T extends Held>(copy: T, busy: string | null): Promise<T> {
    const folder = heldAt(roomFolder(copy.room_handle));
    if (dirname(copy.repository) !== heldRooms() || basename(copy.repository) === copy.room_handle) return copy;
    return this.moving(busy, async () => {
      const held = this.copies.get(copy.key) as T;
      await this.vacated(folder);
      await put(held.repository, folder);
      await this.placesMoved(held.repository, folder);
      return this.save(rerooted(held, held.repository, folder));
    });
  }

  private async placesMoved(from: string, to: string): Promise<void> {
    const [was, now] = [shownAt(from), shownAt(to)];
    await this.exclusive(PLACES, async () => {
      for (const [agentSession, place] of [...this.places]) {
        if (place.session !== undefined && within(place.session, was)) await this.savePlace(agentSession, rerooted(place, was, now));
      }
    });
  }

  private async materialized(wanted: Wanted, whole: (directory: string) => Promise<Whole>, busy: string | null): Promise<Copy> {
    const { handle, authority } = wanted;
    const held = await this.placedFolder(authority.room_ref, handle, busy);
    const repository = held ?? heldAt(roomFolder(handle));
    if (held === null) await this.moving(busy, () => this.vacated(repository, `${ROOMS}${authority.room_ref}`));
    const placing = (folder: string) => (held === null ? put(folder, repository) : this.placedIn(folder, repository));
    return this.pieces.unlessEnded(this.pieces.run(() => this.madeIn(wanted, repository, whole, (folder, record) => this.moving(busy, async () => {
      await placing(folder);
      const copy = await record();
      // The folder's own record goes while the copy's is made, so nobody finds both.
      await this.retired(copy, held !== null);
      return copy;
    }))));
  }

  private async retired({ key, room_ref: ref }: Copy, stands: boolean): Promise<void> {
    const record = this.folders.get(ref);
    if (record === undefined) return;
    if (stands) {
      const manifest = await readManifest(manifestOf(key));
      await this.marked(key, { ...folderRecord(record), ...manifest, kit: KIT_FILES });
    }
    this.folders.delete(ref);
    await this.savedFolders();
  }

  private async madeIn(
    { key, handle, authority }: Wanted,
    repository: string,
    whole: (directory: string) => Promise<Whole>,
    placing: (folder: string, record: () => Promise<Copy>) => Promise<Copy>,
  ): Promise<Copy> {
    const folder = join(stagedIn(repository), `${stagingPrefix()}${randomUUID()}`);
    const chunks = this.chunksFolder();
    const scope = { write: authority.operations.write, protected: authority.protected_paths };
    const manifest: Manifest = { room_ref: authority.room_ref, files: {} };
    await mkdir(folder, { recursive: true });
    try {
      const read = await whole(chunks);
      const work = await staging(repository);
      for await (const entry of read.entries) {
        const writable = declaredWritable(entry.path, scope) ? {} : { read_only: true as const };
        if (!('content' in entry)) {
          manifest.files[entry.path] = { revision: entry.revision, sha256: entry.sha256, bytes: entry.bytes, skipped: true, ...writable };
          continue;
        }
        const { path, content, revision, provenance } = entry;
        await placed(work, join(folder, path), content);
        manifest.files[path] = { revision, sha256: digest(content), bytes: Buffer.byteLength(content), ...writable };
        if (provenance !== undefined) {
          await placed(work, join(folder, sidecar(path)), provenance);
          manifest.files[sidecar(path)] = { revision, sha256: digest(provenance), bytes: Buffer.byteLength(provenance), read_only: true };
        }
      }
      return await placing(folder, async () => {
        await writeManifest(manifestOf(key), manifest);
        return this.save({ key, room_ref: authority.room_ref, room_handle: handle, repository, position: read.position, log_epoch: read.log_epoch, ...scope, levelled: true });
      });
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    } finally {
      await rm(chunks, { recursive: true, force: true });
    }
  }

  private async copied(
    wanted: Wanted,
    caller: Asker,
    made: (whole: (directory: string) => Promise<Whole>) => Promise<Copy>,
  ): Promise<Copy> {
    const { handle, authority } = wanted;
    const root = rootOf(handle);
    let answer: { authorities: Enumerated[] } | null = null;
    try {
      if (!this.waiting.has(authority.room_ref)) {
        answer = await this.door('changes/enumerate', {
          prefixes: [root],
          positions: [
            { authority: authority.room_ref, position: '0', log_epoch: authority.log_epoch, page: { through: authority.position, read: 0 } },
          ],
        }, caller);
      }
    } catch (error) {
      if (expiredAuthority(error) !== authority.room_ref) throw error;
    }
    const view = answer?.authorities.find((entry) => entry.authority === authority.room_ref);
    if (answer !== null && view === undefined) throw new Error('House serves nothing of it to copy');
    if (view !== undefined && view.next === undefined) {
      const entries = view.changes.filter((change): change is Entered => !('removed' in change));
      const copy = await made(async () => ({ position: view.position, log_epoch: view.log_epoch, entries }));
      await this.adopted(copy.key);
      return copy;
    }
    const copy = await made((directory) => this.chunked(root, authority.room_ref, directory, caller));
    const report = blankReport();
    await this.caughtUp([copy], true, caller, new Map([[copy.key, report]]), this.alone);
    await this.adopted(copy.key);
    return this.copies.get(copy.key) as Copy;
  }

  private async adopted(key: string): Promise<void> {
    await this.exclusive(key, () => this.attached(this.copies.get(key) as Copy, null));
  }

  private applying(copy: Copy, manifest: Manifest, scope: Scope, work: string, report: Report, caller: Caller): Applying {
    const root = rootOf(copy.room_handle);
    return new Applying(
      copy.repository,
      manifest,
      scope,
      work,
      report,
      async (revision) => {
        const at = await this.pieces.answer(caller.located(copy.room_handle, revision));
        return at === null ? null : parseRoomPath(at)!.path;
      },
      async (name) => (await this.asideIn({ ref: copy.room_ref, handle: copy.room_handle }, copy.repository, [name])).length === 0,
    );
  }

  private async received(copy: Copy, authority: Authority, caller: Asker, report: Report): Promise<Copy> {
    const root = rootOf(copy.room_handle);
    const directory = this.chunksFolder();
    const scope = { write: authority.operations.write, protected: authority.protected_paths };
    try {
      const read = await this.chunked(root, copy.room_ref, directory, caller);
      const manifest = await readManifest(manifestOf(copy.key));
      const work = await staging(copy.repository);
      const applying = this.applying(copy, manifest, scope, work, report, caller);
      await applying.start();
      try {
        const whole = new Set<string>();
        for await (const entry of read.entries) {
          whole.add(entry.path);
          if (!('content' in entry)) {
            applying.binary(entry);
            continue;
          }
          if (entry.provenance !== undefined) whole.add(sidecar(entry.path));
          await applying.text(entry);
        }
        for (const path of Object.keys(manifest.files)) if (!whole.has(path)) applying.removal(path);
        await applying.finish();
      } finally {
        await writeManifest(manifestOf(copy.key), manifest);
      }
      return { ...copy, ...scope, position: read.position, log_epoch: read.log_epoch, levelled: true };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async reread(copy: Copy, caller: Asker, report: Report): Promise<Copy> {
    // Not kept for the passes, since House may have told of the Room while it answered.
    const { authorities } = await this.door<Discovery>('rooms/discover', { prefixes: [rootOf(copy.room_handle)] }, caller);
    this.authorities.delete(copy.room_ref);
    const authority = authorities.find((served) => served.room_ref === copy.room_ref);
    if (authority === undefined) throw new NotReady([copy.room_ref]);
    return this.received(copy, authority, caller, report);
  }

  private async refreshed(
    held: readonly Held[],
    unready: string[],
    unconverted: Map<string, string>,
    caller: Asker,
    reports: Map<string, Report>,
    leaves: (refs: readonly string[], error: unknown) => void,
  ): Promise<void> {
    const copies: Copy[] = [];
    const off = new Set<string>();
    const left = (refs: readonly string[], error: unknown) => {
      for (const ref of refs) off.add(ref);
      leaves(refs, error);
    };
    for (const copy of held) {
      try {
        copies.push(await this.exclusive(copy.key, () => this.converted(this.copies.get(copy.key)!, caller)));
      } catch (error) {
        if (error instanceof NotReady) unready.push(...error.rooms);
        else if (error instanceof HeldBack) left([copy.room_ref], error);
        else unconverted.set(copy.key, causeOf(error));
      }
    }
    await this.discovered(new Map(copies.map((copy) => [copy.room_ref, copy.room_handle])), caller, left);
    const read: Copy[] = [];
    const unchanged: Copy[] = [];
    for (const copy of copies) {
      if (off.has(copy.room_ref)) continue;
      const authority = this.authorities.get(copy.room_ref);
      const regranted = authority !== undefined && JSON.stringify([authority.operations.write, authority.protected_paths]) !== JSON.stringify([copy.write, copy.protected]);
      if (authority === undefined || (!regranted && copy.levelled !== undefined)) {
        unchanged.push(copy);
        continue;
      }
      try {
        read.push(await this.exclusive(copy.key, async () => this.save(await this.received(this.copies.get(copy.key) as Copy, authority, caller, reports.get(copy.key)!))));
      } catch (error) {
        if (!(error instanceof NotReady)) left([copy.room_ref], error);
        else if (regranted) unready.push(...error.rooms);
        else unchanged.push(copy);
      }
    }
    for (const [whole, all] of [[false, unchanged], [true, read]] as const) {
      for (const group of grouped(all, this.prefixes)) {
        await this.caughtUp(group, whole, caller, reports, this.alone, unready).catch((error: unknown) => left(group.map((copy) => copy.room_ref), error));
      }
    }
    const caught = copies.filter(({ room_ref: ref }) => !off.has(ref) && !unready.includes(ref));
    for (const { key } of caught) if (this.uncompared.has(key)) this.due.add(key);
    for (const { key } of caught) await this.adopted(key);
  }

  private async unblocked(copy: Copy, paths: readonly string[]): Promise<void> {
    // A Room not yet compared may hold something else where a wanted attachment goes; its compare would set that aside, so it is set aside now.
    if (this.uncompared.has(copy.key)) await this.compared(copy.key, [...new Set(await Promise.all(paths.map((path) => inTheWay(copy.repository, path))))]);
    // An empty folder holds nothing to set aside, so no compare moves it.
    for (const path of paths) {
      const at = join(copy.repository, path);
      if ((await found(at))?.isDirectory()) await emptiedFolders(at);
    }
  }

  private async attached(copy: Copy, most: number | null, under = ''): Promise<[string, Entry][]> {
    const manifest = await readManifest(manifestOf(copy.key));
    const held = Object.entries(manifest.files).filter(([, entry]) => entry.skipped);
    const left = held.length === 0 ? [] : await leftIn(copy.repository);
    const skipped = held.filter(([path]) => !leaves(left, path));
    const asked = most === null ? [] : skipped.filter(([path]) => under === '' || path === under || path.startsWith(`${under}/`));
    if (asked.length > 0) await this.unblocked(copy, asked.map(([path]) => path));
    const present = new Map<string, Present>();
    for (const [path] of skipped) {
      const file = await hashed(join(copy.repository, path));
      if (file !== null) present.set(path, { name: path, ...file });
    }
    const { adopted } = changeSet(manifest, { present, left });
    adopt(manifest, adopted);
    if (adopted.length > 0) await writeManifest(manifestOf(copy.key), manifest);
    return asked.filter(([path, entry]) => !present.has(path) && entry.bytes <= most! * MEGABYTE);
  }

  private async caughtUp(
    copies: readonly Copy[],
    whole: boolean,
    caller: Asker,
    reports: Map<string, Report>,
    section: Section,
    unready?: string[],
  ): Promise<Copy[]> {
    const caught = new Map(copies.map((copy) => [copy.key, copy]));
    const read = new Set<string>();
    const waiting: string[] = unready ?? [];
    let asking = [...copies];
    while (asking.length > 0) {
      let answer: { authorities: Enumerated[] };
      // Each Room is asked from what it holds now, stamped with how often its lock had been taken by then.
      asking = asking.map((copy) => this.copies.get(copy.key) as Copy);
      const since = new Map(asking.map((copy) => [copy.key, this.holds.get(copy.key) ?? 0]));
      try {
        answer = await this.enumerated(asking, caller);
      } catch (error) {
        const expired = asking.find((copy) => copy.room_ref === expiredAuthority(error));
        if (expired === undefined) throw error;
        asking = asking.filter((copy) => copy !== expired);
        if (read.has(expired.key)) {
          waiting.push(expired.room_ref);
          continue;
        }
        read.add(expired.key);
        try {
          const next = await section(expired.key, since.get(expired.key)!, async () => this.save(await this.reread(this.copies.get(expired.key) as Copy, caller, reports.get(expired.key)!)));
          caught.set(expired.key, next);
          asking.push(next);
        } catch (refused) {
          if (!(refused instanceof NotReady)) throw refused;
          waiting.push(expired.room_ref);
        }
        continue;
      }
      const advanced: Copy[] = [];
      const unanswered: Copy[] = [];
      for (const copy of asking) {
        const view = answer.authorities.find((entry) => entry.authority === copy.room_ref);
        if (view === undefined || (view.position === copy.position && view.log_epoch === copy.log_epoch)) continue;
        const next = await section(copy.key, since.get(copy.key)!, async (unmoved) => {
          // Someone wrote the Room since House was asked, so what it answered may be older than the Room: it is asked again, under the lock.
          const held = unmoved ? copy : (this.copies.get(copy.key) as Copy);
          let shown: Enumerated | undefined = view;
          if (!unmoved) {
            try {
              shown = (await this.enumerated([held], caller)).authorities.find((entry) => entry.authority === held.room_ref);
            } catch (error) {
              if (expiredAuthority(error) !== held.room_ref) throw error;
              // Asked again with the others, where an expired answer reads the one Room whole.
              return null;
            }
          }
          if (shown === undefined || (shown.position === held.position && shown.log_epoch === held.log_epoch)) return held;
          return this.save(await this.incorporated(held, shown, caller, reports.get(copy.key)!));
        });
        if (next === null) {
          unanswered.push(copy);
          continue;
        }
        caught.set(copy.key, next);
        advanced.push(next);
      }
      asking = [...advanced.filter((copy) => whole || read.has(copy.key)), ...unanswered];
    }
    if (unready === undefined && waiting.length > 0) throw new NotReady(waiting);
    return copies.map((copy) => caught.get(copy.key)!);
  }

  private enumerated(copies: readonly Copy[], caller: Asker): Promise<{ authorities: Enumerated[] }> {
    const positions = copies.map((copy) => ({ authority: copy.room_ref, position: copy.position, log_epoch: copy.log_epoch }));
    return this.door('changes/enumerate', { prefixes: copies.map((copy) => rootOf(copy.room_handle)), positions }, caller);
  }

  private async incorporated(copy: Copy, view: Enumerated, caller: Caller, report: Report): Promise<Copy> {
    const manifest = await readManifest(manifestOf(copy.key));
    const work = await staging(copy.repository);
    const applying = this.applying(copy, manifest, copy, work, report, caller);
    await applying.start(view.changes.map((change) => change.path));
    try {
      for (const change of view.changes) {
        if ('removed' in change) applying.removal(change.path);
        else if ('content' in change) await applying.text(change);
        else applying.binary(change);
      }
      await applying.finish();
    } finally {
      await writeManifest(manifestOf(copy.key), manifest);
    }
    return { ...copy, position: view.position, log_epoch: view.log_epoch };
  }

  private async converted(held: Held, asker: Asker): Promise<Copy> {
    if (!earlier(held)) return held;
    const failed = this.conversionWaits.get(held.key);
    if (failed !== undefined && Date.now() < failed.until) throw new Error(failed.text);
    const copy: Copy = {
      key: held.key,
      room_ref: held.room_ref,
      room_handle: held.room_handle,
      repository: held.repository,
      position: held.position,
      log_epoch: held.log_epoch,
      write: held.write,
      protected: held.protected,
      ...(held.unfollowed === undefined ? {} : { unfollowed: held.unfollowed }),
      levelled: true,
    };
    const root = rootOf(copy.room_handle);
    const directory = this.chunksFolder();
    const recorded = recordedFiles(held);
    const manifest: Manifest = { room_ref: copy.room_ref, files: {} };
    const work = await staging(copy.repository);
    try {
      const read = await this.chunked(root, copy.room_ref, directory, asker);
      const { present, left } = await scanned(copy.repository);
      const current = new Map<string, { revision: string; sha256: string; bytes: number }>();
      const unbrought = new Map<string, string>();
      const binaries: KitBinaryChange[] = [];
      const readOnly = async (path: string, content: string, revision: string) => {
        if (present.get(path)?.sha256 !== digest(content)) await placed(work, join(copy.repository, path), content);
        manifest.files[path] = { revision, sha256: digest(content), bytes: Buffer.byteLength(content), read_only: true };
      };
      for await (const entry of read.entries) {
        if (leaves(left, entry.path)) continue;
        if (!('content' in entry)) {
          binaries.push(entry);
          continue;
        }
        if (entry.provenance !== undefined) await readOnly(sidecar(entry.path), entry.provenance, entry.revision);
        if (declaredWritable(entry.path, copy)) {
          current.set(entry.path, { revision: entry.revision, sha256: digest(entry.content), bytes: Buffer.byteLength(entry.content) });
          if (!present.has(entry.path)) unbrought.set(entry.path, entry.content);
        } else {
          await readOnly(entry.path, entry.content, entry.revision);
        }
      }
      for (const [path, { revision, held: attached }] of recorded) {
        if (manifest.files[path]?.read_only || leaves(left, path)) continue;
        if (attached !== undefined) {
          manifest.files[path] = present.has(path) ? { revision, ...attached } : { revision, ...attached, skipped: true };
          continue;
        }
        const named = `${root}/${path}`;
        const now = current.get(path);
        const read = now?.revision === revision ? null : await this.revisionRead(named, revision, asker);
        if (now?.revision !== revision && read === null) continue;
        if (read !== null && typeof read !== 'string') {
          manifest.files[path] = present.has(path) ? { revision, ...read } : { revision, ...read, skipped: true };
          continue;
        }
        const latest = now?.revision === revision ? now : { revision, sha256: digest(read!), bytes: Buffer.byteLength(read!) };
        const local = present.get(path);
        if (local === undefined) {
          await placed(work, join(copy.repository, path), read ?? unbrought.get(path)!);
          manifest.files[path] = latest;
          continue;
        }
        if (local.sha256 === latest.sha256) {
          manifest.files[path] = latest;
          continue;
        }
        const edited = await readFile(join(copy.repository, local.name), 'utf8');
        const latestText = read ?? (await this.revisionText(named, revision, asker));
        let closest = { revision, text: latestText, apart: differing(latestText, edited) };
        for (const before of recordedRevisions(held, path).filter((other) => other !== revision)) {
          const text = await this.revisionRead(named, before, asker);
          if (typeof text !== 'string') continue;
          const apart = differing(text, edited);
          if (apart < closest.apart) closest = { revision: before, text, apart };
        }
        if (closest.revision !== revision && closest.text === edited) {
          await placed(work, join(copy.repository, local.name), latestText);
          manifest.files[path] = latest;
        } else {
          manifest.files[path] = { revision: closest.revision, sha256: digest(closest.text), bytes: Buffer.byteLength(closest.text) };
        }
      }
      for (const [path, now] of current) {
        if (manifest.files[path] === undefined && present.get(path)?.sha256 === now.sha256) manifest.files[path] = now;
      }
      for (const { path, revision, bytes, sha256 } of binaries) {
        if (manifest.files[path] !== undefined) continue;
        const writable = declaredWritable(path, copy) ? {} : { read_only: true as const };
        manifest.files[path] = present.get(path)?.sha256 === sha256 ? { revision, sha256, bytes, ...writable } : { revision, sha256, bytes, skipped: true, ...writable };
      }
      for (const [path, local] of present) {
        if (manifest.files[path] !== undefined || current.has(path)) continue;
        if (await this.deletedByHouse(held, `${root}/${path}`, path, local.sha256, asker)) await removed(copy.repository, local.name);
      }
      for (const path of held.read_only) if (manifest.files[path] === undefined && !leaves(left, path)) await removed(copy.repository, path);
      for (const name of [...KIT_IGNORES, ...KIT_GIT]) await dropped(join(copy.repository, name));
      await emptyDropped(join(copy.repository, '.git', 'refs', 'house'));
      await writeManifest(manifestOf(copy.key), manifest);
    } catch (error) {
      if (error instanceof NotReady || error instanceof HeldBack) throw error;
      const failures = (failed?.failures ?? 0) + 1;
      const until = Math.ceil((Date.now() + doubled(CONVERSION_WAIT_MS, failures - 1, CONVERSION_WAIT_CAP_MS)) / MINUTE_MS) * MINUTE_MS;
      const text = `${root}: Kit could not convert the copy an earlier Kit kept yet (${houseCause(error)}); ${NEXT} from ${new Date(until).toISOString().slice(11, 16)} UTC converts it`;
      this.conversionWaits.set(held.key, { text, failures, until });
      throw new Error(text);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    this.conversionWaits.delete(held.key);
    return this.save(copy);
  }

  private async textOf(written: Written, sent: string | undefined, asker: Asker): Promise<string> {
    if (typeof written.content === 'string' && written.cut === undefined) return written.content;
    if (written.content === undefined && sent !== undefined) return sent;
    return this.revisionText(written.path, written.revision!, asker);
  }

  private async deletedByHouse(held: EarlierCopy, named: string, path: string, sha256: string, asker: Asker): Promise<boolean> {
    const attachments = Object.values(held.manifests).flatMap((manifest) => (manifest.binary?.[path] === undefined ? [] : [manifest.binary[path].sha256]));
    if (attachments.length > 0) return attachments.includes(sha256);
    for (const revision of recordedRevisions(held, path)) {
      const read = await this.revisionRead(named, revision, asker);
      if (read !== null && (typeof read === 'string' ? digest(read) : read.sha256) === sha256) return true;
    }
    return false;
  }

  private async revisionRead(path: string, wanted: string, asker: Asker): Promise<Version | null> {
    const held = await this.revisionAt(path, wanted, asker);
    if (held !== undefined) return held;
    const moved = await this.owner.located(parseRoomPath(path)!.handle, wanted);
    return moved === null || moved === path ? null : ((await this.revisionAt(moved, wanted, asker)) ?? null);
  }

  private async revisionAt(path: string, wanted: string, asker: Asker): Promise<Version | undefined> {
    let page: RevisionsPage;
    try {
      page = await this.door<RevisionsPage>('files/revisions/list', { path, revision: wanted }, asker);
    } catch (error) {
      if (error instanceof HouseRefusal && refusalOf(error.text)?.code === 'invalid_selection') return undefined;
      throw error;
    }
    const found = page.revisions.find((entry) => entry.revision === wanted);
    if (found === undefined) return undefined;
    return typeof found.content === 'string' ? found.content : { sha256: found.sha256, bytes: found.bytes };
  }

  private async revisionText(path: string, wanted: string, asker: Asker): Promise<string> {
    const text = await this.revisionRead(path, wanted, asker);
    if (typeof text !== 'string') throw new Error(`House holds no revision ${wanted} of ${path}`);
    return text;
  }
}
