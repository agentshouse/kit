import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { restart } from './end.ts';
import { KIT_RELEASE } from './harnesses.ts';
import { earlierPrefix, oneFolder } from './home.ts';
import { quoted } from './shell.ts';

const SERVICE = 'house-kit';
const UNIT = `${SERVICE}.service`;
// launchctl, loginctl and systemctl answer at once and lingering starts the account's service manager within a second, so ten seconds only bound a stuck one.
const MANAGER_MS = 10_000;
// The service manager lingering starts answers within a second, so a check every tenth of a second starts Kit as soon as it does.
const MANAGER_CHECK_MS = 100;
// A Kit that ended any way but by its own exit 0, a signal included, restarts after five seconds, back soon without spinning on a failure that repeats; a Kit that ended itself stays stopped.
const RESTART_SECONDS = 5;
// A Mac's LaunchAgent is reloaded by a process of its own, which ends this one within moments; a minute bounds a reload that never comes.
const RELOAD_MS = 60_000;
// launchd appends every line Kit writes to kit.log and trims nothing; ten megabytes keep far more of Kit's recent lines than reading a failure needs and take no notable room on a Mac.
const LOG_BYTES = 10_000_000;

export function userUnit(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', UNIT);
}

export function launchAgent(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${SERVICE}.plist`);
}

export function launcher(): string {
  return join(oneFolder(), 'bin', 'house');
}

function kitLog(): string {
  return join(oneFolder(), 'kit.log');
}

export function systemd(): boolean {
  return existsSync('/run/systemd/system');
}

export function serviceManaged(): boolean {
  return process.platform === 'darwin' || systemd();
}

export function unsupervisedLine(environment: string): string {
  return `Kit ${KIT_RELEASE} is installed for Environment ${environment}, but no systemd runs on this host to start it; run ${quoted(launcher())} resident under your own service manager, restarting it whenever it ends with a failure.\n`;
}

function userBus(): NodeJS.ProcessEnv {
  if (process.env.XDG_RUNTIME_DIR) return process.env;
  return { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` };
}

export function manage(command: string, args: string[]) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: MANAGER_MS, env: command === 'systemctl' ? userBus() : process.env });
}

export function required(command: string, args: string[], failed: string): void {
  const ran = manage(command, args);
  if (ran.status === 0) return;
  const cause = ran.error?.message ?? (ran.stderr.trim() || `${command} exited with ${ran.status ?? 'a signal'}`);
  throw new Error(`${failed}: ${cause}`);
}

function unitWord(text: string): string {
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
}

function xmlText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function unitText(): string {
  return `[Unit]
Description=Kit

[Service]
ExecStart=${unitWord(launcher())} resident
Restart=always
RestartPreventExitStatus=0
RestartSec=${RESTART_SECONDS}
KillMode=process
OOMPolicy=continue

[Install]
WantedBy=default.target
`;
}

function plistText(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${SERVICE}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${xmlText(launcher())}</string>
\t\t<string>resident</string>
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<dict>
\t\t<key>SuccessfulExit</key>
\t\t<false/>
\t</dict>
\t<key>ExitTimeOut</key>
\t<integer>30</integer>
\t<key>ProcessType</key>
\t<string>Interactive</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlText(kitLog())}</string>
</dict>
</plist>
`;
}

async function define(path: string, text: string): Promise<boolean> {
  if ((await readFile(path, 'utf8').catch(() => null)) === text) return false;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.new`, text);
  await rename(`${path}.new`, path);
  return true;
}

export async function boundLog(): Promise<void> {
  if (!existsSync(kitLog())) return;
  const log = await open(kitLog(), 'r+');
  try {
    const { size } = await log.stat();
    if (size <= LOG_BYTES) return;
    const tail = Buffer.alloc(LOG_BYTES / 2 + 1);
    await log.read(tail, 0, tail.length, size - tail.length);
    const kept = tail.subarray(tail.indexOf('\n') + 1);
    await log.write(kept, 0, kept.length, 0);
    await log.truncate(kept.length);
  } finally {
    await log.close();
  }
}

export function defineSupervisor(): Promise<boolean> {
  return process.platform === 'darwin' ? define(launchAgent(), plistText()) : define(userUnit(), unitText());
}

