import { spawnSync } from 'node:child_process';
import { listSkills } from '@agentshouse/skills';
import { mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { serveCatalogue } from './catalogue.ts';
import { codexTrust } from './codex-trust.ts';
import { startHouse, until } from './double.ts';
import { hostKit, type Hosted } from './environment.ts';
import { accountOf, placeKit, runKit, temporaryDirectory, temporaryHome } from './kit.ts';
import { redeems } from './login.ts';
import { ROOTED, supervision } from './supervision.ts';

const COMMAND = 'h="$HOME/.agents/house"; [ ! -x "$h/bin/house" ] || [ ! -x "$h/launchers/hook" ] || exec "$h/launchers/hook"';
const ENTRY = { matcher: 'Write|Edit|NotebookEdit|Read|Glob|Grep|Bash', hooks: [{ type: 'command', command: COMMAND, timeout: 300 }] };
const THEIRS = { matcher: 'Bash', hooks: [{ type: 'command', command: 'their-guard', timeout: 5 }] };
const CODEX_ENTRY = { matcher: 'apply_patch|Bash', hooks: [{ type: 'command', command: COMMAND, timeout: 300 }] };
const CODEX_HOOKS = { description: 'Mine', hooks: { PreToolUse: [THEIRS], Stop: [{ hooks: [{ type: 'command', command: 'their-stop' }] }] } };
const PERSONS = {
  model: 'opus',
  env: { ANTHROPIC_API_KEY: 'sk-theirs' },
  permissions: { allow: ['Bash(git status)'], defaultMode: 'acceptEdits' },
  hooks: { PreToolUse: [THEIRS], Stop: [{ hooks: [{ type: 'command', command: 'their-stop' }] }] },
};

function settingsOf(home: string): string {
  return join(accountOf(home), '.claude', 'settings.json');
}

function codexOf(home: string, file: string): string {
  return join(accountOf(home), '.codex', file);
}

function grokOf(home: string, file: string): string {
  return join(accountOf(home), '.grok', 'hooks', file);
}

async function unchanged(files: string[], again: () => Promise<void>): Promise<void> {
  const before = await Promise.all(files.map(async (file) => [await readFile(file, 'utf8'), (await stat(file)).mtimeMs]));
  await again();
  expect(await Promise.all(files.map(async (file) => [await readFile(file, 'utf8'), (await stat(file)).mtimeMs]))).toEqual(before);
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
  expect(await read(codexOf(home, 'hooks.json'))).toEqual({ hooks: { PreToolUse: [CODEX_ENTRY] } });
  expect(await readFile(codexOf(home, 'config.toml'), 'utf8')).toBe(`${codexTrust(codexOf(home, 'hooks.json'), 0).join('\n')}\n`);
  expect(await read(grokOf(home, 'house.json'))).toEqual({ hooks: { PreToolUse: [ENTRY] } });
});

it("adds its one pre-tool entry to Codex's user hooks and records Codex's trust of it in Codex's settings, beside every setting the person has, and a second start changes nothing", async () => {
  const theirs = (home: string) => ['# kept as it was', 'model = "gpt-5.5"', '', ...codexTrust(codexOf(home, 'hooks.json'), 0, 'sha256:theirs'), ''];
  const hosted = await hostKit([{}], {
    prepare: async (home) => {
      await put(codexOf(home, 'hooks.json'), JSON.stringify(CODEX_HOOKS));
      await put(codexOf(home, 'config.toml'), theirs(home).join('\n'));
    },
  });
  const [hooks, config] = [codexOf(hosted.home, 'hooks.json'), codexOf(hosted.home, 'config.toml')];

  expect(await read(hooks)).toEqual({ ...CODEX_HOOKS, hooks: { ...CODEX_HOOKS.hooks, PreToolUse: [THEIRS, CODEX_ENTRY] } });
  expect(await readFile(config, 'utf8')).toBe([...theirs(hosted.home), ...codexTrust(hooks, 1), ''].join('\n'));
  await unchanged([hooks, config], () => hosted.restart());
});

