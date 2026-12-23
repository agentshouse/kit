import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { codexTrust } from './codex-trust.ts';
import { settle, until } from './double.ts';
import { hostKit, lastCall, type Hosted, type Hosting } from './environment.ts';
import { accountOf, runKit, stop, temporaryDirectory } from './kit.ts';
import { asides, bytesUnder } from './refused-writes.ts';
import { serveRooms, type Room, type Rooms } from './rooms.ts';

const CUT = fileURLToPath(new URL('./cut-step.ts', import.meta.url));
const STEP = 'read-only-step.json';
const REPORT = '/kit/local-copies/set-aside/report';
const COMMAND = 'h="$HOME/.agents/house"; [ ! -x "$h/bin/house" ] || [ ! -x "$h/launchers/hook" ] || exec "$h/launchers/hook"';
const ENTRY = { matcher: 'Write|Edit|NotebookEdit|Read|Glob|Grep|Bash', hooks: [{ type: 'command', command: COMMAND, timeout: 300 }] };
const CODEX_ENTRY = { matcher: 'apply_patch|Bash', hooks: [{ type: 'command', command: COMMAND, timeout: 300 }] };
const THEIRS = { matcher: 'Bash', hooks: [{ type: 'command', command: 'their-guard', timeout: 5 }] };
const AFTER = { matcher: 'apply_patch', hooks: [{ type: 'command', command: 'their-patch-check' }] };
const PERSONS = {
  model: 'opus',
  env: { ANTHROPIC_API_KEY: 'sk-theirs' },
  permissions: { allow: ['Bash(git status)'], defaultMode: 'acceptEdits' },
  hooks: { PreToolUse: [THEIRS], Stop: [{ hooks: [{ type: 'command', command: 'their-stop' }] }] },
};
const GROK_MINE = { hooks: { PreToolUse: [{ matcher: 'run_terminal_command', hooks: [{ type: 'command', command: 'their-grok-guard' }] }] } };
const CONFLICTED = '<<<<<<< yours\nMonday: sun\n=======\nMonday: rain\n>>>>>>> House\n';
const SENT_NEVER = ['Plant peas', 'my own draft', 'Monday: sun', 'git head of mine', 'main of mine', 'the Run found this', 'Monday: snow'];

interface Staged {
  hosted: Hosted;
  rooms: Rooms;
  notes: Room;
  reports: unknown[];
}

interface Earlier {
  chat: string;
  run: string;
  terminal: string;
  code: string;
  harness: string;
}

async function staged(hosting: Hosting = {}): Promise<Staged> {
  const hosted = await hostKit([{}], hosting);
  const reports: unknown[] = [];
  hosted.house.route('POST', REPORT, (request) => {
    reports.push(request.body);
    return { body: {} };
  });
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'Plant beans\n');
  notes.put('notes.md', 'Monday: rain\n');
  rooms.answered = [notes];
  expect((await rooms.download([notes])).status).toBe(0);
  return { hosted, rooms, notes, reports };
}

function records(hosted: Hosted, ...names: string[]): string {
  return join(hosted.home, 'local-copies', ...names);
}

function claudeOf(hosted: Hosted): string {
  return join(accountOf(hosted.home), '.claude', 'settings.json');
}

function codexOf(hosted: Hosted, file: string): string {
  return join(accountOf(hosted.home), '.codex', file);
}

function grokOf(hosted: Hosted, file: string): string {
  return join(accountOf(hosted.home), '.grok', 'hooks', file);
}

function codexConfig(hosted: Hosted, kit: boolean): string {
  const hooks = codexOf(hosted, 'hooks.json');
  const theirs = codexTrust(hooks, kit ? 2 : 1, 'sha256:theirs');
  return ['# kept as it was', 'model = "gpt-5.5"', '', ...(kit ? [...codexTrust(hooks, 1), ''] : []), ...theirs, ''].join('\n');
}

