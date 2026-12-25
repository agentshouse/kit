import { existsSync } from 'node:fs';
import { chmod, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until, type Answer } from './double.ts';
import { hostKit, lastCall, ProtocolRefusal, type Hosted } from './environment.ts';
import { house, OVERLOADED, roomRootReads, serveRooms, type Room, type Rooms } from './rooms.ts';

const NAMED_S = 20;
const busy = (seconds: number): Answer => ({ status: 503, body: { error: { ...OVERLOADED.error, retry_after: seconds } } });
const BUSY = busy(NAMED_S);

it.each<[string, '/kit/door/changes/enumerate' | '/kit/door/rooms/discover', 'refusesEnumerates' | 'refusesDiscoveries']>([
  ["one Room's copy", '/kit/door/changes/enumerate', 'refusesEnumerates'],
  ['the list of Rooms to copy', '/kit/door/rooms/discover', 'refusesDiscoveries'],
])(
  'brings every Room with its instructions after House was too busy for %s, at the time it named, with no notice and no download',
  async (_refused, path, refuses) => {
    const hosted = await hostKit([{}], { tools: { guide: catalogue([], () => ({})) } });
    const rooms: Rooms = serveRooms(hosted);
    const made = ['garden', 'orchard'].map((handle) => {
      const room = rooms.room(handle);
      room.put('plan.md', `Plan of the ${handle}\n`);
      room.instructions = `Water the ${handle}.\n`;
      return room;
    });
    rooms.answered = made;
    rooms[refuses] = [BUSY];
    const asked = () => hosted.house.requests.filter((request) => request.path === path).length;

    await hosted.restart();
    await until(() => asked() > 0 || undefined);
    const refused = Date.now();
    const before = asked();
    await until(() => asked() > before || undefined, 40_000);
    const again = Date.now() - refused;

    expect(again).toBeGreaterThanOrEqual((NAMED_S - 1) * 1000);
    for (const room of made) {
      await until(async () => ((await readFile(join(room.repository, 'AGENTS.md'), 'utf8').catch(() => '')).includes(`Water the ${room.handle}.`) ? true : undefined));
      expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe(`Plan of the ${room.handle}\n`);
    }
  },
  90_000,
);

it('reads the instructions House was too busy for no sooner than the time it named', async () => {
  const hosted = await hostKit([{}], { tools: { guide: catalogue([], () => ({})) } });
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.instructions = 'Water the garden.\n';
  rooms.answered = [garden];
  const info = hosted.tools.info!;
  const asked: number[] = [];
  hosted.tools.info = (args, request) => {
    if (args.path !== garden.root) return info(args, request);
    asked.push(Date.now());
    if (asked.length > 1) return info(args, request);
    throw new ProtocolRefusal(503, { code: -32000, message: 'house_overloaded: House is busy', data: { code: 'house_overloaded', retryable: true, retry_after: NAMED_S } });
  };

  await hosted.restart();
  await until(() => asked.length > 1 || undefined, 40_000);

  expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual((NAMED_S - 1) * 1000);
  await until(async () => ((await readFile(join(garden.repository, 'AGENTS.md'), 'utf8').catch(() => '')).includes('Water the garden.') ? true : undefined));
}, 90_000);

async function hostRooms(count: number): Promise<{ hosted: Hosted; rooms: Rooms; made: Room[] }> {
  const hosted = await hostKit([{}], { tools: { guide: catalogue([], () => ({})) } });
  const rooms = serveRooms(hosted);
  const made = Array.from({ length: count }, (_, index) => {
    const room = rooms.room(`room${index}`);
    room.put('plan.md', 'Plan\n');
    room.instructions = 'Water it.\n';
    return room;
  });
  return { hosted, rooms, made };
}

function calls(hosted: Hosted): number {
  return hosted.mcp.length + hosted.house.requests.filter(({ path }) => path === '/kit/local-copies/selection/read' || path.startsWith('/kit/door/')).length;
}

