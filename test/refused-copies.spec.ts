import { existsSync } from 'node:fs';
import { chmod, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until, type Answer, type Received } from './double.ts';
import { hostKit, installHeld, lastCall, ProtocolRefusal, shelled, signIn, type Hosted, type ToolResult } from './environment.ts';
import { heldBack, house, OVERLOADED, roomRootReads, serveRooms, type Room, type Rooms } from './rooms.ts';

const NAMED_S = 20;
const busy = (seconds: number): Answer => ({ status: 503, body: { error: { ...OVERLOADED.error, retry_after: seconds } } });
const BUSY = busy(NAMED_S);
const UNNAMED: Answer = { status: 503, body: { error: { code: 'house_overloaded', message: 'house_overloaded: House is busy', retryable: true } } };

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
    const [garden, orchard] = made.map(({ root }) => () => hosted.house.requests.filter((request) => request.path === path && isDeepStrictEqual((request.body as { prefixes: string[] }).prefixes, [root]))) as [() => Received[], () => Received[]];

    await hosted.restart();
    await until(() => garden().length > 1 || undefined, 40_000);

    const [refused, again] = garden() as [Received, Received];
    expect(again.at - refused.at).toBeGreaterThanOrEqual(NAMED_S * 1000);
    expect(orchard()[0]!.at - refused.at).toBeLessThan(NAMED_S * 500);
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
    const room = rooms.room(`room-${index}`);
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

it('asks House for nothing more once it refused three copies in a row, until the time it named, then first for the Room it told of', async () => {
  const { hosted, rooms, made } = await hostRooms(40);
  rooms.answered = made.slice(3);
  rooms.open = made.slice(0, 3);
  rooms.refusesEnumerates = Array.from({ length: 3 }, () => busy(10));
  const at: number[] = [];
  rooms.beforeEnumerate = async () => {
    at.push(Date.now());
  };
  await hosted.restart();
  await until(() => enumerated(hosted).length > 2 || undefined);
  // Half a second is ample for what the Kit sent beside the refused calls.
  await delay(500);
  const [sent, reads] = [calls(hosted), roomRootReads(hosted).length];

  noticed(hosted, made[27]!);
  await delay(4_000);

  expect(enumerated(hosted)).toHaveLength(3);
  expect(roomRootReads(hosted)).toHaveLength(reads);
  expect(calls(hosted)).toBe(sent);
  await until(() => enumerated(hosted).length > 3 || undefined, 20_000);
  expect(at[3]! - at[2]!).toBeGreaterThanOrEqual(10_000);
  expect(enumerated(hosted)[3]).toEqual([made[27]!.root]);

  await Promise.all(made.map((room) => instructed(room, 60_000)));
}, 120_000);

it('goes on with the copies House refused alone, and asks for no list again', async () => {
  const { hosted, rooms, made } = await hostRooms(12);
  rooms.answered = made;
  rooms.refusesEnumerates = Array.from({ length: 10 }, (_, index) => (index % 4 === 1 ? busy(3) : undefined));
  const listed = () => ['/kit/local-copies/selection/read', '/kit/door/rooms/discover'].map((path) => hosted.house.requests.filter((request) => request.path === path).length);
  const before = listed();

  await hosted.restart();
  await Promise.all(made.map((room) => instructed(room, 20_000)));

  // One list of Rooms, and what House serves of the first and of the others.
  expect(listed().map((count, index) => count - before[index]!)).toEqual([1, 2]);
  expect(enumerated(hosted)).toHaveLength(made.length + 3);
}, 60_000);

it('goes on as soon after each busy answer while House takes some of the copies', async () => {
  const { hosted, rooms, made } = await hostRooms(16);
  rooms.answered = made;
  rooms.refusesEnumerates = Array.from({ length: 1_000 }, (_, index) => (index % 3 === 1 ? busy(1) : undefined));

  await hosted.restart();

  await Promise.all(made.map((room) => instructed(room, 35_000)));
}, 60_000);

