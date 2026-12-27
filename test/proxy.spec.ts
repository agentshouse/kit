import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { certificate, startHouse, startProxy, until, variables } from './double.ts';
import { appRemote, directed, hostKit, installHeld, opened, runs, userBin } from './environment.ts';
import { uploadTool } from './store.ts';
import type { Started } from './started.ts';

async function module() {
  vi.resetModules();
  return import('../src/proxy.ts');
}

afterEach(async () => {
  vi.unstubAllEnvs();
  (await module()).throughProxy();
});

it.each([
  { route: 'through the proxy the standard variables name', proxied: true },
  { route: 'directly when no proxy variable is set', proxied: false },
])('reaches House $route with the stream, an HTTPS call and a Git call', async ({ proxied }) => {
  const proxy = await startProxy();
  const hosted = await hostKit([{}], { tls: true, environment: proxied ? variables(proxy) : {} });
  const commit = 'a'.repeat(40);
  const credentials = appRemote(hosted.house, commit);
  const uploads = uploadTool(hosted.store, 64);
  hosted.tools.upload = (args) => uploads.answer(args);
  await writeFile(join(hosted.workingDirectory, 'report.txt'), 'quarterly numbers\n');
  await opened(hosted);

  directed(
    hosted,
    `@git ls-remote ${hosted.house.origin}/app/a_app.git\n@house upload {"file":"report.txt","path":"rooms/room/report.txt"}`,
  );
  const [git, upload] = await runs(hosted, 2);
  hosted.connection.close(1012, 'restart');
  await until(() => hosted.house.connections[1]);

  expect(git).toMatchObject({ status: 0, stdout: `${commit}\tHEAD\n${commit}\trefs/heads/main\n` });
  expect(credentials).toHaveLength(1);
  expect(upload).toMatchObject({ status: 0 });
  expect(hosted.store.requests.map((request) => [request.method, request.status])).toEqual([['PUT', 200]]);
  const reached = (path: string) =>
    hosted.house.requests.filter((received) => received.path === path).map((received) => proxy.carried(received));
  expect({
    stream: reached('/kit/stream'),
    call: [...new Set(reached('/'))],
    transfer: hosted.store.requests.map((request) => proxy.carried(request)),
    git: reached('/app/a_app.git/info/refs'),
  }).toEqual({ stream: [proxied, proxied], call: [proxied], transfer: [proxied], git: [proxied] });
  expect(hosted.house.requests.filter((received) => proxy.carried(received) !== proxied)).toEqual([]);
  expect(new Set(proxy.tunnels)).toEqual(new Set(proxied ? [new URL(hosted.house.origin).host, new URL(hosted.store.origin).host] : []));
});

it('starts every process, a harness install, a sign-in and a Session process, with the proxy variables', async () => {
  const proxy = await startProxy();
  const hosted = await hostKit([{}], { tls: true, environment: variables(proxy), prepare: (home) => rm(join(userBin(home), 'claude')) });
  await rm(await installHeld(hosted));
  hosted.call({ kind: 'sign_in', session_id: null, harness: 'codex-acp', ends_in: 600 });

  await opened(hosted, 'agent-session-1', 'agent-2');

  const started = await until(async () => {
    const entries = (await readFile(join(hosted.home, 'started.log'), 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Started);
    const names = new Set(entries.map((entry) => entry.name));
    return ['curl', 'device-login', 'adapter'].every((name) => names.has(name)) ? entries : undefined;
  });
  expect(started.filter((entry) => entry.proxy.sort().join(' ') !== 'HTTPS_PROXY HTTP_PROXY http_proxy https_proxy')).toEqual([]);
  expect(proxy.tunnels).not.toEqual([]);
});

it("keeps the proxy variables for every process it starts, bypassing them only for the Kit's own loopback bridge", async () => {
  const proxies = variables(await startProxy());
  for (const [name, value] of Object.entries(proxies)) vi.stubEnv(name, value);
  vi.stubEnv('NO_PROXY', 'intranet.example');
  const { childEnvironment } = await module();
  expect(childEnvironment()).toMatchObject({
    ...proxies,
    NO_PROXY: 'intranet.example,127.0.0.1,localhost,::1',
    no_proxy: 'intranet.example,127.0.0.1,localhost,::1',
  });
});

it('calls House through the proxy the variables name', async () => {
  const proxy = await startProxy();
  const house = await startHouse(certificate());
  for (const [name, value] of Object.entries(variables(proxy))) vi.stubEnv(name, value);

  (await module()).throughProxy();
  await fetch(`${house.origin}/answer`).catch(() => undefined);

  expect(proxy.tunnels).toEqual([new URL(house.origin).host]);
});
