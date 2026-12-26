import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until } from './double.ts';
import { clocked, hostKit, lastCall, ProtocolRefusal, type Hosted, type Hosting } from './environment.ts';
import { next } from './holders.ts';
import { digest, earlierFolder, heldBack, roomRootReads, serveRooms, type Room, type Rooms } from './rooms.ts';

const FIRST = 'Water on Monday.';
const SECOND = 'Water on Tuesday.';

async function staged(count: number, hosting: Hosting = {}): Promise<{ hosted: Hosted; rooms: Rooms; made: Room[] }> {
  const hosted = await hostKit([{}], { ...hosting, tools: { guide: catalogue([], () => ({})) } });
  const rooms = serveRooms(hosted);
  const made = Array.from({ length: count }, (_, index) => {
    const room = rooms.room(`room${index}`);
    room.put('week.md', 'Monday\n');
    room.instructions = `${FIRST}\n`;
    return room;
  });
  expect((await rooms.download(made)).status).toBe(0);
  return { hosted, rooms, made };
}

function noticed(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

async function instructed(room: Room): Promise<string> {
  return readFile(join(room.repository, 'AGENTS.md'), 'utf8').catch(() => '');
}

// Holds every read of one Room's instructions, each with the answer House had when it was asked, until released.
function held(hosted: Hosted, room: Room): { asked: () => Promise<true>; release: () => void } {
  const info = hosted.tools.info!;
  const { root } = room;
  const gate = Promise.withResolvers<void>();
  let reached = false;
  hosted.tools.info = async (args, request) => {
    const answer = await info(args, request);
    if (args.path !== root) return answer;
    reached = true;
    await gate.promise;
    return answer;
  };
  return { asked: () => until(() => reached || undefined), release: () => gate.resolve() };
}

it("brings a Room's change at once after a restart, while House takes its time over every Room's instructions", async () => {
  const { hosted, made } = await staged(60);
  const info = hosted.tools.info!;
  hosted.tools.info = async (args, request) => {
    // Half a second an answer makes reading sixty Rooms, two at a time, take fifteen seconds.
    await delay(500);
    return info(args, request);
  };
  const before = roomRootReads(hosted).length;
  await hosted.restart();
  await until(() => roomRootReads(hosted).length > before || undefined);

  const quiet = made.at(-1)!;
  quiet.put('week.md', 'Tuesday\n');
  const sent = Date.now();
  noticed(hosted, quiet);
  await until(async () => (await readFile(join(quiet.repository, 'week.md'), 'utf8')) === 'Tuesday\n' || undefined, 30_000);

  expect(Date.now() - sent).toBeLessThan(5_000);
  await until(() => roomRootReads(hosted).length - before >= made.length || undefined, 30_000);
}, 90_000);

async function chat(hosted: Hosted, room: Room, session: string): Promise<void> {
  hosted.call({ kind: 'open', session_id: session, room_ref: room.ref, name: 'Plan' });
  await hosted.result(lastCall());
}

async function prompts(hosted: Hosted, text: string): Promise<number> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt' && JSON.stringify(entry).includes(text)).length;
}

async function prompted(hosted: Hosted, text: string): Promise<boolean> {
  return (await prompts(hosted, text)) > 0;
}

it.each([
  ['a chat whose AI still runs', true],
  ['a chat opened then', false],
])("starts no turn of %s before that Room's instructions were read since the restart", async (_chat, before) => {
  const { hosted, made } = await staged(8);
  const room = made[5]!;
  if (before) await chat(hosted, room, 'agent-session-1');
  room.instructions = `${SECOND}\n`;
  const reading = held(hosted, room);
  await next(hosted);
  await reading.asked();

  if (!before) hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: room.ref, name: 'Plan' });
  hosted.call({ kind: 'message', text: '@say watered', first: !before });
  // A second is ample for a turn that waited for nothing to reach its AI.
  await delay(1_000);
  expect(await prompted(hosted, '@say watered')).toBe(false);
  expect(await instructed(room)).toContain(FIRST);
  reading.release();

  await until(() => prompted(hosted, '@say watered'));
  expect(await instructed(room)).toContain(SECOND);
}, 40_000);

