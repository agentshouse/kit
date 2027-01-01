import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { clocked, GIT_IDENTITY, hostKit, type Hosted } from './environment.ts';
import { unmarked } from './kit.ts';
import { asides } from './refused-writes.ts';
import { digest, heldBack, house, manifestOf, serveRooms, type Room } from './rooms.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const COVER = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66]);
const KIT_MADE = ['refs/house', 'house-uploads'];

function git(cwd: string, ...args: string[]): string {
  const ran = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY } });
  if (ran.status !== 0) throw new Error(ran.stderr);
  return ran.stdout;
}

async function put(path: string, content: string | Buffer): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content);
}

async function gitState(repository: string): Promise<Record<string, string>> {
  const folder = join(repository, '.git');
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1));
  const kept = files.filter((path) => !KIT_MADE.some((made) => path === made || path.startsWith(`${made}/`))).sort();
  return Object.fromEntries(await Promise.all(kept.map(async (path) => [path, digest(await readFile(join(folder, path)))] as const)));
}

it("converts a copy an earlier Kit kept as a Git repository once, at the connection of its first start on this release, setting aside the change never pushed and its .git with it, and sending neither", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const plan = room.put('plan.md', 'one\ntwo\n');
  const memo = room.put('memo.md', 'memo\n');
  const before = room.put('behind.md', 'behind, first\n');
  const behind = room.put('behind.md', 'behind, second\n');
  room.put('capture/mail/one.md', 'one\n', 'source: s_mail\n');
  const photo = room.upload('photo.jpg', JPEG);
  room.upload('cover.jpg', COVER);
  const position = room.position;
  rooms.answered = [room];
  const repository = room.repository;
  await unmarked(hosted.workspace);
  await put(join(repository, 'plan.md'), 'one\ntwo\nmine, not pushed\n');
  await put(join(repository, 'memo.md'), 'memo\n');
  await put(join(repository, 'behind.md'), 'behind, first\n');
  await put(join(repository, 'capture/mail/one.md'), 'one\n');
  await put(join(repository, 'capture/mail/_provenance/one.md'), 'source: s_mail\n');
  await put(join(repository, 'photo.jpg'), JPEG);
  await put(join(repository, '.gitignore'), '# Kit writes this file and .ignore.\n/.gitignore\n/.ignore\n/capture\n');
  await put(join(repository, '.ignore'), '!/capture\n');
  git(repository, 'init', '-q', '-b', 'main');
  git(repository, 'add', 'plan.md', 'memo.md', 'behind.md', 'photo.jpg');
  git(repository, 'commit', '-q', '-m', 'House rooms/notebook');
  git(repository, 'update-ref', 'refs/house/received', 'HEAD');
  await mkdir(join(repository, '.git', 'house-uploads'));
  const held = await gitState(repository);
  const record = join(hosted.home, 'local-copies', 'rooms', `${room.ref}.json`);
  await put(
    record,
    JSON.stringify({
      key: `rooms/${room.ref}`,
      room_ref: room.ref,
      room_handle: 'notebook',
      repository,
      house: 'c'.repeat(40),
      position: String(position),
      log_epoch: room.logEpoch,
      write: [''],
      protected: ['capture', 'collaboration'],
      read_only: ['capture/mail/one.md', 'capture/mail/_provenance/one.md'],
      manifests: {
        ['b'.repeat(40)]: {
          parent: null,
          files: { 'plan.md': plan, 'memo.md': memo, 'behind.md': before, 'photo.jpg': photo },
          binary: { 'photo.jpg': { bytes: JPEG.length, sha256: digest(JPEG) } },
        },
        ['c'.repeat(40)]: { parent: 'b'.repeat(40), files: { 'behind.md': behind } },
      },
      moves: [],
      push: { state: 'submitted', changes: [{ op: 'replace', path: 'rooms/notebook/plan.md' }] },
    }),
  );
  room.put('memo.md', 'memo, from House\n');
  await hosted.restart();
  await until(async () => (await asides(hosted.workspace, 'notebook')).some(({ files }) => 'plan.md' in files));

  const downloaded = await house(hosted, '/', 'download');

  expect(downloaded).toEqual({ status: 0, stdout: 'Nothing new from House.\n', stderr: '' });
  expect((await readdir(repository)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'behind.md', 'capture', 'memo.md', 'photo.jpg', 'plan.md']);
  expect(await readFile(join(repository, 'plan.md'), 'utf8')).toBe('one\ntwo\n');
  expect(await readFile(join(repository, 'memo.md'), 'utf8')).toBe('memo, from House\n');
  expect(await readFile(join(repository, 'behind.md'), 'utf8')).toBe('behind, second\n');
  const [aside, ...more] = await asides(hosted.workspace, 'notebook');
  expect(more).toEqual([]);
  expect(Object.entries(aside!.files).filter(([path]) => !path.startsWith('.git/'))).toEqual([['plan.md', 'one\ntwo\nmine, not pushed\n']]);
  expect(await gitState(aside!.time)).toEqual(held);
  expect(await manifestOf(room)).toMatchObject({
    room_ref: room.ref,
    files: {
      'behind.md': { revision: behind, sha256: digest('behind, second\n'), bytes: 15 },
      'capture/mail/_provenance/one.md': expect.objectContaining({ read_only: true, sha256: digest('source: s_mail\n') }),
      'capture/mail/one.md': expect.objectContaining({ read_only: true, sha256: digest('one\n') }),
      'cover.jpg': { revision: room.revision('cover.jpg'), sha256: digest(COVER), bytes: COVER.length, skipped: true },
      'memo.md': { revision: room.revision('memo.md'), sha256: digest('memo, from House\n'), bytes: 17 },
      'photo.jpg': { revision: photo, sha256: digest(JPEG), bytes: JPEG.length },
      'plan.md': { revision: room.revision('plan.md'), sha256: digest('one\ntwo\n'), bytes: 8 },
    },
  });
  const converted = JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>;
  expect(Object.keys(converted).sort()).toEqual(['key', 'levelled', 'log_epoch', 'position', 'protected', 'repository', 'room_handle', 'room_ref', 'write']);

  expect(hosted.house.requests.filter((request) => request.path === '/kit/door/update')).toEqual([]);
  expect(git(aside!.time, 'log', '--format=%s')).toBe('House rooms/notebook\n');
});

