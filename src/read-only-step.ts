import { KIT_SET_ASIDE_COPIES_MAX } from '@agentshouse/kit-wire';
import { readdir, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import type { House } from './api.ts';
import { compared, manifestOf, type Compared } from './copies.ts';
import { kitHome, ownRooms, readHome, roomFolder, roomsFolder, setAsideFolder, workspaceRoot, writeHome } from './home.ts';
import { claudeSettings, codexHome, grokHome, header, jsonSettings, replaceFile, type Table } from './keys.ts';
import { keptFile, MANIFEST, readManifest } from './manifest.ts';
import { asRoot, dropped, put } from './read-only.ts';
import { attachedHere } from './read-only-mount.ts';
import { setAside } from './set-aside.ts';
import { followRoot, present, removeFolder, within } from './workspace.ts';

const STEP = 'read-only-step.json';
const SET_ASIDE = 2;
const COPIES_GONE = 3;
const HOOKS_GONE = 4;
const FINISHED = 5;
const RECORDS = join('local-copies');
const ROOM_RECORDS = 'rooms';
const COPY_RECORDS = ['conversations', 'sessions'];
const PLACES = 'places';
const HARNESS_SESSIONS = 'cli-sessions';
const FOLDERS = 'folders.json';
const GIT = '.git';
const HOOK_RUNS = 'exec "$h/launchers/hook"';
const HOOK_EVENT = 'PreToolUse';
const CODEX_EVENT = 'pre_tool_use';
const CODEX_HOOKS = 'hooks.json';
const GROK_HOOKS = 'house.json';
const DROPPED_RECORDS = ['copy-move.json'];

interface Step {
  part: number;
  files: number;
  kept: string[];
  reported?: true;
}

interface CopyRecord {
  key: string;
  room_ref: string;
  room_handle: string;
  repository: string;
  pending?: unknown;
  refused?: unknown;
  marked?: unknown;
  manifests?: unknown;
}

interface EarlierPlace {
  copy?: { room: string; path: string };
  copies?: Record<string, string>;
  session?: string;
  run?: { code?: string };
  deleted?: true;
}

let reporting: Promise<void> | null = null;

function logged(error: unknown): void {
  process.stderr.write(`kit: ${error instanceof Error ? error.message : String(error)}\n`);
}

function records(name: string): string {
  return join(kitHome(), RECORDS, name);
}

async function read<T>(file: string): Promise<T | null> {
  const text = await readFile(file, 'utf8').catch(() => null);
  return text === null ? null : (JSON.parse(text) as T);
}

async function recordsIn(name: string): Promise<[string, CopyRecord][]> {
  const folder = records(name);
  const held: [string, CopyRecord][] = [];
  for (const file of (await readdir(folder).catch(() => [])).filter((entry) => entry.endsWith('.json')).sort()) {
    const record = await read<CopyRecord>(join(folder, file));
    if (record !== null) held.push([join(folder, file), record]);
  }
  return held;
}

async function saved(step: Step): Promise<Step> {
  await writeHome(STEP, step);
  return step;
}

async function gitFolder(folder: string, name: string): Promise<boolean> {
  if (basename(name) === GIT) return true;
  return (await present(join(folder, name)))?.isDirectory() === true && (await present(join(folder, name, GIT))) !== null;
}

function unconflicted(record: Compared): Compared {
  return { ...record, files: Object.fromEntries(Object.entries(record.files).filter(([, entry]) => (entry as { conflicted?: true }).conflicted !== true)) };
}

async function strays(folder: string, record: Compared): Promise<{ files: string[]; trees: string[] }> {
  const { strays: found, others } = await compared(folder, unconflicted(record));
  const trees: string[] = [];
  for (const name of others) if (await gitFolder(folder, name)) trees.push(name);
  return { files: found.filter((name) => !trees.includes(name) && name !== MANIFEST), trees };
}

async function copyRecord(record: CopyRecord): Promise<Compared> {
  if (record.manifests !== undefined) return { files: {}, kit: ['AGENTS.md', 'CLAUDE.md'] };
  return (await readManifest(manifestOf(record.key)).catch(() => null)) ?? { files: {}, kit: ['AGENTS.md', 'CLAUDE.md'] };
}

async function setAsideAll(step: Step): Promise<Step> {
  let current = step;
  for (const [file, record] of await recordsIn(ROOM_RECORDS)) {
    const { pending: _pending, refused: _refused, marked: _marked, ...kept } = record;
    if (record.manifests === undefined && (await present(record.repository)) !== null) {
      const manifest = await readManifest(manifestOf(record.key)).catch(() => null);
      if (manifest !== null) {
        const { strays: found } = await compared(record.repository, unconflicted(manifest));
        const moved = await setAside({ ref: record.room_ref, handle: record.room_handle }, record.repository, found.filter((name) => name !== MANIFEST), false);
        current = await saved({ ...current, files: current.files + moved.length });
      }
    }
    if (!isDeepStrictEqual(kept, record)) await keptFile(file, JSON.stringify(kept));
  }
  for (const name of COPY_RECORDS) {
    for (const [, record] of await recordsIn(name)) {
      if ((await present(record.repository)) === null) continue;
      const { files } = await strays(record.repository, await copyRecord(record));
      const moved = await setAside({ ref: record.room_ref, handle: record.room_handle }, record.repository, files, false);
      current = await saved({ ...current, files: current.files + moved.length });
    }
  }
  return saved({ ...current, part: SET_ASIDE });
}

function roomFolders(rooms: readonly CopyRecord[], folders: Record<string, { name: string; lost?: true }>): (ref: string, handle: string) => string {
  return (ref, handle) => {
    const room = rooms.find((record) => record.room_ref === ref);
    if (room !== undefined) return join(roomsFolder(), basename(room.repository));
    const folder = folders[ref];
    return folder !== undefined && folder.lost !== true ? join(roomsFolder(), folder.name) : roomFolder(handle);
  };
}

async function placesMoved(copies: readonly CopyRecord[]): Promise<void> {
  const rooms = (await recordsIn(ROOM_RECORDS)).map(([, record]) => record);
  const folderOf = roomFolders(rooms, (await read<Record<string, { name: string; lost?: true }>>(records(FOLDERS))) ?? {});
  const folder = records(PLACES);
  for (const file of (await readdir(folder).catch(() => [])).filter((entry) => entry.endsWith('.json'))) {
    const place = await read<EarlierPlace>(join(folder, file));
    if (place === null) continue;
    if (place.deleted === true) {
      await rm(join(folder, file), { force: true });
      continue;
    }
    const session = place.session;
    const copied = session === undefined ? undefined : copies.find((copy) => within(session, copy.repository));
    const inRoom = session === undefined ? undefined : rooms.find((room) => within(session, join(roomsFolder(), basename(room.repository))));
    const room = copied?.room_ref ?? inRoom?.room_ref;
    const moved = copied === undefined ? session : folderOf(copied.room_ref, copied.room_handle);
    const code = place.run?.code;
    await keptFile(
      join(folder, file),
      JSON.stringify({
        ...(moved === undefined ? {} : { session: moved }),
        ...(room === undefined ? {} : { room }),
        ...(place.run === undefined ? {} : { run: code === undefined ? {} : { code } }),
      }),
    );
  }
}

async function copiesGone(step: Step): Promise<Step> {
  const kept = new Set(step.kept);
  const copies: CopyRecord[] = [];
  for (const name of COPY_RECORDS) for (const [, record] of await recordsIn(name)) copies.push(record);
  await placesMoved(copies);
  for (const name of COPY_RECORDS) {
    for (const [file, record] of await recordsIn(name)) {
      const folder = record.repository;
      if ((await present(folder)) !== null) {
        const { trees } = await strays(folder, await copyRecord(record));
        if (trees.length > 0) kept.add(folder);
        else {
          await dropped(folder);
          await removeFolder(dirname(folder));
        }
      }
      await rm(manifestOf(record.key), { force: true });
      await rm(file, { force: true });
    }
    await removeFolder(records(name));
  }
  await rm(records(HARNESS_SESSIONS), { recursive: true, force: true });
  for (const name of DROPPED_RECORDS) await rm(join(kitHome(), name), { force: true });
  for (const name of ['copies', 'conversations']) {
    const folder = join(workspaceRoot(), name);
    if ((await present(folder).catch(() => null))?.isDirectory() === true) await removeFolder(folder);
  }
  return saved({ ...step, kept: [...kept].sort(), part: COPIES_GONE });
}

function isTable(value: unknown): value is Table {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hookOf(handler: unknown): boolean {
  return isTable(handler) && typeof handler.command === 'string' && handler.command.endsWith(HOOK_RUNS);
}

async function unhooked(file: string, gone: boolean): Promise<number | null> {
  const settings = await jsonSettings(file);
  const hooks = settings.hooks;
  if (!isTable(hooks) || !Array.isArray(hooks[HOOK_EVENT])) return null;
  const groups = hooks[HOOK_EVENT] as unknown[];
  let at: number | null = null;
  const left = groups.flatMap((group, index) => {
    const handlers = isTable(group) && Array.isArray(group.hooks) ? (group.hooks as unknown[]) : [];
    if (!handlers.some(hookOf)) return [group];
    const theirs = handlers.filter((handler) => !hookOf(handler));
    if (theirs.length > 0) return [{ ...(group as Table), hooks: theirs }];
    at ??= index;
    return [];
  });
  if (isDeepStrictEqual(left, groups)) return null;
  const { [HOOK_EVENT]: _event, ...others } = hooks;
  const { hooks: _hooks, ...rest } = settings;
  const expected = { ...rest, ...(left.length === 0 && Object.keys(others).length === 0 ? {} : { hooks: { ...others, ...(left.length === 0 ? {} : { [HOOK_EVENT]: left }) } }) };
  if (gone && Object.keys(expected).length === 0) await rm(file, { force: true });
  else await replaceFile(file, `${JSON.stringify(expected, undefined, 2)}\n`);
  return at;
}

function keyed(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

async function untrusted(at: number): Promise<void> {
  const file = join(codexHome(), 'config.toml');
  const text = await readFile(file, 'utf8').catch(() => null);
  if (text === null) return;
  const hooks = join(process.env.CODEX_HOME ? await realpath(codexHome()) : codexHome(), CODEX_HOOKS);
  const prefix = `${hooks}:${CODEX_EVENT}:`;
  const moved = (key: string): string | null => {
    if (!key.startsWith(prefix)) return key;
    const [group, ...rest] = key.slice(prefix.length).split(':');
    const index = Number(group);
    if (!Number.isInteger(index) || index < at) return key;
    return index === at ? null : `${prefix}${index - 1}:${rest.join(':')}`;
  };
  const parsed = parse(text) as Table;
  const state = isTable(parsed.hooks) && isTable(parsed.hooks.state) ? parsed.hooks.state : null;
  if (state === null || Object.keys(state).every((key) => moved(key) === key)) return;
  const kept = Object.fromEntries(Object.entries(state).flatMap(([key, value]) => (moved(key) === null ? [] : [[moved(key)!, value]])));
  const { state: _state, ...hooksRest } = parsed.hooks as Table;
  const { hooks: _hooks, ...rest } = parsed;
  const nextHooks = { ...hooksRest, ...(Object.keys(kept).length === 0 ? {} : { state: kept }) };
  const expected = { ...rest, ...(Object.keys(nextHooks).length === 0 ? {} : { hooks: nextHooks }) };
  const lines = text.split('\n');
  const headers = lines.flatMap((line, index) => header(line, index) ?? []);
  const dropping = new Set<number>();
  for (const [index, found] of headers.entries()) {
    const [first, second, key, ...more] = found.path;
    if (first !== 'hooks' || second !== 'state' || key === undefined || more.length > 0) continue;
    const next = moved(key);
    if (next === key) continue;
    if (next !== null) {
      lines[found.at] = `[hooks.state.${keyed(next)}]`;
      continue;
    }
    const end = headers[index + 1]?.at ?? lines.length;
    for (let line = found.at; line < end; line++) dropping.add(line);
  }
  const edited = lines.filter((_line, index) => !dropping.has(index)).join('\n');
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(parse(edited))), JSON.parse(JSON.stringify(expected)))) {
    throw new Error(`${file} could not lose Kit's hook trust without changing its other settings`);
  }
  await replaceFile(file, edited.endsWith('\n') ? edited : `${edited}\n`);
}