it('keeps the instructions a notice brought while an older read of them was still unanswered', async () => {
  const { hosted, made } = await staged(8);
  const room = made[0]!;
  const info = hosted.tools.info!;
  const gate = Promise.withResolvers<void>();
  let holding = false;
  let released = false;
  hosted.tools.info = async (args, request) => {
    const answer = await info(args, request);
    if (args.path !== room.root || holding) return answer;
    holding = true;
    await gate.promise;
    released = true;
    return answer;
  };
  await hosted.restart();
  await until(() => holding || undefined);

  room.instructions = `${SECOND}\n`;
  noticed(hosted, room);
  await until(async () => (await instructed(room)).includes(SECOND) || undefined);
  gate.resolve();
  await until(() => released || undefined);
  // Two seconds are ample for a Kit to write the answer it was just given.
  await delay(2_000);

  expect(await instructed(room)).toContain(SECOND);
}, 40_000);

it("runs the turn of a chat whose AI ended while the turn waited for its Room's instructions", async () => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  hosted.call({ kind: 'message', text: '@say sown', first: true });
  await hosted.result(lastCall());
  const reading = held(hosted, room);
  await next(hosted);
  await reading.asked();
  const { pid } = (await hosted.adapterLog()).findLast((entry) => typeof entry.pid === 'number') as { pid: number };
  hosted.call({ kind: 'message', text: '@say watered', first: false });
  const sent = lastCall();
  // A second is ample for the turn to reach its wait.
  await delay(1_000);

  process.kill(pid, 'SIGKILL');
  // The Kit gives an AI that ended by itself five seconds to tell what it still had.
  await delay(6_000);
  reading.release();

  expect(await hosted.result(sent)).toEqual({});
  expect(await prompts(hosted, '@say watered')).toBe(1);
}, 60_000);

it('starts a turn half a minute after it was sent where House never answers and its AI ends meanwhile', async () => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  hosted.call({ kind: 'message', text: '@say sown', first: true });
  await hosted.result(lastCall());
  const reading = held(hosted, room);
  await next(hosted);
  await reading.asked();
  const { pid } = (await hosted.adapterLog()).findLast((entry) => typeof entry.pid === 'number') as { pid: number };
  const sent = Date.now();
  hosted.call({ kind: 'message', text: '@say watered', first: false });
  // A second is ample for the turn to reach its wait.
  await delay(1_000);

  process.kill(pid, 'SIGKILL');
  await until(() => prompted(hosted, '@say watered'), 70_000);

  expect(Date.now() - sent).toBeGreaterThanOrEqual(29_000);
  expect(Date.now() - sent).toBeLessThan(50_000);
}, 120_000);

it("starts a chat in its Room's new folder where the Room is renamed while the chat waits for its instructions", async () => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  const old = room.repository;
  const reading = held(hosted, room);
  await hosted.restart();
  await reading.asked();
  hosted.call({ kind: 'open', session_id: 'agent-session-1', room_ref: room.ref, name: 'Plan' });
  const opening = lastCall();
  // A second is ample for the opening to reach its wait.
  await delay(1_000);

  room.rehandle('renamed');
  noticed(hosted, room);
  await until(() => !existsSync(old) || undefined);
  reading.release();

  expect(await hosted.result(opening)).toEqual({ harness_session_id: expect.any(String) });
  const opened = (await hosted.adapterLog()).findLast((entry) => entry.method === 'session/new')!.params as { cwd: string };
  expect(opened.cwd).toBe(room.repository);
}, 60_000);