function enumerated(hosted: Hosted): string[][] {
  return hosted.house.requests.filter(({ path }) => path === '/kit/door/changes/enumerate').map(({ body }) => (body as { prefixes: string[] }).prefixes);
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

async function instructed(room: Room, within: number): Promise<void> {
  await until(async () => (await readFile(join(room.repository, 'AGENTS.md'), 'utf8').catch(() => '')).includes('Water it.') || undefined, within);
}

it('asks House for nothing more until the time a busy answer to one of many copies named, then first for the Room it told of', async () => {
  const { hosted, rooms, made } = await hostRooms(40);
  rooms.answered = made.slice(3);
  rooms.open = made.slice(0, 3);
  rooms.refusesEnumerates = Array.from({ length: 1_000 }, () => busy(10));
  const at: number[] = [];
  rooms.beforeEnumerate = async () => {
    at.push(Date.now());
  };
  await hosted.restart();
  await until(() => enumerated(hosted).length > 0 || undefined);
  // Half a second is ample for what the Kit sent beside the refused call.
  await delay(500);
  const sent = calls(hosted);

  noticed(hosted, made[7]!);
  await delay(4_000);

  expect(enumerated(hosted)).toHaveLength(1);
  expect(roomRootReads(hosted)).toEqual([]);
  expect(calls(hosted)).toBe(sent);
  await until(() => enumerated(hosted).length > 1 || undefined, 20_000);
  expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(10_000);
  await delay(500);
  expect(enumerated(hosted).slice(1)).toEqual([[made[7]!.root]]);

  rooms.refusesEnumerates = [];
  await Promise.all(made.map((room) => instructed(room, 60_000)));
}, 120_000);

it('goes on as soon after each busy answer while House takes some of the copies', async () => {
  const { hosted, rooms, made } = await hostRooms(16);
  rooms.answered = made;
  rooms.refusesEnumerates = Array.from({ length: 1_000 }, (_, index) => (index % 3 === 1 ? busy(1) : undefined));

  await hosted.restart();

  await Promise.all(made.map((room) => instructed(room, 35_000)));
}, 60_000);

it('sends nothing more of a pass under way once House was too busy for a read beside it, until the time it named', async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [read, changed] = made as [Room, Room];
  expect((await rooms.download(made)).status).toBe(0);
  const info = hosted.tools.info!;
  const [reading, listing] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let asked = false;
  hosted.tools.info = async (args, request) => {
    if (args.path !== read.root || asked) return info(args, request);
    asked = true;
    await reading.promise;
    return { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 10 s\n' }] };
  };
  noticed(hosted, read);
  await until(() => asked || undefined);
  let listed = false;
  hosted.house.route('POST', '/kit/door/rooms/discover', async () => {
    listed = true;
    await listing.promise;
    return { body: { bounds: { max_authored_file_bytes: rooms.authoredFileBytes, max_prefixes: rooms.maxPrefixes }, authorities: [changed.authority()] } };
  });
  changed.put('plan.md', 'Changed\n');
  noticed(hosted, changed);
  await until(() => listed || undefined);
  const sent = calls(hosted);

  reading.resolve();
  // Half a second is ample for the busy answer to reach the Kit.
  await delay(500);
  listing.resolve();
  await delay(3_500);

  expect(calls(hosted)).toBe(sent);
  await until(async () => (await readFile(join(changed.repository, 'plan.md'), 'utf8')) === 'Changed\n' || undefined, 25_000);
}, 60_000);

it('reads no further instructions until the time a busy answer to one read named, then two at a time', async () => {
  const { hosted, rooms, made } = await hostRooms(12);
  rooms.open = made;
  const info = hosted.tools.info!;
  const asked: number[] = [];
  let refusing = true;
  hosted.tools.info = (args, request) => {
    asked.push(Date.now());
    if (refusing) return { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 10 s\n' }] };
    return info(args, request);
  };
  await hosted.restart();
  await until(() => asked.length > 0 || undefined);

  await delay(4_000);
  expect(asked.length).toBeLessThanOrEqual(2);
  await until(() => asked.length > 2 || undefined, 20_000);
  await delay(500);
  expect(asked.filter((time) => time - asked[0]! >= 10_000).length).toBe(asked.length - 2);
  expect(asked.length).toBeLessThanOrEqual(4);

  refusing = false;
  await Promise.all(made.map((room) => instructed(room, 60_000)));
}, 120_000);

it('brings back a document missing at a restart after House was too busy for it', async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  const file = join(room.repository, 'plan.md');
  await chmod(room.repository, 0o755);
  await rm(file);
  rooms.refusesDiscoveries = [undefined, busy(5)];

  await hosted.restart();

  await until(() => existsSync(file) || undefined, 25_000);
}, 60_000);

it('asks for one of many copies at a time, and for no more until a wait of its own is over, where House refuses with no time named', async () => {
  const { hosted, rooms, made } = await hostRooms(40);
  rooms.answered = made;
  rooms.refusesEnumerates = Array.from({ length: 1_000 }, () => ({ status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: try again', retryable: true } } }));
  const at: number[] = [];
  rooms.beforeEnumerate = async () => {
    at.push(Date.now());
  };
  await hosted.restart();

  await until(() => at.length > 1 || undefined, 30_000);
  // Half a second is ample for a burst to follow its first call.
  await delay(500);

  expect(at).toHaveLength(2);
  expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(15_000);
}, 60_000);

async function missing(room: Room): Promise<string> {
  const file = join(room.repository, 'plan.md');
  await chmod(room.repository, 0o755);
  await rm(file);
  return file;
}

async function refusedOnce(hosted: Hosted, room: Room, seconds: number): Promise<void> {
  const info = hosted.tools.info!;
  let refused = false;
  hosted.tools.info = (args, request) => {
    if (args.path !== room.root || refused) return info(args, request);
    refused = true;
    return { isError: true, content: [{ type: 'text', text: `house_overloaded: House is busy and changed nothing; call again in ${seconds} s\n` }] };
  };
  noticed(hosted, room);
  await until(() => refused || undefined);
  // Half a second is ample for the busy answer to reach the Kit.
  await delay(500);
}

it.each([
  ['a Room that misses a document', true],
  ['a Room it has not copied yet', false],
])('opens a chat in %s without waiting out the time House named to another read', async (_room, copied) => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [opened, other] = made as [Room, Room];
  expect((await rooms.download(copied ? made : [other])).status).toBe(0);
  await hosted.restart();
  await instructed(other, 10_000);
  if (copied) await missing(opened);
  await refusedOnce(hosted, other, 60);
  rooms.answered = made;

  const sent = Date.now();
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: opened.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(Date.now() - sent).toBeLessThan(15_000);
}, 90_000);

it('opens a chat in a Room that misses a document with the document back, where the time House named ends within half a minute', async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [opened, other] = made as [Room, Room];
  expect((await rooms.download(made)).status).toBe(0);
  await hosted.restart();
  await instructed(other, 10_000);
  // A second is ample for the Kit to end its own look at the folder.
  await delay(1_000);
  const file = await missing(opened);
  await refusedOnce(hosted, other, 8);

  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: opened.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(existsSync(file)).toBe(true);
}, 90_000);

const LISTS = { 'what its Room misses': '/kit/door/rooms/discover', 'which Rooms it reaches': '/kit/local-copies/selection/read' } as const;

async function unanswered(list: keyof typeof LISTS): Promise<{ hosted: Hosted; opening: string; sent: number; answer: () => void }> {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await hosted.restart();
  await instructed(room, 10_000);
  // A second is ample for the Kit to end its own look at the folder.
  await delay(1_000);
  await missing(room);
  const answered = Promise.withResolvers<Answer>();
  let asked = false;
  hosted.house.route('POST', LISTS[list], () => {
    asked = true;
    return answered.promise;
  });
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: room.ref, name: 'Plan' });
  const [opening, sent] = [lastCall(), Date.now()];
  await until(() => asked || undefined);
  const local_copy = { rooms: [{ room_ref: room.ref, room_handle: room.handle, level: 'keep' }] };
  const bounds = { max_authored_file_bytes: rooms.authoredFileBytes, max_prefixes: rooms.maxPrefixes };
  return { hosted, opening, sent, answer: () => answered.resolve({ body: { local_copy, bounds, authorities: [room.authority()] } }) };
}

