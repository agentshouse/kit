import { spawnSync } from 'node:child_process';
import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { HARNESSES, KIT_RELEASE, adapterArchive } from '../src/harnesses.ts';
import { HOLDER_INTERFACE } from '../src/holder-interface.ts';
import { settle, until } from './double.ts';
import { bridgeOf, hostKit, installHeld, lastCall, releasePrefix, userBin, type Hosted } from './environment.ts';
import { MODELS } from './fixtures/harnesses/session-options.ts';
import { BINS, updatesRun } from './harness.ts';
import { accountOf, alive, entriesUnder, runKit, stop, temporaryHome } from './kit.ts';
import { ADAPTED, callUpdate, PLACED, placing, released, serveOtherInterface, serveRelease, sha256 } from './release.ts';

const LATER = '0.2.1-c000000000003';
const OLDER = '0.2.0-c000000000001';

const FAST_PLACEMENTS = fileURLToPath(new URL('./fast-placements.ts', import.meta.url));
const TURNED_LINK = fileURLToPath(new URL('./turned-link.ts', import.meta.url));

const COMMANDS = { macos: 'macos command', linux: 'linux command', container: 'container command', server: 'server command', windows: 'windows command' };

function unserved(release: string) {
  return { status: 426, body: { error: { code: 'kit_update_required', retryable: false, release, commands: COMMANDS } } };
}

function openings(hosted: Hosted): number {
  return hosted.house.requests.filter((request) => request.method === 'UPGRADE').length;
}

function prefix(hosted: Hosted): string {
  return releasePrefix(hosted.home);
}

async function placedReleases(hosted: Hosted): Promise<string[]> {
  return (await readdir(join(prefix(hosted), 'releases'))).sort();
}

async function current(hosted: Hosted): Promise<string> {
  return (await readFile(join(prefix(hosted), 'current'), 'utf8')).trim();
}

async function waiting(hosted: Hosted): Promise<string | null> {
  return readFile(join(prefix(hosted), 'placed'), 'utf8').then((text) => text.trim(), () => null);
}

async function closedAtTheTurn(hosted: Hosted, bridge: string): Promise<boolean> {
  const sockets = JSON.parse(await readFile(join(prefix(hosted), 'turned.json'), 'utf8')) as string[];
  expect(sockets).toContain('owner.sock');
  return !sockets.includes(basename(bridge));
}

function adapterOf(hosted: Hosted, release: string, kind: string): string {
  const adapter = join(prefix(hosted), 'releases', release, 'adapters', kind, 'node_modules', '.bin', HARNESSES[kind]!.adapter!.bin);
  return spawnSync(adapter, { encoding: 'utf8' }).stdout;
}

const ended = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/end');

async function opened(hosted: Hosted): Promise<void> {
  hosted.call({ kind: 'open' });
  await hosted.result(lastCall());
}

