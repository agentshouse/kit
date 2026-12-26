import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { connect, type NetConnectOpts } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { HARNESSES, adapterArchive } from '../src/harnesses.ts';
import { HOLDER_INTERFACE } from '../src/holder-interface.ts';
import type { HandedOver } from '../src/planned-restart.ts';
import { placeAdapter } from './adapters.ts';
import type { Hosted } from './environment.ts';
import { record, started } from './holders.ts';
import { temporaryHome } from './kit.ts';

const LINUX = fileURLToPath(new URL('../bin/connect-linux.sh', import.meta.url));
const KIT = fileURLToPath(new URL('..', import.meta.url));

export const PLACED = '0.2.1-c000000000002';

export const ADAPTED = Object.keys(HARNESSES).filter((kind) => HARNESSES[kind]!.adapter !== null);

export interface Released {
  version: string;
  kit: Buffer;
  node: Buffer;
  adapters: Record<string, Buffer>;
}

const archives = new Map<string, Promise<Buffer>>();

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function packed(directory: string, ...entries: string[]): Buffer {
  return spawnSync('tar', ['-czf', '-', '-C', directory, ...entries]).stdout;
}

function archive(name: string, make: (work: string) => Promise<Buffer>): Promise<Buffer> {
  if (!archives.has(name)) archives.set(name, temporaryHome().then(make));
  return archives.get(name)!;
}

export function released(version: string): Promise<Released> {
  return releasedOnNode(version, 'official');
}

export async function releasedOnNode(version: string, nodeBuild: string, runs = ''): Promise<Released> {
  const node = archive(`node ${nodeBuild}`, async (work) => {
    await mkdir(join(work, 'node-v24.22.1-linux-x64', 'bin'), { recursive: true });
    await writeFile(
      join(work, 'node-v24.22.1-linux-x64', 'bin', 'node'),
      `#!/bin/sh\n# Node.js ${nodeBuild} build\nkit=$(sed -n 2p "$1")\nshift\n${runs}printf '%s|%s|%s|%s|%s%s\\n' "$0" "$kit" "$*" "$NODE_USE_SYSTEM_CA" "$HOUSE_KIT_PREFIX" "\${HOUSE_KIT_COMMAND:+|$HOUSE_KIT_COMMAND}"\n`,
      { mode: 0o755 },
    );
    return packed(work, 'node-v24.22.1-linux-x64');
  });
  const tree = join(await temporaryHome(), 'kit');
  const dist = join(tree, 'lib', 'node_modules', '@agentshouse', 'kit', 'dist');
  await mkdir(dist, { recursive: true });
  await mkdir(join(tree, 'bin'));
  await writeFile(join(dist, 'house-main.js'), `#!/usr/bin/env node\n// house ${version}\n`, { mode: 0o755 });
  await symlink('../lib/node_modules/@agentshouse/kit/dist/house-main.js', join(tree, 'bin', 'house'));
  const adapters: Record<string, Buffer> = {};
  for (const kind of ADAPTED) {
    adapters[kind] = await archive(`adapter ${kind}`, async (work) => {
      await mkdir(join(work, 'node_modules', '.bin'), { recursive: true });
      await writeFile(join(work, 'node_modules', '.bin', HARNESSES[kind]!.adapter!.bin), `#!/bin/sh\necho ${adapterArchive(kind)}\n`, { mode: 0o755 });
      return packed(work, 'node_modules');
    });
  }
  return { version, kit: packed(tree, 'lib', 'bin'), node: await node, adapters };
}

export async function runnable(version: string, { runs = '', without }: { runs?: string; without?: string } = {}): Promise<Released> {
  const work = await temporaryHome();
  const node = join(work, 'node-v24.22.1-linux-x64');
  await mkdir(join(node, 'bin'), { recursive: true });
  await writeFile(join(node, 'bin', 'node'), `#!/bin/sh\n${runs}exec ${process.execPath} "$@"\n`, { mode: 0o755 });
  const source = join(work, 'kit', 'lib', 'kit');
  await mkdir(source, { recursive: true });
  await mkdir(join(work, 'kit', 'bin'));
  await cp(join(KIT, 'src'), join(source, 'src'), { recursive: true });
  if (without !== undefined) await rm(join(source, without));
  await symlink(join(KIT, 'node_modules'), join(source, 'node_modules'));
  const manifest = JSON.parse(await readFile(join(KIT, 'package.json'), 'utf8')) as { peerDependencies: Record<string, string> };
  await writeFile(join(source, 'package.json'), JSON.stringify({ ...manifest, version }));
  await writeFile(join(work, 'kit', 'bin', 'house'), '#!/bin/sh\nexec node "${0%/bin/house}/lib/kit/src/house-main.ts" "$@"\n', { mode: 0o755 });
  const adapters: Record<string, Buffer> = {};
  for (const kind of ADAPTED) {
    placeAdapter(join(work, kind), kind, manifest.peerDependencies[HARNESSES[kind]!.adapter!.package]!);
    adapters[kind] = packed(join(work, kind), 'node_modules');
  }
  return { version, kit: packed(join(work, 'kit'), 'lib', 'bin'), node: packed(work, 'node-v24.22.1-linux-x64'), adapters };
}

