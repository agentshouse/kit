import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { KIT_RELEASE } from '../src/harnesses.ts';
import { until } from './double.ts';
import { hostKit, macOS } from './environment.ts';
import { accountOf, runKit, temporaryHome } from './kit.ts';
import { ROOTED, supervision, type Supervision } from './supervision.ts';

const SIGNAL_ENDS_CLEAN = 'Restart=on-failure\nRestartSec=5\nDelegate=yes\nOOMPolicy=continue';
const ENDS_WHAT_KIT_STARTED = 'Restart=always\nRestartPreventExitStatus=0\nRestartSec=5\nOOMPolicy=continue';
const ENDS_KIT_ALONE = 'Restart=always\nRestartPreventExitStatus=0\nRestartSec=5\nKillMode=process\nOOMPolicy=continue';

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

function unitWith(home: string, service: string): string {
  return `[Unit]\nDescription=Kit\n\n[Service]\nExecStart="${join(home, 'bin', 'house')}" resident\n${service}\n\n[Install]\nWantedBy=default.target\n`;
}

function reloads(tools: Supervision): string[] {
  return tools.calls('systemctl').filter((call) => call === '--user daemon-reload');
}

async function linux(service: string, marks: string[] = []) {
  const tools = await supervision();
  await tools.systemd();
  for (const mark of marks) await tools.mark(mark);
  const home = await temporaryHome();
  const unit = join(accountOf(home), '.config', 'systemd', 'user', 'house-kit.service');
  let placed = 0;
  const hosted = await hostKit([], {
    home,
    skills: [],
    node: ROOTED,
    environment: { ...tools.environment, XDG_CONFIG_HOME: join(accountOf(home), '.config') },
    prepare: async () => {
      await put(unit, unitWith(home, service));
      placed = (await stat(unit)).mtimeMs;
    },
  });
  expect(await until(() => hosted.reports[0])).toMatchObject({ kit_release: KIT_RELEASE });
  return { tools, home, unit, hosted, placed };
}

it.each([
  ['a Kit a signal ended stays stopped', SIGNAL_ENDS_CLEAN],
  ['the end of Kit ends every process it started', ENDS_WHAT_KIT_STARTED],
])("rewrites a Linux unit an earlier release wrote, under which %s, at the release's first start, has systemd read it once, and keeps it at the start that follows", async (_under, service) => {
  const { tools, home, unit, hosted } = await linux(service);

  expect(await readFile(unit, 'utf8')).toBe(unitWith(home, ENDS_KIT_ALONE));
  expect(reloads(tools)).toEqual(['--user daemon-reload']);
  const written = await stat(unit);

  await hosted.restart();

  expect(reloads(tools)).toEqual(['--user daemon-reload']);
  expect((await stat(unit)).mtimeMs).toBe(written.mtimeMs);
});

it('has systemd read a current unit it has not read yet, as after a start whose reload failed, once, and writes nothing', async () => {
  const { tools, unit, hosted, placed } = await linux(ENDS_KIT_ALONE, ['unread']);

  expect(reloads(tools)).toEqual(['--user daemon-reload']);

  await hosted.restart();

  expect(reloads(tools)).toEqual(['--user daemon-reload']);
  expect((await stat(unit)).mtimeMs).toBe(placed);
});

it("reloads a Mac's LaunchAgent an earlier release wrote otherwise at the release's first start, and keeps it at the start that follows", async () => {
  const tools = await supervision();
  const home = await temporaryHome();
  const agent = join(accountOf(home), 'Library', 'LaunchAgents', 'house-kit.plist');
  await put(
    agent,
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>Label</key>\n\t<string>house-kit</string>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>${join(home, 'bin', 'house')}</string>\n\t\t<string>resident</string>\n\t</array>\n</dict>\n</plist>\n`,
  );
  await put(join(home, 'credential.json'), JSON.stringify({ house: 'https://agents.house', environment: 'environment-one', credential: 'ahk_held' }));
  const launchd = await tools.bootingOut();
  const mac = await macOS(home);
  const environment = { ...mac, PATH: `${launchd}:${mac.PATH}`, FAKE: tools.fake };

  const first = runKit(['resident'], { HOME: accountOf(home), ...environment });

  expect(await first.exited).toBe(null);
  const target = `gui/${process.getuid!()}`;
  expect(await until(() => tools.calls('launchctl').length === 2 && tools.calls('launchctl'))).toEqual([`bootout ${target}/house-kit`, `bootstrap ${target} ${agent}`]);
  expect(await readFile(agent, 'utf8')).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  expect(await readFile(agent, 'utf8')).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>30<\/integer>/);
  const written = await stat(agent);

  const hosted = await hostKit([], { home, skills: [], environment });

  expect(await until(() => hosted.reports[0])).toMatchObject({ kit_release: KIT_RELEASE });
  expect(tools.calls('launchctl')).toHaveLength(2);
  expect((await stat(agent)).mtimeMs).toBe(written.mtimeMs);
});

function logLine(index: number): string {
  return `kit: ${String(index).padStart(10, '0')} ${'.'.repeat(111)}\n`;
}

it("keeps only the newest whole lines within five megabytes of a Mac's kit.log past ten megabytes at the resident's start, in the file launchd appends to, and keeps a kit.log of ten megabytes whole at the start that follows", async () => {
  const home = await temporaryHome();
  const log = join(home, 'kit.log');
  const lines = Array.from({ length: 90_000 }, (_, index) => logLine(index));
  await writeFile(log, lines.join(''));
  const launchd = await open(log, 'a');
  onTestFinished(() => launchd.close());

  const hosted = await hostKit([], { home, skills: [], environment: await macOS(home) });

  const kept = lines.slice(-Math.floor(5_000_000 / 128)).join('');
  expect((await stat(log)).size).toBe(kept.length);
  expect(await readFile(log, 'utf8') === kept, 'kit.log holds the newest whole lines').toBe(true);

  const later = Array.from({ length: (10_000_000 - kept.length) / 128 }, (_, index) => logLine(90_000 + index)).join('');
  await launchd.write(later);
  const appended = await stat(log);
  expect(appended.size).toBe(10_000_000);

  await hosted.restart();

  expect((await stat(log)).mtimeMs).toBe(appended.mtimeMs);
  expect(await readFile(log, 'utf8') === kept + later, 'kit.log holds the lines launchd appended after the start').toBe(true);
});
