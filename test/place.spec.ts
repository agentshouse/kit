import { execFile, spawnSync } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { HARNESSES, adapterArchive } from '../src/harnesses.ts';
import { accountOf, temporaryHome } from './kit.ts';
import { ADAPTED, placing, released, releasedOnNode, served, sha256 } from './release.ts';

interface Served {
  origin: string;
  requests: string[];
}

async function building(files: Record<string, Buffer>, secure?: { key: Buffer; cert: Buffer }): Promise<Served> {
  const requests: string[] = [];
  const answer = (request: IncomingMessage, response: ServerResponse) => {
    requests.push(request.url!);
    const bytes = files[request.url!.replace('/kit-installer/', '')];
    if (bytes === undefined) response.writeHead(404).end();
    else response.writeHead(200, { 'Content-Length': bytes.length }).end(bytes);
  };
  const server = secure === undefined ? createHttpServer(answer) : createHttpsServer(secure, answer);
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  onTestFinished(() => new Promise<void>((closed) => server.close(() => closed())));
  const { port } = server.address() as AddressInfo;
  return { origin: `${secure === undefined ? 'http' : 'https'}://127.0.0.1:${port}`, requests };
}

function place(script: string, house: string, prefix: string, added: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((settled) =>
    execFile('bash', [script, '--house', house, '--place', prefix], { encoding: 'utf8', env: { ...process.env, ...added } }, (error, stdout, stderr) =>
      settled({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr }),
    ),
  );
}

function started(prefix: string, command = 'house') {
  return spawnSync(join(prefix, 'bin', command), ['status'], { encoding: 'utf8', env: { PATH: process.env.PATH! } }).stdout;
}

const TURNS_LINK = { HOUSE_KIT_TURNS_LINK: '1' };

async function recorded(prefix: string): Promise<Record<'current' | 'placed', string | null>> {
  const read = (name: string) => readFile(join(prefix, name), 'utf8').then((text) => text.trim(), () => null);
  return { current: await read('current'), placed: await read('placed') };
}

async function snapshot(directory: string): Promise<string[]> {
  const entries: string[] = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const found = await lstat(path);
    entries.push(`${path} ${found.mtimeMs} ${found.isFile() ? sha256(await readFile(path)) : ''}`);
  }
  return entries.sort();
}

it('places a release in a directory of its own beside the launchers that start it, and places it again only when another release runs', async () => {
  const one = await released('0.2.1-c000000000001');
  const house = await building(served(one));
  const prefix = join(await temporaryHome(), 'house-kit');

  const ran = await place(await placing(one), house.origin, prefix);

  expect(ran).toEqual({ status: 0, stdout: `Downloading House’s program ${one.version} and its own Node.js from ${house.origin}.\n`, stderr: '' });
  expect(await readFile(join(prefix, 'current'), 'utf8')).toBe(`${one.version}\n`);
  expect((await readdir(prefix)).sort()).toEqual(['bin', 'current', 'releases']);
  expect(await readdir(join(prefix, 'bin'))).toEqual(['house']);
  expect(started(prefix)).toBe(`${prefix}/releases/${one.version}/bin/node|// house ${one.version}|status|1|${prefix}\n`);
  for (const kind of ADAPTED) {
    const adapter = join(prefix, 'releases', one.version, 'adapters', kind, 'node_modules', '.bin', HARNESSES[kind]!.adapter!.bin);
    expect(spawnSync(adapter, { encoding: 'utf8' }).stdout).toBe(`${adapterArchive(kind)}\n`);
  }
  house.requests.length = 0;

  expect(await place(await placing(one), house.origin, prefix)).toEqual({ status: 0, stdout: '', stderr: '' });
  expect(house.requests).toEqual([]);
});

it('places a newer release beside the one that runs without writing into its directory, and keeps that one until a later placement', async () => {
  const [one, two, three] = await Promise.all(['0.2.1-c000000000001', '0.2.1-c000000000002', '0.2.1-c000000000003'].map(released));
  const house = await building(served(one!, two!, three!));
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one!), house.origin, prefix)).toMatchObject({ status: 0 });
  const running = join(prefix, 'releases', one!.version);
  const before = await snapshot(running);
  spawnSync('chmod', ['-R', 'a-w', running]);
  onTestFinished(() => void spawnSync('chmod', ['-R', 'u+w', running]));

  expect(await place(await placing(two!), house.origin, prefix)).toMatchObject({ status: 0, stderr: '' });

  expect(await snapshot(running)).toEqual(before);
  expect(started(prefix)).toBe(`${prefix}/releases/${two!.version}/bin/node|// house ${two!.version}|status|1|${prefix}\n`);
  spawnSync('chmod', ['-R', 'u+w', running]);
  expect(await place(await placing(three!), house.origin, prefix)).toMatchObject({ status: 0, stderr: '' });
  expect((await readdir(join(prefix, 'releases'))).sort()).toEqual([two!.version, three!.version]);
  expect(started(prefix)).toBe(`${prefix}/releases/${three!.version}/bin/node|// house ${three!.version}|status|1|${prefix}\n`);
});