async function turning(hosted: Hosted): Promise<void> {
  hosted.call({ kind: 'message', text: '@gate go\n@say done', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
}

it('places the release House names with its adapters beside the one it runs, writing nothing into that one or its settings, and ends with a failure so its supervisor starts the new one, recording the restart planned', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(PLACED));
  const running = await entriesUnder(join(prefix(hosted), 'releases', KIT_RELEASE));
  const settings = await readFile(join(hosted.home, 'kit.json'), 'utf8');

  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.result('update-1')).toEqual({});
  expect(await hosted.kit.exited).toBe(1);
  await access(join(hosted.home, 'planned-restart'));
  expect(await readFile(join(hosted.home, 'kit.json'), 'utf8')).toBe(settings);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${PLACED} is placed; its supervisor starts it\n`);
  expect(await current(hosted)).toBe(PLACED);
  expect(await placedReleases(hosted)).toEqual([KIT_RELEASE, PLACED].sort());
  for (const kind of ADAPTED) expect(adapterOf(hosted, PLACED, kind)).toBe(`${adapterArchive(kind)}\n`);
  expect(await entriesUnder(join(prefix(hosted), 'releases', KIT_RELEASE))).toEqual(running);
});

it('tells House of no end of the process it hands to the next Kit when it ends for the release it placed', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);

  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'process')).toEqual([
    { type: 'process', session_id: 'agent-session-1', running: true },
  ]);
});

it('ends for the release it placed at once though a turn is open and a function runs, once House has the result of the call, its bridges closed before it turns the link', async () => {
  const hosted = await hostKit([{}], { node: ['--import', TURNED_LINK] });
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);
  const returned = Promise.withResolvers<void>();
  const asked = new Promise<void>((resolve) =>
    hosted.house.route('POST', '/kit/kit-calls/results/return', async (request) => {
      resolve();
      await returned.promise;
      hosted.results.push(request);
      return { body: {} };
    }),
  );
  const bridge = await bridgeOf(hosted);
  await access(bridge);

  callUpdate(hosted, 'update-1', PLACED);

  await asked;
  hosted.call({ kind: 'run_function', session_id: null, agent_id: null, script: 'sleep 60', input: null, terminal: false, time_cap: 60, output_cap: 65_536 });
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  returned.resolve();
  expect(await hosted.kit.exited).toBe(1);
  expect(await hosted.result('update-1')).toEqual({});
  expect(ended(hosted)).toEqual([]);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${PLACED} is placed; its supervisor starts it\n`);
  expect(hosted.kit.stderr()).not.toContain('it starts once no turn is open');
  expect(await closedAtTheTurn(hosted, bridge)).toBe(true);
  expect([await current(hosted), await waiting(hosted)]).toEqual([PLACED, null]);
});

