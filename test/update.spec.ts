import { spawnSync } from 'node:child_process';
import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { HARNESSES, KIT_RELEASE, adapterArchive } from '../src/harnesses.ts';
import { HOLDER_INTERFACE } from '../src/holder-interface.ts';
import { idOf, settle, startProxy, until, variables } from './double.ts';
import { bridgeOf, hostKit, installHeld, lastCall, releasePrefix, UNSTORED, userBin, type Hosted } from './environment.ts';
import { MODELS } from './fixtures/harnesses/session-options.ts';
import { BINS, updatesRun } from './harness.ts';
import { accountOf, alive, entriesUnder, runKit, stop, temporaryHome } from './kit.ts';
import { next, started, stopped } from './holders.ts';
import { ADAPTED, callUpdate, deployed, PLACED, placing, released, releasedOnNode, runnable, servedAgain, serveOtherInterface, serveRelease, sha256 } from './release.ts';

const LATER = '0.2.1-c000000000003';
const OLDER = '0.2.0-c000000000001';

const FAST_PLACEMENTS = fileURLToPath(new URL('./fast-placements.ts', import.meta.url));
const TURNED_LINK = fileURLToPath(new URL('./turned-link.ts', import.meta.url));
const FAST_SPARES = fileURLToPath(new URL('./fast-spares.ts', import.meta.url));
const FAST_ANSWERS = fileURLToPath(new URL('./fast-answers.ts', import.meta.url));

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