export async function placing(release: Released, kitSha256 = sha256(release.kit), adapterSha256 = (kind: string) => sha256(release.adapters[kind]!)): Promise<string> {
  const script = join(await temporaryHome(), 'connect-linux.sh');
  await writeFile(
    script,
    (await readFile(LINUX, 'utf8'))
      .replace('__KIT_RELEASE__', release.version)
      .replace('__KIT_SHA256__', kitSha256)
      .replace('__ADAPTERS__', ADAPTED.map((kind) => `${adapterArchive(kind)}=${adapterSha256(kind)}`).join(' '))
      .replace(/NODE_SHA256=[0-9a-f]{64}/g, `NODE_SHA256=${sha256(release.node)}`)
      .replace(/NODE_BYTES=\d+/g, `NODE_BYTES=${release.node.length}`),
  );
  return script;
}

export function served(...releases: Released[]): Record<string, Buffer> {
  return Object.fromEntries(
    releases.flatMap((release) => [
      [`kit-${release.version}.tar.gz`, release.kit],
      ['node-v24.22.1-linux-x64.tar.gz', release.node],
      ['node-v24.22.1-linux-arm64.tar.gz', release.node],
      ...ADAPTED.map((kind) => [adapterArchive(kind), release.adapters[kind]!] as const),
    ]),
  );
}

export interface ServedBuilding {
  answers: boolean;
  asked: () => Promise<void>;
}

export async function serveRelease(hosted: Hosted, release: Released, installer?: string, holderInterface: number | null = HOLDER_INTERFACE): Promise<ServedBuilding> {
  const files: Record<string, Buffer> = { ...served(release), 'connect-linux.sh': await readFile(installer ?? (await placing(release))) };
  const manifest = {
    schemaVersion: 3,
    version: release.version,
    ...(holderInterface === null ? {} : { holderInterface }),
    hosts: { linux: 'connect-linux.sh', macos: 'connect-linux.sh', windows: 'connect-windows.ps1' },
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, { sha256: sha256(bytes) }])),
  };
  const building: ServedBuilding = { answers: true, asked: async () => undefined };
  hosted.house.route('GET', '/kit-installer/:name', async ({ params }) => {
    await building.asked();
    if (!building.answers) return { drop: true };
    if (params.name === 'bootstrap.json') return { body: manifest };
    const bytes = files[params.name!];
    if (bytes === undefined) return { status: 404, body: { error: { code: 'not_found', retryable: false } } };
    return { bytes: { type: 'application/octet-stream', content: bytes } };
  });
  return building;
}

export function serveOtherInterface(hosted: Hosted, release: Released): Promise<ServedBuilding> {
  return serveRelease(hosted, release, undefined, HOLDER_INTERFACE + 1);
}

export function callUpdate(hosted: Hosted, id: string, release: string): void {
  hosted.house.connections.findLast((connection) => connection.transport.readyState === connection.transport.OPEN)!.send({
    type: 'input',
    input_id: id,
    kind: 'update',
    session_id: null,
    agent_id: null,
    harness_session_id: null,
    release,
  });
}

function listened(at: NetConnectOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(at, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

export interface LeftBehind {
  handed: HandedOver[];
  connected: boolean;
  bridges: boolean[];
  remotes: boolean[];
}

async function leftBehind({ home, house }: Hosted): Promise<LeftBehind> {
  const handed = record(home);
  const { transport } = house.connections.at(-1)!;
  return {
    handed,
    connected: transport.readyState === transport.OPEN,
    bridges: await Promise.all(handed.map(({ bridge }) => listened({ path: bridge }))),
    remotes: await Promise.all(handed.map(({ git_port }) => listened({ port: git_port, host: '127.0.0.1' }))),
  };
}

export interface Deployed {
  building: ServedBuilding;
  left: LeftBehind;
  place(): void;
}

export async function deployed(hosted: Hosted, refusal: () => unknown = () => hosted.connection.close(1012, 'deploy'), answers = true): Promise<Deployed> {
  const building = await serveRelease(hosted, await released(PLACED));
  building.answers = answers;
  const placement = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<LeftBehind>();
  building.asked = () => {
    leftBehind(hosted).then(asked.resolve, asked.reject);
    return placement.promise;
  };
  hosted.house.refuseKit({ status: 426, body: { error: { code: 'kit_update_required', retryable: false, release: PLACED, commands: {} } } });
  await refusal();
  return { building, left: await asked.promise, place: placement.resolve };
}

export async function servedAgain(hosted: Hosted): Promise<void> {
  expect(await hosted.kit.exited).toBe(1);
  hosted.house.refuseKit(null);
  await started(hosted);
}
