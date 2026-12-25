import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { hostKit, type Hosted } from './environment.ts';
import { house, manifestOf, serveRooms, type HouseRun, type Room } from './rooms.ts';

async function copied(): Promise<{ hosted: Hosted; rooms: ReturnType<typeof serveRooms>; notes: Room }> {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('a.md', 'a\n');
  expect((await rooms.download([notes])).status).toBe(0);
  return { hosted, rooms, notes };
}

function answered(run: Promise<HouseRun>): () => HouseRun | undefined {
  let told: HouseRun | undefined;
  void run.then((done) => {
    told = done;
  });
  return () => told;
}

function held(): { wait: () => Promise<void>; release: () => void; reached: () => boolean } {
  const released = Promise.withResolvers<void>();
  let asked = false;
  return {
    wait: () => {
      asked = true;
      return released.promise;
    },
    release: released.resolve,
    reached: () => asked,
  };
}

it('answers info on a document of a kept Room while a download waits for the changes of that Room', async () => {
  const { hosted, rooms, notes } = await copied();
  const enumeration = held();
  rooms.beforeEnumerate = enumeration.wait;
  const downloading = rooms.download([notes]);
  await until(() => enumeration.reached());

  const info = answered(house(hosted, hosted.workspace, 'info', JSON.stringify({ path: `${notes.root}/a.md` })));

  expect(await until(info)).toMatchObject({ status: 0, stderr: '' });
  enumeration.release();
  expect(await downloading).toMatchObject({ status: 0 });
});

it('lands a write while a download waits for the changes of that Room, and keeps the newer text once the download goes on', async () => {
  const { hosted, rooms, notes } = await copied();
  notes.put('a.md', 'a, from House\n');
  const enumeration = held();
  rooms.answeringEnumerate = enumeration.wait;
  const downloading = rooms.download([notes]);
  await until(() => enumeration.reached());
  rooms.answeringEnumerate = null;

  const change = { op: 'write', path: `${notes.root}/a.md`, base: notes.revision('a.md'), content: 'a, written here\n' };
  const written = answered(house(hosted, hosted.workspace, 'update', JSON.stringify({ changes: [change] })));

  expect(await until(written)).toMatchObject({ status: 0, stderr: '' });
  enumeration.release();
  expect(await downloading).toMatchObject({ status: 0 });
  expect(await readFile(join(notes.repository, 'a.md'), 'utf8')).toBe('a, written here\n');
  expect(await manifestOf(notes)).toMatchObject({ files: { 'a.md': { revision: notes.revision('a.md') } } });
});
