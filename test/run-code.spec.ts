import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { settle, until, type Received } from './double.ts';
import { GIT_IDENTITY, hostKit, lastCall, shelled, type Hosted, type Hosting, type McpCall, type AgentOverrides, type ToolResult } from './environment.ts';
import { cleared, temporaryDirectory } from './kit.ts';
import { serveRooms, type Room, type Rooms } from './rooms.ts';

const LIST = 'rooms/notebook/settings/repositories.md';
const CLAUDE: AgentOverrides = { harness: 'claude-agent-acp' };

type Code = { kind: 'main' } | { kind: 'new_worktree'; branch?: string } | { kind: 'existing'; path: string; branch: string };

interface Origin {
  url: string;
  main: string;
  release: string;
}

interface Launched {
  pid: number;
  env: Record<string, string>;
  argv: string[];
}

function git(cwd: string, ...args: string[]): string {
  const ran = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY } });
  if (ran.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${ran.stderr}`);
  return ran.stdout.trim();
}

async function origin(): Promise<Origin> {
  const root = await temporaryDirectory();
  const work = join(root, 'work');
  await mkdir(work);
  git(work, 'init', '--quiet', '--initial-branch=main');
  await writeFile(join(work, 'app.txt'), 'one\n');
  git(work, 'add', 'app.txt');
  git(work, 'commit', '--quiet', '-m', 'one');
  git(work, 'switch', '--quiet', '-c', 'release');
  await writeFile(join(work, 'app.txt'), 'two\n');
  git(work, 'commit', '--quiet', '-am', 'two');
  git(work, 'switch', '--quiet', 'main');
  const url = join(root, 'app.git');
  git(root, 'clone', '--quiet', '--bare', work, url);
  git(url, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
  return { url, main: git(url, 'rev-parse', 'main'), release: git(url, 'rev-parse', 'release') };
}

function repositories(hosted: Hosted): string {
  return join(hosted.workspace, 'repositories');
}

function cloned(hosted: Hosted, url: string): string {
  const clone = join(repositories(hosted), 'app');
  git(tmpdir(), 'clone', '--quiet', url, clone);
  return clone;
}

function listing(entries: Record<string, unknown>[]): string {
  const lines = entries.flatMap((entry) => Object.entries(entry).map(([field, value], index) => `${index === 0 ? '  - ' : '    '}${field}: ${JSON.stringify(value)}`));
  return ['---', 'repositories:', ...lines, '---', '', 'The code this Room works on.', ''].join('\n');
}

function listed(hosted: Hosted, document: string): void {
  hosted.tools.shell = (args) =>
    args.command === `cat ${LIST}` ? shelled(document) : shelled('', 1, [`cat: path_not_found ${String(args.command).replace(/^cat /u, '')}`]);
}

function listReads(hosted: Hosted): number {
  return hosted.mcp.filter((received: Received) => {
    const { name, arguments: args } = (received.body as { params: { name?: string; arguments?: { command?: unknown } } }).params;
    return name === 'shell' && args?.command === `cat ${LIST}`;
  }).length;
}

async function staged(routes: AgentOverrides[], hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; notes: Room; garden: Room }> {
  const hosted = await hostKit(routes, hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'Plant beans\n');
  const garden = rooms.room('garden');
  rooms.answered = [notes];
  await rooms.download([notes]);
  return { hosted, rooms, notes, garden };
}

async function opened(
  hosted: Hosted,
  index: number,
  room: Room,
  name: string,
  repository: { url: string; code: Code } | null,
): Promise<{ harness_session_id?: string; refused?: string }> {
  hosted.call({ kind: 'open', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, room_ref: room.ref, name, run: { name, repository } });
  return (await hosted.result(lastCall())) as { harness_session_id?: string; refused?: string };
}

async function session(hosted: Hosted, index: number, room: Room, name: string, url: string, code: Code): Promise<string> {
  const answer = await opened(hosted, index, room, name, { url, code });
  if (answer.harness_session_id === undefined) throw new Error(`the open was refused: ${answer.refused}`);
  return answer.harness_session_id;
}

async function logged(hosted: Hosted, method: string): Promise<Record<string, unknown>[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === method && (entry.params as { cwd?: string } | undefined)?.cwd !== hosted.home);
}

async function opening(hosted: Hosted, method: 'session/new' | 'session/resume', index: number): Promise<{ pid: number; params: Record<string, unknown> }> {
  const sessions = await until(async () => {
    const written = await logged(hosted, method);
    return written.length > index ? written : undefined;
  });
  return sessions[index] as { pid: number; params: Record<string, unknown> };
}

async function cwdOf(hosted: Hosted, method: 'session/new' | 'session/resume', index: number): Promise<unknown> {
  return (await opening(hosted, method, index)).params.cwd;
}

async function launched(hosted: Hosted, method: 'session/new' | 'session/resume', index: number): Promise<Launched> {
  const { pid } = await opening(hosted, method, index);
  return (await logged(hosted, 'initialize')).find((entry) => entry.pid === pid) as unknown as Launched;
}

function claudeSettings(params: Record<string, unknown>): Record<string, unknown> {
  return ((params._meta as { claudeCode: { options: { settings: Record<string, unknown> } } }).claudeCode.options.settings);
}

async function codeOf(hosted: Hosted, method: 'session/new' | 'session/resume', index: number): Promise<unknown> {
  const { permissions } = claudeSettings((await opening(hosted, method, index)).params) as { permissions?: { additionalDirectories?: unknown } };
  return permissions?.additionalDirectories;
}

async function modeOf(hosted: Hosted, session: string): Promise<unknown> {
  const set = (await logged(hosted, 'session/set_config_option')).map((entry) => entry.params as { sessionId: string; configId: string; value: unknown });
  return set.find((one) => one.sessionId === session && one.configId === 'mode')?.value;
}

function ended(hosted: Hosted): number {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end').length;
}

async function turn(hosted: Hosted, index: number, text: string, fields: Record<string, unknown> = {}): Promise<void> {
  const before = ended(hosted);
  hosted.call({ kind: 'message', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, text, first: false, ...fields });
  await until(() => ended(hosted) > before);
  await settle();
}

async function killed(hosted: Hosted, index: number, deleted?: true): Promise<unknown> {
  hosted.call({ kind: 'kill', session_id: `agent-session-${index}`, agent_id: `agent-${index}`, ...(deleted === undefined ? {} : { deleted }) });
  return hosted.result(lastCall());
}

function worktrees(clone: string): string[] {
  return git(clone, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '));
}

it("gives a Run the clone's folder on whatever branch it has checked out, a new worktree beside the clone on its starter's branch or else its name, from the branch or commit the Room's list names for its entry at its first turn or else origin's default, or the existing worktree passed, starting its harness in the Room's folder every time and giving each later session of the Run, resumed or opened again, the folder its first had", async () => {
  const { hosted, notes } = await staged([CLAUDE, CLAUDE, CLAUDE, CLAUDE, CLAUDE]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  git(clone, 'switch', '--quiet', '-c', 'mine', 'origin/release');
  const held = join(await temporaryDirectory(), 'held');
  git(clone, 'worktree', 'add', '--quiet', '-b', 'held', held, 'origin/main');
  const added = `${clone}.worktrees`;

  await session(hosted, 1, notes, 'imp-1', app.url, { kind: 'main' });
  listed(hosted, listing([{ url: app.url, ref: 'release', access: 'write' }]));
  const second = await session(hosted, 2, notes, 'imp-2', app.url, { kind: 'new_worktree', branch: 'feat/two' });
  listed(hosted, listing([{ url: 'https://example.com/acme/other' }, { url: app.url, ref: app.release }]));
  await session(hosted, 3, notes, 'imp-3', app.url, { kind: 'new_worktree' });
  listed(hosted, listing([{ url: app.url, access: 'read' }]));
  await session(hosted, 4, notes, 'imp-4', app.url, { kind: 'new_worktree' });
  await session(hosted, 5, notes, 'rev-1', app.url, { kind: 'existing', path: held, branch: 'held' });

  const folders = [clone, join(added, 'feat', 'two'), join(added, 'imp-3'), join(added, 'imp-4'), held];
  for (const index of [0, 1, 2, 3, 4]) {
    expect(await cwdOf(hosted, 'session/new', index)).toBe(notes.repository);
    expect(await codeOf(hosted, 'session/new', index)).toEqual([folders[index]]);
  }
  expect(git(clone, 'branch', '--show-current')).toBe('mine');
  expect(git(folders[1]!, 'branch', '--show-current')).toBe('feat/two');
  expect(git(folders[1]!, 'rev-parse', 'HEAD')).toBe(app.release);
  expect(git(folders[2]!, 'branch', '--show-current')).toBe('imp-3');
  expect(git(folders[2]!, 'rev-parse', 'HEAD')).toBe(app.release);
  expect(git(folders[3]!, 'branch', '--show-current')).toBe('imp-4');
  expect(git(folders[3]!, 'rev-parse', 'HEAD')).toBe(app.main);
  expect(listReads(hosted)).toBe(3);

  await turn(hosted, 2, '@say first');
  expect(await killed(hosted, 2)).toEqual({});
  await turn(hosted, 2, '@say again', { harness_session_id: second });

  expect(await killed(hosted, 3)).toEqual({});
  expect(await opened(hosted, 3, notes, 'imp-3', { url: app.url, code: { kind: 'new_worktree' } })).toHaveProperty('harness_session_id');

  expect(await cwdOf(hosted, 'session/resume', 0)).toBe(notes.repository);
  expect(await codeOf(hosted, 'session/resume', 0)).toEqual([folders[1]]);
  expect(await cwdOf(hosted, 'session/new', 5)).toBe(notes.repository);
  expect(await codeOf(hosted, 'session/new', 5)).toEqual([folders[2]]);
  expect(listReads(hosted)).toBe(3);
  expect(worktrees(clone)).toHaveLength(5);
});

it("gives a Run in a Room below the Keep level its new worktree beside the clone, starting its harness in a folder of its own and again there once resumed", async () => {
  const { hosted, rooms, garden } = await staged([CLAUDE]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  rooms.open = [garden];
  const list = 'cat rooms/garden/settings/repositories.md';
  hosted.tools.shell = (args) => (args.command === list ? shelled(listing([{ url: app.url }])) : shelled('', 1, ['path_not_found']));

  const id = await session(hosted, 1, garden, 'imp-1', app.url, { kind: 'new_worktree', branch: 'feat/one' });
  await turn(hosted, 1, '@say first');
  expect(await killed(hosted, 1)).toEqual({});
  await turn(hosted, 1, '@say again', { harness_session_id: id });

  const [own, worktree] = [join(hosted.workspace, 'sessions', 'imp-1', 'garden'), join(`${clone}.worktrees`, 'feat', 'one')];
  for (const method of ['session/new', 'session/resume'] as const) {
    expect(await cwdOf(hosted, method, 0)).toBe(own);
    expect(await codeOf(hosted, method, 0)).toEqual([worktree]);
  }
  expect(git(worktree, 'branch', '--show-current')).toBe('feat/one');
  expect(existsSync(garden.repository)).toBe(false);
});

it("leaves a Run not started, naming the cause, where its clone is missing or its origin names another repository, the Room's list no longer names it or the Room is out of reach, Git's fetch fails or its new branch is one the clone holds, or the existing worktree passed is no worktree of the clone on that branch", async () => {
  const { hosted, notes, garden } = await staged([{}, {}, {}, {}, {}, {}, {}, {}]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  git(clone, 'branch', 'taken');
  const held = join(await temporaryDirectory(), 'held');
  git(clone, 'worktree', 'add', '--quiet', '-b', 'held', held);
  const plain = await temporaryDirectory();
  const elsewhere = join(dirname(dirname(app.url)), 'elsewhere', 'app.git');
  const worktree = (branch?: string): Code => (branch === undefined ? { kind: 'new_worktree' } : { kind: 'new_worktree', branch });
  listed(hosted, listing([{ url: 'https://example.com/acme/other' }]));

  expect(await opened(hosted, 1, notes, 'imp-1', { url: 'https://example.com/acme/gone.git', code: { kind: 'main' } })).toEqual({
    refused: `${join(repositories(hosted), 'gone')} is missing; clone https://example.com/acme/gone.git there`,
  });
  expect(await opened(hosted, 2, notes, 'imp-2', { url: elsewhere, code: { kind: 'main' } })).toEqual({ refused: `${clone} is not a clone of ${elsewhere}` });
  expect(await opened(hosted, 3, notes, 'imp-3', { url: app.url, code: worktree() })).toEqual({
    refused: `the Room's settings/repositories.md lists no repository ${app.url}`,
  });
  expect(await opened(hosted, 4, garden, 'imp-4', { url: app.url, code: worktree() })).toEqual({
    refused: "this Environment does not reach the Run's Room, so Kit has no folder to start it in",
  });
  listed(hosted, listing([{ url: app.url, ref: 'nowhere' }]));
  expect(await opened(hosted, 5, notes, 'imp-5', { url: app.url, code: worktree() })).toEqual({ refused: expect.stringContaining("couldn't find remote ref refs/heads/nowhere") });
  listed(hosted, listing([{ url: app.url }]));
  expect(await opened(hosted, 6, notes, 'imp-6', { url: app.url, code: worktree('taken') })).toEqual({
    refused: expect.stringMatching(/\nfatal: a branch named 'taken' already exists$/u),
  });
  expect(await opened(hosted, 7, notes, 'rev-1', { url: app.url, code: { kind: 'existing', path: held, branch: 'main' } })).toEqual({
    refused: `${held} is not a worktree of ${clone} on main`,
  });
  expect(await opened(hosted, 8, notes, 'rev-2', { url: app.url, code: { kind: 'existing', path: plain, branch: 'held' } })).toEqual({
    refused: `${plain} is not a worktree of ${clone} on held`,
  });

  expect(await logged(hosted, 'session/new')).toHaveLength(0);
  expect(worktrees(clone)).toHaveLength(2);
});

