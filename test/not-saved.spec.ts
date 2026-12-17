import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { hostKit, type Hosted } from './environment.ts';
import { intoCopy, serveRooms, upload, type Room, type Rooms } from './rooms.ts';

const PROTECTED = 'protected_path: rooms/notebook/capture/x.md is not writable';

const LIMITED = "limit_reached: you reached today's Write limit; try again at 2026-11-17T00:00:00.000Z";

const MARKDOWN = 'it is Markdown, which holds text only: UTF-8 without NUL, at most 1000000 bytes';

function batches(hosted: Hosted): { operation_id: string; changes: Record<string, unknown>[] }[] {
  return hosted.house.requests
    .filter((request) => request.path === '/kit/door/update')
    .map((request) => request.body as { operation_id: string; changes: Record<string, unknown>[] });
}

async function record(hosted: Hosted, room: Room): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(hosted.home, 'local-copies/conversations', `agent-session-1.${room.ref}.json`), 'utf8')) as Record<string, unknown>;
}

async function copied(): Promise<{ hosted: Hosted; rooms: Rooms; room: Room }> {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  room.put('plan.md', 'one\ntwo\nthree\n');
  expect(await rooms.download([room])).toMatchObject({ status: 0 });
  await intoCopy(hosted, room);
  return { hosted, rooms, room };
}

it("lands the files House accepts of a batch it refuses for one file under a new operation id, keeps that file pending with House's line, sends it again with the next upload", async () => {
  const { hosted, room } = await copied();
  const plan = room.revision('plan.md');
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nthree\nfour\n');
  await mkdir(join(room.repository, 'capture'));
  await writeFile(join(room.repository, 'capture', 'x.md'), 'held\n');

  expect(await upload(hosted, room)).toEqual({
    status: 1,
    stdout: '',
    stderr: `house: House accepted 1 file of rooms/notebook.\nrooms/notebook/capture/x.md: not saved: ${PROTECTED}\n`,
  });

  const sent = batches(hosted);
  const four = { op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo\nthree\nfour\n', base: plan };
  const held = { op: 'write', path: 'rooms/notebook/capture/x.md', content: 'held\n' };
  expect(sent.map((batch) => batch.changes)).toEqual([[held, four], [four]]);
  expect(sent[1]!.operation_id).not.toBe(sent[0]!.operation_id);
  expect(room.files.get('plan.md')!.content).toBe('one\ntwo\nthree\nfour\n');
  expect(room.files.has('capture/x.md')).toBe(false);
  expect(await readFile(join(room.repository, 'capture', 'x.md'), 'utf8')).toBe('held\n');
  expect(await record(hosted, room)).toMatchObject({ refused: { 'capture/x.md': PROTECTED } });

  expect(await upload(hosted, room)).toEqual({ status: 1, stdout: '', stderr: `house: rooms/notebook/capture/x.md: not saved: ${PROTECTED}\n` });
  expect(batches(hosted).slice(2).map((batch) => batch.changes)).toEqual([[held]]);

  await writeFile(join(room.repository, 'capture', 'x.md'), Buffer.from([0xff, 0xfe, 0x00]));
  expect(await upload(hosted, room)).toEqual({ status: 1, stdout: '', stderr: `house: rooms/notebook/capture/x.md: not saved: ${MARKDOWN}\n` });
  expect(batches(hosted)).toHaveLength(3);
  expect(MARKDOWN).not.toMatch(/house (upload|download)/);

  await rm(join(room.repository, 'capture', 'x.md'));
  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'Nothing to upload: rooms/notebook matches House.\n', stderr: '' });
  expect(await record(hosted, room)).not.toHaveProperty('refused');
});

it('keeps the whole change set pending with the reason of a refusal that names no file, and the next upload lands it', async () => {
  const { hosted, rooms, room } = await copied();
  await writeFile(join(room.repository, 'plan.md'), 'one\ntwo\nthree\nfour\n');
  await writeFile(join(room.repository, 'new.md'), 'new\n');
  rooms.writeUnits = 0;

  const stopped = await upload(hosted, room);

  expect(stopped.status).toBe(1);
  expect(stopped.stderr).toContain(LIMITED);
  expect(await record(hosted, room)).toMatchObject({
    refused: { 'new.md': LIMITED, 'plan.md': LIMITED },
    pending: { changes: [{ path: 'rooms/notebook/new.md' }, { path: 'rooms/notebook/plan.md' }] },
  });
  expect((await upload(hosted, room)).status).toBe(1);

  rooms.writeUnits = Infinity;
  expect(await upload(hosted, room)).toEqual({ status: 0, stdout: 'House accepted 2 files of rooms/notebook.\n', stderr: '' });
  expect(new Set(batches(hosted).map((batch) => batch.operation_id)).size).toBe(1);
  expect(room.files.get('new.md')!.content).toBe('new\n');
  expect(await record(hosted, room)).not.toHaveProperty('refused');
});
