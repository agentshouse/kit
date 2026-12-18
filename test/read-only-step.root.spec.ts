import { spawnSync } from 'node:child_process';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { settle, until } from './double.ts';
import { hostKit } from './environment.ts';
import { accountOf, filesUnder, temporaryHome } from './kit.ts';
import { tried } from './refused-writes.ts';
import { serveRooms } from './rooms.ts';

const REFUSED = ['Read-only file system', 'Read-only file system', 'Read-only file system', 'Read-only file system'];
const STEP = 'read-only-step.json';

function detached(folder: string): void {
  spawnSync('umount', ['--lazy', folder]);
}

function attachments(folder: string): number {
  return spawnSync('findmnt', ['--noheadings', '--output', 'TARGET'], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.includes(folder)).length;
}

it("moves as root each Room's folder the release before kept at the workspace's rooms into Kit's own folder, every unchanged file with it, attaches it read-only there, and sets aside, counts and reports none of them", async () => {
  const home = await temporaryHome();
  const hosted = await hostKit([{}], { home, skills: [] });
  const reports: unknown[] = [];
  hosted.house.route('POST', '/kit/local-copies/set-aside/report', (request) => {
    reports.push(request.body);
    return { body: {} };
  });
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.put('plan.md', 'Plant beans\n');
  garden.put('notes/week.md', 'Monday: rain\n');
  rooms.answered = [garden];
  expect((await rooms.download([garden])).status).toBe(0);
  const shown = dirname(garden.repository);
  const own = join(hosted.home, 'rooms', garden.handle);
  onTestFinished(() => detached(join(accountOf(home), 'house', 'rooms')));
  const record = join(hosted.home, 'local-copies', 'rooms', `${garden.ref}.json`);

  await hosted.restart(async () => {
    detached(shown);
    await rename(own, garden.repository);
    const held = JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>;
    await writeFile(record, JSON.stringify({ ...held, repository: garden.repository }));
    await rm(join(hosted.home, STEP), { force: true });
  });
  await until(async () => ((JSON.parse(await readFile(join(hosted.home, STEP), 'utf8')) as { reported?: true }).reported === true ? true : undefined));
  await settle();

  expect(await readFile(join(own, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect(await readFile(join(own, 'notes', 'week.md'), 'utf8')).toBe('Monday: rain\n');
  expect(attachments(shown)).toBe(1);
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect(tried(garden.repository, 'plan.md')).toEqual(REFUSED);
  expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({ repository: own });
  expect(JSON.parse(await readFile(join(hosted.home, STEP), 'utf8'))).toMatchObject({ files: 0, kept: [] });
  expect(await filesUnder(join(hosted.workspace, 'set-aside')).catch(() => [])).toEqual([]);
  expect(reports).toEqual([]);
});
