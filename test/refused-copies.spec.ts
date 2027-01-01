import { existsSync } from 'node:fs';
import { chmod, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until, type Answer, type Received } from './double.ts';
import { clocked, hostKit, installHeld, lastCall, ProtocolRefusal, shelled, signIn, type Hosted, type Hosting, type ToolResult } from './environment.ts';
import { heldBack, house, OVERLOADED, roomRootReads, serveRooms, type Room, type Rooms } from './rooms.ts';

const NAMED_S = 20;
const busy = (seconds: number): Answer => ({ status: 503, body: { error: { ...OVERLOADED.error, retry_after: seconds } } });
const BUSY = busy(NAMED_S);
const UNAVAILABLE: Answer = { status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: House is unavailable', retryable: true } } };
const SELECTION = '/kit/local-copies/selection/read';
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

async function hostRooms(count: number, hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; made: Room[] }> {
  const hosted = await hostKit([{}], { ...hosting, tools: { guide: catalogue([], () => ({})) } });
  const rooms = serveRooms(hosted);
  const made = Array.from({ length: count }, (_, index) => {
    const room = rooms.room(`room-${index}`);
    room.put('plan.md', 'Plan\n');
    room.instructions = 'Water it.\n';
    return room;
  });
  return { hosted, rooms, made };
}

function calls(hosted: Hosted): Received[] {
  return hosted.house.requests.filter(({ path }) => path === '/' || path === SELECTION || path.startsWith('/kit/door/'));
}

function enumerated(hosted: Hosted, room?: Room): Received[] {
  return hosted.house.requests.filter(({ path, body }) => path === '/kit/door/changes/enumerate' && (room === undefined || (body as { prefixes: string[] }).prefixes.includes(room.root)));
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

// The reads of instructions end once three in a row got no answer; half a second is ample for a next one to be asked.
async function readsEnd(hosted: Hosted): Promise<number> {
  return (await until(async () => {
    const before = roomRootReads(hosted).length;
    await delay(500);
    return roomRootReads(hosted).length === before ? before : undefined;
  }, 10_000))!;
}

async function planned(room: Room, text: string, within: number): Promise<void> {
  await until(async () => (await readFile(join(room.repository, 'plan.md'), 'utf8').catch(() => '')) === text || undefined, within);
}

async function instructed(room: Room, within: number): Promise<void> {
  await until(async () => (await readFile(join(room.repository, 'AGENTS.md'), 'utf8').catch(() => '')).includes('Water it.') || undefined, within);
}

it('asks House for nothing by itself once it refused three copies in a row, until the time it named, then for the list of Rooms first', async () => {
  const { hosted, rooms, made } = await hostRooms(40);
  rooms.answered = made.slice(3);
  rooms.open = made.slice(0, 3);
  rooms.refusesEnumerates = Array.from({ length: 3 }, () => busy(10));
  await hosted.restart();
  await until(() => enumerated(hosted).length > 2 || undefined);
  // Half a second is ample for what the Kit sent beside the refused calls.
  await delay(500);
  const before = calls(hosted);

  await until(() => calls(hosted).length > before.length || undefined, 20_000);

  const refused = before.filter(({ path }) => path === '/kit/door/changes/enumerate');
  expect(refused).toHaveLength(3);
  const next = calls(hosted)[before.length]!;
  expect(next.path).toBe(SELECTION);
  expect(next.at - refused[2]!.at).toBeGreaterThanOrEqual(10_000);

  await Promise.all(rooms.answered.map((room) => instructed(room, 60_000)));
}, 120_000);

it('brings each change of a Room at once while House refuses the first copies of four others each time', async () => {
  const { hosted, rooms, made } = await hostRooms(8);
  const [changed] = made as [Room];
  expect((await rooms.download(made.slice(0, 4))).status).toBe(0);
  for (const { ref } of made.slice(4)) rooms.refusesRooms.set(ref, busy(10));
  rooms.answered = made;
  await hosted.restart();
  await until(() => enumerated(hosted).length > 2 || undefined);

  for (const text of ['One\n', 'Two\n', 'Three\n']) {
    changed.put('plan.md', text);
    noticed(hosted, changed);
    await planned(changed, text, 5_000);
  }
}, 60_000);

it('asks for the list of Rooms alone, each time twice as late, while House refuses every call', async () => {
  const { hosted, rooms, made } = await hostRooms(12);
  rooms.answered = made;
  rooms.refusesSelections = Array.from({ length: 1_000 }, () => busy(2));
  const from = calls(hosted).length;
  await hosted.restart();

  await until(() => calls(hosted).length > from + 5 || undefined, 45_000);

  const sent = calls(hosted).slice(from);
  expect(sent.map(({ path }) => path)).toEqual(Array(6).fill(SELECTION));
  for (const [index, wait] of [2_000, 4_000, 8_000].entries()) expect(sent[index + 3]!.at - sent[index + 2]!.at).toBeGreaterThanOrEqual(wait);
}, 90_000);

it('asks once more after a second, then after two, for a change whose calls got no answer, while it asks for nothing by itself', async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [changed] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await heldBack(hosted, rooms, 60);
  changed.put('plan.md', 'Changed\n');
  rooms.refusesSelections = [UNAVAILABLE];
  rooms.refusesEnumerates = [UNAVAILABLE];

  noticed(hosted, changed);

  await planned(changed, 'Changed\n', 10_000);
  const [listed, , first, second] = calls(hosted).filter(({ path }) => path === SELECTION || path === '/kit/door/changes/enumerate').slice(-4) as [Received, Received, Received, Received];
  expect(first.at - listed.at).toBeGreaterThanOrEqual(1_000);
  expect(second.at - first.at).toBeGreaterThanOrEqual(2_000);
}, 60_000);

it('asks ever more seldom for a Room House refuses each time, while it answers for another', async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [refused, other] = made as [Room, Room];
  expect((await rooms.download([other])).status).toBe(0);
  rooms.refusesRooms.set(refused.ref, busy(1));
  rooms.answered = made;
  await hosted.restart();

  const end = Date.now() + 32_000;
  while (Date.now() < end) {
    noticed(hosted, other);
    await delay(500);
  }

  // House names one second, and an eighth of the time since the first refusal is more from the ninth on.
  const asked = enumerated(hosted, refused).map(({ at }) => at);
  const late = asked.filter((at) => at - asked[0]! > 16_000);
  expect(asked[2]! - asked[0]!).toBeLessThan(5_000);
  expect(late.length).toBeGreaterThan(1);
  for (const [index, at] of late.slice(1).entries()) expect(at - late[index]!).toBeGreaterThanOrEqual(2_000);
}, 60_000);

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

