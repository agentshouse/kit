import { KIT_CONNECTION_PROTOCOL_PREFIX, KIT_WIRE, KIT_WIRE_HEADER } from '@agentshouse/kit-wire';
import { access, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { settle, startHouse, until, type House } from './double.ts';
import { hostKit, lastCall, releasePrefix, restartReports, type Hosted } from './environment.ts';
import { accountOf, runKit, stop, temporaryDirectory, temporaryHome, type KitRun } from './kit.ts';
import { logIn, serveLogin } from './login.ts';
import { released, serveRelease } from './release.ts';

const RACING_LOGIN = fileURLToPath(new URL('./racing-login.ts', import.meta.url));
const FAST_TIMEOUTS = fileURLToPath(new URL('./fast-timeouts.ts', import.meta.url));
const PAUSED_SOCKET_REMOVAL = fileURLToPath(new URL('./paused-socket-removal.ts', import.meta.url));

async function enrol(house: House, home: string, credential: string) {
  await writeFile(
    join(home, 'credential.json'),
    JSON.stringify({ house: house.origin, environment: 'environment-one', credential }),
  );
}

async function loggedIn(house: House, home: string, credential: string): Promise<void> {
  serveLogin(house, 'environment-one', credential);
  expect((await logIn(house, home)).exit).toBe(0);
}

async function resident(house: House, home?: string, environment: Record<string, string> = {}): Promise<KitRun> {
  home ??= await temporaryHome();
  await enrol(house, home, 'ahk_held');
  return runKit(['resident'], { HOME: accountOf(home), ...environment });
}

async function ended(kit: KitRun): Promise<number | null> {
  let code: number | null | undefined;
  void kit.exited.then((exited) => {
    code = exited;
  });
  await until(() => code !== undefined);
  return code!;
}

function openings(house: House): number {
  return house.requests.filter((request) => request.method === 'UPGRADE').length;
}

it('holds the Kit connection with its credential and opens a new connection after every other close', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  await enrol(house, home, 'ahk_held');
  runKit(['resident'], { HOME: accountOf(home) });

  const first = await until(() => house.connections[0]);
  expect(first.headers.authorization).toBe('Bearer ahk_held');
  expect(first.protocol).toBe(`${KIT_CONNECTION_PROTOCOL_PREFIX}${KIT_WIRE}`);

  first.close(1008, 'heartbeat_missed');
  const second = await until(() => house.connections[1]);
  expect(second.headers.authorization).toBe('Bearer ahk_held');

  second.close(1001, 'shutting_down');
  await until(() => house.connections[2]);

  house.connections[2]!.transport.terminate();
  await until(() => house.connections[3]);
});

it.runIf(process.platform === 'linux')('names its process house-resident, so a low-memory daemon can tell it from every other Node.js process', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  await enrol(house, home, 'ahk_held');
  const kit = runKit(['resident'], { HOME: accountOf(home) });

  await until(() => house.connections[0]);

  expect(await readFile(`/proc/${kit.pid}/comm`, 'utf8')).toBe('house-resident\n');
});

it('drops a silent Kit connection after two House beats and reconnects it', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  await enrol(house, home, 'ahk_held');
  runKit(['resident'], { HOME: accountOf(home) }, ['--import', FAST_TIMEOUTS]);

  const first = await until(() => house.connections[0]);
  const second = await until(() => house.connections[1]);
  expect(second).not.toBe(first);
  expect(second.headers.authorization).toBe('Bearer ahk_held');
});

it('presents the credential a later login stored when it opens its next Kit connection', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  await enrol(house, home, 'ahk_first');
  runKit(['resident'], { HOME: accountOf(home) });
  const first = await until(() => house.connections[0]);

  await loggedIn(house, home, 'ahk_second');
  first.close(1008, 'authority_changed');

  const second = await until(() => house.connections[1]);
  expect(second.headers.authorization).toBe('Bearer ahk_second');
});

it('ends, left stopped, when House replaces its Kit connection with another Kit process of its Environment, recording no planned restart, since that process reported its own', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  const kit = await resident(house, home);

  (await until(() => house.connections[0])).close(1008, 'replaced');

  expect(await ended(kit)).toBe(0);
  expect(kit.stderr()).toContain('kit: another Kit process started for this Environment\n');
  expect(openings(house)).toBe(1);
  runKit(['resident'], { HOME: accountOf(home) });
  await until(() => house.connections[1]);
  expect(restartReports(house)).toEqual([{}, {}]);
});

