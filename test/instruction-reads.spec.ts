import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { clocked, hostKit, lastCall, ProtocolRefusal, type Hosted, type McpCall } from './environment.ts';
import { unmarked } from './kit.ts';
import { roomRootReads, serveRooms, type Room } from './rooms.ts';

const FIRST = 'Write dates as YYYY-MM-DD.\n';
const SECOND = 'Put new tasks on the map.\n';

function told(hosted: Hosted, room: Room): void {
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
}

function readSince(hosted: Hosted, before: number): string[] {
  return roomRootReads(hosted).slice(before).sort();
}

async function text(room: Room): Promise<string> {
  return readFile(join(room.repository, 'AGENTS.md'), 'utf8').catch(() => '');
}

async function shows(room: Room, expected: string, within?: number): Promise<void> {
  await until(async () => ((await text(room)).includes(expected) ? true : undefined), within);
}

// Holds the next read of one Room's instructions after House has worked out what it answers.
function held(hosted: Hosted, room: Room): { reached: () => Promise<true>; release: () => void } {
  const info = hosted.tools.info!;
  const released = Promise.withResolvers<void>();
  let holding = false;
  let reached = false;
  hosted.tools.info = async (args, request) => {
    const answer = await info(args, request);
    if (args.path !== room.root || holding) return answer;
    holding = true;
    reached = true;
    await released.promise;
    return answer;
  };
  return { reached: () => until(() => reached || undefined), release: () => released.resolve() };
}

async function staged(hosting: Parameters<typeof hostKit>[1] = {}) {
  const hosted = await hostKit([{}], hosting);
  const rooms = serveRooms(hosted);
  const [garden, notes, own] = ['garden', 'notebook', 'private'].map((handle) => {
    const room = rooms.room(handle);
    room.put('a.md', 'a\n');
    room.instructions = FIRST;
    return room;
  }) as [Room, Room, Room];
  return { hosted, rooms, garden, notes, own };
}

it("reads every Room's instructions again at a download a person asks for, so it mends what no notice told of", async () => {
  const { hosted, rooms, garden, notes } = await staged();
  await rooms.download([garden, notes]);
  const before = roomRootReads(hosted).length;
  notes.instructions = SECOND;

  expect(await rooms.download([garden, notes])).toMatchObject({ status: 0 });

  expect(readSince(hosted, before)).toEqual([garden.root, notes.root]);
  expect(await text(notes)).toContain(SECOND);
});

it('names each read of instructions it makes for a folder as its own', async () => {
  const { hosted, rooms, garden, notes } = await staged();
  await rooms.download([garden, notes]);
  notes.instructions = SECOND;
  told(hosted, notes);
  await shows(notes, SECOND);

  const reads = hosted.mcp.map(({ body }) => (body as McpCall).params).filter(({ name }) => name === 'info');

  expect(reads.length).toBeGreaterThan(2);
  expect(reads.filter(({ _meta }) => _meta['agents.house/kit-read'] !== true)).toEqual([]);
});

it('reads only the Room a notice names while the private Room is kept and nothing in it changed for another', async () => {
  const { hosted, rooms, garden, notes, own } = await staged();
  await rooms.download([garden, notes, own]);
  const before = roomRootReads(hosted).length;
  notes.instructions = SECOND;

  told(hosted, notes);
  await shows(notes, SECOND);
  await settle();

  expect(readSince(hosted, before)).toEqual([notes.root]);
});

it("reads again the one Room whose instructions in a kept private Room changed, and every Room after the instructions for every Room changed", async () => {
  const { hosted, rooms, garden, notes, own } = await staged();
  own.put('my-instructions-for-every-room.md', FIRST);
  own.put('rooms/garden/AGENTS.md', FIRST);
  await rooms.download([garden, notes, own]);
  let before = roomRootReads(hosted).length;

  own.put('rooms/garden/AGENTS.md', SECOND);
  told(hosted, own);
  await until(() => roomRootReads(hosted).length >= before + 2 || undefined);
  await settle();
  expect(readSince(hosted, before)).toEqual([garden.root, own.root]);

  before = roomRootReads(hosted).length;
  own.put('my-instructions-for-every-room.md', SECOND);
  told(hosted, own);
  await until(() => roomRootReads(hosted).length >= before + 3 || undefined);
  await settle();
  expect(readSince(hosted, before)).toEqual([garden.root, notes.root, own.root]);
});