it('keeps a release a process holder runs from through each placement, and removes it at the next one once none does', async () => {
  const [one, two, three, four] = await Promise.all(['0.2.1-c000000000001', '0.2.1-c000000000002', '0.2.1-c000000000003', '0.2.1-c000000000004'].map(released));
  const house = await building(served(one!, two!, three!, four!));
  const home = await temporaryHome();
  const prefix = join(home, 'kit');
  const placed = async (release: typeof one) => {
    expect(await place(await placing(release!), house.origin, prefix, { HOME: accountOf(home) })).toMatchObject({ status: 0, stderr: '' });
    return (await readdir(join(prefix, 'releases'))).sort();
  };
  const holders = join(home, 'process-holders', one!.version);
  await mkdir(holders, { recursive: true });
  await writeFile(join(holders, 'held.log'), '');
  await placed(one);
  await placed(two);

  expect(await placed(three)).toEqual([one!.version, two!.version, three!.version]);
  await rm(join(holders, 'held.log'));

  expect(await placed(four)).toEqual([three!.version, four!.version]);
});

it('leaves the launcher starting the release that runs and records the one it placed where the Kit that places it turns the link itself, and turns the link at once for a Kit that does not', async () => {
  const [one, two] = await Promise.all(['0.2.1-c000000000001', '0.2.1-c000000000002'].map(released));
  const house = await building(served(one!, two!));
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one!), house.origin, prefix, TURNS_LINK)).toMatchObject({ status: 0 });
  expect(await recorded(prefix)).toEqual({ current: one!.version, placed: null });

  expect(await place(await placing(two!), house.origin, prefix, TURNS_LINK)).toMatchObject({ status: 0, stderr: '' });

  expect(await recorded(prefix)).toEqual({ current: one!.version, placed: two!.version });
  expect(started(prefix)).toBe(`${prefix}/releases/${one!.version}/bin/node|// house ${one!.version}|status|1|${prefix}\n`);
  expect((await readdir(join(prefix, 'releases'))).sort()).toEqual([one!.version, two!.version]);

  expect(await place(await placing(two!), house.origin, prefix)).toMatchObject({ status: 0, stderr: '' });

  expect(await recorded(prefix)).toEqual({ current: two!.version, placed: null });
  expect(started(prefix)).toBe(`${prefix}/releases/${two!.version}/bin/node|// house ${two!.version}|status|1|${prefix}\n`);
});

it('forgets a release that waits for the Kit to turn the link once the release that runs is placed again, removing it', async () => {
  const [one, two] = await Promise.all(['0.2.1-c000000000001', '0.2.1-c000000000002'].map(released));
  const house = await building(served(one!, two!));
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one!), house.origin, prefix)).toMatchObject({ status: 0 });
  expect(await place(await placing(two!), house.origin, prefix, TURNS_LINK)).toMatchObject({ status: 0 });

  expect(await place(await placing(one!), house.origin, prefix, TURNS_LINK)).toMatchObject({ status: 0, stderr: '' });

  expect(await recorded(prefix)).toEqual({ current: one!.version, placed: null });
  expect(await readdir(join(prefix, 'releases'))).toEqual([one!.version]);
});

it("starts house from an earlier release's kit launcher, saying it was started as kit, once a release with no kit command is placed beside it", async () => {
  const [one, two] = await Promise.all(['0.2.1-c000000000001', '0.2.1-c000000000002'].map(released));
  const house = await building(served(one!, two!));
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one!), house.origin, prefix)).toMatchObject({ status: 0 });
  await writeFile(
    join(prefix, 'bin', 'kit'),
    `#!/bin/sh\nprefix='${prefix}'\nread -r release < "$prefix/current"\nexport NODE_USE_SYSTEM_CA=1 HOUSE_KIT_PREFIX="$prefix"\nPATH="$prefix/releases/$release/bin:$PATH" exec "$prefix/releases/$release/bin/kit" "$@"\n`,
    { mode: 0o755 },
  );

  expect(await place(await placing(two!), house.origin, prefix)).toMatchObject({ status: 0, stderr: '' });

  expect(started(prefix, 'kit')).toBe(`${prefix}/releases/${two!.version}/bin/node|// house ${two!.version}|status|1|${prefix}|kit\n`);
  expect(started(prefix)).toBe(`${prefix}/releases/${two!.version}/bin/node|// house ${two!.version}|status|1|${prefix}\n`);
  const launcher = await stat(join(prefix, 'bin', 'kit'));
  expect(await place(await placing(two!), house.origin, prefix)).toEqual({ status: 0, stdout: '', stderr: '' });
  expect((await stat(join(prefix, 'bin', 'kit'))).mtimeMs).toBe(launcher.mtimeMs);
});