it.each([
  ['speak another interface', HOLDER_INTERFACE + 1],
  ['speak an interface its manifest does not name', null],
])('keeps running a turn open when it placed a release whose process holders %s, its link on the release it runs, refuses to place another meanwhile, and once that turn ended closes its bridges, turns the link and ends', async (_other, holderInterface) => {
  const hosted = await hostKit([{}], { node: ['--import', TURNED_LINK] });
  await serveRelease(hosted, await released(PLACED), undefined, holderInterface);
  await opened(hosted);
  await turning(hosted);

  callUpdate(hosted, 'update-busy', PLACED);
  expect(await hosted.result('update-busy')).toEqual({});
  callUpdate(hosted, 'update-later', LATER);
  expect(await hosted.result('update-later')).toEqual({ refused: `Kit ${PLACED} is placed and starts first` });
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${PLACED} is placed; it starts once no turn is open\n`);
  expect([await current(hosted), await waiting(hosted)]).toEqual([KIT_RELEASE, PLACED]);
  const bridge = await bridgeOf(hosted);
  await access(bridge);
  await writeFile(join(hosted.home, 'go'), '');

  expect(await hosted.kit.exited).toBe(1);
  expect(ended(hosted)).toHaveLength(1);
  expect(await closedAtTheTurn(hosted, bridge)).toBe(true);
  expect([await current(hosted), await waiting(hosted)]).toEqual([PLACED, null]);
});

it("ends for the release it placed, though a turn is open, only once an AI's own update command its start began ended, and begins none of another AI", async () => {
  const hosted = await hostKit(Object.keys(BINS).map((harness) => ({ harness })), { untilIdle: false, prepare: (home) => writeFile(join(home, 'update-hold'), '') });
  await until(() => updatesRun(hosted.home).find((update) => update.held));
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  hosted.connection.transport.pause();
  await rm(join(hosted.home, 'update-hold'));

  expect(await hosted.kit.exited).toBe(1);
  const updates = updatesRun(hosted.home);
  expect(updates.at(-1)).toMatchObject({ ended: true });
  expect(new Set(updates.map(({ kind }) => kind)).size).toBe(1);
  expect(ended(hosted)).toEqual([]);
});

it('ends for the release it placed, though a turn is open, only once an AI it was installing is installed', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);
  const hold = await installHeld(hosted);

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await rm(hold);

  expect(await hosted.kit.exited).toBe(1);
  await access(join(accountOf(hosted.home), '.local', 'bin', BINS['claude-agent-acp']!));
  expect(ended(hosted)).toEqual([]);
});

it('ends for the release it placed only once an AI a chat began to install is installed, though that chat was killed meanwhile', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  await serveRelease(hosted, await released(PLACED));
  const hold = join(hosted.home, 'install-hold-claude-agent-acp');
  await writeFile(hold, '');
  await rm(join(userBin(hosted.home), BINS['claude-agent-acp']!));
  hosted.call({ kind: 'open' });
  await until(async () => (await readFile(join(hosted.home, 'curl.log'), 'utf8').catch(() => '')).includes('https://claude.ai/install.sh'));

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await rm(hold);

  expect(await hosted.kit.exited).toBe(1);
  await access(join(accountOf(hosted.home), '.local', 'bin', BINS['claude-agent-acp']!));
});

it('ends for the release it placed at once though a turn is open and the models of the AI its chat installed are still being read', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  await serveRelease(hosted, await released(PLACED));
  await mkdir(join(hosted.home, 'signed-in'), { recursive: true });
  await writeFile(join(hosted.home, 'signed-in', 'claude-agent-acp'), '');
  await writeFile(join(hosted.home, 'probe-hold'), MODELS['claude-agent-acp']![0]!.id);
  await rm(join(userBin(hosted.home), BINS['claude-agent-acp']!));
  await opened(hosted);
  await turning(hosted);
  await until(async () => (await hosted.adapterLog()).find((entry) => entry.heldProbe !== undefined));

  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.kit.exited).toBe(1);
  expect(ended(hosted)).toEqual([]);
  expect((await hosted.adapterLog()).some((entry) => entry.releasedProbe !== undefined)).toBe(false);
});

it('ends for the release it placed only once House has the end of a turn whose process is gone', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  const taken = Promise.withResolvers<void>();
  const told = new Promise<void>((resolve) =>
    hosted.house.route('POST', '/kit/turns/end', async (request) => {
      resolve();
      await taken.promise;
      hosted.turns.push(request);
      return { body: {} };
    }),
  );
  hosted.call({ kind: 'message', text: '@say half\n@exit 1', first: true });
  await told;

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  taken.resolve();

  expect(await hosted.kit.exited).toBe(1);
  expect(ended(hosted)).toHaveLength(1);
});

it('ends at once for a release whose process holders speak another interface where no AI of a chat runs, though a function runs', async () => {
  const hosted = await hostKit();
  await serveOtherInterface(hosted, await released(PLACED));
  hosted.call({ kind: 'run_function', session_id: null, agent_id: null, script: 'sleep 60', input: null, terminal: false, time_cap: 60, output_cap: 65_536 });

  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.kit.exited).toBe(1);
  expect(await current(hosted)).toBe(PLACED);
});

it('keeps running a turn open when it placed a release in the prefix of an install whose service ends every process with Kit, and ends once that turn ended', async () => {
  const home = await temporaryHome();
  const earlier = join(accountOf(home), '.local', 'share', 'house-kit');
  await mkdir(dirname(earlier), { recursive: true });
  await symlink(releasePrefix(home), earlier);
  const hosted = await hostKit([{}], { home, skills: [], environment: { HOUSE_KIT_PREFIX: earlier, HOUSE_KIT_HOME: home, HOUSE_KIT_WORKSPACE: join(accountOf(home), 'house') } });
  expect(hosted.kit.stderr()).toContain('kit: Kit stays where it was installed and moves at its next start: ');
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await writeFile(join(home, 'go'), '');

  expect(await hosted.kit.exited).toBe(1);
  expect(ended(hosted)).toHaveLength(1);
  expect(await current(hosted)).toBe(PLACED);
});

it('keeps running for a release whose process holders speak another interface while a turn waits on a question, though it reports idle, and ends once that turn ended', async () => {
  const hosted = await hostKit();
  await serveOtherInterface(hosted, await released(PLACED));
  await opened(hosted);
  await until(() => hosted.idles[1]);
  hosted.call({ kind: 'message', text: '@ask', first: true });
  const question = await until(() => hosted.interactions[0]);
  await until(() => hosted.idles[2]);

  callUpdate(hosted, 'update-asking', PLACED);
  expect(await hosted.result('update-asking')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  const { interaction_id } = question.body as { interaction_id: string };
  hosted.call({ kind: 'answer', interaction_id, response: { outcome: { outcome: 'selected', optionId: 'allow' } } });

  expect(await hosted.kit.exited).toBe(1);
  expect(ended(hosted)).toHaveLength(1);
});

it.each([
  ['a Kit archive that does not match its digest', 'the Kit download does not match its pinned checksum'],
  ['a Building that does not answer', /^the Building did not answer: .+/],
] as const)('answers with the reason and keeps running on its release after %s, and places the release when House calls again', async (failure, reason) => {
  const hosted = await hostKit();
  const release = await released(PLACED);
  const mismatched = failure.startsWith('a Kit archive');
  const building = await serveRelease(hosted, release, mismatched ? await placing(release, sha256(Buffer.from('another archive'))) : undefined);
  building.answers = mismatched;

  callUpdate(hosted, 'update-failed', PLACED);

  const answered = (await hosted.result('update-failed')) as { refused: string };
  const refused = answered.refused.replace(`Kit ${PLACED} could not be placed: `, '');
  if (typeof reason === 'string') expect(refused).toBe(reason);
  else expect(refused).toMatch(reason);
  expect(answered.refused.startsWith(`Kit ${PLACED} could not be placed: `)).toBe(true);
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  expect(await current(hosted)).toBe(KIT_RELEASE);
  expect(await placedReleases(hosted)).toEqual([KIT_RELEASE]);

  await serveRelease(hosted, release);
  callUpdate(hosted, 'update-again', PLACED);

  expect(await hosted.result('update-again')).toEqual({});
  expect(await hosted.kit.exited).toBe(1);
  expect(await current(hosted)).toBe(PLACED);
});

it("turns the link at its next start where a Sandbox's stop ended the Kit before it ended for the release it placed, opening no Kit connection on the release before, so its loop starts the placed one", async () => {
  const hosted = await hostKit([{}], { environment: { HOUSE_KIT_SANDBOX: '1' } });
  await serveOtherInterface(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  expect([await current(hosted), await waiting(hosted)]).toEqual([KIT_RELEASE, PLACED]);
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  const connections = openings(hosted);

  const next = runKit(['resident'], hosted.environment);

  expect(await next.exited).toBe(1);
  expect(next.stderr()).toContain(`kit: Kit ${PLACED} is placed; its supervisor starts it\n`);
  expect([await current(hosted), await waiting(hosted)]).toEqual([PLACED, null]);
  expect(openings(hosted)).toBe(connections);
  await expect(access(join(hosted.home, 'planned-restart'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('turns the link to the release it placed after closing its bridges when its supervisor stops it', async () => {
  const hosted = await hostKit([{}], { node: ['--import', TURNED_LINK] });
  await serveOtherInterface(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  const bridge = await bridgeOf(hosted);
  await access(bridge);

  process.kill(hosted.kit.pid, 'SIGTERM');

  await hosted.kit.exited;
  expect(await closedAtTheTurn(hosted, bridge)).toBe(true);
  expect([await current(hosted), await waiting(hosted)]).toEqual([PLACED, null]);
});

it('answers an update naming the release it runs at once and keeps running, placing nothing', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(PLACED));

  callUpdate(hosted, 'update-same', KIT_RELEASE);

  expect(await hosted.result('update-same')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  expect(hosted.house.requests.filter((request) => request.path.startsWith('/kit-installer/'))).toEqual([]);
  expect(await current(hosted)).toBe(KIT_RELEASE);
});

it('places the release House names when it refuses its Kit connection for its wire at once, though a turn is open, opening no Kit connection again, and closes its bridges, turns the link and ends with a failure so its supervisor starts it, recording the restart planned', async () => {
  const hosted = await hostKit([{}], { node: ['--import', TURNED_LINK] });
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);
  const bridge = await bridgeOf(hosted);
  hosted.house.route('UPGRADE', '/kit/stream', () => unserved(PLACED));

  hosted.connection.close(1012, 'deploy');

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${PLACED} is placed; its supervisor starts it\n`);
  await access(join(hosted.home, 'planned-restart'));
  expect(await closedAtTheTurn(hosted, bridge)).toBe(true);
  expect(await current(hosted)).toBe(PLACED);
  expect(await placedReleases(hosted)).toEqual([KIT_RELEASE, PLACED].sort());
  expect(ended(hosted)).toEqual([]);
  expect(openings(hosted)).toBe(2);
});