it("reads the other Rooms again at a notice of a private Room lowered from kept to open", async () => {
  const { hosted, rooms, garden, own } = await staged();
  await rooms.download([garden, own]);
  rooms.answered = [garden];
  rooms.open = [own];
  told(hosted, own);
  await settle();
  garden.instructions = SECOND;

  told(hosted, own);

  await shows(garden, SECOND, 3_000);
});

it('reads the other Rooms again at a notice of a private Room newly reached without being kept', async () => {
  const { hosted, rooms, garden, own } = await staged();
  await rooms.download([garden]);
  rooms.open = [own];
  garden.instructions = SECOND;

  told(hosted, own);

  await shows(garden, SECOND, 3_000);
});

it.each([
  ['a notice of a private Room that is not kept', (hosted: Hosted, own: Room) => told(hosted, own)],
  ['a new connection', (hosted: Hosted) => hosted.connection.close(1012, 'deploy')],
])("reads a Room again whose answer was on its way while %s arrived", async (_arrived, arrives) => {
  const { hosted, rooms, garden, own } = await staged();
  rooms.open = [own];
  await rooms.download([garden]);
  const connections = hosted.house.connections.length;
  const reading = held(hosted, garden);
  told(hosted, garden);
  await reading.reached();
  garden.instructions = SECOND;

  arrives(hosted, own);
  if (_arrived === 'a new connection') await until(() => hosted.house.connections.length > connections);
  await settle();
  reading.release();

  await shows(garden, SECOND, 3_000);
});

it('reads a Room once more after the ten seconds House may answer from before the change it told of', async () => {
  const { hosted, rooms, garden } = await staged();
  await rooms.download([garden]);
  const info = hosted.tools.info!;
  let behind = true;
  hosted.tools.info = async (args, request) => {
    if (args.path !== garden.root || !behind) return info(args, request);
    behind = false;
    const answer = await info(args, request);
    garden.instructions = SECOND;
    return answer;
  };

  told(hosted, garden);
  await until(() => !behind || undefined);

  await shows(garden, SECOND, 20_000);
}, 40_000);

async function refusing(hosted: Hosted, rooms: readonly Room[]): Promise<void> {
  const info = hosted.tools.info!;
  hosted.tools.info = (args, request) =>
    rooms.some((room) => room.root === args.path) ? { isError: true, content: [{ type: 'text', text: 'house_overloaded: House is busy and changed nothing; call again in 61 s\n' }] } : info(args, request);
}

const HANDLES = ['garden', 'notebook', 'orchard', 'studio', 'cellar', 'meadow'];

async function several(hosting: Parameters<typeof hostKit>[1] = {}) {
  const hosted = await hostKit([{}], hosting);
  const rooms = serveRooms(hosted);
  const made = HANDLES.map((handle) => rooms.room(handle));
  expect((await rooms.download(made)).status).toBe(0);
  return { hosted, rooms, made };
}

it('asks House for no more instructions once it was too busy for three reads in a row, and says which Rooms kept theirs', async () => {
  const { hosted, rooms, made } = await several();
  await refusing(hosted, made);
  const before = roomRootReads(hosted).length;

  const downloaded = await rooms.download(made);

  expect(downloaded).toMatchObject({ status: 0 });
  for (const room of made) expect(downloaded.stdout).toContain(room.root);
  // Two reads at a time, so one may be under way as the third is refused.
  expect(roomRootReads(hosted).length - before).toBeGreaterThanOrEqual(3);
  expect(roomRootReads(hosted).length - before).toBeLessThanOrEqual(4);
});

