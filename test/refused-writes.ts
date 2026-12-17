import { spawnSync } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { filesUnder } from './kit.ts';

export function tried(folder: string, document: string): string[] {
  const acts = [`printf over > '${document}'`, "printf new > 'added.md'", `mv '${document}' 'moved.md'`, `rm -f '${document}'`];
  return acts.map((act) => {
    const { status, stderr, error } = spawnSync('sh', ['-c', act], { cwd: folder, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    if (error !== undefined) throw new Error(`${folder} ${document} ${act}`, { cause: error });
    return status === 0 ? 'done' : stderr.trim().split(': ').at(-1)!;
  });
}

export async function bytesUnder(folder: string): Promise<Record<string, string>> {
  const held: Record<string, string> = {};
  for (const name of (await readdir(folder, { recursive: true })).sort()) {
    const path = join(folder, name);
    if ((await lstat(path)).isFile()) held[name] = await readFile(path, 'base64');
  }
  return held;
}

export async function writableUnder(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of ['', ...(await readdir(folder, { recursive: true }))]) if (((await lstat(join(folder, name))).mode & 0o222) !== 0) found.push(name);
  return found;
}

export async function asides(workspace: string, handle: string): Promise<{ time: string; files: Record<string, string> }[]> {
  const folder = join(workspace, 'set-aside', handle);
  const times = (await readdir(folder).catch(() => [])).sort();
  return Promise.all(
    times.map(async (time) => {
      const at = join(folder, time);
      const files = await Promise.all((await filesUnder(at)).sort().map(async (file) => [relative(at, file), await readFile(file, 'utf8')] as const));
      return { time: at, files: Object.fromEntries(files) };
    }),
  );
}
