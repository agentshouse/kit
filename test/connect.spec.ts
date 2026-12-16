import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listSkills } from '@agentshouse/skills';
import { expect, it } from 'vitest';
import { catalogue, serveCatalogue } from './catalogue.ts';
import { startHouse, until, type House } from './double.ts';
import { hostKit } from './environment.ts';
import { accountOf, runKit, temporaryHome } from './kit.ts';
import { REDEEMED, redeems, serveLogin } from './login.ts';
import { DARWIN, ROOTED, supervision, type Supervision } from './supervision.ts';

const SKILLS = listSkills().map(({ name }) => name);
const [FIRST] = SKILLS as [string];

async function servingHouse(): Promise<House> {
  const house = await startHouse();
  serveCatalogue(house, SKILLS);
  return house;
}

function installed(home: string): Promise<string[]> {
  return readdir(join(accountOf(home), '.agents', 'skills')).then(
    (names) => names.sort(),
    () => [],
  );
}

function accepts(house: House, credential: string): void {
  house.route('POST', '/kit/agents/desired/list', ({ headers }) =>
    headers.authorization === `Bearer ${credential}`
      ? { body: { agents: [], routes: [] } }
      : { status: 401, body: { error: { code: 'authentication_required', retryable: false } } },
  );
}

async function connect(home: string, tools: Supervision, argv: string[], node: string[] = ROOTED, environment: Record<string, string> = {}) {
  const kit = runKit(['connect', ...argv], { HOME: accountOf(home), CODEX_HOME: join(accountOf(home), '.codex'), ...tools.environment, ...environment }, node);
  const status = await kit.exited;
  return { status, stdout: kit.stdout(), stderr: kit.stderr() };
}

function unit(home: string): Promise<string> {
  return readFile(join(accountOf(home), '.config', 'systemd', 'user', 'house-kit.service'), 'utf8');
}

function managed(tools: Supervision): string[] {
  return tools.calls('systemctl').filter((call) => !/is-(active|enabled)|show-environment/.test(call));
}