it("starts no turn on the instructions from before a restart where a rename discards the read it waits for", async () => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  room.instructions = `${SECOND}\n`;
  const old = room.repository;
  const former = held(hosted, room);
  await next(hosted);
  await former.asked();
  hosted.call({ kind: 'message', text: '@say watered', first: false });
  await delay(1_000);
  room.rehandle('renamed');
  const current = held(hosted, room);
  noticed(hosted, room);
  await until(() => !existsSync(old) || undefined);
  await current.asked();

  former.release();
  // Two seconds are ample for a turn whose wait ended to reach its AI.
  await delay(2_000);
  expect(await prompted(hosted, '@say watered')).toBe(false);
  current.release();

  await until(() => prompted(hosted, '@say watered'));
  expect(await instructed(room)).toContain(SECOND);
}, 60_000);

function busy(hosted: Hosted, room: Room, seconds: number, refuses: (asked: number) => boolean): number[] {
  const info = hosted.tools.info!;
  const asked: number[] = [];
  hosted.tools.info = (args, request) => {
    if (args.path !== room.root) return info(args, request);
    asked.push(Date.now());
    if (!refuses(asked.length)) return info(args, request);
    throw new ProtocolRefusal(503, { code: -32000, message: 'house_overloaded: House is busy', data: { code: 'house_overloaded', retryable: true, retry_after: seconds } });
  };
  return asked;
}

it('starts a turn on the new instructions where House was too busy for the first read of them', async () => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  room.instructions = `${SECOND}\n`;
  const asked = busy(hosted, room, 5, (count) => count === 1);
  await next(hosted);
  await until(() => asked.length > 0 || undefined);

  hosted.call({ kind: 'message', text: '@say watered', first: false });
  // Two seconds are ample for a turn that waited for nothing to reach its AI.
  await delay(2_000);
  expect(await prompted(hosted, '@say watered')).toBe(false);

  await until(() => prompted(hosted, '@say watered'), 15_000);
  expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(5_000);
  expect(await instructed(room)).toContain(SECOND);
}, 60_000);

it.each([
  ['goes on refusing them', 5, 25_000, 45_000],
  ['names a time past the wait', 120, 29_000, 45_000],
])("starts a turn, and says on which instructions, where House %s", async (_house, seconds, after, within) => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  const asked = busy(hosted, room, seconds, () => true);
  await next(hosted);
  await until(() => asked.length > 0 || undefined);

  const sent = Date.now();
  hosted.call({ kind: 'message', text: '@say watered', first: false });
  await until(() => prompted(hosted, '@say watered'), within);

  expect(Date.now() - sent).toBeGreaterThanOrEqual(after);
  expect(hosted.kit.stderr()).toContain(`${room.root}: a turn starts on instructions Kit could not read again: house_overloaded`);

  // The next turn there waits for nothing.
  await until(() => hosted.turns.some((turn) => turn.path === '/kit/turns/end') || undefined);
  const again = Date.now();
  hosted.call({ kind: 'message', text: '@say sown', first: false });
  await until(() => prompted(hosted, '@say sown'));
  expect(Date.now() - again).toBeLessThan(5_000);
}, 90_000);

it('starts a turn on the new instructions soon after the read it waits for got no answer', async () => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  room.instructions = `${SECOND}\n`;
  const info = hosted.tools.info!;
  const waits = Promise.withResolvers<void>();
  let asked = 0;
  hosted.tools.info = async (args, request) => {
    if (args.path !== room.root || asked++ > 0) return info(args, request);
    await waits.promise;
    return null;
  };
  await next(hosted);
  await until(() => asked > 0 || undefined);
  hosted.call({ kind: 'message', text: '@say watered', first: false });
  // A second is ample for the turn to reach its wait.
  await delay(1_000);

  waits.resolve();
  await until(() => prompted(hosted, '@say watered'), 8_000);

  expect(await instructed(room)).toContain(SECOND);
}, 60_000);