it.each([
  { route: 'through the proxy the standard variables name', proxied: true },
  { route: 'directly when no proxy variable is set', proxied: false },
])('places the release House names, its installer taken $route, with its adapters beside the one it runs, writing nothing into that one or its settings, and ends with a failure so its supervisor starts the new one, recording the restart planned', async ({ proxied }) => {
  const proxy = await startProxy();
  const hosted = await hostKit([{}], { tls: true, environment: proxied ? variables(proxy) : {} });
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
  const taken = hosted.house.requests.filter((request) => ['/kit-installer/bootstrap.json', '/kit-installer/connect-linux.sh'].includes(request.path));
  expect(taken.map((request) => [request.path, proxy.carried(request)])).toEqual([
    ['/kit-installer/bootstrap.json', proxied],
    ['/kit-installer/connect-linux.sh', proxied],
  ]);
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

it('ends for the release it placed though a turn is open, once the function that runs has ended and House has the result of the call, its bridges closed before it turns the link', async () => {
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
  ran(hosted, untilGone(hosted));
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  returned.resolve();
  await settle();
  await writeFile(join(hosted.home, 'script-ends'), '');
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

it('ends for a release whose process holders speak another interface where no AI of a chat runs, once the function that runs has ended', async () => {
  const hosted = await hostKit();
  await serveOtherInterface(hosted, await released(PLACED));
  ran(hosted, untilGone(hosted));

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await writeFile(join(hosted.home, 'script-ends'), '');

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

it('keeps running for a release whose process holders speak another interface while a turn waits on a question, though the Kit rests, and ends once that turn ended', async () => {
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
  hosted.call({ kind: 'answer', interaction_id, response: { action: 'accept', content: { size: 'small' } } });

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

it.each([
  ['load its service', 'resident --help', 'Library not loaded: libc++'],
  ['read Kit home', 'settings', 'kit.json in Kit home holds no JSON'],
])('answers with the reason and stays on its release, at its next start too, after it placed one that cannot %s here, and takes the next release', async (_unable, command, said) => {
  const hosted = await hostKit();
  await serveRelease(hosted, await releasedOnNode(PLACED, `failing at ${command}`, `[ "$*" != '${command}' ] || { echo '${said}' >&2; exit 1; }\n`));

  callUpdate(hosted, 'update-unable', PLACED);

  expect(await hosted.result('update-unable')).toEqual({ refused: `Kit ${PLACED} could not be placed: house ${command} fails there on this computer: ${said}` });
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  expect([await current(hosted), await waiting(hosted)]).toEqual([KIT_RELEASE, null]);

  await next(hosted);

  expect(alive(hosted.kit.pid)).toBe(true);
  expect(await current(hosted)).toBe(KIT_RELEASE);
  await serveRelease(hosted, await released(LATER));
  callUpdate(hosted, 'update-later', LATER);

  expect(await hosted.result('update-later')).toEqual({});
  expect(await hosted.kit.exited).toBe(1);
  expect(await current(hosted)).toBe(LATER);
});

it("names the error of a placed release whose own files do not load, not the lines Node.js prints after it", async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await runnable(PLACED, { without: 'src/refusals.ts' }));

  callUpdate(hosted, 'update-unable', PLACED);

  const { refused } = (await hosted.result('update-unable')) as { refused: string };
  expect(refused).toMatch(/^Kit \S+ could not be placed: house resident --help fails there on this computer: Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '\S+\/src\/refusals\.ts' imported from \S+$/u);
  expect([await current(hosted), await waiting(hosted)]).toEqual([KIT_RELEASE, null]);
});

it('stays on its release, at its next start too, where it is stopped while a release it places is tried', async () => {
  const hosted = await hostKit();
  const trying = join(hosted.home, 'trying');
  await serveRelease(hosted, await releasedOnNode(PLACED, 'waiting at its trial', `[ "$*" != 'resident --help' ] || { : > '${trying}'; exec sleep 60; }\n`));
  callUpdate(hosted, 'update-stopped', PLACED);
  await until(() => access(trying).then(() => true, () => false));

  await stopped(hosted);

  expect([await current(hosted), await waiting(hosted)]).toEqual([KIT_RELEASE, null]);

  await started(hosted);

  expect(alive(hosted.kit.pid)).toBe(true);
  expect([await current(hosted), await waiting(hosted)]).toEqual([KIT_RELEASE, null]);
});

it("runs a placed release's own commands before it turns the link to it, leaving the Kit's settings as they were", async () => {
  const hosted = await hostKit();
  const log = join(await temporaryHome(), 'ran');
  await serveRelease(hosted, await runnable(PLACED, { runs: `printf '%s %s\\n' "$(cat "$HOUSE_KIT_PREFIX/current")" "$*" >> '${log}'\n` }));
  const settings = await readFile(join(hosted.home, 'kit.json'), 'utf8');

  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.result('update-1')).toEqual({});
  expect((await readFile(log, 'utf8')).replaceAll(/ \S+\/house-main\.ts/gu, '')).toBe(`${KIT_RELEASE} resident --help\n${KIT_RELEASE} settings\n`);
  expect(await hosted.kit.exited).toBe(1);
  expect(await current(hosted)).toBe(PLACED);
  expect(await readFile(join(hosted.home, 'kit.json'), 'utf8')).toBe(settings);
});

it('turns the link at its next start where a kill ended the Kit before it ended for the release it placed, opening no Kit connection on the release before, so its supervisor starts the placed one', async () => {
  const hosted = await hostKit();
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

function untilGone(hosted: Hosted): string {
  return `while [ ! -e '${join(hosted.home, 'script-ends')}' ]; do sleep 0.05; done`;
}

function ran(hosted: Hosted, script: string): string {
  hosted.call({ kind: 'run_function', session_id: null, agent_id: null, script, input: null, terminal: false, time_cap: 60, output_cap: 65_536 });
  return lastCall();
}

interface Going {
  call: string;
  end(): Promise<void>;
}

const GOING: [string, (hosted: Hosted) => Promise<Going>][] = [
  [
    'an Environment function that runs',
    async (hosted) => {
      const call = ran(hosted, untilGone(hosted));
      await settle();
      return { call, end: () => writeFile(join(hosted.home, 'script-ends'), '') };
    },
  ],
  [
    'an open Web Wizard',
    async (hosted) => {
      hosted.call({ kind: 'run_wizard', session_id: null, agent_id: null, script: `echo open; ${untilGone(hosted)}` });
      const call = lastCall();
      hosted.connection.send({ type: 'wizard_size', wizard: call, cols: 80, rows: 24 });
      await until(() => hosted.connection.oneWayCalls.find((frame) => frame.type === 'wizard_output' && frame.wizard === call));
      return { call, end: () => writeFile(join(hosted.home, 'script-ends'), '') };
    },
  ],
  [
    'a sign-in to an AI',
    async (hosted) => {
      let holds = 0;
      hosted.house.route('POST', '/kit/secret-inputs/await', async () => {
        holds++;
        // House holds the page a tenth of a second each time, so the ceremony is seen holding.
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { body: { outcome: 'released', release: 'held' } };
      });
      hosted.call({ kind: 'sign_in', session_id: null, harness: 'codex-acp', ends_in: 600 });
      const call = lastCall();
      await until(() => holds > 0);
      return {
        call,
        end: async () => {
          await mkdir(join(hosted.home, 'device-login'), { recursive: true });
          await writeFile(join(hosted.home, 'device-login', 'codex-acp'), '');
        },
      };
    },
  ],
];

it.each(GOING)('ends for the release it placed only once %s has ended, and House has its result', async (_what, going) => {
  const hosted = await hostKit([{ harness: 'codex-acp' }]);
  await serveRelease(hosted, await released(PLACED));
  const { call, end } = await going(hosted);

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await end();

  expect(await hosted.kit.exited).toBe(1);
  expect(hosted.results.map((result) => idOf(result, 'call'))).toContain(call);
  expect(await current(hosted)).toBe(PLACED);
});

it('ends for the release it placed though what ran as it placed it still runs, once that has had as long as the install of an AI gets', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_SPARES] });
  await serveRelease(hosted, await released(PLACED));
  ran(hosted, 'sleep 60');
  await settle();

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);

  expect(await hosted.kit.exited).toBe(1);
  expect(await current(hosted)).toBe(PLACED);
});

it('waits for no function that started after nothing else held its restart', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(PLACED));
  ran(hosted, untilGone(hosted));
  await settle();
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  ran(hosted, 'sleep 60');
  await settle();

  await writeFile(join(hosted.home, 'script-ends'), '');

  expect(await hosted.kit.exited).toBe(1);
});