function writable(folder: string): void {
  spawnSync('chmod', ['-R', 'u+w', folder]);
}

async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

async function json(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8')) as unknown;
}

async function copied(hosted: Hosted, notes: Room, key: string, folder: string, changes: Record<string, string>): Promise<void> {
  await mkdir(dirname(folder), { recursive: true });
  await cp(notes.repository, folder, { recursive: true });
  writable(folder);
  const record = (await json(records(hosted, 'rooms', `${notes.ref}.json`))) as Record<string, unknown>;
  await put(records(hosted, `${key}.json`), JSON.stringify({ ...record, key, repository: folder }));
  await cp(records(hosted, 'rooms', `${notes.ref}.house`), records(hosted, `${key}.house`));
  for (const [path, text] of Object.entries(changes)) await put(join(folder, path), text);
}

async function earlierRelease(hosted: Hosted, notes: Room): Promise<Earlier> {
  const copies = join(hosted.workspace, 'copies');
  const earlier = { chat: join(copies, 'Chat', 'notebook'), run: join(copies, 'imp-1', 'notebook'), terminal: join(copies, 'terminal', 'notebook') };
  const code = join(hosted.workspace, 'repositories', 'app');
  const harness = join(accountOf(hosted.home), '.codex', 'sessions', 'rollout-chat.jsonl');
  await rm(join(hosted.home, STEP), { force: true });
  await copied(hosted, notes, `conversations/agent-session-1.${notes.ref}`, earlier.chat, { 'plan.md': 'Plant peas in the chat\n' });
  await copied(hosted, notes, `conversations/agent-session-2.${notes.ref}`, earlier.run, { 'plan.md': 'Plant peas in the Run\n', 'results/out.md': 'the Run found this\n' });
  await copied(hosted, notes, `sessions/codex-acp.thread-9.${notes.ref}`, earlier.terminal, {
    'notes.md': 'Monday: snow\n',
    'app/.git/HEAD': 'ref: refs/heads/main\n',
    'app/main.ts': 'export {};\n',
  });
  await put(records(hosted, 'cli-sessions', 'codex-acp.thread-9.json'), JSON.stringify({ cli: 'codex-acp', conversation: null }));
  await put(records(hosted, 'places', 'agent-session-1.json'), JSON.stringify({ copy: { room: notes.ref, path: earlier.chat }, session: earlier.chat }));
  await put(
    records(hosted, 'places', 'agent-session-2.json'),
    JSON.stringify({ copy: { room: notes.ref, path: earlier.run }, session: earlier.run, run: { copy: 'new', code, follows: true } }),
  );
  await put(records(hosted, 'places', 'agent-session-3.json'), JSON.stringify({ deleted: true }));
  await put(join(hosted.home, 'copy-move.json'), JSON.stringify({ from: earlier.chat, to: join(copies, 'Moved', 'notebook') }));
  await put(harness, 'the harness keeps this chat\n');

  writable(notes.repository);
  await put(join(notes.repository, 'plan.md'), 'Plant peas\n');
  await put(join(notes.repository, 'draft.md'), 'my own draft\n');
  await put(join(notes.repository, 'notes.md'), CONFLICTED);
  await put(join(notes.repository, 'code', '.git', 'HEAD'), 'git head of mine\n');
  await put(join(notes.repository, 'code', 'main.ts'), 'main of mine\n');
  const manifest = (await json(records(hosted, 'rooms', `${notes.ref}.house`))) as { files: Record<string, Record<string, unknown>> };
  manifest.files['notes.md'] = { ...manifest.files['notes.md'], conflicted: true };
  await writeFile(records(hosted, 'rooms', `${notes.ref}.house`), JSON.stringify(manifest));
  const record = (await json(records(hosted, 'rooms', `${notes.ref}.json`))) as Record<string, unknown>;
  await writeFile(
    records(hosted, 'rooms', `${notes.ref}.json`),
    JSON.stringify({ ...record, pending: { changes: [{ op: 'write', path: 'plan.md' }] }, refused: { 'draft.md': 'House refused it' }, marked: ['notes.md'] }),
  );

  await put(claudeOf(hosted), JSON.stringify({ ...PERSONS, hooks: { ...PERSONS.hooks, PreToolUse: [THEIRS, ENTRY] } }));
  await put(codexOf(hosted, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [THEIRS, CODEX_ENTRY, AFTER] } }));
  await put(codexOf(hosted, 'config.toml'), codexConfig(hosted, true));
  await put(grokOf(hosted, 'house.json'), JSON.stringify({ hooks: { PreToolUse: [ENTRY] } }));
  await put(grokOf(hosted, 'mine.json'), JSON.stringify(GROK_MINE));
  await put(join(hosted.home, 'launchers', 'hook'), '#!/bin/sh\n');
  return { ...earlier, code, harness };
}