it('refuses a second resident of a Kit home whose Kit process runs, naming that process and how to take over, and leaves it holding the Environment', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  const first = await resident(house, home);
  await until(() => house.connections[0]);

  const second = runKit(['resident'], { HOME: accountOf(home) });

  expect(await ended(second)).toBe(1);
  expect(second.stderr()).toBe(`house: Kit process ${first.pid} already runs this Environment from Kit home ${home}; stop it first to run another Kit process here\n`);
  await settle();
  expect(openings(house)).toBe(1);
  const third = runKit(['resident'], { HOME: accountOf(home) });
  expect(await ended(third)).toBe(1);
  expect(third.stderr()).toContain(`house: Kit process ${first.pid} already runs`);
});

it('refuses a second resident while the first waits for a login, and leaves the first holding the Environment once it connects', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  const first = runKit(['resident'], { HOME: accountOf(home) });
  await until(() => first.stderr().includes('run house login'));

  const second = runKit(['resident'], { HOME: accountOf(home) });

  expect(await ended(second)).toBe(1);
  expect(second.stderr()).toBe(`house: Kit process ${first.pid} already runs this Environment from Kit home ${home}; stop it first to run another Kit process here\n`);
  await loggedIn(house, home, 'ahk_held');
  await until(() => house.connections[0]);
  await settle();
  expect(house.connections).toHaveLength(1);
});

it('refuses a second resident that starts while the first removes the owner socket a killed Kit process left, and leaves the first holding the Environment', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  const killed = runKit(['resident'], { HOME: accountOf(home) });
  await until(() => killed.stderr().includes('run house login'));
  stop(killed.pid);
  await killed.exited;
  const first = runKit(['resident'], { HOME: accountOf(home) }, ['--import', PAUSED_SOCKET_REMOVAL]);
  await until(() => first.stderr().includes('kit-test: removing the owner socket'));

  const second = runKit(['resident'], { HOME: accountOf(home) });

  expect(await ended(second)).toBe(1);
  expect(second.stderr()).toBe(`house: another Kit process already runs this Environment from Kit home ${home}; stop it first to run another Kit process here\n`);
  first.input.write('\n');
  await until(() => first.stderr().includes('run house login'));
  await loggedIn(house, home, 'ahk_held');
  await until(() => house.connections[0]);
  await settle();
  expect(house.connections).toHaveLength(1);
});

it('refuses a second resident that reaches the running Kit home through a symbolic link', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  const first = await resident(house, home);
  await until(() => house.connections[0]);
  const alias = join(await temporaryDirectory(), 'alias');
  await symlink(accountOf(home), alias);

  const second = runKit(['resident'], { HOME: alias });

  expect(await ended(second)).toBe(1);
  expect(second.stderr()).toBe(
    `house: Kit process ${first.pid} already runs this Environment from Kit home ${join(alias, '.agents', 'house')}; stop it first to run another Kit process here\n`,
  );
  await settle();
  expect(openings(house)).toBe(1);
});

it('waits for a login on a Kit home that does not exist yet, and connects once a login enrols it', async () => {
  const house = await startHouse();
  const home = join(await temporaryHome(), 'home');
  const kit = runKit(['resident'], { HOME: accountOf(home) });
  await until(() => kit.stderr().includes('run house login'));

  await loggedIn(house, home, 'ahk_held');

  expect((await until(() => house.connections[0])).headers.authorization).toBe('Bearer ahk_held');
});

it('ends with a failure when a start step after its claim fails, and leaves the Environment to the next resident', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  await enrol(house, home, 'ahk_held');
  const workspace = join(home, 'workspace');
  await writeFile(workspace, '');
  await writeFile(join(home, 'kit.json'), JSON.stringify({ workspace }));
  const failed = runKit(['resident'], { HOME: accountOf(home) });

  expect(await ended(failed)).toBe(1);
  expect(failed.stderr()).toBe(`kit: ENOTDIR: not a directory, mkdir '${join(workspace, 'rooms')}'\n`);
  await writeFile(join(home, 'kit.json'), JSON.stringify({}));
  runKit(['resident'], { HOME: accountOf(home) });
  await until(() => house.connections[0]);
  await settle();
  expect(openings(house)).toBe(1);
});