function conversionReads(hosted: Hosted): number {
  return hosted.house.requests.filter((request) => request.path === '/kit/door/room-chunks/list' || request.path === '/kit/door/files/revisions/list').length;
}

const LATER = /the next download from \d\d:\d\d UTC converts it/;

async function earlierCopy(hosted: Hosted, room: Room, files: Record<string, string>, manifests: string[][], position = room.position): Promise<string> {
  await unmarked(hosted.workspace);
  for (const [path, content] of Object.entries(files)) await put(join(room.repository, path), content);
  git(room.repository, 'init', '-q', '-b', 'main');
  git(room.repository, 'add', '-A');
  git(room.repository, 'commit', '-q', '-m', 'House rooms/notebook');
  const commits = manifests.map((_, index) => String(index + 1).repeat(40));
  const record = join(hosted.home, 'local-copies', 'rooms', `${room.ref}.json`);
  await put(
    record,
    JSON.stringify({
      key: `rooms/${room.ref}`,
      room_ref: room.ref,
      room_handle: room.handle,
      repository: room.repository,
      house: commits.at(-1),
      position: String(position),
      log_epoch: room.logEpoch,
      write: [''],
      protected: ['capture', 'collaboration'],
      read_only: [],
      manifests: Object.fromEntries(
        manifests.map((pairs, index) => [commits[index], { parent: index === 0 ? null : commits[index - 1], files: Object.fromEntries(pairs.map((pair) => pair.split('=')).map(([path, revision]) => [path, revision === '' ? null : revision])) }]),
      ),
      moves: [],
    }),
  );
  return record;
}

