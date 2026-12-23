import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { HouseRefusal, kitAct } from './api.ts';
import { Unreached } from './hold.ts';
import { KIT_RELEASE } from './harnesses.ts';
import { otherAccountKit, takeOverEarlier } from './earlier.ts';
import { kitHome, readDisconnected, readEnrolment, storedConfiguration, writeBuilding, writeConfiguration } from './home.ts';
import { DEFAULT_HOUSE, placeConnection, redeem } from './login.ts';
import { kitTurnsLink, runningRelease } from './owner.ts';
import { turnLink } from './placement.ts';
import { HOUSE_NOT_KITS, houseRoot } from './settings.ts';
import { defineSupervisor, serviceManaged, supervise, unsupervisedLine } from './supervisor.ts';

const USAGE = `usage: house connect [--house <origin>] [--code <code>]
  --house <origin>  the Building this account's Kit serves, ${DEFAULT_HOUSE} unless one is stored
  --code <code>     connect this computer with a login code when Kit holds no credential House accepts
`;

const HELD = 'held-enrolment';
const RECORDS = ['credential.json', 'disconnected.json'];
const ENDS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;

function unanswered(error: unknown): boolean {
  return error instanceof HouseRefusal ? error.status >= 500 : error instanceof Unreached;
}

async function standing(house: string, credential: string): Promise<boolean> {
  try {
    await kitAct(house, 'agents/desired/list', {}, credential);
    return true;
  } catch (error) {
    if (error instanceof HouseRefusal && error.status === 401) return false;
    if (!unanswered(error)) throw error;
    process.stderr.write(`kit: House did not answer, so the stored credential stands: ${(error as Error).message}\n`);
    return true;
  }
}

function settleHeld(): void {
  const held = join(kitHome(), HELD);
  if (!existsSync(held)) return;
  if (!existsSync(join(kitHome(), RECORDS[0]!))) {
    for (const record of RECORDS) if (existsSync(join(held, record))) renameSync(join(held, record), join(kitHome(), record));
  }
  rmSync(held, { recursive: true, force: true });
}

async function heldWhile(work: () => Promise<unknown>): Promise<void> {
  const held = join(kitHome(), HELD);
  mkdirSync(held, { mode: 0o700 });
  const ended = () => {
    settleHeld();
    process.exit(130);
  };
  for (const signal of ENDS) process.once(signal, ended);
  try {
    for (const record of RECORDS) if (existsSync(join(kitHome(), record))) renameSync(join(kitHome(), record), join(held, record));
    await work();
  } finally {
    for (const signal of ENDS) process.off(signal, ended);
    settleHeld();
  }
}

function loginNamed(): string {
  const distribution = process.env.HOUSE_KIT_FROM_WINDOWS;
  if (distribution === undefined || distribution === '') return 'House’s program is installed. Run house login to connect this computer to your House.\n';
  return `House’s program is installed in ${distribution}. Run wsl -d ${distribution} house login to connect this computer to your House.\n`;
}

export async function connect(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { house: { type: 'string' }, code: { type: 'string' }, help: { type: 'boolean', default: false } },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!(await kitTurnsLink())) turnLink();
  await takeOverEarlier();
  settleHeld();
  const held = await storedConfiguration();
  const workspace = held.workspace ?? (await houseRoot());
  if (workspace === null) throw new Error(HOUSE_NOT_KITS);
  const stored = await readEnrolment();
  const first = stored === null && (await readDisconnected()) === null;
  const other = first ? otherAccountKit() : null;
  if (other !== null) throw new Error(`this computer's Kit runs as ${other}; run this command as ${other} to update it`);
  const house = values.house ?? stored?.house ?? DEFAULT_HOUSE;
  if (stored !== null && stored.house !== house) {
    throw new Error(`this account's Kit serves ${stored.house}; house logout disconnects it from there, then this command and house login connect it to ${house}`);
  }
  let connected = stored !== null && (await standing(stored.house, stored.credential));
  if (connected && values.code !== undefined) {
    process.stdout.write(`This computer is already connected as Environment ${stored!.environment}; the login code was not used.\n`);
  } else if (values.code !== undefined) {
    const code = values.code;
    await heldWhile(() => redeem(house, code));
    connected = true;
  } else if (!connected) {
    await writeBuilding(house);
  }
  const install = process.env.HOUSE_KIT_INSTALL_COMMAND;
  if (install !== undefined && install !== '') await writeFile(join(kitHome(), 'install-command'), `${install}\n`, { mode: 0o600 });
  const settings = await storedConfiguration();
  if (settings.workspace === undefined || (first && settings.skills === undefined)) {
    await writeConfiguration({ ...(first ? { skills: [] } : {}), workspace, ...settings });
  }
  if (connected) await placeConnection(house);
  const environment = connected ? (await readEnrolment())!.environment : null;
  if (!serviceManaged()) {
    process.stdout.write(environment === null ? loginNamed() : unsupervisedLine(environment));
    return;
  }
  const changed = await defineSupervisor();
  const running = await runningRelease();
  await supervise(changed, running !== null && running !== KIT_RELEASE, connected);
  process.stdout.write(environment === null ? loginNamed() : `Kit connected for Environment ${environment}.\n`);
}