async function forgotten(house: House, home: string): Promise<void> {
  await expect(access(join(home, 'credential.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(await readFile(join(home, 'disconnected.json'), 'utf8'))).toEqual({ house: house.origin, environment: 'environment-one' });
}

it('forgets its credential and ends with a failure its service restarts when House closes its Kit connection for a rejected credential, and the restarted one waits for a login that reconnects its Environment', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  const kit = await resident(house, home);

  (await until(() => house.connections[0])).close(1008, 'credential_rejected');

  expect(await ended(kit)).toBe(1);
  expect(kit.stderr()).toContain('kit: sign in again\n');
  expect(openings(house)).toBe(1);
  await forgotten(house, home);
  const restarted = runKit(['resident'], { HOME: accountOf(home) });
  await until(() => restarted.stderr().includes('run house login'));
  serveLogin(house, 'environment-one', 'ahk_second');
  const { started, exit } = await logIn(house, home);
  expect(exit).toBe(0);
  expect(started).toMatchObject({ act: 'existing_environment', environment_id: 'environment-one' });
  expect((await until(() => house.connections[1])).headers.authorization).toBe('Bearer ahk_second');
});

it('forgets its credential and ends with a failure its service restarts when House refuses its Kit connection opening with 401', async () => {
  const house = await startHouse();
  house.route('UPGRADE', '/kit/stream', () => ({ status: 401, body: { error: { code: 'token_rejected', retryable: false } } }));
  const home = await temporaryHome();
  const kit = await resident(house, home);

  expect(await ended(kit)).toBe(1);
  expect(kit.stderr()).toContain('kit: sign in again\n');
  expect(house.connections).toEqual([]);
  await forgotten(house, home);
});

it('forgets its credential and ends with a failure its service restarts when House refuses any of its calls with 401', async () => {
  const house = await startHouse();
  house.route('POST', '/kit/kits/report-restart', () => ({ status: 401, body: { error: { code: 'token_rejected', retryable: false } } }));
  const home = await temporaryHome();
  const kit = await resident(house, home);

  expect(await ended(kit)).toBe(1);
  expect(kit.stderr()).toContain('kit: sign in again\n');
  expect(openings(house)).toBe(0);
  await forgotten(house, home);
});

it('keeps the credential a later login stored when House rejects the one it held', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  const kit = await resident(house, home);
  const connection = await until(() => house.connections[0]);
  await loggedIn(house, home, 'ahk_second');

  connection.close(1008, 'credential_rejected');

  expect(await ended(kit)).toBe(1);
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toMatchObject({ credential: 'ahk_second' });
});

it('keeps the credential a login stores while it forgets the rejected one', async () => {
  const house = await startHouse();
  const home = await temporaryHome();
  await enrol(house, home, 'ahk_held');
  const kit = runKit(['resident'], { HOME: accountOf(home), KIT_RACING_CREDENTIAL: 'ahk_second' }, ['--import', RACING_LOGIN]);

  (await until(() => house.connections[0])).close(1008, 'credential_rejected');

  expect(await ended(kit)).toBe(1);
  expect(JSON.parse(await readFile(join(home, 'credential.json'), 'utf8'))).toMatchObject({ credential: 'ahk_second' });
  await expect(access(join(home, 'disconnected.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

function delivered(house: House, path: string): number {
  return house.requests.filter((request) => request.path === path).length;
}

it.each(['SIGTERM', 'SIGINT'] as const)(
  'records in Kit home that %s stopped it, so its next start reports its restart planned and deletes the record, and reports a restart it did not record as a crash',
  async (signal) => {
    const hosted = await hostKit();
    const record = join(hosted.home, 'planned-restart');

    process.kill(hosted.kit.pid, signal);
    await hosted.kit.exited;
    await access(record);
    await hosted.restart();
    await expect(access(record)).rejects.toThrow();
    await hosted.restart();

    expect(restartReports(hosted.house)).toEqual([{}, { planned: true }, {}]);
  },
);

const TOKEN_REJECTED = { status: 401, body: { error: { code: 'token_rejected', retryable: false } } };

it.each([
  ['House closes its Kit connection for a rejected credential', (hosted: Hosted) => hosted.connection.close(1008, 'credential_rejected')],
  [
    'House refuses one of its deliveries with 401',
    (hosted: Hosted) => {
      hosted.house.route('POST', '/kit/kit-calls/results/return', () => TOKEN_REJECTED);
      hosted.call({ kind: 'kill' });
    },
  ],
  [
    'house logout disconnects its computer',
    async (hosted: Hosted) => {
      hosted.house.route('POST', '/kit/kits/log-out', () => ({ body: {} }));
      await runKit(['logout'], { HOME: accountOf(hosted.home) }).exited;
    },
  ],
])('records the restart planned when it ends itself because %s, so its start after the login that reconnects it reports it planned', async (_end, ending) => {
  const hosted = await hostKit();

  await ending(hosted);

  expect(await hosted.kit.exited).toBe(1);
  await hosted.restart(() => enrol(hosted.house, hosted.home, 'ahk_second'));
  expect(restartReports(hosted.house)).toEqual([{}, { planned: true }]);
});

it.each([
  [
    'a start step fails',
    async (hosted: Hosted) => {
      const settings = await readFile(join(hosted.home, 'kit.json'), 'utf8');
      const workspace = join(hosted.home, 'workspace');
      await writeFile(workspace, '');
      await writeFile(join(hosted.home, 'kit.json'), JSON.stringify({ ...JSON.parse(settings), workspace }));
      return () => writeFile(join(hosted.home, 'kit.json'), settings);
    },
  ],
  [
    'House rejects its credential at its restart report',
    async (hosted: Hosted) => {
      hosted.house.route('POST', '/kit/kits/report-restart', () => TOKEN_REJECTED);
      return async () => {
        hosted.house.route('POST', '/kit/kits/report-restart', () => ({ body: {} }));
        await enrol(hosted.house, hosted.home, 'ahk_second');
      };
    },
  ],
])('keeps the record of a planned restart through a start that ends before its Kit connection opens because %s, so the start after it reports the restart planned', async (_start, failing) => {
  const hosted = await hostKit();
  process.kill(hosted.kit.pid, 'SIGTERM');
  await hosted.kit.exited;
  const mended = await failing(hosted);

  expect(await runKit(['resident'], hosted.environment).exited).toBe(1);

  await mended();
  await hosted.restart();
  expect(restartReports(hosted.house).at(-1)).toEqual({ planned: true });
});

it('records no planned restart when it is stopped before its Kit connection opens, so a crash before that start is still reported as a crash', async () => {
  const hosted = await hostKit();
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  hosted.house.route('POST', '/kit/kits/report-restart', () => ({ drop: true }));
  const stopped = runKit(['resident'], hosted.environment);
  await until(() => restartReports(hosted.house).length > 1);

  process.kill(stopped.pid, 'SIGTERM');

  await stopped.exited;
  hosted.house.route('POST', '/kit/kits/report-restart', () => ({ body: {} }));
  await hosted.restart();
  expect(restartReports(hosted.house).at(-1)).toEqual({});
});

it('delivers again a delivery House refuses with a refusal it marks retryable, whatever its status, until House takes it', async () => {
  const house = await startHouse();
  house.route('POST', '/kit/kits/report-restart', () =>
    delivered(house, '/kit/kits/report-restart') < 3
      ? { status: 429, body: { error: { code: 'rate_limited', retry_after: 1, retry_at: '2026-10-09T00:00:01.000Z', retryable: true } } }
      : {},
  );
  await resident(house);

  await until(() => house.connections[0]);
  expect(delivered(house, '/kit/kits/report-restart')).toBe(3);
});

function limitedByHouse(seconds: number) {
  return {
    status: 429,
    headers: { 'Retry-After': String(seconds) },
    body: { error: { code: 'rate_limited', retry_after: seconds, retryable: true } },
  };
}

it('delivers again a delivery House refuses with its own refusal naming a wait only once that wait has passed, and holds no other call meanwhile', async () => {
  const hosted = await hostKit();
  const returned: number[] = [];
  hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
    if (returned.push(Date.now()) === 1) return limitedByHouse(5);
    hosted.results.push(request);
    return { body: {} };
  });

  hosted.call({ kind: 'kill' });
  await until(() => returned.length === 1);
  hosted.connection.close(1012, 'deploy');

  await until(() => hosted.house.connections[1]);
  expect(returned).toHaveLength(1);
  await hosted.result(lastCall());
  expect(returned[1]! - returned[0]!).toBeGreaterThanOrEqual(5_000);
});

it('returns a delivery House refuses with a 500 it does not mark retryable at once to the work that sent it', async () => {
  const house = await startHouse();
  house.route('POST', '/kit/kits/report-restart', () => ({ status: 500, body: { error: { code: 'sync_failed', retryable: false } } }));
  const kit = await resident(house);

  await until(() => house.connections[0]);
  expect(delivered(house, '/kit/kits/report-restart')).toBe(1);
  expect(kit.stderr()).toContain('kit: House refused /kit/kits/report-restart with 500: {"error":{"code":"sync_failed","retryable":false}}\n');
  expect(kit.stderr()).not.toContain('did not reach House');
});

it('delivers again a delivery that gets no answer', async () => {
  const house = await startHouse();
  house.route('POST', '/kit/kits/report-restart', () => (delivered(house, '/kit/kits/report-restart') === 1 ? { drop: true } : {}));
  await resident(house);

  await until(() => house.connections[0]);
  expect(delivered(house, '/kit/kits/report-restart')).toBe(2);
});

it.each([
  ['JSON without an error', { status: 503, body: { message: 'Service Unavailable' } }],
  ['an error that is no House refusal', { status: 502, body: { error: 'Bad Gateway' } }],
])('delivers again a delivery whose answer is no House answer, such as %s', async (_, answer) => {
  const house = await startHouse();
  house.route('POST', '/kit/kits/report-restart', () => (delivered(house, '/kit/kits/report-restart') === 1 ? answer : {}));
  await resident(house);

  await until(() => house.connections[0]);
  expect(delivered(house, '/kit/kits/report-restart')).toBe(2);
});

it.each([
  [429, 'sockets_per_user_exceeded'],
  [500, 'stream_unavailable'],
])('names the refusal and opens its Kit connection again on the doubling backoff, never ending, when House refuses its opening with a %i it does not mark retryable', async (status, code) => {
  const house = await startHouse();
  house.route('UPGRADE', '/kit/stream', () =>
    openings(house) <= 2 ? { status, body: { error: { code, retryable: false } } } : {},
  );
  const kit = await resident(house);

  await until(() => house.connections[0]);
  expect(openings(house)).toBe(3);
  expect(kit.stderr()).toContain(`kit: House refused /kit/stream with ${status}: {"error":{"code":"${code}","retryable":false}}\n`);
});

it('opens its Kit connection again only once the wait House names in its own refusal of the opening has passed, and holds no other call meanwhile', async () => {
  const hosted = await hostKit();
  const returned: number[] = [];
  const opened: number[] = [];
  hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
    if (returned.push(Date.now()) === 1) return limitedByHouse(4);
    hosted.results.push(request);
    return { body: {} };
  });
  hosted.house.route('UPGRADE', '/kit/stream', () => (opened.push(Date.now()) === 1 ? limitedByHouse(6) : {}));

  hosted.call({ kind: 'kill' });
  await until(() => returned.length === 1);
  hosted.connection.close(1012, 'deploy');

  await until(() => hosted.house.connections[1]);
  expect(returned[1]! - opened[0]!).toBeGreaterThan(0);
  expect(returned[1]! - opened[0]!).toBeLessThan(6_000);
  expect(opened[1]! - opened[0]!).toBeGreaterThanOrEqual(6_000);
});

it('opens its Kit connection again after an answer to its opening that carries no House refusal', async () => {
  const house = await startHouse();
  house.route('UPGRADE', '/kit/stream', () => (openings(house) === 1 ? { status: 502 } : {}));
  await resident(house);

  await until(() => house.connections[0]);
  expect(openings(house)).toBe(2);
});

const COMMANDS = { macos: 'macos command', linux: 'linux command', container: 'container command', server: 'server command', windows: 'windows command' };

const UNSERVED = { status: 426, body: { error: { code: 'kit_update_required', retryable: false, release: '0.2.2-c0ffee000002', commands: COMMANDS } } };

const SANDBOX = { HOUSE_KIT_SANDBOX: '1' };

function placements(house: House): string[] {
  return house.requests.filter((request) => request.path.startsWith('/kit-installer/')).map((request) => request.path);
}

it('names its wire in its stream subprotocol and in a header on every other /kit/ request', async () => {
  const house = await startHouse();
  await resident(house);

  expect((await until(() => house.connections[0])).protocol).toBe(`${KIT_CONNECTION_PROTOCOL_PREFIX}${KIT_WIRE}`);
  const requests = house.requests.filter((request) => request.method === 'POST' && request.path.startsWith('/kit/'));
  expect(requests.map((request) => request.path)).toContain('/kit/kits/report-restart');
  expect(requests.map((request) => request.headers[KIT_WIRE_HEADER])).toEqual(requests.map(() => KIT_WIRE));
});

it("places the release House names when it refuses a Sandbox's Kit connection for its wire, and ends with a failure so the Sandbox's loop starts it", async () => {
  const hosted = await hostKit([{}], { environment: SANDBOX });
  await serveRelease(hosted, await released(UNSERVED.body.error.release));
  hosted.house.route('UPGRADE', '/kit/stream', () => UNSERVED);

  hosted.connection.close(1012, 'deploy');

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${UNSERVED.body.error.release} is placed; its supervisor starts it\n`);
  expect((await readFile(join(releasePrefix(hosted.home), 'current'), 'utf8')).trim()).toBe(UNSERVED.body.error.release);
  expect(placements(hosted.house)).not.toEqual([]);
});