it("refuses with a Run's open the messages that wait on it, and starts a later message where the Run is to work or not at all", async () => {
  const { hosted, notes } = await staged([CLAUDE]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  const list = Promise.withResolvers<ToolResult>();
  let asked = false;
  hosted.tools.shell = () => {
    asked = true;
    return list.promise;
  };
  const say = (fields: Record<string, unknown> = {}) => {
    hosted.call({ kind: 'message', text: '@say done', first: true, ...fields });
    return lastCall();
  };

  hosted.call({ kind: 'open', room_ref: notes.ref, name: 'imp-1', run: { name: 'imp-1', repository: { url: app.url, code: { kind: 'new_worktree' } } } });
  const open = lastCall();
  await until(() => asked);
  const [brief, second] = [say(), say({ first: false, message_id: 'message-second' })];
  await until(async () => {
    hosted.call({ kind: 'steer', message_id: 'message-second' });
    return JSON.stringify(await hosted.result(lastCall())) === '{}';
  });
  list.resolve(shelled(listing([{ url: 'https://example.com/acme/other' }])));

  const refused = { refused: `the Room's settings/repositories.md lists no repository ${app.url}` };
  for (const call of [open, brief, second]) expect(await hosted.result(call)).toEqual(refused);
  listed(hosted, listing([{ url: 'https://example.com/acme/other' }]));
  expect(await hosted.result(say())).toEqual(refused);
  expect(await logged(hosted, 'session/new')).toHaveLength(0);

  listed(hosted, listing([{ url: app.url }]));
  expect(await hosted.result(say())).toHaveProperty('harness_session_id');
  expect(await cwdOf(hosted, 'session/new', 0)).toBe(notes.repository);
  expect(await codeOf(hosted, 'session/new', 0)).toEqual([join(`${clone}.worktrees`, 'imp-1')]);
});

it("takes a listed ref as a branch of origin or a full commit, and leaves a Run whose list names anything else not started, in one line naming the entry where it is no branch name, with the clone as it was", async () => {
  const named = ['release:refs/heads/mine', '+release:refs/tags/kept', ['release'], { name: 'release' }];
  const unfound = ['--depth=1', 'refs/heads/release', 'v1'];
  const { hosted, notes } = await staged([...named, ...unfound].map(() => ({})));
  const app = await origin();
  git(app.url, 'tag', 'v1', 'release');
  const clone = join(repositories(hosted), 'app');
  git(tmpdir(), 'clone', '--quiet', '--no-tags', `file://${app.url}`, clone);
  const kept = () => [git(clone, 'for-each-ref'), git(clone, 'config', '--local', '--list'), git(clone, 'rev-parse', '--is-shallow-repository'), worktrees(clone)];
  const before = kept();

  const answers: unknown[] = [];
  for (const [index, ref] of [...named, ...unfound].entries()) {
    listed(hosted, listing([{ url: app.url, ref }]));
    answers.push(await opened(hosted, index + 1, notes, `imp-${index + 1}`, { url: app.url, code: { kind: 'new_worktree' } }));
  }

  expect(answers).toEqual([
    ...named.map(() => ({ refused: `the Room's settings/repositories.md lists ${app.url} with a ref that is no branch name and no full commit` })),
    ...unfound.map((ref) => ({ refused: expect.stringContaining(`couldn't find remote ref refs/heads/${ref}`) })),
  ]);
  expect(kept()).toEqual(before);
  expect(await logged(hosted, 'session/new')).toHaveLength(0);
});

it("takes a clone whose origin names the Run's repository by one host and path in its https, ssh or scp form, with or without a user, a port or a trailing .git, and no clone of the same path on another host", async () => {
  const { hosted, notes } = await staged([CLAUDE, CLAUDE, CLAUDE, CLAUDE]);
  const clone = join(repositories(hosted), 'app');
  await mkdir(clone, { recursive: true });
  git(clone, 'init', '--quiet');
  git(clone, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
  const forms = ['https://github.com/acme/app', 'ssh://git@github.com:22/acme/app.git', 'https://someone@GitHub.com/acme/app.git/'];

  for (const [index, url] of forms.entries()) await session(hosted, index + 1, notes, `imp-${index + 1}`, url, { kind: 'main' });

  for (const index of [0, 1, 2]) expect(await codeOf(hosted, 'session/new', index)).toEqual([clone]);
  expect(await opened(hosted, 4, notes, 'imp-4', { url: 'https://gitlab.com/acme/app', code: { kind: 'main' } })).toEqual({
    refused: `${clone} is not a clone of https://gitlab.com/acme/app`,
  });
});

it("reads the Room's settings/repositories.md past a Search-level Room's 8 kB cut, asking with long: true and following the command its cut line names", async () => {
  const { hosted, notes } = await staged([CLAUDE]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  const others = Array.from({ length: 200 }, (_entry, index) => ({ url: `https://example.com/acme/other-${index}` }));
  const lines = listing([...others, { url: app.url, ref: 'release' }]).split(/(?<=\n)/u);
  const cut = lines.findIndex((_line, index) => Buffer.byteLength(lines.slice(0, index + 1).join('')) > 8000);
  const shown = lines.slice(0, cut).join('');
  const next = `{ cat ${LIST}; } | tail -n +${cut + 1}`;
  hosted.tools.shell = (args) => {
    if (args.command === `cat ${LIST}`) return shelled(shown, 0, [`shell: output_cut ${Buffer.byteLength(shown)} of ${Buffer.byteLength(lines.join(''))} bytes; continue with: ${next}`]);
    return args.command === next ? shelled(lines.slice(cut).join('')) : shelled('', 1, [`cat: path_not_found ${String(args.command)}`]);
  };

  await session(hosted, 1, notes, 'imp-1', app.url, { kind: 'new_worktree' });

  expect(git(join(`${clone}.worktrees`, 'imp-1'), 'rev-parse', 'HEAD')).toBe(app.release);
  const reads = hosted.mcp.map((received) => (received.body as McpCall).params).filter((params) => params.name === 'shell' && String(params.arguments?.command).includes(LIST));
  expect(reads.map((params) => params.arguments)).toEqual([
    { command: `cat ${LIST}`, long: true },
    { command: next, long: true },
  ]);
});

it("reads the Room's settings/repositories.md past a long read's 100 KB cut, following the command its cut line names and keeping a line of its own that reads like a cut line", async () => {
  const { hosted, notes } = await staged([CLAUDE]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  const lines = `${listing([{ url: app.url, ref: 'release' }])}${'The code this Room works on.\n'.repeat(4000)}`.split(/(?<=\n)/u);
  let cut = 0;
  let held = 0;
  while (held + Buffer.byteLength(lines[cut]!) <= 102_400) held += Buffer.byteLength(lines[cut++]!);
  lines.splice(cut, 0, 'stderr: shell: output_cut 1 of 2 bytes; with long: true, continue with: cat /elsewhere\n');
  const next = `{ cat ${LIST}; } | tail -n +${cut + 1}`;
  hosted.tools.shell = (args) => {
    if (args.command === `cat ${LIST}`) {
      return shelled(lines.slice(0, cut).join(''), 0, [`shell: output_cut ${held} of ${Buffer.byteLength(lines.join(''))} bytes; with long: true, continue with: ${next}`]);
    }
    return args.command === next ? shelled(lines.slice(cut).join('')) : shelled('', 1, [`cat: path_not_found ${String(args.command)}`]);
  };

  await session(hosted, 1, notes, 'imp-1', app.url, { kind: 'new_worktree' });

  expect(git(join(`${clone}.worktrees`, 'imp-1'), 'rev-parse', 'HEAD')).toBe(app.release);
  const reads = hosted.mcp.map((received) => (received.body as McpCall).params).filter((params) => params.name === 'shell');
  expect(reads.map((params) => params.arguments)).toEqual([
    { command: `cat ${LIST}`, long: true },
    { command: next, long: true },
  ]);
});

it("starts each harness in the Room's folder, told the code folder only as a path, and has it write there without asking: Claude Code by its settings' additional directories at the session's start and its resume, Codex in the full access Kit opens it in and Grok Build with its sandbox off and every tool approved, no adapter taking the folder as an added directory, which would load the repository's own skills; a Run with no repository gets no code folder", async () => {
  const { hosted, notes } = await staged([CLAUDE, { harness: 'codex-acp' }, { harness: 'grok-build' }, CLAUDE, { harness: 'codex-acp' }]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  const claude = await session(hosted, 1, notes, 'imp-1', app.url, { kind: 'main' });
  const codex = await session(hosted, 2, notes, 'imp-2', app.url, { kind: 'main' });
  await session(hosted, 3, notes, 'imp-3', app.url, { kind: 'main' });
  for (const index of [4, 5]) expect(await opened(hosted, index, notes, `ask-${index}`, null)).toHaveProperty('harness_session_id');
  for (const index of [1, 2]) {
    await turn(hosted, index, '@say first');
    expect(await killed(hosted, index)).toEqual({});
  }
  await turn(hosted, 1, '@say again', { harness_session_id: claude });
  await turn(hosted, 2, '@say again', { harness_session_id: codex });

  for (const index of [0, 1, 2, 3, 4]) {
    expect(await cwdOf(hosted, 'session/new', index)).toBe(notes.repository);
    expect((await opening(hosted, 'session/new', index)).params).not.toHaveProperty('additionalDirectories');
  }
  for (const method of ['session/new', 'session/resume'] as const) {
    expect(await codeOf(hosted, method, 0)).toEqual([clone]);
    expect((await opening(hosted, method, 1)).params).not.toHaveProperty('additionalDirectories');
  }
  expect(await modeOf(hosted, codex)).toBe('agent-full-access');
  expect(JSON.parse((await launched(hosted, 'session/new', 1)).env.CODEX_CONFIG!)).toEqual({ features: { shell_zsh_fork: true } });
  expect((await launched(hosted, 'session/new', 2)).argv.join(' ')).toContain('--sandbox off agent --always-approve');
  expect(await codeOf(hosted, 'session/new', 3)).toBeUndefined();
});

it.each([
  ['codex-acp', 'claude-agent-acp', 'at once', false],
  ['grok-build', 'claude-agent-acp', 'after a Kit restart', true],
  ['claude-agent-acp', 'grok-build', 'at once', false],
])("opens the next harness of a Run's Session after a change of its Engine, from %s to %s %s, in the worktree the first had and under the Run's name, with no second worktree and no second branch", async (from, to, _when, restarts) => {
  const { hosted, notes } = await staged([{ harness: from }]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  listed(hosted, listing([{ url: app.url }]));
  const code: Code = { kind: 'new_worktree', branch: 'fix-1' };
  await session(hosted, 1, notes, 'imp-1', app.url, code);
  const worktree = join(`${clone}.worktrees`, 'fix-1');
  await turn(hosted, 1, `@sh echo started > ${worktree}/app.txt`);
  const branches = git(clone, 'branch', '--list');
  const reads = listReads(hosted);

  hosted.call({ kind: 'change_engine', session_id: 'agent-session-1', agent_id: 'agent-1' });
  expect(await hosted.result(lastCall())).toEqual({});
  if (restarts) await hosted.restart();
  hosted.engines.set('agent-1', { harness: to, model: 'session-model' });
  await session(hosted, 1, notes, 'imp-1', app.url, code);
  await turn(hosted, 1, '@say on', { first: true });

  const sessions = await logged(hosted, 'session/new');
  expect(sessions.map(({ kind, params }) => [kind, (params as { cwd: string }).cwd])).toEqual([
    [from, notes.repository],
    [to, notes.repository],
  ]);
  if (to === 'claude-agent-acp') {
    expect(claudeSettings(sessions[1]!.params as Record<string, unknown>)).toMatchObject({ permissions: { additionalDirectories: [worktree] } });
    expect(sessions[1]!.params).toMatchObject({ _meta: { claudeCode: { options: { extraArgs: { name: 'imp-1' } } } } });
  } else expect((await logged(hosted, '_x.ai/session/rename')).map(({ params }) => params)).toEqual([{ sessionId: sessions[1]!.sessionId, title: 'imp-1' }]);
  expect(worktrees(clone)).toEqual([`worktree ${clone}`, `worktree ${worktree}`]);
  expect(git(clone, 'branch', '--list')).toBe(branches);
  expect(git(worktree, 'status', '--porcelain')).toBe('M app.txt');
  expect(listReads(hosted)).toBe(reads);
});

it("removes no worktree and no branch where a Run's Session is deleted or its process has ended, and refuses to move the workspace while its repositories folder holds anything", async () => {
  const { hosted, notes } = await staged([{}, {}]);
  const app = await origin();
  const clone = cloned(hosted, app.url);
  listed(hosted, listing([{ url: app.url }]));
  await session(hosted, 1, notes, 'imp-1', app.url, { kind: 'new_worktree' });
  await session(hosted, 2, notes, 'imp-2', app.url, { kind: 'new_worktree' });
  await turn(hosted, 2, '@say first');
  const added = (name: string) => join(`${clone}.worktrees`, name);

  expect(await killed(hosted, 1, true)).toEqual({});
  expect(await killed(hosted, 2)).toEqual({});

  for (const name of ['imp-1', 'imp-2']) {
    expect((await lstat(added(name))).isDirectory()).toBe(true);
    expect(git(clone, 'rev-parse', '--verify', `refs/heads/${name}`)).toBe(app.main);
  }
  expect(worktrees(clone)).toHaveLength(3);

  const workspace = join(await temporaryDirectory(), 'workspace');
  hosted.call({ input_id: 'settings-refused', session_id: null, agent_id: null, harness_session_id: null, kind: 'settings', workspace });
  expect(await hosted.result('settings-refused')).toEqual({
    refused: `${repositories(hosted)} is not empty, and Kit moves no clone or worktree; move them yourself, then change the workspace`,
  });
  expect(existsSync(workspace)).toBe(false);
  expect(await readdir(repositories(hosted))).toEqual(['app', 'app.worktrees']);
});

it.each<[string, (notes: Room) => Promise<void>]>([
  ['', async () => undefined],
  [", its Room's folder gone meanwhile", (notes) => cleared(notes.repository)],
])('opens a Run again after it was killed while Git fetched for its new worktree%s', async (_meanwhile, meanwhile) => {
  const { hosted, notes } = await staged([CLAUDE]);
  const from = await origin();
  const clone = cloned(hosted, from.url);
  listed(hosted, listing([{ url: from.url }]));
  const slow = join(dirname(from.url), 'slow-upload-pack');
  await writeFile(slow, `#!/bin/sh\ntouch ${slow}.began\nsleep 3\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  git(clone, 'config', 'remote.origin.uploadpack', slow);
  const open = () => opened(hosted, 1, notes, 'review-1', { url: from.url, code: { kind: 'new_worktree' } });

  const opening = open();
  await until(() => existsSync(`${slow}.began`));
  await meanwhile(notes);
  await killed(hosted, 1);

  expect(await opening).toEqual({ refused: expect.any(String) });
  expect(await open()).toEqual({ harness_session_id: expect.any(String) });
  expect(worktrees(clone)).toHaveLength(2);
});

it("ends at once a Run killed while its opening waits for the Room's list of repositories", async () => {
  const { hosted, notes } = await staged([CLAUDE]);
  const from = await origin();
  cloned(hosted, from.url);
  let asked = false;
  hosted.tools.shell = () => {
    asked = true;
    return new Promise(() => undefined);
  };
  const opening = opened(hosted, 1, notes, 'review-1', { url: from.url, code: { kind: 'new_worktree' } });
  await until(() => asked || undefined);

  const sent = Date.now();
  await killed(hosted, 1);

  expect(Date.now() - sent).toBeLessThan(5_000);
  expect(await opening).toEqual({ refused: expect.any(String) });
});