it("converts a copy an earlier Kit kept holding a clone with a .git folder, setting the clone aside whole", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const plan = room.put('plan.md', 'one\n');
  const readme = room.put('app/README.md', "House's app\n");
  room.put('app/notes.md', 'notes\n', 'source: s_mail\n');
  const position = room.position;
  rooms.answered = [room];
  const repository = room.repository;
  const app = join(repository, 'app');
  await unmarked(hosted.workspace);
  await put(join(repository, 'plan.md'), 'one\n');
  await put(join(app, 'README.md'), 'my app\n');
  await put(join(app, '_provenance', 'notes.md'), 'my source\n');
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'mine');
  git(repository, 'init', '-q', '-b', 'main');
  git(repository, 'add', 'plan.md');
  git(repository, 'commit', '-q', '-m', 'House rooms/notebook');
  const held = await gitState(app);
  const record = join(hosted.home, 'local-copies', 'rooms', `${room.ref}.json`);
  await put(
    record,
    JSON.stringify({
      key: `rooms/${room.ref}`,
      room_ref: room.ref,
      room_handle: 'notebook',
      repository,
      house: 'b'.repeat(40),
      position: String(position),
      log_epoch: room.logEpoch,
      write: [''],
      protected: ['capture', 'collaboration'],
      read_only: ['app/_provenance/notes.md'],
      manifests: { ['b'.repeat(40)]: { parent: null, files: { 'plan.md': plan, 'app/README.md': readme } } },
      moves: [],
    }),
  );
  room.put('app/README.md', "House's app, newer\n");
  await hosted.restart();

  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stderr: '' });
  // The compare runs behind the passes, so a download can answer before the clone is set aside and its Room's text is back.
  await until(async () => Object.keys((await manifestOf(room)).files).length === 4 || undefined);

  const aside = (await asides(hosted.workspace, 'notebook')).find(({ files }) => 'app/README.md' in files);
  const clone = join(aside!.time, 'app');
  expect(await readFile(join(clone, 'README.md'), 'utf8')).toBe('my app\n');
  expect(await readFile(join(clone, '_provenance', 'notes.md'), 'utf8')).toBe('my source\n');
  expect(await gitState(clone)).toEqual(held);
  expect(await readFile(join(app, 'README.md'), 'utf8')).toBe("House's app, newer\n");
  expect(await readFile(join(app, 'notes.md'), 'utf8')).toBe('notes\n');
  expect(Object.keys((await manifestOf(room)).files).sort()).toEqual(['app/README.md', 'app/_provenance/notes.md', 'app/notes.md', 'plan.md']);
});

it("brings a copy an earlier Kit kept to what House changed that it received but never applied, setting aside the file changed here that House deleted", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const plan = room.put('plan.md', 'one\n');
  const gone = room.put('gone.md', 'gone\n');
  const kept = room.put('kept.md', 'kept\n');
  const added = room.put('added.md', 'added\n');
  room.remove('gone.md');
  room.remove('kept.md');
  rooms.answered = [room];
  await earlierCopy(hosted, room, { 'plan.md': 'one\n', 'gone.md': 'gone\n', 'kept.md': 'kept, mine\n' }, [
    [`plan.md=${plan}`, `gone.md=${gone}`, `kept.md=${kept}`],
    [`added.md=${added}`, 'gone.md=', 'kept.md='],
  ]);
  await hosted.restart();
  await until(async () => (await asides(hosted.workspace, 'notebook')).some(({ files }) => 'kept.md' in files));

  expect(hosted.house.requests.filter((request) => request.path === '/kit/door/update')).toEqual([]);
  expect((await asides(hosted.workspace, 'notebook')).map(({ files }) => Object.entries(files).filter(([path]) => !path.startsWith('.git/')))).toEqual([[['kept.md', 'kept, mine\n']]]);
  expect(existsSync(join(room.repository, 'kept.md'))).toBe(false);
  expect(await readFile(join(room.repository, 'added.md'), 'utf8')).toBe('added\n');
  expect(room.files.get('added.md')!.content).toBe('added\n');
  expect(existsSync(join(room.repository, 'gone.md'))).toBe(false);
  expect(room.files.has('gone.md')).toBe(false);
});

