import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { dropped, emptyDropped, put } from './read-only.ts';
import type { RoomSkillsRecord } from './skills.ts';
import { present } from './workspace.ts';

export const MANIFEST = '.house';

const GIT = '.git';

const READ_WHOLE_BYTES = 1_000_000;
// Synchronous reads give no turn by themselves, so one is given every 10 ms to keep the connection and the owner's calls answered.
const TURN_MS = 10;
let turned = 0;
let turning: Promise<void> | null = null;

export interface Entry {
  revision: string;
  sha256: string;
  bytes: number;
  read_only?: true;
  skipped?: true;
  due?: { revision: string; sha256: string; bytes: number; read_only?: true };
}

export interface Manifest {
  room_ref: string;
  files: Record<string, Entry>;
  kit?: string[];
  skills?: RoomSkillsRecord;
  generated?: Record<string, string>;
}

export interface Present {
  name: string;
  sha256: string;
  bytes: number;
}

export function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function turn(): Promise<void> {
  turning ??= new Promise((given) =>
    setImmediate(() => {
      turned = performance.now();
      turning = null;
      given();
    }),
  );
  return turning;
}

// One synchronous read costs a small part of a stream's trips through the thread pool; O_NONBLOCK keeps a pipe put in the file's place from stopping the process.
function readWhole(file: string): { sha256: string; bytes: number } | null {
  const opened = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stats = fstatSync(opened);
    if (!stats.isFile() || stats.size > READ_WHOLE_BYTES) return null;
    const content = readFileSync(opened);
    return { sha256: digest(content), bytes: content.length };
  } finally {
    closeSync(opened);
  }
}