it('starts a turn at the time House named, though it refused the instructions of its Room for eight minutes', async () => {
  const clock = await clocked();
  const { hosted, made } = await staged(2, clock.hosting);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  room.instructions = `${SECOND}\n`;
  let refusing = true;
  const asked = busy(hosted, room, 2, () => refusing);
  await next(hosted);
  await until(() => asked.length > 0 || undefined);
  // Half a second is ample for the refusal to reach the Kit.
  await delay(500);
  await clock.shift(8 * 60_000);
  const before = asked.length;
  await until(() => asked.length > before || undefined, 10_000);
  await delay(500);
  refusing = false;

  hosted.call({ kind: 'message', text: '@say watered', first: false });
  await until(() => prompted(hosted, '@say watered'), 10_000);

  expect(await instructed(room)).toContain(SECOND);
}, 60_000);

it('starts a turn on the new instructions at once, whatever time House named to the Kit', async () => {
  const { hosted, rooms, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  room.instructions = `${SECOND}\n`;
  await heldBack(hosted, rooms, 60, () => next(hosted));

  hosted.call({ kind: 'message', text: '@say watered', first: false });
  await until(() => prompted(hosted, '@say watered'), 8_000);

  expect(await instructed(room)).toContain(SECOND);
}, 60_000);

it('starts a turn on the new instructions where House named a time past the wait and has room as it ends', async () => {
  const { hosted, made } = await staged(2);
  const room = made[0]!;
  await chat(hosted, room, 'agent-session-1');
  room.instructions = `${SECOND}\n`;
  const asked = busy(hosted, room, 120, (count) => count === 1);
  await next(hosted);
  await until(() => asked.length > 0 || undefined);

  hosted.call({ kind: 'message', text: '@say watered', first: false });
  await until(() => prompted(hosted, '@say watered'), 45_000);

  expect(asked).toHaveLength(2);
  expect(await instructed(room)).toContain(SECOND);
}, 90_000);

it('reads each Room once after a restart, however many notices of another Room arrive meanwhile', async () => {
  const { hosted, made } = await staged(40);
  const info = hosted.tools.info!;
  hosted.tools.info = async (args, request) => {
    await delay(100);
    return info(args, request);
  };
  const before = roomRootReads(hosted).length;
  await hosted.restart();
  for (let sent = 0; sent < 140; sent++) {
    noticed(hosted, made[0]!);
    // Forty milliseconds between notices let a read start within many of the passes.
    await delay(40);
  }

  const reads = roomRootReads(hosted).slice(before);
  expect(made.slice(1).map((room) => reads.filter((path) => path === room.root).length)).toEqual(made.slice(1).map(() => 1));
}, 60_000);

it("keeps the AGENTS.md it wrote for a Room it holds no copy of where it ends while another Room is still read", async () => {
  const hosted = await hostKit([{}], { tools: { guide: catalogue([], () => ({})) } });
  const rooms = serveRooms(hosted);
  const [open, slow] = ['open', 'slow'].map((handle) => {
    const room = rooms.room(handle);
    room.instructions = `${FIRST}\n`;
    return room;
  }) as [Room, Room];
  rooms.open = [open];
  expect((await rooms.download([slow])).status).toBe(0);
  await hosted.restart(() => earlierFolder(hosted, open, 'agent-session-9'));
  open.instructions = `${SECOND}\n`;
  held(hosted, slow);
  await hosted.restart();
  await until(async () => (await instructed(open)).includes(SECOND) || undefined);
  const recorded = async () => (JSON.parse(await readFile(join(hosted.home, 'local-copies', 'folders.json'), 'utf8')) as Record<string, { generated?: Record<string, string> }>)[open.ref]?.generated?.['AGENTS.md'];
  await until(async () => (await recorded()) === digest(await instructed(open)) || undefined);

  await hosted.restart();
  // Two seconds are ample for the Kit to look at the folder it finds.
  await delay(2_000);

  expect(await readdir(join(hosted.workspace, 'set-aside'), { recursive: true }).catch(() => [])).toEqual([]);
}, 60_000);