it('waits for no function where House refuses its wire', async () => {
  const hosted = await hostKit();
  ran(hosted, 'sleep 60');
  await settle();

  const { place } = await deployed(hosted);
  place();

  expect(await hosted.kit.exited).toBe(1);
});

it('gives House through the next Kit the result of a function that ended once House refused its wire, and names that run as it connects', async () => {
  const hosted = await hostKit();
  const call = ran(hosted, `${untilGone(hosted)}; echo done; exit 3`);
  await settle();
  const { place } = await deployed(hosted);
  let named = false;
  hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
    if (!named) return UNSTORED;
    hosted.results.push(request);
    return { body: {} };
  });
  await writeFile(join(hosted.home, 'script-ends'), '');
  await until(async () => (await readFile(join(hosted.home, 'call-results.json'), 'utf8').catch(() => '')).includes(call));
  const earlier = hosted.house.connections.length;
  place();

  await servedAgain(hosted);

  const next = await until(() => hosted.house.connections[earlier]);
  expect(await until(() => next.oneWayCalls.find((frame) => frame.type === 'function_runs'))).toEqual({ type: 'function_runs', runs: [{ run: call, typed: 0 }] });
  named = true;
  expect(await hosted.result(call)).toEqual({ exit_code: 3, output: 'done\n', cut: false });
  await until(async () => !(await readFile(join(hosted.home, 'call-results.json'), 'utf8')).includes(call));
});

const HELD_KILLS = fileURLToPath(new URL('./held-kills.ts', import.meta.url));
const STOPPING = { refused: 'The Kit is stopping. Run it again once it is back.' };

function returnedFor(hosted: Hosted, call: string) {
  return hosted.results.find((result) => idOf(result, 'call') === call);
}

it.each<[string, 'kill' | 'change_engine', unknown, unknown]>([
  ['that is killed', 'kill', { refused: 'the chat was killed' }, expect.objectContaining({ failed: 'killed' })],
  ['whose Engine changes', 'change_engine', { untaken: true }, expect.objectContaining({ engine_changed: true })],
])('waits for the process of a chat %s to end before it ends for the release it placed, and tells House the end of its turn and what became of the message queued behind it', async (_chat, kind, queued, end) => {
  const hosted = await hostKit([{}], { node: ['--import', HELD_KILLS] });
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);
  hosted.call({ kind: 'message', text: '/queued', first: false });
  const message = lastCall();
  ran(hosted, untilGone(hosted));
  await settle();
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  const held = join(accountOf(hosted.home), '.agents', 'house', 'held-kills');
  await mkdir(dirname(held), { recursive: true });
  await writeFile(held, '');

  hosted.call({ kind });
  await settle();
  await writeFile(join(hosted.home, 'script-ends'), '');
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await rm(held);

  expect(await hosted.kit.exited).toBe(1);
  expect(ended(hosted).map((turn) => turn.body)).toEqual([end]);
  expect(returnedFor(hosted, message)!.body).toMatchObject(queued as object);
});

it('returns no exit code for a function the restart cuts, though House leaves the close of its connection unanswered', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_SPARES] });
  await serveRelease(hosted, await released(PLACED));
  const call = ran(hosted, 'sleep 60');
  await settle();
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  hosted.connection.transport.pause();

  expect(await hosted.kit.exited).toBe(1);

  expect(returnedFor(hosted, call)).toBeUndefined();
});