it('asks for the list of Rooms before it reads on after three refused reads in a row, twice as late once three more were refused', async () => {
  const { hosted, rooms, made } = await hostRooms(12);
  rooms.answered = made;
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
  const listed = calls(hosted).filter(({ path }) => path === SELECTION).map(({ at }) => at);
  for (const [before, after, wait] of [[first, second, 5_000], [second, third, 10_000]] as const) {
    // Two reads at a time, so one may be under way as the third is refused.
    expect(before.length).toBeLessThanOrEqual(4);
    expect(listed.find((at) => at > before.at(-1)!)! - before[2]!).toBeGreaterThanOrEqual(wait);
    expect(listed.some((at) => at > before.at(-1)! && at <= after[0]!)).toBe(true);
  }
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

it.each([
  ['brings a change told of once House is well again', false, false],
  ['brings a change told of while House still refuses it', true, false],
  ['opens a chat asked for while House still refuses it', true, true],
])('%s, at the time House named, for a Room House refused for eight minutes', async (_what, still, opens) => {
  const clock = await clocked();
  const { hosted, rooms, made } = await hostRooms(2, clock.hosting);
  const [refused, other] = made as [Room, Room];
  expect((await rooms.download([other])).status).toBe(0);
  rooms.refusesRooms.set(refused.ref, busy(2));
  rooms.answered = made;
  await hosted.restart();
  const tries = () => enumerated(hosted, refused).length;
  await until(() => tries() > 0 || undefined);
  // Half a second is ample for the refusal to reach the Kit.
  await delay(500);
  await clock.shift(8 * 60_000);
  const before = tries();
  await until(() => tries() > before || undefined, 10_000);
  await delay(500);

  if (!still) rooms.refusesRooms.clear();
  const refusals = tries();
  if (opens) hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: refused.ref, name: 'Plan' });
  else noticed(hosted, refused);
  if (still) {
    await until(() => tries() > refusals || undefined, 10_000);
    rooms.refusesRooms.clear();
  }

  await planned(refused, 'Plan\n', 10_000);
  if (opens) expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
}, 60_000);

const listOf = (...rooms: Room[]): Answer => ({ body: { local_copy: { rooms: rooms.map((room) => ({ room_ref: room.ref, room_handle: room.handle, level: 'keep' })) } } });

