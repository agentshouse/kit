import type { DesiredAgentRoute, KitSettings, KitSkills } from '@agentshouse/kit-wire';
import { constants } from 'node:fs';
import { access, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { house } from './api.ts';
import { agentSessionCaller } from './bridge.ts';
import { KIT_RELEASE } from './harnesses.ts';
import { LocalCopies, sweptIn } from './copies.ts';
import {
  earlierPrefix,
  enrolled,
  houseFolder,
  kitHome,
  readDisconnected,
  oneFolder,
  ownRooms,
  readConfiguration,
  readHome,
  repositoriesFolder,
  storedConfiguration,
  workspaceRoot,
  writeConfiguration,
  writeHome,
} from './home.ts';
import { askOwner, holdOwner } from './owner.ts';
import { merged, type Placement } from './read-only.ts';
import { detachRooms } from './read-only-mount.ts';
import { placeSkills } from './skills.ts';
import { followRoot, present, within } from './workspace.ts';

export interface SettingsChange {
  skills?: KitSkills;
  workspace?: string;
}

export interface Working {
  working(): boolean;
  end(): void;
  routes(): Promise<readonly DesiredAgentRoute[] | null>;
}

export type Applied = { settings: KitSettings; moved: boolean } | { refused: string; ended: boolean };

interface Move {
  from: string;
  to: string;
  kept?: string[];
}

const FOLDERS = ['agents', 'rooms', 'conversations', 'copies', 'set-aside'] as const;
const RECORDS = join('local-copies', 'rooms');
const FOLLOWED = [RECORDS, ...['conversations', 'places', 'sessions', 'cli-sessions', 'set-aside'].map((records) => join('local-copies', records))];
const MOVE = 'workspace-move.json';
const WORKING = 'an Agent is working; change the workspace once its turn ends';
const UNCHOSEN = "Kit is logged out, so it cannot tell which Agents' folders their owners chose";
const LOGGED_OUT = `${UNCHOSEN}; run house login, then change its workspace`;
export const SETTINGS_USAGE = 'usage: house settings [skills all|<name>... | workspace <absolute path>]';
export async function enrolledRoutes(): Promise<readonly DesiredAgentRoute[] | null> {
  if (enrolled()) return (await house.act('agents/desired/list', {})).routes;
  return (await readDisconnected()) === null ? [] : null;
}

export async function launchDirectories(): Promise<readonly string[]> {
  return ((await enrolledRoutes()) ?? []).map(({ working_directory }) => resolve(working_directory));
}

const IDLE: Working = { working: () => false, end: () => undefined, routes: enrolledRoutes };

export async function heldSettings(): Promise<KitSettings> {
  return { skills: (await readConfiguration()).skills, workspace: workspaceRoot() };
}

async function followed(from: string, to: string, kept: readonly string[]): Promise<void> {
  const held = from === kitHome() || to === kitHome() ? kept : [...kept, ownRooms()];
  for (const records of FOLLOWED) await followRoot(join(kitHome(), records), from, to, held);
}

function placing(kept: readonly string[]): (source: string) => Placement {
  return (source) => {
    if (kept.includes(source)) return 'stays';
    return kept.some((folder) => within(folder, source)) ? 'opens' : 'moves';
  };
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writable(root: string): Promise<boolean> {
  for (let at = root; ; at = dirname(at)) {
    const found = await stat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (found !== null) {
      return found.isDirectory() && access(at, constants.W_OK | constants.X_OK).then(() => true, () => false);
    }
    if (dirname(at) === at) return false;
  }
}

async function refusedRoot(from: string, to: string): Promise<string | null> {
  for (const name of FOLDERS) {
    const moving = join(from, name);
    if (within(to, moving)) return `${to} is inside ${moving}, which the change moves`;
  }
  if (!(await writable(to))) return `this account cannot write ${to}`;
  for (const name of FOLDERS) {
    const held = join(to, name);
    if ((await present(held)) === null) continue;
    return `${to} already holds ${held}`;
  }
  return null;
}

async function clonesHeld(): Promise<string | null> {
  const clones = repositoriesFolder();
  if ((await readdir(clones).catch(() => [])).length === 0) return null;
  return `${clones} is not empty, and Kit moves no clone or worktree; move them yourself, then change the workspace`;
}

async function forward({ from, to, kept = [] }: Move): Promise<void> {
  await mkdir(to, { recursive: true, mode: 0o700 });
  await detachRooms(from);
  await sweptIn(from);
  for (const name of FOLDERS) await merged(join(from, name), join(to, name), placing(kept));
  await followed(from, to, kept);
  await writeConfiguration({ ...(await storedConfiguration()), workspace: to });
  await rm(join(kitHome(), MOVE), { force: true });
}

async function backward({ from, to, kept = [] }: Move): Promise<void> {
  await detachRooms(to);
  for (const name of FOLDERS) await merged(join(to, name), join(from, name), placing([]));
  await followed(to, from, kept);
  await rm(join(kitHome(), MOVE), { force: true });
}

async function finished(move: Move): Promise<string | null> {
  try {
    await forward(move);
    return null;
  } catch (error) {
    const cause = causeOf(error);
    try {
      await backward(move);
      return cause;
    } catch (again) {
      return `${cause}; its folders could not all go back to ${move.from} (${causeOf(again)}), so Kit moves them again when it next starts`;
    }
  }
}

export async function resumeWorkspaceMove(): Promise<void> {
  const move = await readHome<Move>(MOVE);
  if (move === null) return;
  process.stderr.write(`kit: moving the workspace ${move.from} to ${move.to}, as a change that did not finish asked\n`);
  const failure = await finished(move);
  if (failure !== null) process.stderr.write(`kit: the workspace could not be moved to ${move.to}: ${failure}\n`);
}

export const HOUSE_NOT_KITS = `${houseFolder()} holds what is not Kit's; move it elsewhere, then run this command again`;

async function free(folder: string, from: string): Promise<boolean> {
  if ((await present(folder)) !== null) {
    const held = await stat(folder).catch(() => null);
    if (held === null || !held.isDirectory() || (await readdir(folder)).length > 0) return false;
  }
  return (await refusedRoot(from, folder)) === null;
}

async function earlierLayout(root: string): Promise<boolean> {
  const copies = await readdir(join(root, RECORDS), { withFileTypes: true }).catch(() => []);
  if (copies.some((entry) => entry.isDirectory() && !entry.name.startsWith('.'))) return true;
  return root === kitHome() && (await present(join(root, 'agents'))) !== null && (await present(join(root, 'rooms'))) === null;
}

export async function houseRoot(): Promise<string | null> {
  if (await earlierLayout(kitHome())) return kitHome();
  return (await free(houseFolder(), kitHome())) ? houseFolder() : null;
}

function chosenFolders(routes: readonly DesiredAgentRoute[], from: string): string[] {
  const agents = join(from, 'agents');
  const roots = [agents, ...FOLDERS.filter((name) => name !== 'agents').map((name) => join(from, name)), join(from, RECORDS)];
  return routes
    .filter(({ agent_id, working_directory }) => resolve(working_directory) !== join(agents, agent_id))
    .map(({ working_directory }) => resolve(working_directory))
    .filter((folder) => roots.some((root) => folder.startsWith(`${root}/`)));
}

export async function moveIntoHouse(copies: LocalCopies): Promise<string | null> {
  if (earlierPrefix() !== null) return null;
  const stored = await storedConfiguration();
  const from = stored.workspace ?? kitHome();
  if (!(await earlierLayout(from))) {
    if (stored.workspace !== undefined) return null;
    const root = await houseRoot();
    if (root === null) throw new Error(HOUSE_NOT_KITS);
    await writeConfiguration({ ...stored, workspace: root });
    return null;
  }
  if (stored.workspace === undefined) await writeConfiguration({ ...stored, workspace: from });
  const routes = await enrolledRoutes().catch((error: unknown) => {
    process.stderr.write(`kit: the workspace stays at ${from} and moves at the next start: ${causeOf(error)}\n`);
    return undefined;
  });
  if (routes === undefined) return null;
  if (routes === null) {
    process.stderr.write(`kit: the workspace stays at ${from} and moves at the next start: ${UNCHOSEN}; run house login\n`);
    return null;
  }
  const chosen = chosenFolders(routes, from);
  const to = from === kitHome() && (await free(houseFolder(), from)) ? houseFolder() : from;
  const laid = await copies.laidOut(join(from, RECORDS), join(from, 'rooms'), chosen);
  if (to === from) return laid.moved ? `Kit ${KIT_RELEASE} laid out its workspace ${from}; its supervisor starts it again` : null;
  const move = { from, to, kept: [...chosen, ...laid.kept] };
  await writeHome(MOVE, move);
  const failure = await finished(move);
  if (failure === null) return `Kit ${KIT_RELEASE} moved its workspace to ${to}; its supervisor starts it there`;
  return `the workspace could not be moved to ${to}: ${failure}; it stays at ${from} and its supervisor starts Kit again`;
}

async function changeSkills(skills: KitSkills, copies: LocalCopies): Promise<void> {
  await writeConfiguration({ ...(await storedConfiguration()), skills });
  await placeSkills();
  await copies.reskilled();
}

export async function applySettings(change: SettingsChange, kit: Working, copies: LocalCopies): Promise<Applied> {
  const from = workspaceRoot();
  let move: Move | null = null;
  if (change.workspace !== undefined) {
    if (earlierPrefix() !== null) {
      return { refused: `Kit runs where an earlier install placed it; its workspace changes once Kit moves into ${oneFolder()}`, ended: false };
    }
    if (!isAbsolute(change.workspace)) return { refused: `${change.workspace} is not an absolute path`, ended: false };
    const to = resolve(change.workspace);
    if (to !== from) {
      const refused = (await clonesHeld()) ?? (await refusedRoot(from, to));
      if (refused !== null) return { refused, ended: false };
      const routes = await kit.routes();
      if (routes === null) return { refused: LOGGED_OUT, ended: false };
      move = { from, to, kept: chosenFolders(routes, from) };
    }
  }
  if (move !== null) {
    if (kit.working()) return { refused: WORKING, ended: false };
    kit.end();
    await writeHome(MOVE, move);
    const failure = await finished(move);
    await copies.guarded();
    if (failure !== null) return { refused: `the workspace could not be moved to ${move.to}: ${failure}`, ended: true };
  }
  if (change.skills !== undefined) await changeSkills(change.skills, copies);
  return { settings: await heldSettings(), moved: move !== null };
}

function changeOf(operands: string[]): SettingsChange | null {
  const [name, ...values] = operands;
  if (name === undefined) return null;
  if (name === 'skills') return { skills: values.length === 1 && values[0] === 'all' ? 'all' : [...new Set(values)] };
  if (name === 'workspace' && values.length === 1) return { workspace: values[0] };
  throw new Error(SETTINGS_USAGE);
}

function skillsLine(skills: KitSkills): string {
  return skills === 'all' ? 'skills all' : ['skills', ...skills].join(' ');
}

async function appliedHere(change: SettingsChange): Promise<Applied> {
  const lock = await holdOwner();
  try {
    await resumeWorkspaceMove();
    const copies = new LocalCopies(house, launchDirectories, { caller: agentSessionCaller, changed: () => undefined, made: () => undefined });
    await copies.load();
    await moveIntoHouse(copies);
    return await applySettings(change, IDLE, copies);
  } finally {
    lock.close();
  }
}

export async function kitSettings(operands: string[]): Promise<void> {
  const change = changeOf(operands);
  const answer: Applied =
    change === null ? { settings: await heldSettings(), moved: false } : ((await askOwner<Applied>('/settings', change)) ?? (await appliedHere(change)));
  if ('refused' in answer) throw new Error(answer.refused);
  process.stdout.write(`${skillsLine(answer.settings.skills)}\nworkspace ${answer.settings.workspace}\n`);
}