it('keeps a copy an earlier Kit kept unconverted when House does not answer a revision it reads, says why and from when it converts it, reads nothing for it before then, and converts it at the first download after', async () => {
  const clock = await clocked();
  const hosted = await hostKit([{}], clock.hosting);
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const plan = room.put('plan.md', 'one\n');
  rooms.answered = [room];
  const record = await earlierCopy(hosted, room, { 'plan.md': 'one\n' }, [[`plan.md=${plan}`]]);
  room.put('plan.md', 'one, later\n');
  const unavailable = { status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: House is unavailable; call again shortly', retryable: true } } };
  rooms.refusesReads = [unavailable, unavailable];
  await hosted.restart();
  await until(() => (rooms.refusesReads.length === 1 ? true : undefined));
  const reads = conversionReads(hosted);

  const refused = await house(hosted, '/', 'download');

  expect(refused).toMatchObject({ status: 1, stdout: '' });
  expect(refused.stderr.startsWith('house: rooms/notebook: Kit could not convert the copy an earlier Kit kept yet (house_unavailable: House is unavailable; call again shortly); ')).toBe(true);
  expect(refused.stderr).toMatch(LATER);
  expect(conversionReads(hosted)).toBe(reads);
  expect(JSON.parse(await readFile(record, 'utf8'))).toHaveProperty('manifests');
  expect(existsSync(join(room.repository, '.house'))).toBe(false);

  await clock.shift(2 * 60_000);
  rooms.refusesReads = [];
  expect(await house(hosted, '/', 'download')).toEqual({ status: 0, stdout: 'rooms/notebook: 1 file updated from House\n', stderr: '' });
  expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe('one, later\n');
  expect(JSON.parse(await readFile(record, 'utf8'))).not.toHaveProperty('manifests');
});

it('tries a copy an earlier Kit kept that cannot be converted yet once at each notice, though House refused the pass before', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const plan = room.put('plan.md', 'one\n');
  rooms.answered = [room];
  await earlierCopy(hosted, room, { 'plan.md': 'one\n' }, [[`plan.md=${plan}`]]);
  room.put('plan.md', 'one, later\n');
  rooms.refusesReads = [{ status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: House is unavailable', retryable: true } } }];
  const said = () => hosted.kit.stderr().split('Kit could not convert').length - 1;
  await hosted.restart();
  await until(() => said() > 0 || undefined);
  rooms.refusesSelections = [{ status: 503, body: { error: { code: 'house_overloaded', message: 'house_overloaded: House is busy; call again in 1 s', retryable: true, retry_after: 1 } } }];

  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
  await until(() => said() > 1 || undefined);
  // Two seconds are ample for a Kit that goes on at once to say it again.
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  expect(said()).toBe(2);
});

it('downloads every other Room when one copy an earlier Kit kept cannot be converted yet, names that copy, and exits with a failure', async () => {
  const clock = await clocked();
  const hosted = await hostKit([{}], clock.hosting);
  const rooms = serveRooms(hosted);
  const design = rooms.room('design');
  design.put('brief.md', 'Brief\n');
  await rooms.download([design]);
  const notes = rooms.room('notebook');
  const plan = notes.put('plan.md', 'one\n');
  rooms.answered = [design, notes];
  const record = await earlierCopy(hosted, notes, { 'plan.md': 'one\n' }, [[`plan.md=${plan}`]]);
  notes.put('plan.md', 'one, later\n');
  const unavailable = { status: 503, body: { error: { code: 'house_unavailable', message: 'house_unavailable: House is unavailable; call again shortly', retryable: true } } };
  rooms.refusesReads = [unavailable, unavailable];
  await hosted.restart();
  await until(() => (rooms.refusesReads.length === 1 ? true : undefined));
  design.put('brief.md', 'Brief, from House\n');

  const downloaded = await house(hosted, '/', 'download');

  expect(downloaded.status).toBe(1);
  expect(downloaded.stderr.startsWith('house: ')).toBe(true);
  const lines = downloaded.stderr.slice('house: '.length).split('\n').sort();
  expect(lines.filter((line) => !LATER.test(line))).toEqual(['', 'rooms/design: 1 file updated from House']);
  expect(lines.filter((line) => LATER.test(line))).toEqual([expect.stringMatching(/^rooms\/notebook: Kit could not convert the copy an earlier Kit kept yet \(house_unavailable: House is unavailable; call again shortly\); /)]);
  expect(await readFile(join(design.repository, 'brief.md'), 'utf8')).toBe('Brief, from House\n');
  expect(JSON.parse(await readFile(record, 'utf8'))).toHaveProperty('manifests');

  await clock.shift(2 * 60_000);
  rooms.refusesReads = [];
  expect(await house(hosted, '/', 'download')).toEqual({ status: 0, stdout: 'rooms/notebook: 1 file updated from House\n', stderr: '' });
  expect(await readFile(join(notes.repository, 'plan.md'), 'utf8')).toBe('one, later\n');
});

it("converts a copy an earlier Kit kept across the moves House made while it was away, so a file unchanged here follows its move, a file changed here is set aside and stands at its new path in House's text", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const plan = room.put('old/plan.md', 'plan\n');
  const memo = room.put('old/memo.md', 'memo\n');
  const draft = room.put('old/draft.md', 'one\ntwo\nthree\n');
  const before = room.position;
  room.move('old/plan.md', 'plan.md');
  room.move('old/memo.md', 'memo.md');
  room.move('old/draft.md', 'draft.md');
  room.put('memo.md', 'memo, later\n');
  room.put('draft.md', 'ONE\ntwo\nthree\n');
  rooms.answered = [room];
  await earlierCopy(
    hosted,
    room,
    { 'old/plan.md': 'plan\n', 'old/memo.md': 'memo\n', 'old/draft.md': 'one\ntwo\nTHREE\n' },
    [[`old/plan.md=${plan}`, `old/memo.md=${memo}`, `old/draft.md=${draft}`]],
    before,
  );

  await hosted.restart();
  await until(() => (existsSync(join(room.repository, 'memo.md')) && !existsSync(join(room.repository, 'old')) ? true : undefined));

  expect([...room.files.keys()].sort()).toEqual(['draft.md', 'memo.md', 'plan.md']);
  expect(room.files.get('draft.md')!.content).toBe('ONE\ntwo\nthree\n');
  expect(hosted.house.requests.filter((request) => request.path === '/kit/door/update')).toEqual([]);
  expect((await asides(hosted.workspace, 'notebook')).flatMap(({ files }) => Object.entries(files).filter(([path]) => !path.startsWith('.git/')))).toEqual([['old/draft.md', 'one\ntwo\nTHREE\n']]);
  expect(existsSync(join(room.repository, 'old'))).toBe(false);
  expect(await readFile(join(room.repository, 'plan.md'), 'utf8')).toBe('plan\n');
  expect(await readFile(join(room.repository, 'memo.md'), 'utf8')).toBe('memo, later\n');
  expect(await readFile(join(room.repository, 'draft.md'), 'utf8')).toBe('ONE\ntwo\nthree\n');
});

it("converts a copy an earlier Kit kept that records a document at a path House's layout no longer admits, reading that revision where House moved it, so the copy follows the move", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const schema = room.put('settings/schema.yaml', 'kinds: []\n');
  const before = room.position;
  room.move('settings/schema.yaml', 'settings/schema.md');
  room.unadmitted.add('settings/schema.yaml');
  rooms.answered = [room];
  const record = await earlierCopy(hosted, room, { 'settings/schema.yaml': 'kinds: []\n' }, [[`settings/schema.yaml=${schema}`]], before);

  await hosted.restart();
  await until(() => existsSync(join(room.repository, 'settings', 'schema.md')) && !existsSync(join(room.repository, 'settings', 'schema.yaml')));

  expect(JSON.parse(await readFile(record, 'utf8'))).not.toHaveProperty('manifests');
  expect(existsSync(join(room.repository, 'settings', 'schema.yaml'))).toBe(false);
  expect(await readFile(join(room.repository, 'settings', 'schema.md'), 'utf8')).toBe('kinds: []\n');
});