it("brings a Room's change at once while House is too busy for another Room's instructions", async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [changed, other] = made as [Room, Room];
  expect((await rooms.download(made)).status).toBe(0);
  await readRefused(hosted, other, 60);
  changed.put('plan.md', 'Changed\n');

  noticed(hosted, changed);

  await until(async () => (await readFile(join(changed.repository, 'plan.md'), 'utf8')) === 'Changed\n' || undefined, 5_000);
}, 60_000);

const TOO_BUSY = (seconds: number): ToolResult => ({ isError: true, content: [{ type: 'text', text: `house_overloaded: House is busy and changed nothing; call again in ${seconds} s\n` }] });

it('reads one Room first after House refused three reads in a row, twice as late each time it is refused again, then all the others', async () => {
  const { hosted, rooms, made } = await hostRooms(12);
  rooms.open = made;
  const info = hosted.tools.info!;
  // The reads in rounds: those of one round follow each other at once, and House names five seconds.
  const rounds: number[][] = [];
  hosted.tools.info = (args, request) => {
    const now = Date.now();
    if (now - (rounds.at(-1)?.at(-1) ?? 0) > 3_000) rounds.push([]);
    rounds.at(-1)!.push(now);
    return rounds.length < 3 ? TOO_BUSY(5) : info(args, request);
  };
  await hosted.restart();
  await until(() => rounds.length > 2 || undefined, 40_000);
  await Promise.all(made.map((room) => instructed(room, 5_000)));

  const [first, second, third] = rounds as [number[], number[], number[]];
  // Two reads at a time, so one may be under way as the third is refused.
  expect(first.length).toBeLessThanOrEqual(4);
  expect(second).toHaveLength(1);
  expect(second[0]! - first[2]!).toBeGreaterThanOrEqual(5_000);
  expect(third[0]! - second[0]!).toBeGreaterThanOrEqual(10_000);
}, 120_000);

it('asks again for one Room each time as soon as House named, while it answers other calls', async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [refused, other] = made as [Room, Room];
  expect((await rooms.download(made)).status).toBe(0);
  const info = hosted.tools.info!;
  const asked: number[] = [];
  hosted.tools.info = (args, request) => {
    if (args.path !== refused.root) return info(args, request);
    asked.push(Date.now());
    return TOO_BUSY(2);
  };
  noticed(hosted, refused);

  const end = Date.now() + 16_000;
  while (Date.now() < end) {
    noticed(hosted, other);
    await delay(500);
  }

  // Up to a quarter more than the two seconds, and a second for a slow computer.
  for (const [index, time] of asked.slice(1).entries()) expect(time - asked[index]!).toBeLessThan(3_500);
  expect(asked.length).toBeGreaterThanOrEqual(5);
}, 60_000);

it("brings a Room's change at the time House named, after it was too busy for the list of changes", async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  room.put('plan.md', 'Changed\n');
  rooms.refusesEnumerates = [busy(3)];

  noticed(hosted, room);

  await until(async () => (await readFile(join(room.repository, 'plan.md'), 'utf8')) === 'Changed\n' || undefined, 10_000);
}, 60_000);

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

