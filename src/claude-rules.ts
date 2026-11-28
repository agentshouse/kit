import { join, relative, resolve } from 'node:path';
import { claudeSettings, jsonSettings, type Table } from './keys.ts';
import { physical } from './workspace.ts';

export interface Named {
  path: string;
  folder: boolean;
}

interface Asked {
  home: string;
  anchors: readonly string[];
  kind: 'read' | 'write' | 'shell';
  named: readonly Named[];
  commands: readonly string[];
}

const RULE = /^([^(]+)(?:\((.*)\))?$/s;
const PATH_TOOLS = { read: ['Read', 'Glob', 'Grep'], write: ['Edit', 'Write', 'NotebookEdit'], shell: ['Read'] };
const WILD = /(\*\*\/|\/\*\*|\*\*|\*|\?|\[[^\]]*\])/;
const WILDS: Record<string, string> = { '**/': '(?:.*/)?', '/**': '(?:/.*)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };

function under(path: string, folder: string): boolean {
  return !/^\.\.(?:\/|$)/.test(relative(folder, path));
}

async function rulesOf(file: string): Promise<string[]> {
  const { ask = [], deny = [] } = ((await jsonSettings(file)).permissions ?? {}) as Table;
  return [ask, deny].flat().filter((rule) => typeof rule === 'string');
}

function matches(root: string, pattern: string, anchored: boolean, { path, folder }: Named): boolean {
  const parts = pattern.replace(/\/+$/, '').split(WILD);
  const anywhere = !anchored && !pattern.replace(/\/+$/, '').includes('/');
  const text = parts.map((part, at) => (at % 2 === 0 ? part.replace(/[\\^$.|+(){}[\]]/g, '\\$&') : (WILDS[part] ?? '[^/]'))).join('');
  if (under(path, root) && new RegExp(`^${anywhere ? '(?:.*/)?' : ''}${text}(?:/.*)?$`, 'is').test(relative(root, path))) return true;
  const literal = parts.length === 1 ? parts[0]! : parts[0]!.slice(0, parts[0]!.lastIndexOf('/') + 1);
  const start = anywhere ? root : resolve(root, literal);
  return folder && (under(start, path) || under(path, start));
}

export async function mayRule({ home, anchors, kind, named, commands }: Asked): Promise<boolean> {
  const project = join(anchors[0]!, '.claude');
  const files = [claudeSettings(), join(project, 'settings.json'), join(project, 'settings.local.json')];
  const rules = await Promise.all(files.map(rulesOf)).catch(() => null);
  if (rules === null) return true;
  const paths = (await Promise.all(named.map(async (one) => [one, { ...one, path: await physical(one.path) }]))).flat();
  for (const rule of rules.flat()) {
    const [, tool, spec] = RULE.exec(rule) ?? [];
    if (kind === 'shell' && tool === 'Bash') {
      const command = /^[^\s:*]*/.exec(spec ?? '')![0];
      if (commands.some((one) => one.startsWith(command))) return true;
    }
    if (tool === undefined || !PATH_TOOLS[kind].includes(tool)) continue;
    if (spec === undefined) return true;
    const given = spec.startsWith('//') ? ['/'] : spec.startsWith('~/') ? [home] : anchors;
    const roots = [...given, ...(await Promise.all(given.map(physical)))];
    const pattern = spec.replace(/^(?:\/\/|~\/|\.?\/)/, '');
    if (roots.some((root) => paths.some((one) => matches(root, pattern, pattern !== spec, one)))) return true;
  }
  return false;
}