it('opens a chat after half a minute where House never answers what its Room misses', async () => {
  const { hosted, opening, sent } = await unanswered('what its Room misses');

  expect(await hosted.result(opening)).toEqual({ harness_session_id: expect.any(String) });
  expect(Date.now() - sent).toBeGreaterThanOrEqual(29_000);
}, 90_000);

it('opens a chat with no Room after half a minute where House never answers the instructions for every Room', async () => {
  const { hosted, rooms } = await hostRooms(0);
  expect((await rooms.download([rooms.room('private')])).status).toBe(0);
  hosted.tools.shell = () => new Promise(() => undefined);

  const sent = Date.now();
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: null, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(Date.now() - sent).toBeGreaterThanOrEqual(29_000);
}, 90_000);

it.each(Object.keys(LISTS) as (keyof typeof LISTS)[])('ends at once a chat killed while its opening waits for House to say %s, and keeps no place for it', async (list) => {
  const { hosted, opening, answer } = await unanswered(list);

  const killed = Date.now();
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());

  expect(Date.now() - killed).toBeLessThan(5_000);
  expect(await hosted.result(opening)).toMatchObject({ refused: expect.any(String) });
  answer();
  // Two seconds are ample for an opening that went on to save where it works.
  await delay(2_000);
  expect(existsSync(join(hosted.home, 'local-copies', 'places', 'agent-session-1.json'))).toBe(false);
}, 90_000);