it.each<[string, Answer]>([
  ['refuses with no time named', UNNAMED],
  ['gives no answer', { status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: House is unavailable', retryable: true } } }],
])('asks for no more after three of many copies until a wait of its own is over, then for one, where House %s', async (_house, answer) => {
  const { hosted, rooms, made } = await hostRooms(40);
  rooms.answered = made;
  rooms.refusesEnumerates = Array.from({ length: 1_000 }, () => answer);
  const at: number[] = [];
  rooms.beforeEnumerate = async () => {
    at.push(Date.now());
  };
  await hosted.restart();

  await until(() => at.length > 3 || undefined, 30_000);
  // Half a second is ample for a burst to follow its first call.
  await delay(500);

  expect(at).toHaveLength(4);
  expect(at[3]! - at[2]!).toBeGreaterThanOrEqual(15_000);
}, 60_000);

async function missing(room: Room): Promise<string> {
  const file = join(room.repository, 'plan.md');
  await chmod(room.repository, 0o755);
  await rm(file);
  return file;
}

async function readRefused(hosted: Hosted, room: Room, seconds: number): Promise<void> {
  const info = hosted.tools.info!;
  let refused = false;
  hosted.tools.info = (args, request) => {
    if (args.path !== room.root || refused) return info(args, request);
    refused = true;
    return TOO_BUSY(seconds);
  };
  noticed(hosted, room);
  await until(() => refused || undefined);
  // Half a second is ample for the busy answer to reach the Kit.
  await delay(500);
}

// Fails the reads of the Rooms after a new connection, once that of the one before them was answered, three of them in a row.
async function readsFailed(hosted: Hosted, before: Room, rooms: readonly Room[], answer: ToolResult | null): Promise<void> {
  const info = hosted.tools.info!;
  const answered = Promise.withResolvers<void>();
  let failed = 0;
  hosted.tools.info = async (args, request) => {
    if (args.path === before.root) {
      // Half a second is ample for the Kit to write what it was answered.
      setTimeout(answered.resolve, 500);
      return info(args, request);
    }
    await answered.promise;
    failed++;
    return answer!;
  };
  hosted.house.connections.at(-1)!.close(1012, 'deploy');
  await until(() => failed > 2 || undefined, 20_000);
  // Half a second is ample for the answers to reach the Kit.
  await delay(500);
  expect(failed).toBeLessThan(rooms.length + 1);
  hosted.tools.info = info;
}

it.each([
  ['a Room that misses a document', true],
  ['a Room it has not copied yet', false],
])('opens a chat in %s without waiting out the time House named to the Kit', async (_room, copied) => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [opened, other] = made as [Room, Room];
  expect((await rooms.download(copied ? made : [other])).status).toBe(0);
  await hosted.restart();
  await instructed(other, 10_000);
  if (copied) await missing(opened);
  await heldBack(hosted, rooms, 60);
  rooms.answered = made;

  const sent = Date.now();
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: opened.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(Date.now() - sent).toBeLessThan(15_000);
}, 90_000);

it('opens a chat in a Room that misses a document with the document back, where the time House named to it ends within half a minute', async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [opened] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await hosted.restart();
  await instructed(opened, 10_000);
  // A second is ample for the Kit to end its own look at the folder.
  await delay(1_000);
  const file = await missing(opened);
  rooms.refusesDiscoveries = [busy(8)];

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

it.each([
  ['no Room', false],
  ['a Room it has not copied yet', true],
])('opens a chat in %s with its instructions where House names a time past half a minute and has room as that ends', async (_where, roomed) => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  const own = rooms.room('private');
  expect((await rooms.download([own])).status).toBe(0);
  let refused = 0;
  const info = hosted.tools.info!;
  const once = () => refused++ === 0;
  hosted.tools.info = (args, request) => (args.path === room.root && once() ? TOO_BUSY(50) : info(args, request));
  hosted.tools.shell = () => (!roomed && once() ? TOO_BUSY(50) : shelled('Always be kind.\n'));
  rooms.answered = [own, room];

  const sent = Date.now();
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: roomed ? room.ref : null, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(refused).toBeGreaterThan(1);
  expect(Date.now() - sent).toBeLessThan(45_000);
  const folder = roomed ? room.repository : join(hosted.workspace, 'sessions', 'Plan');
  expect(await readFile(join(folder, 'AGENTS.md'), 'utf8')).toContain(roomed ? 'Water it.' : 'Always be kind.');
}, 90_000);

it('writes the instructions for every Room into the folder of a chat that started without them, once House has room', async () => {
  const { hosted, rooms } = await hostRooms(0);
  expect((await rooms.download([rooms.room('private')])).status).toBe(0);
  let refusing = true;
  hosted.tools.shell = () => (refusing ? TOO_BUSY(12) : shelled('Always be kind.\n'));
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: null, name: 'Plan' });
  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  const written = () => readFile(join(hosted.workspace, 'sessions', 'Plan', 'AGENTS.md'), 'utf8');
  expect(await written()).not.toContain('Always be kind.');

  refusing = false;

  await until(async () => (await written()).includes('Always be kind.') || undefined, 30_000);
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

it('ends at once a chat with no Room killed while its opening waits for the instructions for every Room', async () => {
  const { hosted, rooms } = await hostRooms(0);
  expect((await rooms.download([rooms.room('private')])).status).toBe(0);
  let asked = false;
  hosted.tools.shell = () => {
    asked = true;
    return new Promise(() => undefined);
  };
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: null, name: 'Plan' });
  const opening = lastCall();
  await until(() => asked || undefined);

  const killed = Date.now();
  hosted.call({ kind: 'kill' });
  await hosted.result(lastCall());

  expect(Date.now() - killed).toBeLessThan(5_000);
  expect(await hosted.result(opening)).toMatchObject({ refused: expect.any(String) });
}, 60_000);

