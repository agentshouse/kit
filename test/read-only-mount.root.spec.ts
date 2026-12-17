import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { until } from './double.ts';
import { hostKit, LOGIN_SHELL, type Hosted } from './environment.ts';
import { accountOf, filesUnder, runKit, stop, temporaryDirectory, temporaryHome, type KitRun } from './kit.ts';
import { house, serveRooms, type Room, type Rooms } from './rooms.ts';
import { bytesUnder, tried } from './refused-writes.ts';

const REFUSED = ['Read-only file system', 'Read-only file system', 'Read-only file system', 'Read-only file system'];
const INSTRUCTIONS = 'Write dates as YYYY-MM-DD.\n';

function detached(folder: string): void {
  spawnSync('umount', ['--lazy', folder]);
}

function attachments(folder: string): number {
  return spawnSync('findmnt', ['--noheadings', '--output', 'TARGET'], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.includes(folder)).length;
}

async function staged(home?: string): Promise<{ hosted: Hosted; rooms: Rooms; garden: Room }> {
  const account = home ?? (await temporaryHome());
  const hosted = await hostKit([{}], { home: account, skills: [] });
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.put('plan.md', 'Plant beans\n');
  garden.instructions = INSTRUCTIONS;
  rooms.answered = [garden];
  expect((await rooms.download([garden])).stdout).toContain(`rooms/garden: copied to ${garden.repository}\n`);
  onTestFinished(() => detached(join(accountOf(account), 'house', 'rooms')));
  return { hosted, rooms, garden };
}

async function shows(path: string, text: string): Promise<void> {
  await until(async () => ((await readFile(path, 'utf8').catch(() => null)) === text ? true : undefined));
}

async function resident(home: string): Promise<KitRun> {
  const kit = runKit(['resident'], { HOME: accountOf(home), ...LOGIN_SHELL });
  await until(() => (kit.stderr().includes('run house login') ? true : undefined));
  return kit;
}

it("refuses root's write, new file, rename and delete from a process Kit did not start, shows Kit's next text at once, keeps the attachment through Kit's restart and makes it again after the container's", async () => {
  const { hosted, garden } = await staged();
  const own = join(hosted.home, 'rooms', 'garden', 'plan.md');
  const before = await bytesUnder(garden.repository);

  expect(tried(garden.repository, 'plan.md')).toEqual(REFUSED);
  expect(tried(garden.repository, 'AGENTS.md')).toEqual(REFUSED);
  expect(await bytesUnder(garden.repository)).toEqual(before);
  expect(await readFile(own, 'utf8')).toBe('Plant beans\n');

  garden.put('plan.md', 'Plant peas\n');
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: garden.ref });
  await shows(garden.repository.concat('/plan.md'), 'Plant peas\n');

  await hosted.restart();
  expect(attachments(dirname(garden.repository))).toBe(1);
  expect(tried(garden.repository, 'plan.md')).toEqual(REFUSED);

  await hosted.restart(async () => detached(dirname(garden.repository)));
  expect(attachments(dirname(garden.repository))).toBe(1);
  expect(tried(garden.repository, 'plan.md')).toEqual(REFUSED);
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant peas\n');
  expect(await filesUnder(join(hosted.workspace, 'set-aside')).catch(() => [])).toEqual([]);
});

it('sets aside what it finds at rooms before it attaches the files, sends none of it and names it once', async () => {
  const { hosted, rooms, garden } = await staged();
  const shown = dirname(garden.repository);

  await hosted.restart(async () => {
    detached(shown);
    await mkdir(join(shown, 'garden', 'drafts'), { recursive: true });
    await writeFile(join(shown, 'garden', 'plan.md'), 'my secret plan\n');
    await writeFile(join(shown, 'garden', 'drafts', 'new.md'), 'my secret draft\n');
    await writeFile(join(shown, 'stray.md'), 'my secret stray\n');
  });

  expect(tried(garden.repository, 'plan.md')).toEqual(REFUSED);
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  const aside = join(hosted.workspace, 'set-aside');
  const held = Object.fromEntries(await Promise.all((await filesUnder(aside)).map(async (file) => [file.slice(aside.length + 1).replace(/^([^/]+)\/[^/]+/, '$1'), await readFile(file, 'utf8')] as const)));
  expect(held).toEqual({ 'garden/plan.md': 'my secret plan\n', 'garden/drafts/new.md': 'my secret draft\n', 'stray.md/stray.md': 'my secret stray\n' });

  const answers = [await house(hosted, hosted.workspace, 'info', '{"path":"rooms/garden"}'), await house(hosted, hosted.workspace, 'info', '{"path":"rooms/garden"}')];
  expect(answers.map(({ stdout }) => stdout.includes('rooms/garden/plan.md') && stdout.includes('rooms/garden/drafts/new.md'))).toEqual([true, false]);
  expect(hosted.house.requests.filter((request) => JSON.stringify(request.body ?? null).includes('my secret'))).toEqual([]);
  expect(rooms.edits()).toEqual([]);
});

it("sets aside what is written past the refusal into Kit's own folder", async () => {
  const { hosted, garden } = await staged();

  await writeFile(join(hosted.home, 'rooms', 'garden', 'plan.md'), 'mine\n');
  expect((await house(hosted, hosted.workspace, 'info', '{"path":"rooms/garden/plan.md"}')).stdout).toContain('Set aside, not sent');

  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect(await Promise.all((await filesUnder(join(hosted.workspace, 'set-aside', 'garden'))).map((file) => readFile(file, 'utf8')))).toEqual(['mine\n']);
});

it('attaches the files at a start with no credential in Kit home, and the folder still refuses a write', async () => {
  const { hosted, garden } = await staged();
  stop(hosted.kit.pid);
  await hosted.kit.exited;
  detached(dirname(garden.repository));
  await rm(join(hosted.home, 'credential.json'));

  await resident(hosted.home);

  expect(tried(garden.repository, 'plan.md')).toEqual(REFUSED);
  expect(await readFile(join(garden.repository, 'plan.md'), 'utf8')).toBe('Plant beans\n');
});

it("moves the workspace with its set-aside folder, leaving nothing attached at the old root and the Rooms read-only at the new one", async () => {
  const { hosted, garden } = await staged();
  await writeFile(join(hosted.home, 'rooms', 'garden', 'plan.md'), 'mine\n');
  await house(hosted, hosted.workspace, 'info', '{"path":"rooms/garden/plan.md"}');
  const root = join(await temporaryDirectory(), 'moved');
  onTestFinished(() => detached(join(root, 'rooms')));

  const settings = runKit(['settings', 'workspace', root], { HOME: accountOf(hosted.home) });
  expect(await settings.exited).toBe(0);
  await hosted.kit.exited;

  expect(attachments(hosted.workspace)).toBe(0);
  expect(await readdir(hosted.workspace)).toEqual([]);
  expect(await Promise.all((await filesUnder(join(root, 'set-aside', 'garden'))).map((file) => readFile(file, 'utf8')))).toEqual(['mine\n']);
  const moved = join(root, 'rooms', garden.handle);
  expect(tried(moved, 'plan.md')).toEqual(REFUSED);
  expect(await readFile(join(moved, 'plan.md'), 'utf8')).toBe('Plant beans\n');
});