async function shows(path: string, text: string): Promise<void> {
  await until(async () => ((await readFile(path, 'utf8').catch(() => null)) === text ? true : undefined));
}

function sentAny(hosted: Hosted): string[] {
  const sent = hosted.house.requests.map((request) => JSON.stringify(request.body ?? null)).join('\n');
  return SENT_NEVER.filter((text) => sent.includes(text));
}

async function finished(staged: Staged, earlier: Earlier): Promise<void> {
  const { hosted, rooms, notes, reports } = staged;
  await until(() => (reports.length > 0 ? true : undefined));
  expect(reports).toEqual([{ files: 8, folder: join(hosted.workspace, 'set-aside'), copies: [earlier.terminal] }]);
  expect((await asides(hosted.workspace, 'notebook')).map((aside) => aside.files)).toEqual([
    { 'code/.git/HEAD': 'git head of mine\n', 'code/main.ts': 'main of mine\n', 'draft.md': 'my own draft\n', 'notes.md': CONFLICTED, 'plan.md': 'Plant peas\n' },
    { 'plan.md': 'Plant peas in the chat\n' },
    { 'plan.md': 'Plant peas in the Run\n', 'results/out.md': 'the Run found this\n' },
    { 'notes.md': 'Monday: snow\n' },
  ]);
  await shows(join(notes.repository, 'plan.md'), 'Plant beans\n');
  await shows(join(notes.repository, 'notes.md'), 'Monday: rain\n');
  expect(existsSync(join(notes.repository, 'draft.md'))).toBe(false);
  expect(existsSync(join(notes.repository, 'code'))).toBe(false);
  await settle();
  expect(sentAny(hosted)).toEqual([]);
  expect(rooms.edits()).toEqual([]);

  expect(await readdir(join(hosted.workspace, 'copies'))).toEqual(['terminal']);
  expect(await bytesUnder(earlier.terminal)).toMatchObject({ 'app/.git/HEAD': expect.any(String), 'app/main.ts': expect.any(String), 'plan.md': expect.any(String) });
  expect(existsSync(join(earlier.terminal, 'notes.md'))).toBe(false);
  for (const name of ['conversations', 'sessions', 'cli-sessions']) expect(existsSync(records(hosted, name))).toBe(false);
  expect(existsSync(join(hosted.home, 'copy-move.json'))).toBe(false);
  expect(await json(records(hosted, 'places', 'agent-session-1.json'))).toEqual({ session: notes.repository, room: notes.ref });
  expect(await json(records(hosted, 'places', 'agent-session-2.json'))).toEqual({ session: notes.repository, room: notes.ref, run: { code: earlier.code } });
  expect(existsSync(records(hosted, 'places', 'agent-session-3.json'))).toBe(false);
  expect(await json(records(hosted, 'rooms', `${notes.ref}.json`))).not.toHaveProperty('pending');
  expect(await json(records(hosted, 'rooms', `${notes.ref}.json`))).not.toHaveProperty('refused');

  expect(await json(claudeOf(hosted))).toEqual(PERSONS);
  expect(await json(codexOf(hosted, 'hooks.json'))).toEqual({ hooks: { PreToolUse: [THEIRS, AFTER] } });
  expect(await readFile(codexOf(hosted, 'config.toml'), 'utf8')).toBe(codexConfig(hosted, false));
  expect(existsSync(grokOf(hosted, 'house.json'))).toBe(false);
  expect(await json(grokOf(hosted, 'mine.json'))).toEqual(GROK_MINE);
  expect(existsSync(join(hosted.home, 'launchers', 'hook'))).toBe(false);
  expect(await readFile(earlier.harness, 'utf8')).toBe('the harness keeps this chat\n');
}