it('asks House at once for a download a person asks for, whatever time House named to a read of its own', async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [changed, other] = made as [Room, Room];
  expect((await rooms.download(made)).status).toBe(0);
  await hosted.restart();
  await instructed(other, 10_000);
  await refusedOnce(hosted, other, 60);
  changed.put('plan.md', 'Changed\n');

  const sent = Date.now();
  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stderr: '' });

  expect(Date.now() - sent).toBeLessThan(10_000);
  expect(await readFile(join(changed.repository, 'plan.md'), 'utf8')).toBe('Changed\n');
}, 90_000);

it.each<[string, (hosted: Hosted, rooms: Rooms) => void]>([
  ['its copies', (_hosted, rooms) => void (rooms.refusesDiscoveries = [busy(5)])],
  [
    'its reads',
    (hosted) => {
      const info = hosted.tools.info!;
      let refused = false;
      hosted.tools.info = (args, request) => {
        if (refused) return info(args, request);
        refused = true;
        return { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 5 s\n' }] };
      };
    },
  ],
])('waits in a download only for a busy answer to %s, says so, and then brings everything', async (_calls, refuses) => {
  const { hosted, rooms, made } = await hostRooms(2);
  expect((await rooms.download(made)).status).toBe(0);
  for (const room of made) room.put('plan.md', 'Changed\n');
  refuses(hosted, rooms);

  const sent = Date.now();
  const ran = await house(hosted, '/', 'download');

  expect(Date.now() - sent).toBeGreaterThanOrEqual(5_000);
  expect(ran).toMatchObject({ status: 0, stderr: 'house: House is busy; this waits and asks again\n' });
  for (const room of made) expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe('Changed\n');
}, 60_000);