it('ends an open Web Wizard the restart cuts as refused, in words that say why, with no exit code', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_SPARES] });
  await serveRelease(hosted, await released(PLACED));
  hosted.call({ kind: 'run_wizard', session_id: null, agent_id: null, script: 'echo open; sleep 60' });
  const wizard = lastCall();
  hosted.connection.send({ type: 'wizard_size', wizard, cols: 80, rows: 24 });
  await until(() => hosted.connection.oneWayCalls.find((frame) => frame.type === 'wizard_output' && frame.wizard === wizard));
  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.kit.exited).toBe(1);

  expect(returnedFor(hosted, wizard)!.body).toEqual({ call: wizard, ...STOPPING });
});

it('runs a function as usual once what ran as it placed a release has had its time, while something else still holds the restart', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_SPARES] });
  await serveRelease(hosted, await released(PLACED));
  const returned = Promise.withResolvers<void>();
  hosted.call({ kind: 'settings', skills: [] });
  const setting = lastCall();
  hosted.house.route('POST', '/kit/kit-calls/results/return', async (request) => {
    if (idOf(request, 'call') === setting) await returned.promise;
    hosted.results.push(request);
    return { body: {} };
  });
  ran(hosted, 'sleep 60');
  await settle();
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  // The fast spec clock gives what ran at the placement three seconds, so half a second more is past them.
  await new Promise((resolve) => setTimeout(resolve, 3_500));

  expect(await hosted.result(ran(hosted, 'true'))).toMatchObject({ exit_code: 0 });

  returned.resolve();
  expect(await hosted.kit.exited).toBe(1);
});

function wizard(hosted: Hosted, script: string): string {
  hosted.call({ kind: 'run_wizard', session_id: null, agent_id: null, script });
  const call = lastCall();
  hosted.connection.send({ type: 'wizard_size', wizard: call, cols: 80, rows: 24 });
  return call;
}

async function openWizard(hosted: Hosted): Promise<string> {
  const call = wizard(hosted, 'echo open; sleep 60');
  await until(() => hosted.connection.oneWayCalls.find((frame) => frame.type === 'wizard_output' && frame.wizard === call));
  return call;
}

// House takes its time over the answer to this call, and what the spec does meanwhile finds the Kit leaving.
function whileAnswering(hosted: Hosted, call: string, meanwhile: () => Promise<void>): void {
  hosted.house.route('POST', '/kit/kit-calls/results/return', async (request) => {
    if (idOf(request, 'call') === call) await meanwhile();
    hosted.results.push(request);
    return { body: {} };
  });
}

it('answers an open Web Wizard that it is stopping as its service stops it', async () => {
  const hosted = await hostKit();
  const open = await openWizard(hosted);

  await stopped(hosted);

  expect(returnedFor(hosted, open)!.body).toEqual({ call: open, ...STOPPING });
});

it('stops as soon as ever while House is out of reach, with a Web Wizard open and a function that runs', async () => {
  const hosted = await hostKit();
  await openWizard(hosted);
  ran(hosted, 'sleep 60');
  await settle();
  await hosted.house.leave();
  await settle();
  const asked = Date.now();

  await stopped(hosted);

  expect(Date.now() - asked).toBeLessThan(5_000);
});

it('gives the result of a function that ends by itself while the Kit is leaving', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_ANSWERS] });
  const open = await openWizard(hosted);
  const call = ran(hosted, `${untilGone(hosted)}; echo done`);
  await settle();
  whileAnswering(hosted, open, async () => {
    await writeFile(join(hosted.home, 'script-ends'), '');
    await until(() => returnedFor(hosted, call));
  });

  await stopped(hosted);

  expect(returnedFor(hosted, call)!.body).toMatchObject({ exit_code: 0, output: 'done\n' });
});

it('starts no function that had not started as the Kit left, and answers that it is stopping', async () => {
  const hosted = await hostKit();
  // The login shell takes two seconds, so the stop comes before the script starts.
  await writeFile(join(accountOf(hosted.home), '.profile'), 'sleep 2\n', { flag: 'a' });
  const started = join(hosted.home, 'started');
  const call = ran(hosted, `touch '${started}'`);
  await settle();

  await stopped(hosted);

  expect(returnedFor(hosted, call)!.body).toEqual({ call, ...STOPPING });
  await expect(access(started)).rejects.toThrow();
});

it('starts no function and no Web Wizard that arrives while it leaves, and answers each that it is stopping', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_ANSWERS] });
  const open = await openWizard(hosted);
  const started = join(hosted.home, 'started');
  const late: string[] = [];
  whileAnswering(hosted, open, async () => {
    late.push(ran(hosted, `touch '${started}'`), wizard(hosted, `touch '${started}'`));
    await until(() => late.every((call) => returnedFor(hosted, call)));
  });

  await stopped(hosted);

  expect(late.map((call) => returnedFor(hosted, call)!.body)).toEqual(late.map((call) => ({ call, ...STOPPING })));
  await expect(access(started)).rejects.toThrow();
});

