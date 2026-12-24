import { once } from 'node:events';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { listSkills } from '@agentshouse/skills';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ownerSocket } from '../src/home.ts';
import { catalogue, serveCatalogue } from './catalogue.ts';
import { startHouse, until, type House } from './double.ts';
import { hostKit } from './environment.ts';
import { accountOf, runKit, stop, temporaryHome } from './kit.ts';
import { loginLine, redeems, serveLogin } from './login.ts';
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

async function answeringOwner(home: string, running: unknown): Promise<void> {
  vi.stubEnv('HOME', accountOf(home));
  const owner = ownerSocket();
  vi.unstubAllEnvs();
  const kit = createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(running)));
  kit.listen(owner);
  await once(kit, 'listening');
  onTestFinished(() => new Promise<void>((closed) => kit.close(() => closed())));
}

async function connect(home: string, tools: Supervision, argv: string[], node: string[] = ROOTED, environment: Record<string, string> = {}) {
  const kit = runKit(['connect', ...argv], { HOME: accountOf(home), CODEX_HOME: join(accountOf(home), '.codex'), ...tools.environment, ...environment }, node);
  const status = await kit.exited;
  return { status, stdout: kit.stdout(), stderr: kit.stderr() };
}

const INSTALLED = 'House’s program is installed. Run house login to connect this computer to your House.\n';

async function houseLogin(home: string, tools: Supervision, node: string[] = ROOTED) {
  const kit = runKit(['login'], { HOME: accountOf(home), CODEX_HOME: join(accountOf(home), '.codex'), ...tools.environment }, node);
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
  expect(house.requests.filter((request) => request.path.startsWith('/kit')).map((request) => [request.path, request.body])).toEqual([['/kit/token', { code: 'ahk_code_one' }]]);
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
    'KillMode=process',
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

async function linked(home: string, current: string, placed: string): Promise<Record<string, string>> {
  const prefix = join(home, 'kit');
  await mkdir(join(prefix, 'releases', current), { recursive: true });
  await writeFile(join(prefix, 'current'), `${current}\n`);
  await writeFile(join(prefix, 'placed'), `${placed}\n`);
  return { HOUSE_KIT_PREFIX: prefix };
}

function link(home: string): Promise<(string | null)[]> {
  return Promise.all(['current', 'placed'].map((name) => readFile(join(home, 'kit', name), 'utf8').then((text) => text.trim(), () => null)));
}

it.each([
  ['no Kit runs', null, ['0.2.1-b', null]],
  ['an earlier Kit runs, which turns no link', { pid: 1, release: '0.2.1-a' }, ['0.2.1-b', null]],
  ['a Kit runs that turns the link itself', { pid: 1, release: '0.2.1-a', turns_link: true }, ['0.2.1-a', '0.2.1-b']],
])('leaves the installed link on the release that runs only where that Kit turns it itself: %s', async (_, running, left) => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  const environment = await linked(home, '0.2.1-a', '0.2.1-b');
  await mkdir(join(home, 'kit', 'releases', '0.2.1-b'));
  if (running !== null) await answeringOwner(home, running);

  expect(await connect(home, tools, ['--house', house.origin], ROOTED, environment)).toMatchObject({ status: 0, stderr: '' });

  expect(await link(home)).toEqual(left);
});

