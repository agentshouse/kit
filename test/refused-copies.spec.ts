import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until, type Answer } from './double.ts';
import { hostKit, ProtocolRefusal } from './environment.ts';
import { OVERLOADED, serveRooms, type Rooms } from './rooms.ts';

const NAMED_S = 20;
const BUSY: Answer = { status: 503, body: { error: { ...OVERLOADED.error, retry_after: NAMED_S } } };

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