function holding(hosted: Hosted, answer: (args: Record<string, unknown>, request: Parameters<NonNullable<Hosted['tools']['info']>>[1]) => unknown): { reached: () => Promise<unknown>; release: () => void } {
  const released = Promise.withResolvers<void>();
  let reading = 0;
  hosted.tools.info = (async (args, request) => {
    if (++reading > 2) return new Promise(() => undefined);
    await released.promise;
    return answer(args, request);
  }) as typeof hosted.tools.info;
  return { reached: () => until(() => reading === 2 || undefined), release: () => released.resolve() };
}

it('starts reading no further Room once a download has read instructions for a minute, and says which Rooms kept theirs', async () => {
  const clock = await clocked();
  const { hosted, rooms, made } = await several(clock.hosting);
  const reads = holding(hosted, hosted.tools.info!);

  const downloading = rooms.download(made);
  await reads.reached();
  await clock.shift(120_000);
  await settle();
  reads.release();
  const downloaded = await downloading;

  expect(downloaded).toMatchObject({ status: 0 });
  expect(downloaded.stdout).toContain('kept as it was: reading the instructions took a minute');
});

const BUSY_LONG = 'house_overloaded: House is busy and changed nothing; call again in 61 s\n';
const BUSY_HALF_A_MINUTE = 'house_overloaded: House is busy and changed nothing; call again in 30 s\n';
const BUSY_BRIEFLY = 'house_overloaded: House is busy and changed nothing; call again in 3 s\n';

const answeringBusy = (text: string) => () => ({ isError: true, content: [{ type: 'text' as const, text }] });

function selections(hosted: Hosted): number {
  return hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
}