it('keeps the installed link where the release waiting for it is gone, and forgets that release', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const environment = await linked(home, '0.2.1-a', '0.2.1-gone');

  expect(await connect(home, await supervision(), ['--house', house.origin], ROOTED, environment)).toMatchObject({ status: 0, stderr: '' });

  expect(await link(home)).toEqual(['0.2.1-a', null]);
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

it("connects nothing on a fresh Linux account's install with no login code, asking House nothing, writes its settings, sets Kit's service up to start at boot without starting it, and names house login last", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  serveLogin(house, 'environment-one', 'ahk_first');

  const ran = await connect(home, tools, ['--house', house.origin], ROOTED, { HOUSE_KIT_INSTALL_COMMAND: 'curl -fsSL agents.house/kit | sh' });

  expect(ran).toEqual({ status: 0, stdout: INSTALLED, stderr: '' });
  expect(house.requests).toEqual([]);
  await expect(readFile(join(home, 'credential.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(await readFile(join(home, 'kit.json'), 'utf8'))).toEqual({ skills: [], workspace: join(accountOf(home), 'house') });
  expect(await readFile(join(home, 'install-command'), 'utf8')).toBe('curl -fsSL agents.house/kit | sh\n');
  expect(await unit(home)).toContain(`ExecStart="${join(home, 'bin', 'house')}" resident\n`);
  expect(await unit(home)).toContain('WantedBy=default.target\n');
  expect(tools.calls('loginctl')).toEqual([`enable-linger ${process.getuid!()}`]);
  expect(managed(tools)).toEqual(['--user daemon-reload', '--user --quiet enable house-kit.service']);
});

it('connects through house login to the Building the install named, with no --house, and starts the service the install set up', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  expect(await connect(home, tools, ['--house', house.origin])).toMatchObject({ status: 0, stdout: INSTALLED });
  const served = serveLogin(house, 'environment-one', 'ahk_first');

  const login = await houseLogin(home, tools);

  expect(login).toMatchObject({ status: 0, stderr: '' });
  expect(login.stdout).toContain(loginLine(house));
  expect(served.settled).toEqual([{ act: 'new_environment', environment: 'environment-one', name: 'Work laptop' }]);
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toEqual({ house: house.origin, environment: 'environment-one', credential: 'ahk_first' });
  expect(managed(tools)).toEqual(['--user daemon-reload', '--user --quiet enable house-kit.service', '--user start house-kit.service']);
});

it('names the command that runs house login in the WSL distribution the Windows bootstrap installed into', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();

  const ran = await connect(home, tools, ['--house', house.origin], ROOTED, { HOUSE_KIT_FROM_WINDOWS: 'Ubuntu-24.04' });

  expect(ran).toEqual({
    status: 0,
    stdout: 'House’s program is installed in Ubuntu-24.04. Run wsl -d Ubuntu-24.04 house login to connect this computer to your House.\n',
    stderr: '',
  });
});

it('connects nothing and names house login where Kit home holds the Environment a logout left, and house login then reconnects that Environment', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  const left = JSON.stringify({ house: house.origin, environment: 'environment-one' });
  await writeFile(join(home, 'disconnected.json'), left);

  const ran = await connect(home, tools, ['--house', house.origin]);

  expect(ran).toEqual({ status: 0, stdout: INSTALLED, stderr: '' });
  expect(house.requests).toEqual([]);
  expect(await readFile(join(home, 'disconnected.json'), 'utf8')).toBe(left);
  const served = serveLogin(house, 'environment-one', 'ahk_again');
  expect((await houseLogin(home, tools)).status).toBe(0);
  expect(served.settled).toEqual([{ act: 'existing_environment', environment: 'environment-one' }]);
});

it('connects nothing and names house login, keeping the credential, where House refuses the stored credential and the install carries no code', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  const stored = JSON.stringify({ house: house.origin, environment: 'environment-one', credential: 'ahk_revoked' });
  await writeFile(join(home, 'credential.json'), stored);
  accepts(house, 'ahk_live');

  const ran = await connect(home, tools, ['--house', house.origin]);

  expect(ran).toEqual({ status: 0, stdout: INSTALLED, stderr: '' });
  expect(house.requests.map((request) => request.path)).toEqual(['/kit/agents/desired/list']);
  expect(await readFile(join(home, 'credential.json'), 'utf8')).toBe(stored);
  expect(managed(tools)).toEqual(['--user daemon-reload', '--user --quiet enable house-kit.service']);
});