async function unchangedAfter(staged: Staged, earlier: Earlier, again: () => Promise<void>): Promise<void> {
  const { hosted, reports } = staged;
  const held = async () => [
    await asides(hosted.workspace, 'notebook'),
    await bytesUnder(earlier.terminal),
    await readFile(join(hosted.home, STEP), 'utf8'),
    await readFile(claudeOf(hosted), 'utf8'),
    await readFile(codexOf(hosted, 'config.toml'), 'utf8'),
  ];
  const before = await held();
  await again();
  await settle();
  expect(await held()).toEqual(before);
  expect(reports).toHaveLength(1);
}

it("sets aside at the first start every file the release before changed in a Room's folder and in each copy, a conflicted, a refused and a pending one included, sends none, deletes the copies with their records but one holding a Git folder, takes Kit's hook out of each harness's settings, reports once, and a later start changes and reports nothing", async () => {
  const setUp = await staged();
  const { hosted } = setUp;
  let earlier: Earlier | undefined;

  await hosted.restart(async () => {
    earlier = await earlierRelease(hosted, setUp.notes);
  });

  await finished(setUp, earlier!);
  expect(hosted.kit.stderr()).not.toMatch(/hook from an earlier Kit stays/u);
  await unchangedAfter(setUp, earlier!, () => hosted.restart());
});

it.each([2, 3, 4])('finishes the step at the next start where Kit stops once part %i of it is done, setting aside and reporting each file once', async (part) => {
  const cut = join(await temporaryDirectory(), 'cut');
  const node = ['--import', CUT];
  const setUp = await staged({ node, environment: { KIT_STEP_CUT: cut } });
  const { hosted } = setUp;
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  const earlier = await earlierRelease(hosted, setUp.notes);
  await writeFile(cut, String(part));

  hosted.kit = runKit(['resident'], hosted.environment, node);
  await hosted.kit.exited;
  expect(await json(join(hosted.home, STEP))).toMatchObject({ part });
  await rm(cut);
  const opened = hosted.house.connections.length;
  hosted.kit = runKit(['resident'], hosted.environment, node);
  await until(() => (hosted.house.connections.length > opened ? true : undefined));

  await finished(setUp, earlier);
  await unchangedAfter(setUp, earlier, () => hosted.restart());
});

it("answers a Session the step moved from its copy to the Room's folder, whose harness cannot resume it there, as a refused resume, and leaves the harness's own files as they were", async () => {
  const setUp = await staged();
  const { hosted, notes } = setUp;
  let earlier: Earlier | undefined;
  await hosted.restart(async () => {
    earlier = await earlierRelease(hosted, notes);
  });
  await until(() => (setUp.reports.length > 0 ? true : undefined));
  await writeFile(join(hosted.home, 'refuse-resume'), '');

  hosted.call({ kind: 'message', session_id: 'agent-session-1', harness_session_id: 'session-stored', text: 'hello', first: false });

  expect(await hosted.result(lastCall())).toEqual({ refused: 'the Agent’s AI could not continue this chat', resume_refused: true });
  expect((await hosted.adapterLog()).find((entry) => entry.method === 'session/resume')?.params).toMatchObject({ sessionId: 'session-stored', cwd: notes.repository });
  expect(await readFile(earlier!.harness, 'utf8')).toBe('the harness keeps this chat\n');
});