it('holds its restart for an open Web Wizard no longer than for the install of an AI, where it waits for no open turn too', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_SPARES] });
  await serveOtherInterface(hosted, await released(PLACED));
  await opened(hosted);
  await openWizard(hosted);

  callUpdate(hosted, 'update-1', PLACED);

  expect(await hosted.kit.exited).toBe(1);
  expect(await current(hosted)).toBe(PLACED);
});

it('waits for a settings call it carries before it ends for the release it placed', async () => {
  const hosted = await hostKit();
  await serveRelease(hosted, await released(PLACED));
  const returned = Promise.withResolvers<void>();
  hosted.call({ kind: 'settings', skills: [] });
  const setting = lastCall();
  hosted.house.route('POST', '/kit/kit-calls/results/return', async (request) => {
    if (idOf(request, 'call') === setting) await returned.promise;
    hosted.results.push(request);
    return { body: {} };
  });

  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  returned.resolve();

  expect(await hosted.kit.exited).toBe(1);
  expect(returnedFor(hosted, setting)).toBeDefined();
});

it('waits for a change of a chat’s Engine that still hears its hung harness out before it ends for the release it placed', async () => {
  const hosted = await hostKit([{ harness: 'codex-acp' }]);
  await serveRelease(hosted, await released(PLACED));
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@say half\n@stall\n@gate never', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  await settle();
  ran(hosted, untilGone(hosted));
  await settle();
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});

  hosted.call({ kind: 'change_engine' });
  const change = lastCall();
  await writeFile(join(hosted.home, 'script-ends'), '');

  expect(await hosted.kit.exited).toBe(1);
  expect(returnedFor(hosted, change)).toBeDefined();
  expect(ended(hosted).map((turn) => turn.body)).toEqual([expect.objectContaining({ engine_changed: true })]);
});

// A turn holds the restart for a release whose process holders speak another interface, and the function starts while it does.
async function startedWhileATurnHolds(hosted: Hosted, script: string): Promise<string> {
  await serveOtherInterface(hosted, await released(PLACED));
  await opened(hosted);
  await turning(hosted);
  callUpdate(hosted, 'update-1', PLACED);
  expect(await hosted.result('update-1')).toEqual({});
  const call = ran(hosted, script);
  await settle();
  return call;
}

it('waits for a function that started while an open turn held its restart, once that turn has ended', async () => {
  const hosted = await hostKit();
  const call = await startedWhileATurnHolds(hosted, untilGone(hosted));

  await writeFile(join(hosted.home, 'go'), '');
  await until(() => ended(hosted)[0]);
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);
  await writeFile(join(hosted.home, 'script-ends'), '');

  expect(await hosted.kit.exited).toBe(1);
  expect(returnedFor(hosted, call)!.body).toMatchObject({ exit_code: 0 });
});

it('counts the time it gives a function from the moment nothing else holds its restart, however long a turn held it before', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_SPARES] });
  await startedWhileATurnHolds(hosted, 'sleep 60');
  // The fast spec clock gives a function three seconds, so half a second more is past them.
  await new Promise((resolve) => setTimeout(resolve, 3_500));

  await writeFile(join(hosted.home, 'go'), '');
  await until(() => ended(hosted)[0]);
  await settle();
  expect(alive(hosted.kit.pid)).toBe(true);

  expect(await hosted.kit.exited).toBe(1);
});

it('gives the result of a function that had ended by itself, and was still on its way to House, as its service stops it', async () => {
  const hosted = await hostKit([{}], { node: ['--import', FAST_ANSWERS] });
  let asked = 0;
  let call = '';
  hosted.house.route('POST', '/kit/kit-calls/results/return', (request) => {
    // Two seconds, so that the Kit's wait before it sends again is none that the spec's clock stretches.
    if (idOf(request, 'call') === call && asked++ === 0) return { status: 429, body: { error: { code: 'rate_limited', retry_after: 2, retry_at: '2026-10-09T00:00:02.000Z', retryable: true } } };
    hosted.results.push(request);
    return { body: {} };
  });
  call = ran(hosted, 'echo done');
  await until(() => asked > 0);

  await stopped(hosted);

  expect(returnedFor(hosted, call)!.body).toMatchObject({ exit_code: 0, output: 'done\n' });
});