it.each(['kit_code_used', 'kit_code_cancelled', 'kit_code_expired'])("ends with House's %s refusal after one exchange of the login code, keeping no credential", async (cause) => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  house.route('POST', '/kit/token', () => ({ status: 400, body: { error: { code: cause, retryable: false } } }));

  const ran = await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one']);

  expect(ran.status).toBe(1);
  expect(ran.stderr).toContain(cause);
  expect(house.requests.map((request) => request.path)).toEqual(['/kit/token']);
  await expect(readFile(join(home, 'credential.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(tools.calls('systemctl')).toEqual([]);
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

it('refuses an install naming another Building on an account whose Kit serves one, changing nothing, and after house logout names house login, which connects there', async () => {
  const first = await servingHouse();
  const second = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  redeems(first);
  expect((await connect(home, tools, ['--house', first.origin, '--code', 'ahk_code_one'])).status).toBe(0);
  const credential = await readFile(join(home, 'credential.json'), 'utf8');

  const refused = await connect(home, tools, ['--house', second.origin]);

  expect(refused).toEqual({
    status: 1,
    stdout: '',
    stderr: `house: this account's Kit serves ${first.origin}; house logout disconnects it from there, then this command and house login connect it to ${second.origin}\n`,
  });
  expect(second.requests).toEqual([]);
  expect(await readFile(join(home, 'credential.json'), 'utf8')).toBe(credential);
  first.route('POST', '/kit/kits/log-out', () => ({ body: {} }));
  expect(await runKit(['logout'], { HOME: accountOf(home), ...tools.environment }).exited).toBe(0);

  expect(await connect(home, tools, ['--house', second.origin])).toEqual({ status: 0, stdout: INSTALLED, stderr: '' });
  const served = serveLogin(second, 'environment-two', 'ahk_second');

  expect(await houseLogin(home, tools)).toMatchObject({ status: 0, stderr: '' });
  expect(served.settled).toEqual([{ act: 'new_environment', environment: 'environment-two', name: 'Work laptop' }]);
  expect(first.requests.filter((request) => request.path === '/kit')).toEqual([]);
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toMatchObject({ house: second.origin, environment: 'environment-two' });
});

it('runs the Kit a restart started before any login once house login connects, and again after the next restart', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  await tools.systemd();
  expect(await connect(home, tools, ['--house', house.origin])).toMatchObject({ status: 0, stdout: INSTALLED });
  const booted = runKit(['resident'], { HOME: accountOf(home) });
  await until(() => booted.stderr().includes('run house login'));
  serveLogin(house, 'environment-one', 'ahk_first');

  expect(await houseLogin(home, tools)).toMatchObject({ status: 0, stderr: '' });

  expect((await until(() => house.connections[0])).headers.authorization).toBe('Bearer ahk_first');
  stop(booted.pid);
  await booted.exited;
  const restarted = runKit(['resident'], { HOME: accountOf(home) });
  expect((await until(() => house.connections[1])).headers.authorization).toBe('Bearer ahk_first');
  stop(restarted.pid);
  await restarted.exited;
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

it('sets nothing up on a Linux without systemd where nothing connects and names house login, which names the house resident command to supervise once it connects', async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();

  const ran = await connect(home, tools, ['--house', house.origin]);

  expect(ran).toEqual({ status: 0, stdout: INSTALLED, stderr: '' });
  serveLogin(house, 'environment-one', 'ahk_first');
  const login = await houseLogin(home, tools);
  expect(login).toMatchObject({ status: 0, stderr: '' });
  expect(login.stdout.split('\n').at(-2)).toBe(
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
  expect(agent).toMatch(/<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  expect(agent).not.toContain('HOUSE_KIT');
  expect(tools.calls('launchctl')).toEqual([
    `print gui/${process.getuid!()}/house-kit`,
    `enable gui/${process.getuid!()}/house-kit`,
    `bootstrap gui/${process.getuid!()} ${join(accountOf(home), 'Library', 'LaunchAgents', 'house-kit.plist')}`,
  ]);
  expect(tools.calls('loginctl')).toEqual([]);
});

it("restarts a Mac's Kit that runs another release by the signal it hands its chats over at, once its LaunchAgent is the one this release writes", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  redeems(house);
  accepts(house, 'ahk_code_credential');
  const service = `gui/${process.getuid!()}/house-kit`;
  await connect(home, tools, ['--house', house.origin, '--code', 'ahk_code_one'], DARWIN);
  const before = tools.calls('launchctl').length;
  await answeringOwner(home, { pid: 1, release: '0.2.1-a' });

  expect(await connect(home, tools, ['--house', house.origin], DARWIN)).toMatchObject({ status: 0, stderr: '' });

  expect(tools.calls('launchctl').slice(before)).toEqual([`print ${service}`, `kill SIGTERM ${service}`]);
});

it("writes a Mac's LaunchAgent without loading it where nothing connects, and house login loads it", async () => {
  const house = await servingHouse();
  const home = await temporaryHome();
  const tools = await supervision();
  const agent = join(accountOf(home), 'Library', 'LaunchAgents', 'house-kit.plist');
  const service = `gui/${process.getuid!()}/house-kit`;

  const ran = await connect(home, tools, ['--house', house.origin], DARWIN);

  expect(ran).toEqual({ status: 0, stdout: INSTALLED, stderr: '' });
  expect(await readFile(agent, 'utf8')).toContain(`<string>${join(home, 'bin', 'house')}</string>\n\t\t<string>resident</string>`);
  expect(tools.calls('launchctl')).toEqual([`print ${service}`]);
  serveLogin(house, 'environment-one', 'ahk_first');

  expect(await houseLogin(home, tools, DARWIN)).toMatchObject({ status: 0, stderr: '' });
  expect(tools.calls('launchctl')).toEqual([`print ${service}`, `print ${service}`, `enable ${service}`, `bootstrap gui/${process.getuid!()} ${agent}`]);
});