it('asks House at once for a download a person asks for, whatever time House named to calls of its own', async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [changed] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await heldBack(hosted, rooms, 60);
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

it("starts a chat with its Room's AGENTS.md however long the first copy of the Room took", async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [opened, other] = made as [Room, Room];
  expect((await rooms.download([other])).status).toBe(0);
  const info = hosted.tools.info!;
  hosted.tools.info = async (args, request) => {
    // Five seconds are ample for a chat that does not wait for the read to start without it.
    await delay(5_000);
    return info(args, request);
  };
  // The copy alone outlasts the half minute.
  rooms.beforeEnumerate = () => delay(31_000);
  rooms.answered = made;

  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: opened.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  expect(await readFile(join(opened.repository, 'AGENTS.md'), 'utf8')).toContain('Water it.');
}, 90_000);

it('opens a chat with the document its Room missed however long its AI took to install', async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await signIn(hosted.home, 'claude-agent-acp');
  // A second is ample for the Kit to end its own look at the folder.
  await delay(1_000);
  const hold = await installHeld(hosted);
  const file = await missing(room);
  hosted.house.route('POST', '/kit/door/rooms/discover', async () => {
    // Five seconds are ample for a chat that does not wait for the document to open without it.
    await delay(5_000);
    return { body: { bounds: { max_authored_file_bytes: rooms.authoredFileBytes, max_prefixes: rooms.maxPrefixes }, authorities: [room.authority()] } };
  });

  hosted.call({ kind: 'open', session_id: 'agent-session-2', agent_id: 'agent-2', room_ref: room.ref, name: 'Plan' });
  const opening = lastCall();
  // The install alone outlasts the half minute.
  await delay(31_000);
  await rm(hold);

  expect(await hosted.result(opening)).toEqual({ harness_session_id: expect.any(String) });
  expect(existsSync(file)).toBe(true);
}, 90_000);

const NO_ANSWER: Record<string, ToolResult | null> = {
  'its connection dropped': null,
  'House ran out of time': { isError: true, content: [{ type: 'text', text: 'read_deadline_exceeded: this read ran out of time; read less per call\n' }] },
};

it.each(Object.keys(NO_ANSWER).flatMap((why) => [1, 4].map((count) => [count, why] as const)))("brings a change of another Room at once after the reads of %i Rooms' instructions got no answer, as %s", async (count, why) => {
  const { hosted, rooms, made } = await hostRooms(count + 1);
  const [changed, ...unread] = made as [Room, ...Room[]];
  expect((await rooms.download(made)).status).toBe(0);
  if (count > 2) await readsFailed(hosted, changed, unread, NO_ANSWER[why]!);
  const info = hosted.tools.info!;
  let asked = 0;
  hosted.tools.info = (args, request) => {
    if (!unread.some(({ root }) => root === args.path)) return info(args, request);
    asked++;
    return NO_ANSWER[why]!;
  };
  if (count === 1) noticed(hosted, unread[0]!);
  // Kit tries four Rooms again after a wait of its own, one of them first.
  await until(() => asked > 0 || undefined, 25_000);
  // Half a second is ample for the Kit to take the read as unanswered.
  await delay(500);

  changed.put('plan.md', 'Changed\n');
  noticed(hosted, changed);

  await until(async () => (await readFile(join(changed.repository, 'plan.md'), 'utf8')) === 'Changed\n' || undefined, 5_000);
}, 60_000);