export async function linger(): Promise<void> {
  required('loginctl', ['enable-linger', String(process.getuid!())], 'lingering could not be turned on for this account');
  if (process.getuid!() === 0) required('systemctl', ['start', 'user@0.service'], "root's service manager could not be started");
  const stuck = Date.now() + MANAGER_MS;
  while (manage('systemctl', ['--user', 'show-environment']).status !== 0) {
    if (Date.now() >= stuck) {
      throw new Error(`this account's service manager did not start within ${MANAGER_MS / 1000} seconds; restart this computer, then run this command again`);
    }
    await delay(MANAGER_CHECK_MS);
  }
}

export async function reloadLaunchAgent(unreloaded: string): Promise<never> {
  const target = `gui/${process.getuid!()}`;
  spawn('/bin/sh', ['-c', `launchctl bootout ${target}/${SERVICE}; launchctl bootstrap ${target} "$0"`, launchAgent()], {
    detached: true,
    stdio: 'ignore',
  }).unref();
  await delay(RELOAD_MS);
  restart(unreloaded);
}

function unread(): boolean {
  return manage('systemctl', ['--user', 'show', '--property=NeedDaemonReload', '--value', UNIT]).stdout.trim() === 'yes';
}

export async function keepSupervisor(): Promise<boolean> {
  if (earlierPrefix() !== null || process.env.HOUSE_KIT_SANDBOX === '1' || !(process.platform === 'darwin' || systemd())) return false;
  if (!existsSync(process.platform === 'darwin' ? launchAgent() : userUnit())) return false;
  const changed = await defineSupervisor();
  if (process.platform === 'darwin') {
    if (changed) await reloadLaunchAgent('the LaunchAgent was not reloaded; its next start runs house resident');
  } else if (changed || unread()) {
    required('systemctl', ['--user', 'daemon-reload'], 'systemd could not read the Kit service');
  }
  return true;
}

export function endsWholeService(): boolean {
  return earlierPrefix() !== null;
}

function macos(): { target: string; service: string } {
  const target = `gui/${process.getuid!()}`;
  return { target, service: `${target}/${SERVICE}` };
}

function load(target: string, service: string): void {
  manage('launchctl', ['enable', service]);
  required('launchctl', ['bootstrap', target, launchAgent()], 'the Kit service could not be started');
}

export async function supervise(changed: boolean, restart: boolean, start: boolean): Promise<void> {
  if (process.platform === 'darwin') {
    const { target, service } = macos();
    const printed = manage('launchctl', ['print', service]);
    const loaded = printed.status === 0;
    const runs = /^\tstate = running$/m.test(printed.stdout);
    if (loaded && changed) {
      required('launchctl', ['bootout', service], 'the Kit service could not be stopped');
      load(target, service);
    } else if (!loaded) {
      if (start) load(target, service);
    } else if (restart && runs) {
      required('launchctl', ['kill', 'SIGTERM', service], 'the Kit service could not be restarted');
    } else if ((restart || start) && !runs) {
      required('launchctl', ['kickstart', service], 'the Kit service could not be started');
    }
    return;
  }
  await linger();
  if (changed) required('systemctl', ['--user', 'daemon-reload'], 'systemd could not read the Kit service');
  required('systemctl', ['--user', '--quiet', 'enable', UNIT], 'the Kit service could not be enabled');
  if (manage('systemctl', ['--user', '--quiet', 'is-active', UNIT]).status !== 0) {
    if (start) required('systemctl', ['--user', 'start', UNIT], 'the Kit service could not be started');
  } else if (changed || restart) {
    required('systemctl', ['--user', 'restart', UNIT], 'the Kit service could not be restarted');
  }
}

export function startService(): boolean {
  if (process.platform === 'darwin') {
    const { target, service } = macos();
    const printed = manage('launchctl', ['print', service]);
    if (printed.status !== 0) {
      if (!existsSync(launchAgent())) return false;
      load(target, service);
      return true;
    }
    if (/^\tstate = running$/m.test(printed.stdout)) return false;
    required('launchctl', ['kickstart', service], 'the Kit service could not be started');
    return true;
  }
  if (manage('systemctl', ['--user', '--quiet', 'is-enabled', UNIT]).status !== 0) return false;
  if (manage('systemctl', ['--user', '--quiet', 'is-active', UNIT]).status === 0) return false;
  required('systemctl', ['--user', 'start', UNIT], 'the Kit service could not be started');
  return true;
}
