import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { HouseRefusal, kitAct } from './api.ts';
import { Unreached } from './hold.ts';
import { KIT_RELEASE } from './harnesses.ts';
import { otherAccountKit, takeOverEarlier } from './earlier.ts';
import { buildingAt, kitHome, readDisconnected, readEnrolment, storedConfiguration, writeBuilding, writeConfiguration } from './home.ts';
import { DEFAULT_HOUSE, placeConnection } from './login.ts';
import { kitTurnsLink, runningRelease } from './owner.ts';
import { turnLink } from './placement.ts';
import { HOUSE_NOT_KITS, houseRoot } from './settings.ts';
import { defineSupervisor, serviceManaged, supervise, unsupervisedLine } from './supervisor.ts';

const USAGE = `usage: house connect [--house <origin>]
  --house <origin>  the Building this account's Kit serves, ${DEFAULT_HOUSE} unless one is stored
`;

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

function loginNamed(): string {
  const distribution = process.env.HOUSE_KIT_FROM_WINDOWS;
  if (distribution === undefined || distribution === '') return 'House’s program is installed. Run house login to connect this computer to your House.\n';
  return `House’s program is installed in ${distribution}. Run wsl -d ${distribution} house login to connect this computer to your House.\n`;
}

export async function connect(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { house: { type: 'string' }, help: { type: 'boolean', default: false } },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!(await kitTurnsLink())) turnLink();
  await takeOverEarlier();
  const held = await storedConfiguration();
  const workspace = held.workspace ?? (await houseRoot());
  if (workspace === null) throw new Error(HOUSE_NOT_KITS);
  const stored = await readEnrolment();
  const first = stored === null && (await readDisconnected()) === null;
  const other = first ? otherAccountKit() : null;
  if (other !== null) throw new Error(`this computer's Kit runs as ${other}; run this command as ${other} to update it`);
  const house = buildingAt(values.house ?? stored?.house ?? DEFAULT_HOUSE);
  if (stored !== null && stored.house !== house) {
    throw new Error(`this account's Kit serves ${stored.house}; house logout disconnects it from there, then this command and house login connect it to ${house}`);
  }
  const connected = stored !== null && (await standing(stored.house, stored.credential));
  if (!connected) await writeBuilding(house);
  const install = process.env.HOUSE_KIT_INSTALL_COMMAND;
  if (install !== undefined && install !== '') await writeFile(join(kitHome(), 'install-command'), `${install}\n`, { mode: 0o600 });
  const settings = await storedConfiguration();
  if (settings.workspace === undefined || (first && settings.skills === undefined)) {
    await writeConfiguration({ ...(first ? { skills: [] } : {}), workspace, ...settings });
  }
  if (connected) await placeConnection(house);
  const environment = connected ? stored.environment : null;
  if (!serviceManaged()) {
    process.stdout.write(environment === null ? loginNamed() : unsupervisedLine(environment));
    return;
  }
  const changed = await defineSupervisor();
  const running = await runningRelease();
  await supervise(changed, running !== null && running !== KIT_RELEASE, connected);
  process.stdout.write(environment === null ? loginNamed() : `Kit connected for Environment ${environment}.\n`);
}