it('reads the instructions of the other Rooms after one wait where those of several run out of time one after the other', async () => {
  const { hosted, rooms, made } = await hostRooms(8);
  expect((await rooms.download(made)).status).toBe(0);
  const slow = new Set(made.slice(0, 4).map(({ root }) => root));
  const info = hosted.tools.info!;
  hosted.tools.info = (args, request) => (slow.has(String(args.path)) ? NO_ANSWER['House ran out of time']! : info(args, request));
  for (const room of made) room.instructions = 'Water it daily.\n';

  await hosted.restart();

  for (const room of made.slice(4)) await until(async () => (await readFile(join(room.repository, 'AGENTS.md'), 'utf8')).includes('Water it daily.') || undefined, 25_000);
}, 60_000);

it.each<[string, (hosted: Hosted, rooms: Rooms, room: Room) => Promise<[string[], string, string]>]>([
  [
    'a document it restores',
    async (_hosted, rooms, room) => {
      const ref = room.archive('plan.md');
      expect((await rooms.download(rooms.answered)).status).toBe(0);
      return [['room_update', JSON.stringify({ op: 'restore', room: room.handle, ref })], 'plan.md', 'Plan\n'];
    },
  ],
  [
    'the text of a document House merged and cut short',
    async (_hosted, _rooms, room) => {
      const base = room.put('plan.md', 'Plan\nOne\nTwo\n');
      room.put('plan.md', 'Zero\nPlan\nOne\nTwo\n');
      room.bound = 4;
      return [['update', JSON.stringify({ changes: [{ op: 'write', path: `${room.root}/plan.md`, content: 'Plan\nOne\nTwo\nThree\n', base }] })], 'plan.md', 'Zero\nPlan\nOne\nTwo\nThree\n'];
    },
  ],
  [
    'a document it moves that its Room folder misses',
    async (_hosted, _rooms, room) => {
      await missing(room);
      return [['update', JSON.stringify({ changes: [{ op: 'move', path: `${room.root}/plan.md`, to: `${room.root}/moved.md` }] })], 'moved.md', 'Plan\n'];
    },
  ],
  [
    'a document it reads that its Room folder misses',
    async (_hosted, _rooms, room) => {
      await missing(room);
      return [['info', JSON.stringify({ path: `${room.root}/plan.md` })], 'plan.md', 'Plan\n'];
    },
  ],
])('has %s on disk when a command ends, whatever time House named to reads of the Kit', async (_what, staged) => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await hosted.restart();
  await instructed(room, 10_000);
  // A second is ample for the Kit to end its own look at the folder.
  await delay(1_000);
  const [command, path, text] = await staged(hosted, rooms, room);
  await heldBack(hosted, rooms, 60);

  const sent = Date.now();
  expect(await house(hosted, '/', ...command)).toMatchObject({ status: 0, stderr: '' });

  expect(Date.now() - sent).toBeLessThan(10_000);
  expect(await readFile(join(room.repository, path), 'utf8')).toBe(text);
}, 90_000);

it.each<[string, Answer, number]>([
  ['names five seconds', busy(5), 5_000],
  ['names no time', UNNAMED, 15_000],
])('waits in a restore for a busy answer of its own that %s, says so, and has the document on disk when it ends', async (_answer, answer, wait) => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  const ref = room.archive('plan.md');
  expect((await rooms.download(made)).status).toBe(0);
  rooms.refusesEnumerates = [answer];

  const sent = Date.now();
  const ran = await house(hosted, '/', 'room_update', JSON.stringify({ op: 'restore', room: room.handle, ref }));

  expect(Date.now() - sent).toBeGreaterThanOrEqual(wait);
  expect(ran).toMatchObject({ status: 0, stderr: 'house: House is busy; this waits and asks again\n' });
  expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe('Plan\n');
}, 60_000);