it('connects a fresh Linux account with a login code, writes the absent settings, skills a list with no name, installs no skill and runs Kit under one lingering user unit', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(ran.stdout.split('\n').at(-2)).toBe('Kit connected for Environment environment-one.');
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toEqual({ house: house.origin, environment: 'environment-one', credential: 'ahk_code_credential' });
  expect(JSON.parse(await readFile(join(home, 'kit.json'), 'utf8'))).toEqual({ skills: [], workspace: join(accountOf(home), 'house') });
  await expect(readFile(join(home, 'skill-set.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await installed(home)).toEqual([]);
  expect((await unit(home)).split('\n')).toEqual([
    '[Unit]',
    'Description=Kit',
    '',
    '[Service]',
    `ExecStart="${join(home, 'bin', 'house')}" resident`,
    'Restart=always',
    'RestartPreventExitStatus=0',
    'RestartSec=5',
    'OOMPolicy=continue',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ]);
  expect(tools.calls('loginctl')).toEqual([`enable-linger ${process.getuid!()}`]);
  expect(managed(tools)).toEqual(['--user daemon-reload', '--user --quiet enable house-kit.service', '--user start house-kit.service']);
  expect(tools.calls('sudo')).toEqual([]);
});

it('reports the list with no name a first connect wrote as its skills setting once it runs', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(house);
  expect((await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'])).status).toBe(0);

  const hosted = await hostKit([], { home, tools: { guide: catalogue(SKILLS) } });

  expect(await until(() => hosted.reports[0])).toMatchObject({ settings: { skills: [], workspace: join(accountOf(home), 'house') } });
  expect(await installed(home)).toEqual([]);
});

it.each([
  ['all', 'all', SKILLS],
  ['a list', [FIRST], [FIRST]],
  ["an earlier Kit's on", true, SKILLS],
  ["an earlier Kit's off", false, []],
])('keeps the skills setting a Kit home holds, %s, and the skills it installed, through a connect, a rerun of the install and an update', async (_, skills, names) => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  const held = JSON.stringify({ skills, workspace: join(accountOf(home), 'house') });
  await writeFile(join(home, 'kit.json'), held);
  redeems(house);

  expect((await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'])).status).toBe(0);
  expect(await readFile(join(home, 'kit.json'), 'utf8')).toBe(held);
  expect(await installed(home)).toEqual(names);
  const record = await readFile(join(home, 'skill-set.json'), 'utf8').catch(() => null);

  accepts(house, 'ahk_code_credential');
  expect((await connect(home, tools, ['--house', house.origin])).status).toBe(0);
  expect(await readFile(join(home, 'kit.json'), 'utf8')).toBe(held);
  expect(await installed(home)).toEqual(names);
  expect(await readFile(join(home, 'skill-set.json'), 'utf8').catch(() => null)).toBe(record);

  const updated = await hostKit([], { home, tools: { guide: catalogue(SKILLS) } });
  await until(() => updated.reports[0]);
  await until(async () => names.length === 0 || (JSON.parse(await readFile(join(home, 'skill-set.json'), 'utf8').catch(() => '{}')) as { origin?: string }).origin === updated.house.origin);
  expect(await readFile(join(home, 'kit.json'), 'utf8')).toBe(held);
  expect(await installed(home)).toEqual(names);
});

it('keeps the credential House accepts on a rerun, leaves its login code unused and changes nothing of a running Kit', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(house);
  expect((await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'])).status).toBe(0);
  accepts(house, 'ahk_code_credential');
  const settings = await readFile(join(home, 'kit.json'), 'utf8');
  const defined = await unit(home);
  house.requests.length = 0;
  await writeFile(join(tools.fake, 'log'), '');

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_two']);

  expect(ran).toEqual({
    status: 0,
    stdout: 'This computer is already connected as Environment environment-one; the login code was not used.\nKit connected for Environment environment-one.\n',
    stderr: '',
  });
  expect(house.requests.map((request) => request.path)).not.toContain('/kit/token');
  expect(await readFile(join(home, 'kit.json'), 'utf8')).toBe(settings);
  expect(await unit(home)).toBe(defined);
  expect(managed(tools)).toEqual(['--user --quiet enable house-kit.service']);
});

it("confirms through house login's link when it carries no login code", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  serveLogin(house, 'environment-one', 'ahk_first');

  const ran = await connect(home, tools, ['--house', house.origin]);

  expect(ran.status).toBe(0);
  expect(ran.stdout).toContain(`Open this link and confirm: ${house.origin}/kit/ahk_login_one\n`);
  expect(ran.stdout).toContain('Kit connected for Environment environment-one.\n');
});

it("stops in one line, writing nothing, where ~/house holds what is not Kit's", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(house);
  const folder = join(accountOf(home), 'house');
  await mkdir(folder);
  await writeFile(join(folder, 'mine.txt'), 'mine\n');

  expect(await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'])).toEqual({
    status: 1,
    stdout: '',
    stderr: `house: ${folder} holds what is not Kit's; move it elsewhere, then run this command again\n`,
  });
  expect(await readdir(home)).toEqual([]);
  expect(await readdir(folder)).toEqual(['mine.txt']);
  expect(house.requests).toEqual([]);
  expect(tools.calls('systemctl')).toEqual([]);
});

it('keeps the settings kit.json holds and places no Skill set its person declined', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  const workspace = join(accountOf(home), 'Work');
  await writeFile(join(home, 'kit.json'), JSON.stringify({ skills: false, workspace }));
  redeems(house);

  expect((await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'])).status).toBe(0);

  expect(JSON.parse(await readFile(join(home, 'kit.json'), 'utf8'))).toEqual({ skills: false, workspace });
  await expect(readFile(join(home, 'skill-set.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it("refuses an install naming another Building on an account whose Kit serves one, changing nothing, and connects there after house logout", async () => {
  const first = await servingHouse();
  const second = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(first);
  expect((await connect(home, tools, ['--house', first.origin, '--code', 'ahk_code_one'])).status).toBe(0);
  const credential = await readFile(join(home, 'credential.json'), 'utf8');
  redeems(second, { ...REDEEMED, environment: 'environment-two', credential: 'ahk_second' });

  const refused = await connect(home, tools, ['--house', second.origin, '--code', 'ahk_code_two']);

  expect(refused).toEqual({
    status: 1,
    stdout: '',
    stderr: `house: this account's Kit serves ${first.origin}; house logout disconnects it from there, then this command connects it to ${second.origin}\n`,
  });
  expect(second.requests).toEqual([]);
  expect(await readFile(join(home, 'credential.json'), 'utf8')).toBe(credential);
  first.route('POST', '/kit/kits/log-out', () => ({ body: {} }));
  expect(await runKit(['logout'], { HOME: accountOf(home), ...tools.environment }).exited).toBe(0);

  const moved = await connect(home, tools, ['--house', second.origin, '--code', 'ahk_code_two']);

  expect(moved).toMatchObject({ status: 0, stderr: '' });
  expect(moved.stdout).toContain('Kit connected for Environment environment-two.\n');
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toMatchObject({ house: second.origin, environment: 'environment-two' });
});

it('redeems the login code a run carries when House refuses the stored credential', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  await writeFile(join(home, 'credential.json'), JSON.stringify({ house: house.origin, environment: 'environment-old', credential: 'ahk_revoked' }));
  accepts(house, 'ahk_live');
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toMatchObject({ environment: 'environment-one', credential: 'ahk_code_credential' });
  await expect(readFile(join(home, 'held-enrolment', 'credential.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps the stored credential and leaves the login code unused when House does not answer', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  await writeFile(join(home, 'credential.json'), JSON.stringify({ house: house.origin, environment: 'environment-one', credential: 'ahk_held' }));
  house.route('POST', '/kit/agents/desired/list', () => ({ status: 503, body: { error: { code: 'unavailable', retryable: true } } }));
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran.status).toBe(0);
  expect(ran.stderr).toContain('kit: House did not answer, so the stored credential stands: ');
  expect(ran.stdout.split('\n').at(-2)).toBe('Kit connected for Environment environment-one.');
  expect(house.requests.map((request) => request.path)).not.toContain('/kit/token');
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toMatchObject({ credential: 'ahk_held' });
});

it('stops with the refusal, changing nothing and leaving the login code unused, when its check is refused but not as unauthenticated', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  const stored = JSON.stringify({ house: house.origin, environment: 'environment-one', credential: 'ahk_held' });
  await writeFile(join(home, 'credential.json'), stored);
  house.route('POST', '/kit/agents/desired/list', () => ({ status: 403, body: { error: { code: 'forbidden', retryable: false } } }));
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'], ROOTED, { HOUSE_KIT_INSTALL_COMMAND: 'curl -fsSL agents.house/kit | sh' });

  expect(ran.status).toBe(1);
  expect(ran.stderr).toMatch(/^house: House refused \/kit\/agents\/desired\/list with 403: /);
  expect(house.requests.map((request) => request.path)).not.toContain('/kit/token');
  expect(await readFile(join(home, 'credential.json'), 'utf8')).toBe(stored);
  await expect(readFile(join(home, 'install-command'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('starts nothing on a Linux without systemd and names the house resident command to supervise', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(ran.stdout.split('\n').at(-2)).toBe(
    `Kit 0.2.1 is installed for Environment environment-one, but no systemd runs on this host to start it; run '${join(home, 'bin', 'house')}' resident under your own service manager, restarting it whenever it ends with a failure.`,
  );
  expect(tools.calls('systemctl')).toEqual([]);
  expect(tools.calls('loginctl')).toEqual([]);
});

it("runs root's Kit under root's own lingering user unit, starting root's service manager", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'], ROOTED, { KIT_TEST_UID0: '1' });

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(tools.calls('loginctl')).toEqual(['enable-linger 0']);
  expect(managed(tools)).toEqual(['start user@0.service', '--user daemon-reload', '--user --quiet enable house-kit.service', '--user start house-kit.service']);
  expect(tools.calls('sudo')).toEqual([]);
});

it('stops with the error when lingering cannot be turned on, starting nothing for the session alone', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  await tools.mark('linger-refused');
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran.status).toBe(1);
  expect(ran.stderr).toBe('house: lingering could not be turned on for this account: Could not enable linger: Access denied\n');
  expect(managed(tools)).toEqual([]);
});

it("waits for the account's service manager that lingering starts a moment later before it starts Kit, as in a WSL terminal holding no login session", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  await tools.mark('starts-late');
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(ran.stdout.split('\n').at(-2)).toBe('Kit connected for Environment environment-one.');
  expect(managed(tools)).toEqual(['--user daemon-reload', '--user --quiet enable house-kit.service', '--user start house-kit.service']);
});

it("refuses naming the repair when the account's service manager never starts, starting nothing", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  await tools.mark('never-starts');
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran.status).toBe(1);
  expect(ran.stderr).toBe("house: this account's service manager did not start within 10 seconds; restart this computer, then run this command again\n");
  expect(managed(tools)).toEqual([]);
});

it("runs a Mac's Kit as one LaunchAgent naming the one folder's launcher and no Kit variable", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  redeems(house);

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'], DARWIN);

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  const agent = await readFile(join(accountOf(home), 'Library', 'LaunchAgents', 'house-kit.plist'), 'utf8');
  expect(agent).toContain(`<string>${join(home, 'bin', 'house')}</string>\n\t\t<string>resident</string>`);
  expect(agent).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  expect(agent).not.toContain('HOUSE_KIT');
  expect(tools.calls('launchctl')).toEqual([
    `print gui/${process.getuid!()}/house-kit`,
    `enable gui/${process.getuid!()}/house-kit`,
    `bootstrap gui/${process.getuid!()} ${join(accountOf(home), 'Library', 'LaunchAgents', 'house-kit.plist')}`,
  ]);
  expect(tools.calls('loginctl')).toEqual([]);
});