async function hooksGone(step: Step): Promise<Step> {
  const said = (harness: string) => (error: Error) => logged(`${harness}'s hook from an earlier Kit stays in its settings: ${error.message}`);
  await unhooked(claudeSettings(), false).catch(said('Claude Code'));
  await unhooked(join(codexHome(), CODEX_HOOKS), true)
    .then((at) => (at === null ? undefined : untrusted(at)))
    .catch(said('Codex'));
  await unhooked(join(grokHome(), 'hooks', GROK_HOOKS), true).catch(said('Grok Build'));
  await rm(join(kitHome(), 'launchers', 'hook'), { force: true });
  return saved({ ...step, part: HOOKS_GONE });
}

async function roomsHeld(step: Step): Promise<Step> {
  const [own, shown] = [ownRooms(), roomsFolder()];
  if (asRoot() && process.platform === 'linux' && own !== shown && !(await attachedHere(shown))) {
    const folders = (await read<Record<string, { name: string }>>(records(FOLDERS))) ?? {};
    const names = new Set([
      ...(await recordsIn(ROOM_RECORDS)).flatMap(([, record]) => (within(record.repository, shown) && record.repository !== shown ? [record.repository.slice(shown.length + 1).split('/')[0]!] : [])),
      ...Object.values(folders).map(({ name }) => name),
    ]);
    for (const name of [...names].sort()) {
      const [from, to] = [join(shown, name), join(own, name)];
      if ((await present(from)) !== null && (await present(to)) === null) await put(from, to);
    }
    await followRoot(records(ROOM_RECORDS), shown, own);
  }
  return saved({ ...step, part: FINISHED });
}

export async function readOnlyStep(): Promise<void> {
  let step = (await readHome<Step>(STEP)) ?? { part: 0, files: 0, kept: [] };
  if (step.part >= FINISHED) return;
  if (step.part < SET_ASIDE) step = await setAsideAll(step);
  if (step.part < COPIES_GONE) step = await copiesGone(step);
  if (step.part < HOOKS_GONE) step = await hooksGone(step);
  await roomsHeld(step);
}

async function stepReported(house: House): Promise<void> {
  const step = await readHome<Step>(STEP);
  if (step === null || step.part < FINISHED || step.reported === true) return;
  if (step.files > 0 || step.kept.length > 0) {
    await house.deliver('local-copies/set-aside/report', { files: step.files, folder: setAsideFolder(), copies: step.kept.slice(0, KIT_SET_ASIDE_COPIES_MAX) });
  }
  await writeHome(STEP, { ...step, reported: true });
}

export function reportReadOnlyStep(house: House): void {
  reporting ??= stepReported(house)
    .catch(logged)
    .finally(() => {
      reporting = null;
    });
}