it('converts a copy an earlier Kit kept that records as text a file House holds as an attachment, recording that attachment at the revision the record names', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const room = rooms.room('notebook');
  const bytes = Buffer.from('date,amount\n2026-11-15,12\n');
  const statement = room.upload('bank/statement.csv', bytes);
  rooms.answered = [room];
  const record = await earlierCopy(hosted, room, { 'bank/statement.csv': bytes.toString('utf8') }, [[`bank/statement.csv=${statement}`]]);

  await hosted.restart();
  await until(async () => ((JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>).manifests === undefined ? true : undefined));

  expect((await manifestOf(room)).files['bank/statement.csv']).toEqual({ revision: statement, sha256: digest(bytes), bytes: bytes.length });
});

it('converts a copy an earlier Kit kept in a download a person asks for, whatever time House named to the Kit', async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const [notes, garden] = ['notebook', 'garden'].map((handle) => rooms.room(handle)) as [Room, Room];
  const plan = notes.put('plan.md', 'one\n');
  rooms.answered = [garden, notes];
  await earlierCopy(hosted, notes, { 'plan.md': 'one\n' }, [[`plan.md=${plan}`]]);
  notes.put('plan.md', 'one, later\n');
  await heldBack(hosted, rooms, 60, () => hosted.restart());

  const sent = Date.now();
  expect(await house(hosted, '/', 'download')).toMatchObject({ status: 0, stderr: '' });

  expect(Date.now() - sent).toBeLessThan(10_000);
  expect(await readFile(join(notes.repository, 'plan.md'), 'utf8')).toBe('one, later\n');
});
