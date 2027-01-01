import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { KitSkills } from '@agentshouse/kit-wire';
import { ROOMS, writeRoomPath } from '@agentshouse/mdmodel';

export interface Enrolment {
  house: string;
  environment: string;
  credential: string;
}

export interface Configuration {
  skills: KitSkills;
  workspace: string;
}

type Stored = Partial<Omit<Configuration, 'skills'>> & { skills?: KitSkills | boolean } & Record<string, unknown>;

const ENROLMENT = 'credential.json';
const DISCONNECTED = 'disconnected.json';
const BUILDING = 'building.json';
const CONFIGURATION = 'kit.json';
export const SKILLS_RECORD = 'skill-set.json';

const EARLIER_PREFIXES = ['/kit-home/kit', '/opt/house-kit'];

function privateDirectory(path: string): string {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const found = lstatSync(path);
  if (found.isSymbolicLink()) throw new Error(`${path} is a symbolic link`);
  if (!found.isDirectory()) throw new Error(`${path} is not a directory`);
  if (found.uid !== process.geteuid!()) throw new Error(`${path} is not owned by this User`);
  chmodSync(path, 0o700);
  return path;
}

export function oneFolder(account = homedir()): string {
  return join(account, '.agents', 'house');
}

export function houseFolder(account = homedir()): string {
  return join(account, 'house');
}

export function desktopPrefix(): string {
  return join(homedir(), '.local', 'share', 'house-kit');
}

export function earlierPrefix(): string | null {
  const prefix = process.env.HOUSE_KIT_PREFIX;
  if (prefix === undefined || prefix === '') return null;
  return [...EARLIER_PREFIXES, desktopPrefix()].includes(resolve(prefix)) ? resolve(prefix) : null;
}

export function awaitsTakeover(): boolean {
  const prefix = earlierPrefix();
  return prefix === EARLIER_PREFIXES[0] || (prefix === EARLIER_PREFIXES[1] && process.getuid!() !== 0);
}

export function earlierHome(): string {
  return process.env.HOUSE_KIT_HOME || join(homedir(), '.house-kit');
}

export function reinstall(): 'linux' | 'windows' | undefined {
  if (!awaitsTakeover()) return undefined;
  try {
    return readFileSync(join(earlierHome(), 'placement'), 'utf8').trim() === 'windows' ? 'windows' : 'linux';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'linux';
    throw error;
  }
}

export function kitHome(): string {
  return earlierPrefix() === null ? oneFolder() : earlierHome();
}

export function socketDirectory(): string {
  const sockets = privateDirectory(join(realpathSync('/tmp'), `hk-${process.geteuid!()}`));
  const home = kitHome();
  const physical = existsSync(home) ? realpathSync(home) : resolve(home);
  return privateDirectory(join(sockets, createHash('sha256').update(physical).digest('hex').slice(0, 12)));
}

export function ownerSocket(): string {
  return join(socketDirectory(), 'owner.sock');
}

export function ownerLock(): string {
  return join(socketDirectory(), 'owner.lock');
}

export function workspaceRoot(): string {
  if (earlierPrefix() !== null) return process.env.HOUSE_KIT_WORKSPACE ?? '/agents/house';
  return configuredWorkspace() ?? houseFolder();
}

export function agentFolder(agentId: string): string {
  return join(workspaceRoot(), 'agents', agentId);
}

export function sessionsFolder(): string {
  return join(workspaceRoot(), 'sessions');
}

export function sessionFolder(name: string): string {
  return join(sessionsFolder(), name);
}

export function roomsFolder(): string {
  return join(workspaceRoot(), ROOMS);
}

export function ownRooms(): string {
  return join(kitHome(), ROOMS);
}

export function setAsideFolder(): string {
  return join(workspaceRoot(), 'set-aside');
}

export function roomFolder(handle: string): string {
  return join(workspaceRoot(), writeRoomPath({ handle, path: '' }));
}

export function repositoriesFolder(): string {
  return join(workspaceRoot(), 'repositories');
}

function parsed<T>(name: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${name} in Kit home holds no JSON`);
  }
}

export async function readHome<T>(name: string): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(join(kitHome(), name), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return parsed<T>(name, text);
}

export async function writeHome(name: string, value: unknown): Promise<void> {
  const home = kitHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  const temporary = join(home, `${name}.${randomUUID()}`);
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flush: true });
  await rename(temporary, join(home, name));
}

export function buildingAt(address: string): string {
  const origin = URL.parse(address)?.origin ?? 'null';
  return origin === 'null' ? address : origin;
}

async function readBuildingIn<T extends { house: string }>(name: string): Promise<T | null> {
  const held = await readHome<T>(name);
  return held === null ? null : { ...held, house: buildingAt(held.house) };
}

export function readEnrolment(): Promise<Enrolment | null> {
  return readBuildingIn<Enrolment>(ENROLMENT);
}

export async function writeEnrolment(enrolment: Enrolment): Promise<void> {
  await writeHome(ENROLMENT, enrolment);
  await rm(join(kitHome(), DISCONNECTED), { force: true });
  await rm(join(kitHome(), BUILDING), { force: true });
}

export async function readBuilding(): Promise<string | null> {
  return (await readBuildingIn(BUILDING))?.house ?? null;
}

export function writeBuilding(house: string): Promise<void> {
  return writeHome(BUILDING, { house });
}

export function readDisconnected(): Promise<Omit<Enrolment, 'credential'> | null> {
  return readBuildingIn(DISCONNECTED);
}

export function forgetDisconnected(): Promise<void> {
  return rm(join(kitHome(), DISCONNECTED), { force: true });
}

export async function forgetEnrolment({ house, environment }: Enrolment): Promise<void> {
  await writeHome(DISCONNECTED, { house, environment });
  await rm(join(kitHome(), ENROLMENT), { force: true });
}

export async function forgetRejected(rejected: string): Promise<void> {
  const held = await readHome<Enrolment>(ENROLMENT);
  if (held?.credential !== rejected) return;
  await writeHome(DISCONNECTED, { house: held.house, environment: held.environment });
  const enrolment = join(kitHome(), ENROLMENT);
  const taken = `${enrolment}.${process.pid}`;
  try {
    renameSync(enrolment, taken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (parsed<Enrolment>(ENROLMENT, readFileSync(taken, 'utf8')).credential !== rejected) {
    try {
      linkSync(taken, enrolment);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    rmSync(join(kitHome(), DISCONNECTED), { force: true });
  }
  rmSync(taken);
}

export function enrolled(): boolean {
  return existsSync(join(kitHome(), ENROLMENT));
}

function configuredWorkspace(): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(kitHome(), CONFIGURATION), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return parsed<Stored>(CONFIGURATION, text).workspace;
}

function skillsOf(stored: KitSkills | boolean | undefined): KitSkills {
  if (stored === true) return 'all';
  return stored === undefined || stored === false ? [] : stored;
}

async function installedSkillsKept(stored: Stored): Promise<Stored> {
  if (stored.skills !== undefined || (await readHome(SKILLS_RECORD)) === null) return stored;
  const kept = { ...stored, skills: 'all' as const };
  await writeConfiguration(kept);
  return kept;
}

export async function readConfiguration(): Promise<Configuration> {
  const stored = await storedConfiguration();
  return { skills: skillsOf(stored.skills), workspace: stored.workspace ?? houseFolder() };
}

export async function storedConfiguration(): Promise<Stored> {
  return installedSkillsKept((await readHome<Stored>(CONFIGURATION)) ?? {});
}

export function writeConfiguration(configuration: Stored): Promise<void> {
  return writeHome(CONFIGURATION, configuration);
}
