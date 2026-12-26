import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { clocked, hostKit, lastCall, ProtocolRefusal, type Hosted } from './environment.ts';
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

const OPEN = ['garden', 'notebook', 'orchard', 'studio', 'cellar', 'meadow'];

async function open(hosting: Parameters<typeof hostKit>[1] = {}) {
  const hosted = await hostKit([{}], hosting);
  const rooms = serveRooms(hosted);
  rooms.open = OPEN.map((handle) => rooms.room(handle));
  expect((await rooms.download([])).status).toBe(0);
  return { hosted, rooms };
}

it('asks House for no more instructions once a Room gives up on a busy House, and says which Rooms kept theirs', async () => {
  const { hosted, rooms } = await open();
  await refusing(hosted, rooms.open);
  const before = roomRootReads(hosted).length;

  const downloaded = await rooms.download([]);

  expect(downloaded).toMatchObject({ status: 0 });
  for (const room of rooms.open) expect(downloaded.stdout).toContain(room.root);
  expect(roomRootReads(hosted).length - before).toBe(2);
});

it('starts reading no further Room once a download has read instructions for a minute, and says which Rooms kept theirs', async () => {
  const clock = await clocked();
  const { hosted, rooms } = await open(clock.hosting);
  const before = roomRootReads(hosted).length;
  const info = hosted.tools.info!;
  const released = Promise.withResolvers<void>();
  let reading = 0;
  hosted.tools.info = async (args, request) => {
    reading++;
    await released.promise;
    return info(args, request);
  };

  const downloading = rooms.download([]);
  await until(() => reading === 2);
  await clock.shift(120_000);
  await settle();
  released.resolve();
  const downloaded = await downloading;

  expect(downloaded).toMatchObject({ status: 0 });
  expect(roomRootReads(hosted).length - before).toBe(2);
  expect(downloaded.stdout).toContain('kept as it was');
});

const BUSY_LONG = 'house_overloaded: House is busy and changed nothing; call again in 61 s\n';
const BUSY_BRIEFLY = 'house_overloaded: House is busy and changed nothing; call again in 3 s\n';

const answeringBusy = (text: string) => () => ({ isError: true, content: [{ type: 'text' as const, text }] });

function selections(hosted: Hosted): number {
  return hosted.house.requests.filter((request) => request.path === '/kit/local-copies/selection/read').length;
}

