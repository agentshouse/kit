import {
  KIT_LOGIN_PATHS,
  type EnvironmentRooms,
  type KIT_LOGIN_ISSUED,
  type KIT_LOGIN_POLL,
  type KIT_LOGIN_START,
  type KIT_LOGIN_STARTED,
} from '@agentshouse/kit-wire';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { z } from 'zod';
import { HouseRefusal, post, retrying } from './api.ts';
import { placeAppGit } from './app-git.ts';
import { writeCodexRule } from './harnesses.ts';
import { forgetDisconnected, readBuilding, readDisconnected, readEnrolment, writeEnrolment } from './home.ts';
import { refusalOf } from './refusals.ts';
import { serviceManaged, startService, unsupervisedLine } from './supervisor.ts';
import { placeSkills } from './skills.ts';

export const DEFAULT_HOUSE = 'https://agents.house';
const OPENER = process.platform === 'darwin' ? 'open' : 'xdg-open';
// Polling every two seconds brings the User's confirmation to the waiting Kit moments after they give it.
const POLL_INTERVAL_MS = 2000;

type Started = z.output<typeof KIT_LOGIN_STARTED>;

type Issued = z.output<typeof KIT_LOGIN_ISSUED>;

function startLogin(house: string, request: z.input<typeof KIT_LOGIN_START>): Promise<Started> {
  return post(house, KIT_LOGIN_PATHS.start, request);
}

function pollLogin(house: string, request: z.input<typeof KIT_LOGIN_POLL>): Promise<Issued> {
  return post(house, KIT_LOGIN_PATHS.poll, request);
}

function open(link: string): void {
  spawn(OPENER, [link], { detached: true, stdio: 'ignore' })
    .on('error', () => undefined)
    .unref();
}

const USAGE = `usage: house login [--house <origin>] [--environment <id>] [--rooms <ref>[,<ref>...] | --no-private]
  --house <origin>          the House to connect to, ${DEFAULT_HOUSE} unless one is stored
  --environment <id>        reconnect this Environment
  --rooms <ref>[,<ref>...]  give this Environment only these Rooms
  --no-private              give this Environment every Room but your Private Room
`;

function connected(house: string, named: string | undefined, environment: string): string {
  if (named === undefined) return `Environment ${environment} is connected to ${house}.\n`;
  if (named === environment) return `Environment ${environment} is reconnected to ${house}.\n`;
  return `Environment ${named} stays with its account; this computer is connected to ${house} as new Environment ${environment} of the account that confirmed.\n`;
}

function refusedAs(error: unknown, code: string): boolean {
  return error instanceof HouseRefusal && refusalOf(error.text)?.code === code;
}

function chosenRooms(rooms: string | undefined, noPrivate: boolean): { rooms?: EnvironmentRooms } {
  if (rooms !== undefined && noPrivate) throw new Error('--rooms and --no-private are two choices of Rooms; pass one');
  if (rooms !== undefined) return { rooms: { reach: 'selected', refs: rooms.split(',') } };
  return noPrivate ? { rooms: { reach: 'all_but_private' } } : {};
}

interface Chosen {
  house?: string;
  environment?: string;
  rooms?: string;
  'no-private': boolean;
}

export async function login(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      house: { type: 'string' },
      environment: { type: 'string' },
      rooms: { type: 'string' },
      'no-private': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const { house, environment } = await enrol(values);
  await placeConnection(house);
  if (!serviceManaged()) {
    process.stdout.write(unsupervisedLine(environment));
    return;
  }
  try {
    startService();
  } catch (error) {
    process.stderr.write(`kit: ${(error as Error).message}\n`);
  }
}

export async function placeConnection(house: string): Promise<void> {
  await placeSkills();
  await writeCodexRule().catch((error: Error) => process.stderr.write(`kit: ${error.message}\n`));
  await placeAppGit(house).catch((error: Error) => process.stderr.write(`kit: ${error.message}\n`));
}

async function stored(house: string, named: string | undefined, exchanged: Issued): Promise<void> {
  await writeEnrolment({
    house,
    environment: exchanged.environment,
    credential: exchanged.credential,
  });
  process.stdout.write(connected(house, named, exchanged.environment));
}

export async function redeem(house: string, code: string): Promise<void> {
  await stored(house, undefined, await pollLogin(house, { code }));
}

async function enrol(values: Chosen): Promise<{ house: string; environment: string }> {
  const rooms = chosenRooms(values.rooms, values['no-private']);
  const held = await readEnrolment();
  const enrolled = held ?? (await readDisconnected());
  const building = await readBuilding();
  const house = values.house ?? building ?? enrolled?.house ?? DEFAULT_HOUSE;
  if (enrolled !== null && house !== enrolled.house && house !== building) {
    const steps = [...(held === null ? [] : ['house logout']), `house connect --house ${house}`, 'house login'];
    throw new Error(`this account's Kit is set up for ${enrolled.house}; to connect it to ${house}, run ${steps.join(', then ')}`);
  }
  const remembered = values.environment === undefined && enrolled?.house === house ? enrolled.environment : undefined;
  const environment = values.environment ?? remembered;
  if (environment !== undefined && rooms.rooms !== undefined) {
    throw new Error(`Environment ${environment} keeps its Rooms; change them on its page in House`);
  }
  let named = environment;
  const verifier = randomBytes(32).toString('base64url');
  const start = () =>
    retrying(() =>
      startLogin(house, {
        ...(named === undefined ? { act: 'new_environment' } : { act: 'existing_environment', environment_id: named }),
        ...rooms,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        shows_code: true,
      }),
    );
  let started: Started;
  try {
    started = await start();
  } catch (error) {
    if (remembered === undefined || !refusedAs(error, 'kit_environment_not_found')) throw error;
    await forgetDisconnected();
    process.stdout.write(`House no longer holds Environment ${remembered}; connecting this computer as a new one.\n`);
    named = undefined;
    started = await start();
  }
  process.stdout.write(`Open this link, sign in to House and enter ${started.code}: ${started.start_url}\n`);
  open(started.start_url);

  const exchanged = await retrying(
    () => pollLogin(house, { login: started.login, code_verifier: verifier }),
    undefined,
    () => POLL_INTERVAL_MS,
  ).catch((error: unknown) => {
    throw refusedAs(error, 'kit_login_ended') ? new Error('This login has expired. Run house login again.') : error;
  });
  await stored(house, named, exchanged);
  return { house, environment: exchanged.environment };
}
