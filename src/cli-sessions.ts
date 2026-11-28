import { readdir, realpath, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { claudeHome, grokHome } from './keys.ts';
import { present, removeFolder } from './workspace.ts';

const CLAUDE_FOLDER_LENGTH = 200;

function claudeFolder(path: string): string {
  const name = path.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= CLAUDE_FOLDER_LENGTH) return name;
  let hash = 0;
  for (let index = 0; index < path.length; index++) hash = ((hash << 5) - hash + path.charCodeAt(index)) | 0;
  return `${name.slice(0, CLAUDE_FOLDER_LENGTH)}-${Math.abs(hash).toString(36)}`;
}

const GROK_FOLDERS = [
  encodeURIComponent,
  (path: string) => encodeURIComponent(path).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`),
];

async function physical(path: string): Promise<string> {
  for (let held = path, rest = ''; ; held = dirname(held)) {
    const found = await realpath(held).catch(() => null);
    if (found !== null) return rest === '' ? found : join(found, rest);
    if (dirname(held) === held) return path;
    rest = rest === '' ? basename(held) : join(basename(held), rest);
  }
}

async function carried(from: string, to: string): Promise<void> {
  const source = await present(from);
  if (source === null) return;
  if ((await present(to)) === null) {
    await rename(from, to);
    return;
  }
  if (!source.isDirectory()) return;
  for (const name of await readdir(from)) await carried(join(from, name), join(to, name));
  await removeFolder(from);
}

export async function sessionsMoved(from: string, to: string): Promise<void> {
  const projects = join(claudeHome(), 'projects');
  const sessions = join(grokHome(), 'sessions');
  for (const [earlier, later] of new Map([[from, to], [await physical(from), await physical(to)]])) {
    await carried(join(projects, claudeFolder(earlier)), join(projects, claudeFolder(later)));
    for (const folder of GROK_FOLDERS) await carried(join(sessions, folder(earlier)), join(sessions, folder(later)));
  }
}