it('places a newer release on the Node.js the running release holds while the release pins the same Node.js, downloading only the Kit and its adapters', async () => {
  const one = await released('0.2.1-c000000000001');
  const two = await released('0.2.1-c000000000002');
  const house = await building(served(one, two));
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one), house.origin, prefix)).toMatchObject({ status: 0 });
  house.requests.length = 0;

  const ran = await place(await placing(two), house.origin, prefix);

  expect(ran).toEqual({ status: 0, stdout: `Downloading Kit ${two.version} from ${house.origin}.\n`, stderr: '' });
  expect(house.requests).toEqual([`/kit-installer/kit-${two.version}.tar.gz`, ...ADAPTED.map((kind) => `/kit-installer/${adapterArchive(kind)}`)]);
  expect(started(prefix)).toBe(`${prefix}/releases/${two.version}/bin/node|// house ${two.version}|status|1|${prefix}\n`);
});

it('downloads Node.js again for a newer release that pins another Node.js than the running release holds', async () => {
  const one = await released('0.2.1-c000000000001');
  const two = await releasedOnNode('0.2.1-c000000000002', 'rebuilt');
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one), (await building(served(one))).origin, prefix)).toMatchObject({ status: 0 });
  const house = await building(served(two));

  const ran = await place(await placing(two), house.origin, prefix);

  expect(ran).toEqual({ status: 0, stdout: `Downloading House’s program ${two.version} and its own Node.js from ${house.origin}.\n`, stderr: '' });
  expect(house.requests[0]).toBe('/kit-installer/node-v24.22.1-linux-x64.tar.gz');
  expect(await readFile(join(prefix, 'releases', two.version, 'bin', 'node'), 'utf8')).toContain('rebuilt');
});

it.each([
  ['a Kit archive that does not match its digest', 'kit_bootstrap_refused: the Kit download does not match its pinned checksum\n', true],
  ['a Building that does not serve the Kit archive', 'kit_bootstrap_refused: Kit could not be downloaded from %s\n', false],
] as const)('leaves the running release and its launchers as they were after %s', async (_name, refusal, servesTwo) => {
  const [one, two] = await Promise.all(['0.2.1-c000000000001', '0.2.1-c000000000002'].map(released));
  const house = await building(servesTwo ? served(one!, two!) : served(one!));
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one!), house.origin, prefix)).toMatchObject({ status: 0 });

  const ran = await place(await placing(two!, servesTwo ? sha256(Buffer.from('another archive')) : sha256(two!.kit)), house.origin, prefix);

  expect(ran.status).toBe(1);
  expect(ran.stderr).toContain(refusal.replace('%s', house.origin));
  expect(await readFile(join(prefix, 'current'), 'utf8')).toBe(`${one!.version}\n`);
  expect(await readdir(join(prefix, 'releases'))).toEqual([one!.version]);
  expect(started(prefix)).toBe(`${prefix}/releases/${one!.version}/bin/node|// house ${one!.version}|status|1|${prefix}\n`);
});

it('leaves the running release and its launchers as they were after an adapter archive that does not match its digest', async () => {
  const [one, two] = await Promise.all(['0.2.1-c000000000001', '0.2.1-c000000000002'].map(released));
  const house = await building(served(one!, two!));
  const prefix = join(await temporaryHome(), 'house-kit');
  expect(await place(await placing(one!), house.origin, prefix)).toMatchObject({ status: 0 });
  const [mismatched] = ADAPTED;

  const ran = await place(
    await placing(two!, sha256(two!.kit), (kind) => (kind === mismatched ? sha256(Buffer.from('another archive')) : sha256(two!.adapters[kind]!))),
    house.origin,
    prefix,
  );

  expect(ran.status).toBe(1);
  expect(ran.stderr).toContain(`kit_bootstrap_refused: the ${adapterArchive(mismatched!)} download does not match its pinned checksum\n`);
  expect(await readFile(join(prefix, 'current'), 'utf8')).toBe(`${one!.version}\n`);
  expect(await readdir(join(prefix, 'releases'))).toEqual([one!.version]);
  expect(started(prefix)).toBe(`${prefix}/releases/${one!.version}/bin/node|// house ${one!.version}|status|1|${prefix}\n`);
});

it("downloads through the authorities NODE_EXTRA_CA_CERTS names beside the computer's own, as a container's Kit trusts them", async () => {
  const work = await temporaryHome();
  const made = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(work, 'key.pem'), '-out', join(work, 'certificate.pem'),
  ]);
  expect(made.status).toBe(0);
  const one = await released('0.2.1-c000000000001');
  const house = await building(served(one), { key: await readFile(join(work, 'key.pem')), cert: await readFile(join(work, 'certificate.pem')) });
  const script = await placing(one);

  const untrusted = await place(script, house.origin, join(work, 'untrusted'));
  const trusted = await place(script, house.origin, join(work, 'trusted'), { NODE_EXTRA_CA_CERTS: join(work, 'certificate.pem') });

  expect(untrusted).toMatchObject({ status: 1, stderr: expect.stringContaining(`kit_bootstrap_refused: Node.js could not be downloaded from ${house.origin}\n`) });
  expect(trusted).toMatchObject({ status: 0, stderr: '' });
  expect(await readFile(join(work, 'trusted', 'current'), 'utf8')).toBe(`${one.version}\n`);
});
