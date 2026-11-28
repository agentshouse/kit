import { spawnSync } from 'node:child_process';
import { listSkills } from '@agentshouse/skills';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { serveCatalogue } from './catalogue.ts';
import { startHouse, until } from './double.ts';
import { hostKit, type Hosted } from './environment.ts';
import { accountOf, placeKit, runKit, temporaryDirectory, temporaryHome } from './kit.ts';
import { redeems } from './login.ts';
import { ROOTED, supervision } from './supervision.ts';

const COMMAND = 'h="$HOME/.agents/house"; [ ! -x "$h/bin/house" ] || [ ! -x "$h/launchers/hook" ] || exec "$h/launchers/hook"';
const ENTRY = { matcher: 'Write|Edit|NotebookEdit|Read|Glob|Grep|Bash', hooks: [{ type: 'command', command: COMMAND, timeout: 300 }] };
const THEIRS = { matcher: 'Bash', hooks: [{ type: 'command', command: 'their-guard', timeout: 5 }] };
const PERSONS = {
  model: 'opus',
  env: { ANTHROPIC_API_KEY: 'sk-theirs' },
  permissions: { allow: ['Bash(git status)'], defaultMode: 'acceptEdits' },
  hooks: { PreToolUse: [THEIRS], Stop: [{ hooks: [{ type: 'command', command: 'their-stop' }] }] },
};

function settingsOf(home: string): string {
  return join(accountOf(home), '.claude', 'settings.json');
}

async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

async function read(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8')) as unknown;
}

function hosting(text: string): Promise<Hosted> {
  return hostKit([{}], { prepare: (home) => put(settingsOf(home), text) });
}

function ran(home: string, event: unknown): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', COMMAND], {
    input: JSON.stringify(event),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: accountOf(home) },
  });
  return { status, stdout, stderr };
}

it("adds its one pre-tool entry to Claude Code's user settings at its start, beside every setting the person has, and a second start changes nothing", async () => {
  const hosted = await hosting(JSON.stringify(PERSONS));
  const file = settingsOf(hosted.home);

  expect(await read(file)).toEqual({ ...PERSONS, hooks: { ...PERSONS.hooks, PreToolUse: [THEIRS, ENTRY] } });

  const [text, written] = [await readFile(file, 'utf8'), (await stat(file)).mtimeMs];
  await hosted.restart();
  expect(await readFile(file, 'utf8')).toBe(text);
  expect((await stat(file)).mtimeMs).toBe(written);
});

it("writes Claude Code's user settings where it has none, where Claude Code's own home variable puts them", async () => {
  const moved = await temporaryDirectory();
  const hosted = await hostKit([{}], { environment: { CLAUDE_CONFIG_DIR: moved } });

  expect(await read(join(moved, 'settings.json'))).toEqual({ hooks: { PreToolUse: [ENTRY] } });
  await expect(stat(settingsOf(hosted.home))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('adds the entry at installation', async () => {
  const house = await startHouse();
  serveCatalogue(
    house,
    listSkills().map(({ name }) => name),
  );
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(house);
  await put(settingsOf(home), JSON.stringify({ model: 'opus' }));

  const kit = runKit(['connect', '--house', house.origin, '--code', 'ahk_code_one'], { HOME: accountOf(home), CODEX_HOME: join(accountOf(home), '.codex'), ...tools.environment }, ROOTED);

  expect(await kit.exited).toBe(0);
  expect(await read(settingsOf(home))).toEqual({ model: 'opus', hooks: { PreToolUse: [ENTRY] } });
});

it('replaces only its own entry where an earlier release wrote another, which it knows by its command, in the place it had', async () => {
  const earlier = { matcher: 'Write|Bash', hooks: [{ type: 'command', command: 'h="$HOME/.agents/house"; exec "$h/launchers/hook"', timeout: 10 }] };
  const after = { matcher: 'Read', hooks: [{ type: 'command', command: 'their-reader' }] };
  const hosted = await hosting(JSON.stringify({ ...PERSONS, hooks: { ...PERSONS.hooks, PreToolUse: [THEIRS, earlier, after] } }));

  expect(await read(settingsOf(hosted.home))).toEqual({ ...PERSONS, hooks: { ...PERSONS.hooks, PreToolUse: [THEIRS, ENTRY, after] } });
});

it.each([
  ['holds no JSON object', '{ "model": "opus", // theirs\n}\n'],
  ['holds hooks that are no object', JSON.stringify({ model: 'opus', hooks: 'theirs' })],
  ['holds PreToolUse hooks that are no list', JSON.stringify({ model: 'opus', hooks: { PreToolUse: { theirs: true } } })],
])('leaves a settings file that %s as it was, and its log says why', async (_case, text) => {
  const hosted = await hosting(text);
  const file = settingsOf(hosted.home);

  expect(await readFile(file, 'utf8')).toBe(text);
  expect(await until(() => hosted.kit.stderr().split('\n').find((line) => line.includes(file)))).toMatch(
    /^kit: Claude Code's hook could not be added: .+settings\.json .+$/,
  );
});

it('lets every call through where the launcher or its program is absent, and where no Kit answers', async () => {
  const home = await temporaryHome();
  const event = {
    session_id: 'session-1',
    cwd: join(accountOf(home), 'house', 'rooms', 'notebook'),
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    tool_use_id: 'toolu_1',
  };
  const through = { status: 0, stdout: '', stderr: '' };
  expect(ran(home, event)).toEqual(through);

  await placeKit(join(home, 'bin'));
  expect(ran(home, event)).toEqual(through);

  const hosted = await hostKit();
  expect(ran(hosted.home, { ...event, cwd: hosted.workingDirectory })).toEqual(through);
  await rm(join(hosted.home, 'bin', 'house'));
  expect(ran(hosted.home, event)).toEqual(through);

  await placeKit(join(hosted.home, 'bin'));
  hosted.kit.input.destroy();
  process.kill(hosted.kit.pid, 'SIGKILL');
  await hosted.kit.exited;
  expect(ran(hosted.home, event)).toEqual(through);
});

it('lists the program in no house help', async () => {
  const hosted = await hostKit();
  const help = runKit(['help'], { HOME: accountOf(hosted.home) });

  expect(await help.exited).toBe(0);
  expect(help.stdout()).not.toMatch(/\bhook\b/);
});