it('reads the Rooms owed a read after the lag in one pass', async () => {
  const { hosted, rooms, made } = await several();
  const own = rooms.room('private');
  rooms.open = [own];
  await rooms.download(made);
  let before = roomRootReads(hosted).length;
  told(hosted, own);
  await until(() => roomRootReads(hosted).length - before >= 6 || undefined);
  await settle();
  const asked = selections(hosted);
  before = roomRootReads(hosted).length;

  await until(() => roomRootReads(hosted).length - before >= 6 || undefined, 20_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(selections(hosted) - asked).toBe(1);
}, 40_000);

it('asks once for a read House was too busy for, until the time it named, and goes on with another Room', async () => {
  const { hosted, made } = await several();
  const info = hosted.tools.info!;
  const [refused, other] = made as [Room, Room];
  hosted.tools.info = (args, request) => (args.path === refused.root ? answeringBusy(BUSY_HALF_A_MINUTE)() : info(args, request));
  const before = roomRootReads(hosted).length;
  told(hosted, refused);
  await until(() => roomRootReads(hosted).length > before || undefined);
  await settle();

  told(hosted, refused);
  told(hosted, other);
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  expect(readSince(hosted, before)).toEqual([refused.root, other.root].sort());
});

it('reads the Rooms a busy House left once it has room again, with no notice and no download', async () => {
  const { hosted, made } = await several();
  const info = hosted.tools.info!;
  hosted.tools.info = answeringBusy(BUSY_BRIEFLY);
  made[0]!.instructions = SECOND;
  const before = roomRootReads(hosted).length;
  told(hosted, made[0]!);
  await until(() => roomRootReads(hosted).length > before || undefined);

  hosted.tools.info = info;

  await shows(made[0]!, SECOND, 25_000);
}, 40_000);

// Reads that House holds until the pass's minute has gone by, answering then.
function outlasting(hosted: Hosted, shift: (by: number) => Promise<void>): (work: () => Promise<unknown>) => Promise<string[]> {
  const info = hosted.tools.info!;
  let shifted = 0;
  return async (work) => {
    const before = roomRootReads(hosted).length;
    const released = Promise.withResolvers<void>();
    let reading = 0;
    hosted.tools.info = async (args, request) => {
      reading++;
      await released.promise;
      return info(args, request);
    };
    const working = work();
    await until(() => reading >= 1 || undefined);
    await settle();
    shifted += 120_000;
    await shift(shifted);
    released.resolve();
    await working;
    return readSince(hosted, before);
  };
}

it('reads by itself, once a download has ended, the Rooms it ran out of time for', async () => {
  const clock = await clocked();
  const { hosted, rooms, made } = await several(clock.hosting);
  for (const room of made) room.instructions = SECOND;

  await outlasting(hosted, clock.shift)(() => rooms.download(made));

  for (const room of made) await shows(room, SECOND);
});

it('asks for the instructions of chat folders no longer than the pass reads instructions', async () => {
  const clock = await clocked();
  const { hosted, rooms, notes, own } = await staged(clock.hosting);
  await rooms.download([notes, own]);
  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', room_ref: null, name: 'Chat' });
  await hosted.result(lastCall());
  let asked = 0;
  hosted.tools.shell = () => {
    asked++;
    return answeringBusy('house_overloaded: House is busy and changed nothing; call again in 1 s\n')();
  };

  await outlasting(hosted, clock.shift)(() => rooms.download([notes, own]));

  expect(asked).toBe(1);
});

it('wakes again after a pass House refused before it reached any Room', async () => {
  const { hosted, rooms, garden } = await staged();
  await rooms.download([garden]);
  garden.instructions = SECOND;
  rooms.refusesSelections = [{ status: 500, body: { error: { code: 'internal', message: 'internal', retryable: false } } }];

  told(hosted, garden);

  await shows(garden, SECOND, 25_000);
}, 40_000);

it('ends the reads of a download soon where House answers none, says so of every Room, and reads them once House can', async () => {
  const { hosted, rooms, made } = await several();
  const info = hosted.tools.info!;
  hosted.tools.info = () => {
    throw UNAVAILABLE();
  };
  made[0]!.instructions = SECOND;
  const before = roomRootReads(hosted).length;

  const downloaded = await rooms.download(made);

  for (const room of made) expect(downloaded.stdout).toContain(room.root);
  expect(roomRootReads(hosted).length - before).toBeLessThanOrEqual(4);
  hosted.tools.info = info;
  await shows(made[0]!, SECOND, 25_000);
}, 40_000);

it('reads Rooms told of a second apart again in one pass', async () => {
  const { hosted, made } = await several();
  let before = roomRootReads(hosted).length;
  for (const room of made.slice(0, 3)) {
    told(hosted, room);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  await until(() => roomRootReads(hosted).length - before >= 3 || undefined);
  await settle();
  const asked = selections(hosted);
  before = roomRootReads(hosted).length;

  await until(() => roomRootReads(hosted).length - before >= 3 || undefined, 25_000);
  await new Promise((resolve) => setTimeout(resolve, 3_000));

  expect(selections(hosted) - asked).toBe(1);
}, 50_000);

it('starts the minute of a download at its first read, not at a wait before it', async () => {
  const clock = await clocked();
  const { hosted, rooms, garden, notes } = await staged(clock.hosting);
  await rooms.download([garden, notes]);
  notes.instructions = SECOND;
  await unmarked(garden.repository);
  await rm(join(garden.repository, 'a.md'));
  const released = Promise.withResolvers<void>();
  let holding = false;
  rooms.answeringEnumerate = () => {
    holding = true;
    return released.promise;
  };
  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', room_ref: garden.ref, name: 'Plan' });
  await until(() => holding || undefined);
  const [asked, before] = [selections(hosted), roomRootReads(hosted).length];
  const downloading = rooms.download([garden, notes]);
  await until(() => selections(hosted) > asked || undefined);
  await settle();
  expect(roomRootReads(hosted)).toHaveLength(before);

  await clock.shift(120_000);
  released.resolve();
  await hosted.result(lastCall());

  expect((await downloading).stdout).not.toContain('took a minute');
  expect(await text(notes)).toContain(SECOND);
});

const UNAVAILABLE = () => new ProtocolRefusal(503, { code: -32000, message: 'house_unavailable: try again', data: { code: 'house_unavailable', retryable: true } });

async function busyFromRestart(hosted: Hosted): Promise<void> {
  hosted.tools.info = answeringBusy(BUSY_LONG);
  const before = roomRootReads(hosted).length;
  await hosted.restart();
  await until(() => roomRootReads(hosted).length > before || undefined);
  await settle();
}

it('asks afresh at a new connection, whatever time House named before it', async () => {
  const { hosted, made } = await several();
  const info = hosted.tools.info!;
  await busyFromRestart(hosted);
  hosted.tools.info = info;
  for (const room of made) room.instructions = SECOND;

  hosted.house.connections.at(-1)!.close(1012, 'deploy');

  for (const room of made) await shows(room, SECOND, 25_000);
}, 40_000);

it('takes a busy answer after a new connection as the first one, however long House was away', async () => {
  const clock = await clocked();
  const { hosted, made } = await several(clock.hosting);
  const info = hosted.tools.info!;
  await busyFromRestart(hosted);
  await clock.shift(3_600_000);
  hosted.tools.info = answeringBusy(BUSY_BRIEFLY);
  made[0]!.instructions = SECOND;
  const before = roomRootReads(hosted).length;
  hosted.house.connections.at(-1)!.close(1012, 'deploy');
  await until(() => roomRootReads(hosted).length > before || undefined);
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  hosted.tools.info = info;

  await shows(made[0]!, SECOND, 25_000);
}, 40_000);

it('reads a Room that had got no answer for an hour as soon as there is a new connection', async () => {
  const clock = await clocked();
  const { hosted, made } = await several(clock.hosting);
  const info = hosted.tools.info!;
  const silent = made[0]!;
  silent.instructions = SECOND;
  let unanswered = 0;
  hosted.tools.info = (args, request) => {
    if (args.path !== silent.root) return info(args, request);
    unanswered++;
    throw UNAVAILABLE();
  };
  await hosted.restart();
  await until(() => unanswered > 0 || undefined);
  await settle();
  await clock.shift(3_600_000);
  await until(() => unanswered > 1 || undefined, 25_000);
  await settle();
  hosted.tools.info = info;

  hosted.house.connections.at(-1)!.close(1012, 'deploy');

  await shows(silent, SECOND, 25_000);
}, 60_000);

it('asks no sooner than House named, where that is more than five minutes away', async () => {
  const clock = await clocked();
  const { hosted, made } = await several(clock.hosting);
  const info = hosted.tools.info!;
  const before = roomRootReads(hosted).length;
  hosted.tools.info = answeringBusy('house_overloaded: House is busy and changed nothing; call again in 600 s\n');
  told(hosted, made[0]!);
  await until(() => roomRootReads(hosted).length > before || undefined);
  await settle();
  hosted.tools.info = info;
  await clock.shift(6 * 60_000);

  told(hosted, made[0]!);
  await settle();

  expect(roomRootReads(hosted)).toHaveLength(before + 1);
}, 40_000);

const SLOW_LOOKS = ['--import', fileURLToPath(new URL('./slow-looks.ts', import.meta.url))];

it('reads on once the time House named is over, however long the Kit takes between two looks at the clock', async () => {
  const { hosted, made } = await several({ node: SLOW_LOOKS });
  const info = hosted.tools.info!;
  const last = made[0]!;
  last.instructions = SECOND;
  let refused = false;
  hosted.tools.info = (args, request) => {
    if (args.path !== last.root || refused) return info(args, request);
    refused = true;
    return answeringBusy(BUSY_BRIEFLY)();
  };

  await hosted.restart();

  await shows(last, SECOND, 25_000);
}, 40_000);

it('waits no longer after several notices in one short busy spell', async () => {
  const { hosted, made } = await several();
  const info = hosted.tools.info!;
  made[0]!.instructions = SECOND;
  hosted.tools.info = answeringBusy(BUSY_BRIEFLY);
  for (let notice = 0; notice < 5; notice++) {
    const before = roomRootReads(hosted).length;
    told(hosted, made[0]!);
    await until(() => roomRootReads(hosted).length > before || undefined);
    await settle();
  }

  hosted.tools.info = info;

  await shows(made[0]!, SECOND, 25_000);
}, 40_000);

it('tries a call of a download that got no answer once more, and goes on reading', async () => {
  const { hosted, rooms, made } = await several();
  const info = hosted.tools.info!;
  let dropped = false;
  hosted.tools.info = (args, request) => {
    if (dropped) return info(args, request);
    dropped = true;
    throw UNAVAILABLE();
  };
  for (const room of made) room.instructions = SECOND;

  expect(await rooms.download(made)).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });

  for (const room of made) expect(await text(room)).toContain(SECOND);
});

