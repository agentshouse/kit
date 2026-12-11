import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { earlierPrefix, kitHome, ownerSocket } from './home.ts';
import { claudeSettings, codexHome, editToml, grokHome, jsonSettings, replaceFile, type Table } from './keys.ts';
import { installShim, quoted } from './shell.ts';

const RUNS = 'exec "$h/launchers/hook"';
const COMMAND = `h="$HOME/.agents/house"; [ ! -x "$h/bin/house" ] || [ ! -x "$h/launchers/hook" ] || ${RUNS}`;
// A session's first call into a Room waits for its copy, and a Room of a hundred megabytes of text arrives in about a minute on a home connection, so five minutes make the largest Room's copy while a House that stalls frees the call to run as it was written.
const TIMEOUT_SECONDS = 300;
const HANDLER = { type: 'command', command: COMMAND, timeout: TIMEOUT_SECONDS };
const CLAUDE_TOOLS = ['Write', 'Edit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'Bash'];
const ENTRY = { matcher: CLAUDE_TOOLS.join('|'), hooks: [HANDLER] };
const CODEX_ENTRY = { matcher: 'apply_patch|Bash', hooks: [HANDLER] };
const EVENT = 'PreToolUse';
const CODEX_EVENT = 'pre_tool_use';
const CODEX_HOOKS = 'hooks.json';
const GROK_HOOKS = 'house.json';

function isTable(value: unknown): value is Table {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function handlersOf(group: unknown): unknown[] {
  return isTable(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

function own(handler: unknown): boolean {
  return isTable(handler) && typeof handler.command === 'string' && handler.command.endsWith(RUNS);
}

function withEntry(groups: readonly unknown[], entry: Table): unknown[] {
  const at = groups.findIndex((group) => handlersOf(group).some(own));
  const kept = (group: unknown) => {
    const handlers = handlersOf(group);
    if (!handlers.some(own)) return [group];
    const theirs = handlers.filter((handler) => !own(handler));
    return theirs.length === 0 ? [] : [{ ...(group as Table), hooks: theirs }];
  };
  if (at === -1) return [...groups, entry];
  return [...groups.slice(0, at), ...kept(groups[at]).concat(entry), ...groups.slice(at + 1).flatMap(kept)];
}

interface Entered {
  at: number;
  write(): Promise<void>;
}

async function entered(file: string, entry: Table): Promise<Entered> {
  const settings = await jsonSettings(file);
  const { hooks = {} } = settings;
  if (!isTable(hooks)) throw new Error(`${file} holds hooks that are no JSON object`);
  const { [EVENT]: groups = [] } = hooks;
  if (!Array.isArray(groups)) throw new Error(`${file} holds ${EVENT} hooks that are no list`);
  const kept = withEntry(groups, entry);
  const at = kept.findIndex((group) => isDeepStrictEqual(group, entry));
  if (isDeepStrictEqual(kept, groups)) return { at, write: async () => undefined };
  const expected = { ...settings, hooks: { ...hooks, [EVENT]: kept } };
  const text = `${JSON.stringify(expected, undefined, 2)}\n`;
  if (!isDeepStrictEqual(JSON.parse(text), expected)) throw new Error(`${file} could not take the hook without changing its other settings`);
  return { at, write: () => replaceFile(file, text) };
}

async function addEntry(file: string, entry: Table): Promise<void> {
  await (await entered(file, entry)).write();
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isTable(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted(value[key])]),
  );
}

function codexTrust(): string {
  const identity = { event_name: CODEX_EVENT, matcher: CODEX_ENTRY.matcher, hooks: CODEX_ENTRY.hooks.map((handler) => ({ ...handler, async: false })) };
  return `sha256:${createHash('sha256').update(JSON.stringify(sorted(identity))).digest('hex')}`;
}

async function codexOwnHome(): Promise<string> {
  return process.env.CODEX_HOME ? realpath(codexHome()) : codexHome();
}

async function addCodexEntry(): Promise<void> {
  const hooks = await entered(join(codexHome(), CODEX_HOOKS), CODEX_ENTRY);
  const key = `${join(await codexOwnHome(), CODEX_HOOKS)}:${CODEX_EVENT}:${hooks.at}:0`;
  const trusted = await editToml(join(codexHome(), 'config.toml'), [{ table: ['hooks', 'state', key], key: 'trusted_hash', value: codexTrust() }]);
  await hooks.write();
  await trusted();
}

function said(harness: string): (error: Error) => void {
  return (error) => {
    process.stderr.write(`kit: ${harness}'s hook could not be added: ${error.message}\n`);
  };
}

export async function placeHook(): Promise<void> {
  if (earlierPrefix() !== null) return;
  await installShim(join(kitHome(), 'launchers', 'hook'), 'hook-main', quoted(ownerSocket()));
  await addEntry(claudeSettings(), ENTRY).catch(said('Claude Code'));
  await addCodexEntry().catch(said('Codex'));
  await addEntry(join(grokHome(), 'hooks', GROK_HOOKS), ENTRY).catch(said('Grok Build'));
}