it('reads the Rooms owed a read after the lag in one pass', async () => {
  const { hosted, rooms } = await open();
  const own = rooms.room('private');
  rooms.open = [...rooms.open, own];
  await rooms.download([]);
  let before = roomRootReads(hosted).length;
  told(hosted, own);
  await until(() => roomRootReads(hosted).length - before >= 7 || undefined);
  await settle();
  const asked = selections(hosted);
  before = roomRootReads(hosted).length;

  await until(() => roomRootReads(hosted).length - before >= 7 || undefined, 20_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(selections(hosted) - asked).toBe(1);
}, 40_000);

it('asks once at a pass after one House was too busy for, rather than for a minute again', async () => {
  const { hosted, rooms } = await open();
  hosted.tools.info = answeringBusy(BUSY_BRIEFLY);
  let before = roomRootReads(hosted).length;
  told(hosted, rooms.open[0]!);
  await until(() => roomRootReads(hosted).length > before || undefined);
  before = roomRootReads(hosted).length;

  told(hosted, rooms.open[0]!);
  await until(() => roomRootReads(hosted).length > before || undefined);
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  expect(roomRootReads(hosted).length - before).toBe(1);
});

it('reads the Rooms a busy House left once it has room again, with no notice and no download', async () => {
  const { hosted, rooms } = await open();
  const info = hosted.tools.info!;
  hosted.tools.info = answeringBusy(BUSY_BRIEFLY);
  rooms.open[0]!.instructions = SECOND;
  const before = roomRootReads(hosted).length;
  told(hosted, rooms.open[0]!);
  await until(() => roomRootReads(hosted).length > before || undefined);

  hosted.tools.info = info;

  await shows(rooms.open[0]!, SECOND, 25_000);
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

it('reads first, at the next download, the Rooms the last one ran out of time for', async () => {
  const clock = await clocked();
  const { hosted, rooms } = await open(clock.hosting);
  const slowly = outlasting(hosted, clock.shift);

  const first = await slowly(() => rooms.download([]));
  const second = await slowly(() => rooms.download([]));

  expect(first).toHaveLength(2);
  expect(second.filter((root) => first.includes(root))).toEqual([]);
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

it('asks no more than twice for each Room House cannot answer, and reads them once it can', async () => {
  const { hosted, rooms } = await open();
  const info = hosted.tools.info!;
  hosted.tools.info = () => {
    throw new ProtocolRefusal(503, { code: -32000, message: 'house_unavailable: try again', data: { code: 'house_unavailable', retryable: true } });
  };
  rooms.open[0]!.instructions = SECOND;
  const before = roomRootReads(hosted).length;

  await rooms.download([]);

  expect(roomRootReads(hosted).length - before).toBe(2 * rooms.open.length);
  hosted.tools.info = info;
  await shows(rooms.open[0]!, SECOND, 25_000);
}, 40_000);

it('reads Rooms told of a second apart again in one pass', async () => {
  const { hosted, rooms } = await open();
  let before = roomRootReads(hosted).length;
  for (const room of rooms.open.slice(0, 3)) {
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

it('takes a busy answer after a new connection as the first one, however long House was away', async () => {
  const clock = await clocked();
  const { hosted, rooms } = await open(clock.hosting);
  const info = hosted.tools.info!;
  hosted.tools.info = answeringBusy(BUSY_LONG);
  await rooms.download([]);
  await clock.shift(3_600_000);
  hosted.tools.info = answeringBusy(BUSY_BRIEFLY);
  rooms.open[0]!.instructions = SECOND;
  const before = roomRootReads(hosted).length;
  hosted.connection.close(1012, 'deploy');
  await until(() => roomRootReads(hosted).length > before || undefined);
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  hosted.tools.info = info;

  await shows(rooms.open[0]!, SECOND, 25_000);
}, 40_000);

it('waits no longer after several notices in one short busy spell', async () => {
  const { hosted, rooms } = await open();
  const info = hosted.tools.info!;
  rooms.open[0]!.instructions = SECOND;
  hosted.tools.info = answeringBusy(BUSY_BRIEFLY);
  for (let notice = 0; notice < 5; notice++) {
    const before = roomRootReads(hosted).length;
    told(hosted, rooms.open[0]!);
    await until(() => roomRootReads(hosted).length > before || undefined);
    await settle();
  }

  hosted.tools.info = info;

  await shows(rooms.open[0]!, SECOND, 25_000);
}, 40_000);

it('tries a call of a download that got no answer once more, and goes on reading', async () => {
  const { hosted, rooms } = await open();
  const info = hosted.tools.info!;
  let dropped = false;
  hosted.tools.info = (args, request) => {
    if (dropped) return info(args, request);
    dropped = true;
    throw UNAVAILABLE();
  };
  for (const room of rooms.open) room.instructions = SECOND;

  expect(await rooms.download([])).toMatchObject({ status: 0, stdout: 'Nothing new from House.\n' });

  for (const room of rooms.open) expect(await text(room)).toContain(SECOND);
});

it('reads the Rooms that got no answer last time after the others, so two of them hold none back', async () => {
  const { hosted, rooms } = await open();
  const info = hosted.tools.info!;
  const silent = rooms.open.slice(0, 2);
  hosted.tools.info = (args, request) => {
    if (silent.some((room) => room.root === args.path)) throw UNAVAILABLE();
    return info(args, request);
  };
  for (const room of rooms.open) room.instructions = SECOND;

  await rooms.download([]);
  await rooms.download([]);

  for (const room of rooms.open.slice(2)) expect(await text(room)).toContain(SECOND);
});

const OUT_OF_TIME = 'read_deadline_exceeded: House ran out of time for this read\n';

it('waits longer after each pass in which every read ran out of time', async () => {
  const clock = await clocked();
  const { hosted, rooms } = await open(clock.hosting);
  const released = Promise.withResolvers<void>();
  let slow = false;
  hosted.tools.info = async () => {
    if (slow) await released.promise;
    return answeringBusy(OUT_OF_TIME)();
  };
  await rooms.download([]);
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
  const { hosted, rooms } = await open(clock.hosting);
  const info = hosted.tools.info!;
  hosted.tools.info = answeringBusy(BUSY_LONG);
  await rooms.download([]);
  await clock.shift(3_600_000);
  for (const room of rooms.open) room.instructions = SECOND;
  const busy = rooms.open[2]!;
  hosted.tools.info = (args, request) => (args.path === busy.root ? answeringBusy(BUSY_BRIEFLY)() : info(args, request));

  told(hosted, rooms.open[0]!);

  await shows(rooms.open[5]!, SECOND, 25_000);
}, 40_000);

it('asks first for the Rooms that got no answer longest ago, once every Room has got none', async () => {
  const { hosted, rooms } = await open();
  const info = hosted.tools.info!;
  const silent = rooms.open.slice(0, 2).map((room) => room.root);
  hosted.tools.info = (args, request) => {
    if (silent.includes(String(args.path))) throw UNAVAILABLE();
    return info(args, request);
  };
  await rooms.download([]);
  hosted.tools.info = () => {
    throw UNAVAILABLE();
  };
  await rooms.download([]);
  const before = roomRootReads(hosted).length;

  await rooms.download([]);

  expect([...new Set(roomRootReads(hosted).slice(before))].slice(4).sort()).toEqual(silent.sort());
});

it('asks once for a read House ran out of time for, at a download too', async () => {
  const { hosted, rooms } = await open();
  hosted.tools.info = answeringBusy(OUT_OF_TIME);
  const before = roomRootReads(hosted).length;

  await rooms.download([]);

  expect(roomRootReads(hosted).length - before).toBe(rooms.open.length);
});

it('tries a call that got no answer no second time once the minute of a download is over', async () => {
  const clock = await clocked();
  const { hosted, rooms } = await open(clock.hosting);
  const released = Promise.withResolvers<void>();
  let reading = 0;
  hosted.tools.info = async () => {
    reading++;
    await released.promise;
    throw UNAVAILABLE();
  };
  const downloading = rooms.download([]);
  await until(() => reading === 2 || undefined);
  await clock.shift(120_000);
  await settle();
  released.resolve();

  await downloading;

  expect(reading).toBe(2);
});