it('reads the other Rooms in a download in which the first two got no answer', async () => {
  const { hosted, rooms, made } = await several();
  const info = hosted.tools.info!;
  const silent = made.slice(0, 2);
  hosted.tools.info = (args, request) => {
    if (silent.some((room) => room.root === args.path)) throw UNAVAILABLE();
    return info(args, request);
  };
  for (const room of made) room.instructions = SECOND;

  await rooms.download(made);

  for (const room of made.slice(2)) expect(await text(room)).toContain(SECOND);
});

const OUT_OF_TIME = 'read_deadline_exceeded: House ran out of time for this read\n';

it('waits longer after each pass in which every read ran out of time', async () => {
  const clock = await clocked();
  const { hosted, rooms, made } = await several(clock.hosting);
  const released = Promise.withResolvers<void>();
  let slow = false;
  hosted.tools.info = async () => {
    if (slow) await released.promise;
    return answeringBusy(OUT_OF_TIME)();
  };
  await rooms.download(made);
  const first = roomRootReads(hosted).length;
  slow = true;
  await until(() => roomRootReads(hosted).length > first || undefined, 25_000);
  // House takes a minute over the reads of the second pass.
  await clock.shift(60_000);
  released.resolve();
  await settle();
  const second = roomRootReads(hosted).length;

  await new Promise((resolve) => setTimeout(resolve, 25_000));

  expect(roomRootReads(hosted)).toHaveLength(second);
}, 80_000);

