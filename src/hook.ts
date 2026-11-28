import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { earlierPrefix, kitHome, ownerSocket } from './home.ts';
import { claudeSettings, jsonSettings, replaceFile, type Table } from './keys.ts';
import { quoted } from './shell.ts';

const RUNS = 'exec "$h/launchers/hook"';
const COMMAND = `h="$HOME/.agents/house"; [ ! -x "$h/bin/house" ] || [ ! -x "$h/launchers/hook" ] || ${RUNS}`;
// A session's first call into a Room waits for its copy, and a Room of a hundred megabytes of text arrives in about a minute on a home connection, so five minutes make the largest Room's copy while a House that stalls frees the call to run as it was written.
const TIMEOUT_SECONDS = 300;
const CLAUDE_TOOLS = ['Write', 'Edit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'Bash'];
const CLAUDE_ENTRY = { matcher: CLAUDE_TOOLS.join('|'), hooks: [{ type: 'command', command: COMMAND, timeout: TIMEOUT_SECONDS }] };
const EVENT = 'PreToolUse';

function isTable(value: unknown): value is Table {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function handlersOf(group: unknown): unknown[] {
  return isTable(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

function own(handler: unknown): boolean {
  return isTable(handler) && typeof handler.command === 'string' && handler.command.endsWith(RUNS);
}

function withEntry(groups: readonly unknown[]): unknown[] {
  const at = groups.findIndex((group) => handlersOf(group).some(own));
  const kept = (group: unknown) => {
    const handlers = handlersOf(group);
    if (!handlers.some(own)) return [group];
    const theirs = handlers.filter((handler) => !own(handler));
    return theirs.length === 0 ? [] : [{ ...(group as Table), hooks: theirs }];
  };
  if (at === -1) return [...groups, CLAUDE_ENTRY];
  return [...groups.slice(0, at), ...kept(groups[at]).concat(CLAUDE_ENTRY), ...groups.slice(at + 1).flatMap(kept)];
}

async function addClaudeEntry(): Promise<void> {
  const file = claudeSettings();
  const settings = await jsonSettings(file);
  const { hooks = {} } = settings;
  if (!isTable(hooks)) throw new Error(`${file} holds hooks that are no JSON object`);
  const { [EVENT]: groups = [] } = hooks;
  if (!Array.isArray(groups)) throw new Error(`${file} holds ${EVENT} hooks that are no list`);
  const entered = withEntry(groups);
  if (isDeepStrictEqual(entered, groups)) return;
  const expected = { ...settings, hooks: { ...hooks, [EVENT]: entered } };
  const text = `${JSON.stringify(expected, undefined, 2)}\n`;
  if (!isDeepStrictEqual(JSON.parse(text), expected)) throw new Error(`${file} could not take the hook without changing its other settings`);
  await replaceFile(file, text);
}

async function placeProgram(): Promise<void> {
  const program = join(kitHome(), 'launchers', 'hook');
  const main = fileURLToPath(new URL(`./hook-main${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
  await mkdir(dirname(program), { recursive: true });
  await writeFile(`${program}.new`, `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(main)} ${quoted(ownerSocket())}\n`, { mode: 0o755 });
  await rename(`${program}.new`, program);
}

export async function placeHook(): Promise<void> {
  if (earlierPrefix() !== null) return;
  await placeProgram();
  await addClaudeEntry().catch((error: Error) => process.stderr.write(`kit: Claude Code's hook could not be added: ${error.message}\n`));
}
