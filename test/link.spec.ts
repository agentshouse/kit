import { execFile } from 'node:child_process';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { KIT_RELEASE } from '../src/harnesses.ts';
import { until } from './double.ts';
import { bridgeOf, hostKit, opened, releasePrefix } from './environment.ts';
import { stop } from './kit.ts';
import { placing, runnable, serveRelease } from './release.ts';
import { ROOTED, supervision } from './supervision.ts';

const PLACED = '0.2.1-c000000000002';
const TURNED_LINK = fileURLToPath(new URL('./turned-link.ts', import.meta.url));

const SERVICE = `#!/bin/sh
case "$*" in
  *restart*)
    cat "$HOME/.agents/house/kit/current" > "$FAKE/at-restart"
    kill -TERM "$RUNNING"
    while kill -0 "$RUNNING" 2>/dev/null; do sleep 0.1; done
    "$HOME/.agents/house/bin/house" resident </dev/null >"$FAKE/next.log" 2>&1 &
    echo $! > "$FAKE/next"
    ;;
esac
`;

it('leaves the installed link on the release that runs when the install runs by hand beside it, until that Kit closed its bridges, and the restarted service runs the placed release', async () => {
  const hosted = await hostKit([{}], { node: ['--import', TURNED_LINK] });
  await opened(hosted);
  const bridge = await bridgeOf(hosted);
  const release = await runnable(PLACED);
  const script = await placing(release);
  await serveRelease(hosted, release, script);
  const service = await supervision();
  await service.systemd();
  await writeFile(join(service.fake, 'bin', 'systemctl'), SERVICE);
  await chmod(join(service.fake, 'bin', 'systemctl'), 0o755);
  await writeFile(script, (await readFile(script, 'utf8')).replace('SYSTEM_BIN=/usr/local/bin', `SYSTEM_BIN=${join(service.fake, 'usr-local-bin')}`));
  onTestFinished(async () => stop(Number(await readFile(join(service.fake, 'next'), 'utf8'))));

  const { stdout } = await promisify(execFile)('bash', [script, '--house', hosted.house.origin], {
    env: { ...process.env, HOME: hosted.environment.HOME, SHELL: '/bin/sh', ...service.environment, NODE_OPTIONS: ROOTED.join('='), RUNNING: String(hosted.kit.pid) },
  });

  expect(stdout.split('\n').at(-2)).toBe('Kit connected for Environment environment-one.');
  expect(await readFile(join(service.fake, 'at-restart'), 'utf8')).toBe(`${KIT_RELEASE}\n`);
  expect(JSON.parse(await readFile(join(releasePrefix(hosted.home), 'turned.json'), 'utf8'))).not.toContain(basename(bridge));
  expect(await readFile(join(releasePrefix(hosted.home), 'current'), 'utf8')).toBe(`${PLACED}\n`);
  await until(() => hosted.reports.find((report) => report.kit_release === PLACED));
});
