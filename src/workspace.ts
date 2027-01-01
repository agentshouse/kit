import { lstat, readdir, readFile, realpath, rename, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export async function present(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

export async function keptName(path: string): Promise<string> {
  for (let count = 1; ; count++) {
    const name = `${path} (kept)${count === 1 ? '' : ` ${count}`}`;
    if ((await present(name)) === null) return name;
  }
}

export async function removeFolder(path: string): Promise<void> {
  await rmdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
  });
}

export async function physical(path: string): Promise<string> {
  for (let held = path, rest = ''; ; held = dirname(held)) {
    const found = await realpath(held).catch(() => null);
    if (found !== null) return rest === '' ? found : join(found, rest);
    if (dirname(held) === held) return path;
    rest = rest === '' ? basename(held) : join(basename(held), rest);
  }
}

export function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

function rewritten(value: unknown, from: string, to: string, kept: readonly string[]): unknown {
  if (typeof value === 'string') {
    if (kept.some((folder) => within(value, folder)) || (within(to, from) && within(value, to)) || !within(value, from)) return value;
    return `${to}${value.slice(from.length)}`;
  }
  if (Array.isArray(value)) return value.map((item) => rewritten(item, from, to, kept));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([name, held]) => [name, rewritten(held, from, to, kept)]));
  }
  return value;
}

export function rerooted<T>(value: T, from: string, to: string): T {
  return rewritten(value, from, to, []) as T;
}

export async function followRoot(records: string, from: string, to: string, kept: readonly string[] = []): Promise<void> {
  if (from === to) return;
  for (const name of await readdir(records).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const path = join(records, name);
    const text = await readFile(path, 'utf8');
    const next = `${JSON.stringify(rewritten(JSON.parse(text), from, to, kept))}\n`;
    if (next.trim() === text.trim()) continue;
    await writeFile(`${path}.new`, next, { mode: 0o600, flush: true });
    await rename(`${path}.new`, path);
  }
}