it('places the release House names when it refuses any of its calls for its wire the same way, an older one too', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(OLDER));
  await opened(hosted);
  hosted.house.route('POST', '/kit/turns/start', () => unserved(OLDER));

  hosted.call({ kind: 'message', text: '@gate go\n@say done', first: true });

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${OLDER} is placed; its supervisor starts it\n`);
  expect(await current(hosted)).toBe(OLDER);
  expect(await placedReleases(hosted)).toEqual([KIT_RELEASE, OLDER].sort());
  expect(openings(hosted)).toBe(1);
});

it('stays offline on its release while it cannot place the release a refusal names, saying why with the install command Kit home records, and tries again at its interval until it places it and ends', async () => {
  const command = `sh -c 'kit=$(curl -fsSL "$0") || exit 1; eval "$kit"' https://bank.example/kit`;
  const hosted = await hostKit([{}], {
    node: ['--import', FAST_PLACEMENTS],
    prepare: (home) => writeFile(join(home, 'install-command'), `${command}\n`),
  });
  const building = await serveRelease(hosted, await released(PLACED));
  building.answers = false;
  hosted.house.route('UPGRADE', '/kit/stream', () => unserved(PLACED));
  const failed = `kit: Kit ${PLACED} could not be placed: the Building did not answer: `;
  const offline = `kit: Kit ${KIT_RELEASE} stays offline and tries again in 5 minutes. Update it: ${command}\n`;

  hosted.connection.close(1012, 'deploy');

  await until(() => hosted.kit.stderr().split(offline).length > 2);
  expect(hosted.kit.stderr().split(failed).length).toBeGreaterThan(2);
  expect(alive(hosted.kit.pid)).toBe(true);
  expect(await current(hosted)).toBe(KIT_RELEASE);
  expect(openings(hosted)).toBe(2);
  building.answers = true;

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${PLACED} is placed; its supervisor starts it\n`);
  expect(await current(hosted)).toBe(PLACED);
  expect(openings(hosted)).toBe(2);
});

it('places the release its Building serves when it tries again after the Building took another release than its refusal named', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_PLACEMENTS] });
  const building = await serveRelease(hosted, await released(PLACED));
  building.answers = false;
  hosted.house.route('UPGRADE', '/kit/stream', () => unserved(PLACED));

  hosted.connection.close(1012, 'deploy');

  await until(() => hosted.kit.stderr().includes(`kit: Kit ${PLACED} could not be placed: `));
  await serveRelease(hosted, await released(LATER));

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.kit.stderr()).toContain(`kit: Kit ${LATER} is placed; its supervisor starts it\n`);
  expect(await current(hosted)).toBe(LATER);
  expect(openings(hosted)).toBe(2);
});