it("writes Codex's user hooks where its own home variable puts them, keying its trust by the real path Codex takes that home at", async () => {
  const real = await realpath(await temporaryDirectory());
  const linked = join(await temporaryDirectory(), 'codex');
  await symlink(real, linked);
  const hosted = await hostKit([{}], { environment: { CODEX_HOME: linked } });

  expect(await read(join(real, 'hooks.json'))).toEqual({ hooks: { PreToolUse: [CODEX_ENTRY] } });
  expect(await readFile(join(real, 'config.toml'), 'utf8')).toBe(`${codexTrust(join(real, 'hooks.json'), 0).join('\n')}\n`);
  await expect(stat(codexOf(hosted.home, 'hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it("replaces only its own Codex entry where an earlier release wrote another, in the place it had, and records Codex's trust of the changed entry there", async () => {
  const earlier = { matcher: 'Bash', hooks: [{ type: 'command', command: 'h="$HOME/.agents/house"; exec "$h/launchers/hook"', timeout: 10 }] };
  const after = { matcher: 'apply_patch', hooks: [{ type: 'command', command: 'their-patch-check' }] };
  const theirs = (home: string) => codexTrust(codexOf(home, 'hooks.json'), 2, 'sha256:theirs');
  const hosted = await hostKit([{}], {
    prepare: async (home) => {
      await put(codexOf(home, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [THEIRS, earlier, after] } }));
      await put(codexOf(home, 'config.toml'), [...codexTrust(codexOf(home, 'hooks.json'), 1, 'sha256:earlier'), '', ...theirs(home), ''].join('\n'));
    },
  });
  const hooks = codexOf(hosted.home, 'hooks.json');

  expect(await read(hooks)).toEqual({ hooks: { PreToolUse: [THEIRS, CODEX_ENTRY, after] } });
  expect(await readFile(codexOf(hosted.home, 'config.toml'), 'utf8')).toBe([...codexTrust(hooks, 1), '', ...theirs(hosted.home), ''].join('\n'));
});

it("records Codex's trust again at its entry's new place where the person's own hooks move it", async () => {
  const hosted = await hostKit();
  const hooks = codexOf(hosted.home, 'hooks.json');
  await writeFile(hooks, JSON.stringify({ hooks: { PreToolUse: [THEIRS, CODEX_ENTRY] } }));

  await hosted.restart();

  expect(await read(hooks)).toEqual({ hooks: { PreToolUse: [THEIRS, CODEX_ENTRY] } });
  expect(await readFile(codexOf(hosted.home, 'config.toml'), 'utf8')).toBe([...codexTrust(hooks, 0), '', ...codexTrust(hooks, 1), ''].join('\n'));
});

it("leaves Codex's user hooks that hold no JSON object as they were, records no trust, and its log says why", async () => {
  const text = '{ "hooks": {} // theirs\n}\n';
  const hosted = await hostKit([{}], { prepare: (home) => put(codexOf(home, 'hooks.json'), text) });
  const hooks = codexOf(hosted.home, 'hooks.json');

  expect(await until(() => hosted.kit.stderr().split('\n').find((line) => line.includes(hooks)))).toBe(`kit: Codex's hook could not be added: ${hooks} holds no JSON object`);
  expect(await readFile(hooks, 'utf8')).toBe(text);
  await expect(stat(codexOf(hosted.home, 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['are no TOML', 'model = \n', 'is not TOML'],
  ['could not take its trust without changing another setting', 'hooks = { state = {} }\n', 'could not take the key without changing its other settings'],
])("leaves Codex's settings that %s as they were, adds no entry to Codex's user hooks, and its log says why", async (_name, text, why) => {
  const hosted = await hostKit([{}], { prepare: (home) => put(codexOf(home, 'config.toml'), text) });
  const config = codexOf(hosted.home, 'config.toml');

  expect(await until(() => hosted.kit.stderr().split('\n').find((line) => line.includes(config)))).toBe(`kit: Codex's hook could not be added: ${config} ${why}`);
  expect(await readFile(config, 'utf8')).toBe(text);
  await expect(stat(codexOf(hosted.home, 'hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it("adds Grok Build's entry, the very entry it adds to Claude Code's settings, in its own file of Grok's user hooks folder, so Grok, which also reads those settings and runs identical handlers once, runs it once per call; a second start changes nothing", async () => {
  const mine = { hooks: { PreToolUse: [{ matcher: 'run_terminal_command', hooks: [{ type: 'command', command: 'their-grok-guard' }] }] } };
  const hosted = await hostKit([{}], {
    prepare: async (home) => {
      await put(settingsOf(home), JSON.stringify(PERSONS));
      await put(grokOf(home, 'mine.json'), JSON.stringify(mine));
    },
  });
  const file = grokOf(hosted.home, 'house.json');

  const grok = (await read(file)) as { hooks: { PreToolUse: unknown[] } };
  expect(grok).toEqual({ hooks: { PreToolUse: [ENTRY] } });
  expect(((await read(settingsOf(hosted.home))) as { hooks: { PreToolUse: unknown[] } }).hooks.PreToolUse).toContainEqual(grok.hooks.PreToolUse[0]);
  expect(await read(grokOf(hosted.home, 'mine.json'))).toEqual(mine);
  await unchanged([file, settingsOf(hosted.home)], () => hosted.restart());
});

it("writes Grok Build's entry where Grok's own home variable puts its hooks folder", async () => {
  const moved = await temporaryDirectory();
  const hosted = await hostKit([{}], { environment: { GROK_HOME: moved } });

  expect(await read(join(moved, 'hooks', 'house.json'))).toEqual({ hooks: { PreToolUse: [ENTRY] } });
  await expect(stat(grokOf(hosted.home, 'house.json'))).rejects.toMatchObject({ code: 'ENOENT' });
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