it.each([
  ['is answered', []],
  ['is refused until the older one arrives', Array.from({ length: 10 }, () => busy(2))],
])('keeps a Room added and a new name told of while an older list of Rooms is on its way, where the list asked for since %s', async (_since, refusals) => {
  const { hosted, rooms, made } = await hostRooms(7);
  const [added, renamed, ...others] = made as [Room, Room, ...Room[]];
  const refused = others.slice(1);
  expect((await rooms.download([renamed, others[0]!])).status).toBe(0);
  for (const { ref } of refused) rooms.refusesRooms.set(ref, busy(3));
  rooms.answered = [renamed, ...others];
  await hosted.restart();
  await until(() => enumerated(hosted).length > 2 || undefined);
  const older = Promise.withResolvers<Answer>();
  const answer = listOf(renamed, ...others);
  rooms.refusesSelections = [older.promise];
  await until(() => rooms.refusesSelections.length === 0 || undefined, 10_000);

  rooms.refusesSelections = [...refusals];
  rooms.answered = made;
  renamed.rehandle('renamed');
  noticed(hosted, added);
  noticed(hosted, renamed);
  if (refusals.length > 0) {
    // Each of the two notices asks for the list.
    await until(() => rooms.refusesSelections.length < refusals.length - 1 || undefined);
    // Half a second is ample for the refusal to reach the Kit.
    await delay(500);
    rooms.refusesSelections = [];
  } else await Promise.all([added, renamed].map((room) => instructed(room, 10_000)));
  rooms.refusesRooms.clear();
  older.resolve(answer);
  // The Kit goes on with the refused copies on the list it holds; ten seconds after a notice it asks for a new one.
  for (const room of refused) await planned(room, 'Plan\n', 5_000);
  await delay(2_000);

  for (const room of [added, renamed]) {
    await planned(room, 'Plan\n', 1_000);
    await instructed(room, 1_000);
  }
  expect(existsSync(join(hosted.workspace, 'rooms', 'room-1'))).toBe(false);
}, 60_000);

it('copies a Room added while the connection was gone, where the list of Rooms was refused at first after it', async () => {
  const { hosted, rooms, made } = await hostRooms(2);
  const [added, held] = made as [Room, Room];
  expect((await rooms.download([held])).status).toBe(0);
  rooms.answered = made;
  rooms.refusesSelections = [busy(2)];

  hosted.house.connections.at(-1)!.close(1012, 'deploy');

  await until(async () => existsSync(join(added.repository, 'plan.md')) || undefined, 30_000);
}, 60_000);

it("takes what a Room lets the Kit write from the answer asked for last, where an opening's older one arrives after House told of the Room", async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await hosted.restart();
  await instructed(room, 10_000);
  // A second is ample for the Kit to end its own look at the folder.
  await delay(1_000);
  await missing(room);
  const older = Promise.withResolvers<Answer>();
  const answer: Answer = { body: { bounds: { max_authored_file_bytes: rooms.authoredFileBytes, max_prefixes: rooms.maxPrefixes }, authorities: [room.authority()] } };
  rooms.refusesDiscoveries = [older.promise];
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: room.ref, name: 'Plan' });
  await until(() => rooms.refusesDiscoveries.length === 0 || undefined, 10_000);

  room.protected = [...room.protected, 'archive'];
  noticed(hosted, room);
  // A second is ample for the pass of the notice to reach the Room.
  await delay(1_000);
  older.resolve(answer);

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  const record = join(hosted.home, 'local-copies/rooms', `${room.ref}.json`);
  await until(async () => (JSON.parse(await readFile(record, 'utf8')) as { protected: string[] }).protected.includes('archive') || undefined, 5_000);
}, 60_000);

it('keeps the instructions for every Room read last in the folder of a chat with no Room, where an older read of them ends later', async () => {
  const { hosted, rooms } = await hostRooms(0);
  const own = rooms.room('private');
  expect((await rooms.download([own])).status).toBe(0);
  hosted.tools.shell = () => shelled('First.\n');
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: null, name: 'Plan' });
  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  const written = () => readFile(join(hosted.workspace, 'sessions', 'Plan', 'AGENTS.md'), 'utf8');
  expect(await written()).toContain('First.');
  const older = Promise.withResolvers<ToolResult>();
  let asked = 0;
  hosted.tools.shell = () => (asked++ === 0 ? older.promise : shelled('Third.\n'));
  noticed(hosted, own);
  await until(() => asked > 0 || undefined, 5_000);
  noticed(hosted, own);
  await until(async () => (await written()).includes('Third.') || undefined, 5_000);

  older.resolve(shelled('Second.\n'));
  // Half a second is ample for the Kit to write what it was answered.
  await delay(500);

  expect(await written()).toContain('Third.');
}, 60_000);

