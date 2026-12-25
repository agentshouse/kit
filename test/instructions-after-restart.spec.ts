import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until } from './double.ts';
import { hostKit, lastCall, type Hosted } from './environment.ts';
import { roomRootReads, serveRooms, type Room, type Rooms } from './rooms.ts';

const FIRST = 'Water on Monday.';
const SECOND = 'Water on Tuesday.';

async function staged(count: number): Promise<{ hosted: Hosted; rooms: Rooms; made: Room[] }> {
  const hosted = await hostKit([{}], { tools: { guide: catalogue([], () => ({})) } });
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
  const gate = Promise.withResolvers<void>();
  let reached = false;
  hosted.tools.info = async (args, request) => {
    const answer = await info(args, request);
    if (args.path !== room.root) return answer;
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

async function prompted(hosted: Hosted, text: string): Promise<boolean> {
  return (await hosted.adapterLog()).some((entry) => entry.method === 'session/prompt' && JSON.stringify(entry).includes(text));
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
  await hosted.restart();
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