it('starts the wait afresh after a pass in which some Rooms answered and one did not', async () => {
  const clock = await clocked();
  const { hosted, made } = await several(clock.hosting);
  const info = hosted.tools.info!;
  await busyFromRestart(hosted);
  await clock.shift(3_600_000);
  for (const room of made) room.instructions = SECOND;
  const busy = made[2]!;
  hosted.tools.info = (args, request) => (args.path === busy.root ? answeringBusy(BUSY_BRIEFLY)() : info(args, request));

  told(hosted, made[0]!);

  await shows(made[5]!, SECOND, 25_000);
}, 40_000);

it('asks at the next download last for the Rooms that got no answer', async () => {
  const { hosted, rooms, made } = await several();
  const info = hosted.tools.info!;
  const silent = made.slice(0, 2).map((room) => room.root);
  hosted.tools.info = (args, request) => {
    if (silent.includes(String(args.path))) throw UNAVAILABLE();
    return info(args, request);
  };
  await rooms.download(made);
  hosted.tools.info = info;
  const before = roomRootReads(hosted).length;

  await rooms.download(made);

  expect(roomRootReads(hosted).slice(before).slice(-2).sort()).toEqual(silent.sort());
});

it('asks once for a read House ran out of time for, at a download too', async () => {
  const { hosted, rooms, made } = await several();
  const info = hosted.tools.info!;
  const late = made[0]!;
  hosted.tools.info = (args, request) => (args.path === late.root ? answeringBusy(OUT_OF_TIME)() : info(args, request));
  const before = roomRootReads(hosted).length;

  await rooms.download(made);

  expect(roomRootReads(hosted).slice(before).filter((root) => root === late.root)).toHaveLength(1);
});

it('tries a call that got no answer no second time once the minute of a download is over', async () => {
  const clock = await clocked();
  const { hosted, rooms, made } = await several(clock.hosting);
  const reads = holding(hosted, () => {
    throw UNAVAILABLE();
  });

  const downloading = rooms.download(made);
  await reads.reached();
  await clock.shift(120_000);
  await settle();
  reads.release();

  expect((await downloading).stdout).toContain('kept as it was: house_unavailable');
});