it("brings a Room's change at the time House named, after it was too busy for the list of changes, and no sooner for further notices", async () => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  room.put('plan.md', 'Changed\n');
  rooms.refusesEnumerates = [busy(3)];

  const from = enumerated(hosted, room).length;
  noticed(hosted, room);
  await until(() => enumerated(hosted, room).length > from || undefined);
  for (let notice = 0; notice < 4; notice++) {
    await delay(500);
    noticed(hosted, room);
  }

  await planned(room, 'Changed\n', 10_000);
  const [first, second] = enumerated(hosted, room).slice(from) as [Received, Received];
  expect(second.at - first.at).toBeGreaterThanOrEqual(3_000);
}, 60_000);

it('rests while House holds back the copies it goes on with', async () => {
  const { hosted, rooms, made } = await hostRooms(12);
  rooms.answered = made;
  for (const { ref } of made) rooms.refusesRooms.set(ref, busy(30));
  await hosted.restart();
  await until(() => enumerated(hosted).length > 2 || undefined);
  await delay(1_000);
  // The user and system time of the Kit, in hundredths of a second.
  const spent = async () => (await readFile(`/proc/${hosted.kit.pid}/stat`, 'utf8')).split(') ')[1]!.split(' ').slice(11, 13).reduce((sum, ticks) => sum + Number(ticks), 0);
  const before = await spent();

  await delay(3_000);

  expect((await spent()) - before).toBeLessThan(15);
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
  ['gives no answer', UNAVAILABLE],
])('asks for no more after three of many copies until a wait of its own is over, where House %s', async (_house, answer) => {
  const { hosted, rooms, made } = await hostRooms(40);
  rooms.answered = made;
  for (const { ref } of made) rooms.refusesRooms.set(ref, answer);
  await hosted.restart();

  await until(() => enumerated(hosted).length > 3 || undefined, 30_000);
  // Half a second is ample for more to follow the first call.
  await delay(500);

  const asked = enumerated(hosted).map(({ at }) => at);
  expect(asked.length).toBeLessThanOrEqual(6);
  expect(asked[3]! - asked[2]!).toBeGreaterThanOrEqual(15_000);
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
  const sent = answer === null ? 4 : 1;
  const asked = new Map<unknown, number>();
  const failed = () => [...asked.values()].filter((times) => times >= sent).length;
  hosted.tools.info = async (args, request) => {
    if (args.path === before.root) {
      // Half a second is ample for the Kit to write what it was answered.
      setTimeout(answered.resolve, 500);
      return info(args, request);
    }
    await answered.promise;
    asked.set(args.path, (asked.get(args.path) ?? 0) + 1);
    return answer!;
  };
  hosted.house.connections.at(-1)!.close(1012, 'deploy');
  await until(() => failed() > 2 || undefined, 20_000);
  // Half a second is ample for the answers to reach the Kit.
  await delay(500);
  expect([...asked.values()].reduce((sum, times) => sum + times, 0)).toBeLessThan(rooms.length * sent + 1);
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

it.each<[string, number, string]>([
  ['the list of Rooms', 1, 'fresh'],
  ["the first copy of the chat's Room", 1, 'fresh'],
  ["the first copy of the chat's Room", 2, 'fresh'],
  ["the instructions of the chat's Room", 1, 'fresh'],
  ['the instructions for every Room', 1, 'none'],
])('opens a chat with its instructions within seconds where %s got no answer, asked %i times', async (lost, times, where) => {
  const { hosted, rooms, made } = await hostRooms(1);
  const [room] = made as [Room];
  const own = rooms.room('private');
  expect((await rooms.download([own])).status).toBe(0);
  rooms.answered = [own, room];
  const answers = () => Array.from({ length: times }, () => UNAVAILABLE);
  if (lost === 'the list of Rooms') rooms.refusesSelections = answers();
  if (lost.startsWith('the first copy')) rooms.refusesEnumerates = answers();
  let dropping = times;
  const info = hosted.tools.info!;
  hosted.tools.info = (args, request) => (lost.startsWith('the instructions of') && args.path === room.root && dropping-- > 0 ? null : info(args, request));
  hosted.tools.shell = () => (lost === 'the instructions for every Room' && dropping-- > 0 ? null : shelled('Always be kind.\n'));

  const sent = Date.now();
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: where === 'none' ? null : room.ref, name: 'Plan' });

  expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  // The waits are one and three seconds.
  expect(Date.now() - sent).toBeLessThan(times * 5_000);
  const folder = where === 'none' ? join(hosted.workspace, 'sessions', 'Plan') : room.repository;
  expect(await readFile(join(folder, 'AGENTS.md'), 'utf8')).toContain(where === 'none' ? 'Always be kind.' : 'Water it.');
}, 60_000);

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