export async function fileDigest(file: string): Promise<{ sha256: string; bytes: number }> {
  // Nothing is awaited between this check and the read, so callers that waited together do not all read in one turn.
  while (performance.now() - turned >= TURN_MS) await turn();
  const whole = readWhole(file);
  if (whole !== null) return whole;
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

export async function hashed(file: string): Promise<{ sha256: string; bytes: number } | null> {
  try {
    return await fileDigest(file);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
    throw error;
  }
}

export async function holding(repository: string, name: string, sha256: string): Promise<boolean> {
  return (await hashed(join(repository, name)))?.sha256 === sha256;
}

export async function readManifest(file: string): Promise<Manifest> {
  return JSON.parse(await readFile(file, 'utf8')) as Manifest;
}

export async function written(file: string, content: Buffer | string, mode?: number): Promise<void> {
  const handle = await open(file, 'w', mode);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function synced(file: string): Promise<void> {
  const handle = await open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function placed(staging: string, target: string, content: Buffer | string): Promise<void> {
  const temporary = `${staging}${randomUUID()}`;
  await written(temporary, content);
  await put(temporary, target);
}

export async function writeManifest(file: string, manifest: Manifest): Promise<void> {
  const files = Object.fromEntries(Object.entries(manifest.files).sort(([left], [right]) => (left < right ? -1 : 1)));
  const kit = manifest.kit === undefined ? {} : { kit: manifest.kit };
  const skills = manifest.skills === undefined ? {} : { skills: manifest.skills };
  const generated = manifest.generated === undefined ? {} : { generated: manifest.generated };
  await keptFile(file, `${JSON.stringify({ room_ref: manifest.room_ref, files, ...kit, ...skills, ...generated })}\n`);
}

export async function keptFile(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await written(temporary, content, 0o600);
  await rename(temporary, file);
}

export async function removed(repository: string, name: string): Promise<void> {
  await dropped(join(repository, name));
  await emptied(repository, name);
}

export async function emptied(repository: string, name: string): Promise<void> {
  for (let folder = dirname(name); folder !== '.'; folder = dirname(folder)) {
    if (!(await emptyDropped(join(repository, folder)))) return;
  }
}

export interface Scan {
  present: Map<string, Present>;
  left: string[];
  within?: string[];
}

export function covered(scan: Scan, path: string): boolean {
  return scan.within === undefined || scan.within.some((root) => path === root || path.startsWith(`${root}/`));
}

export function leaves(left: readonly string[], path: string): boolean {
  return left.some((folder) => path.startsWith(`${folder}/`));
}

async function walked(repository: string, file: (name: string) => Promise<void>, from = ''): Promise<string[]> {
  const left: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    const entries = await readdir(join(repository, folder), { withFileTypes: true });
    if (folder !== '' && entries.some((entry) => entry.name === GIT)) {
      left.push(folder.normalize('NFC'));
      return;
    }
    for (const entry of entries) {
      const name = folder === '' ? entry.name : `${folder}/${entry.name}`;
      if (folder === '' && (entry.name === MANIFEST || entry.name === GIT)) continue;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) await file(name);
    }
  };
  await walk(from);
  return left.sort();
}

export async function scanned(repository: string): Promise<Scan> {
  const present = new Map<string, Present>();
  const left = await walked(repository, async (name) => {
    const file = await hashed(join(repository, name));
    if (file !== null) present.set(name.normalize('NFC'), { name, ...file });
  });
  return { present, left };
}

export async function entriesIn(repository: string, from = ''): Promise<{ files: string[]; others: string[] }> {
  const files: string[] = [];
  const others: string[] = [];
  const walk = async (name: string): Promise<void> => {
    const entries = await readdir(join(repository, name), { withFileTypes: true });
    if (name !== '' && entries.some((entry) => entry.name === GIT)) {
      others.push(name);
      return;
    }
    for (const entry of entries) {
      const held = name === '' ? entry.name : `${name}/${entry.name}`;
      if (entry.isDirectory() && held !== GIT) await walk(held);
      else if (entry.isFile()) files.push(held);
      else others.push(held);
    }
  };
  const found = from === '' ? null : await present(join(repository, from));
  if (from === '' || found?.isDirectory()) await walk(from);
  else if (found?.isFile()) files.push(from);
  else if (found !== null) others.push(from);
  return { files, others };
}

export async function workTreeOn(repository: string, name: string): Promise<string | null> {
  const segments = name.split('/');
  for (let count = 1; count < segments.length; count++) {
    const folder = segments.slice(0, count).join('/');
    if ((await lstat(join(repository, folder, GIT)).catch(() => null)) !== null) return folder;
  }
  return null;
}

async function heldAs(repository: string, name: string, listed: Map<string, Promise<string[]>>): Promise<string> {
  if ((await lstat(join(repository, name)).catch(() => null)) !== null) return name;
  const segments = name.split('/');
  let held = '';
  for (const [index, segment] of segments.entries()) {
    if (!listed.has(held)) listed.set(held, readdir(join(repository, held)).catch(() => [] as string[]));
    const entries = await listed.get(held)!;
    const found = entries.includes(segment) ? segment : entries.find((entry) => entry.normalize('NFC') === segment.normalize('NFC'));
    if (found === undefined) return [held, ...segments.slice(index)].filter((part) => part !== '').join('/');
    held = held === '' ? found : `${held}/${found}`;
  }
  return held;
}

export async function scannedAt(repository: string, names: Iterable<string>): Promise<Scan> {
  const present = new Map<string, Present>();
  const left = new Set<string>();
  const within = new Set<string>();
  const listed = new Map<string, Promise<string[]>>();
  const file = async (name: string) => {
    const held = await hashed(join(repository, name));
    if (held !== null) present.set(name.normalize('NFC'), { name, ...held });
  };
  for (const name of new Set(names)) {
    const root = name.normalize('NFC');
    if (root === MANIFEST || root === GIT || root.startsWith(`${GIT}/`)) continue;
    within.add(root);
    const held = await heldAs(repository, name, listed);
    const holder = await workTreeOn(repository, held);
    if (holder !== null) {
      left.add(holder.normalize('NFC'));
      continue;
    }
    const found = await lstat(join(repository, held)).catch(() => null);
    if (found?.isFile()) await file(held);
    else if (found?.isDirectory()) for (const folder of await walked(repository, file, held)) left.add(folder);
  }
  return { present, left: [...left].sort(), within: [...within] };
}

export function leftIn(repository: string): Promise<string[]> {
  return walked(repository, async () => undefined);
}