it.each([
  ['the list of Rooms it asks for first', true],
  ['the reads it goes on with', false],
])("brings a Room's change and its instructions at once while House does not answer %s after a hold", async (_first, list) => {
  const { hosted, rooms, made } = await hostRooms(7);
  const [changed, ...unread] = made as [Room, ...Room[]];
  expect((await rooms.download(made)).status).toBe(0);
  await readsFailed(hosted, changed, unread, null);
  const silent = new Promise<never>(() => undefined);
  const info = hosted.tools.info!;
  let asked = 0;
  hosted.tools.info = (args, request) => {
    if (args.path === changed.root) return info(args, request);
    asked++;
    return silent;
  };
  if (list) rooms.refusesSelections = [silent];
  await until(() => (list ? rooms.refusesSelections.length === 0 : asked > 1) || undefined, 25_000);

  changed.put('plan.md', 'Changed\n');
  changed.instructions = 'Water it daily.\n';
  noticed(hosted, changed);

  await planned(changed, 'Changed\n', 5_000);
  await until(async () => (await readFile(join(changed.repository, 'AGENTS.md'), 'utf8')).includes('Water it daily.') || undefined, 5_000);
}, 60_000);

it("reads a changed Room's instructions again after a second where that read got no answer, while the Kit is held back", async () => {
  const { hosted, rooms, made } = await hostRooms(24);
  const [changed] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  const info = hosted.tools.info!;
  const asked: number[] = [];
  let answering = true;
  hosted.tools.info = (args, request) => {
    if (args.path !== changed.root) return null;
    if (answering) return info(args, request);
    asked.push(Date.now());
    return asked.length > 1 ? info(args, request) : null;
  };
  hosted.house.connections.at(-1)!.close(1012, 'deploy');
  await until(() => hosted.house.connections.length > 1 || undefined, 20_000);
  const read = await readsEnd(hosted);
  answering = false;
  changed.instructions = 'Water it daily.\n';
  noticed(hosted, changed);

  await until(() => asked.length > 0 || undefined, 5_000);
  // Three reads of other Rooms fail beside it, and there are more to read.
  await until(() => roomRootReads(hosted).length > read + 3 || undefined, 5_000);

  await until(async () => (await readFile(join(changed.repository, 'AGENTS.md'), 'utf8')).includes('Water it daily.') || undefined, 5_000);
  expect(roomRootReads(hosted).length).toBeLessThan(2 * made.length);
}, 60_000);

it.each<[string, Answer | undefined]>([
  ['refuses', UNAVAILABLE],
  ['answers', undefined],
])('brings at once a change told of while its Room waits for the text it misses, though House %s that late and holds back the Kit', async (_house, answer) => {
  const { hosted, rooms, made } = await hostRooms(24);
  const [changed] = made as [Room];
  expect((await rooms.download(made)).status).toBe(0);
  await missing(changed);
  const info = hosted.tools.info!;
  hosted.tools.info = (args, request) => (args.path === changed.root ? info(args, request) : null);
  const text = Promise.withResolvers<Answer | undefined>();
  // The pass asks for one Room and for the others, and then the compare for the text.
  rooms.refusesDiscoveries = [undefined, undefined, text.promise];
  await hosted.restart();
  const read = await readsEnd(hosted);

  changed.put('plan.md', 'Changed\n');
  changed.instructions = 'Water it daily.\n';
  noticed(hosted, changed);
  await until(() => roomRootReads(hosted).length > read + 2 || undefined, 10_000);
  expect(rooms.refusesDiscoveries).toEqual([]);
  expect(await readsEnd(hosted)).toBeLessThan(2 * made.length);
  text.resolve(answer);

  await planned(changed, 'Changed\n', 5_000);
  await until(async () => (await readFile(join(changed.repository, 'AGENTS.md'), 'utf8')).includes('Water it daily.') || undefined, 5_000);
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
  ['names no time', UNNAMED, 1_000],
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
