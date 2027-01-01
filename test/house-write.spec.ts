import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { until } from './double.ts';
import { clocked, hostKit, lastCall, ProtocolRefusal, type Hosted, type Hosting, type McpCall } from './environment.ts';
import { temporaryDirectory } from './kit.ts';
import { house, houseThrough, manifestAt, manifestOf, serveRooms, type HouseRun, type Room, type Rooms } from './rooms.ts';

const OPERATION = 'agents.house/agent-operation';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const UNSENT = 'house: House is unreachable, so this call was not sent and nothing was written; send it again once House answers\n';

interface Stage {
  hosted: Hosted;
  rooms: Rooms;
  notes: Room;
  design: Room;
  drafts: string;
}

async function staged(hosting: Hosting = {}): Promise<Stage> {
  const hosted = await hostKit([{}], hosting);
  const rooms = serveRooms(hosted);
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'one\ntwo\nthree\n');
  notes.put('old.md', 'old\n');
  notes.upload('cover.jpg', JPEG);
  const design = rooms.room('design');
  design.put('brief.md', 'Brief\n');
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });
  return { hosted, rooms, notes, design, drafts: await temporaryDirectory() };
}

async function drafted({ drafts }: Stage, name: string, content: string | Buffer): Promise<string> {
  await writeFile(join(drafts, name), content);
  return join(drafts, name);
}

async function sessionIn({ hosted }: Stage, room: Room): Promise<{ bridge: string; folder: string }> {
  hosted.call({ kind: 'open', session_id: 'agent-session-1', agent_id: 'agent-1', room_ref: room.ref, name: 'house-1' });
  expect(await hosted.result(lastCall())).toHaveProperty('harness_session_id');
  const started = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'initialize'));
  return { bridge: (started.env as Record<string, string>).HOUSE_BRIDGE!, folder: room.repository };
}

it("ends a Session's house download where House cannot answer a read of instructions, rather than send that read without end", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const info = hosted.tools.info!;
  // House names a wait past the minute a download reads instructions in.
  const unavailable = { code: -32000, message: 'house_unavailable: try again', data: { code: 'house_unavailable', retryable: true, retry_after: 61 } };
  let reads = 0;
  hosted.tools.info = (args, request) => {
    if (args.path !== notes.root) return info(args, request);
    reads++;
    throw new ProtocolRefusal(503, unavailable);
  };
  let told: HouseRun | undefined;
  void houseThrough(hosted, bridge, folder, 'download').then((run) => {
    told = run;
  });

  const downloaded = await until(() => told);

  expect(downloaded).toMatchObject({ status: 0, stderr: '' });
  expect(downloaded.stdout).toContain('AGENTS.md kept as it was: house_unavailable: try again');
  expect(reads).toBe(1);
});

it("says of a read of instructions a Session's download lost what it says of a read, not what it says of a write", async () => {
  const clock = await clocked();
  const stage = await staged(clock.hosting);
  const { hosted, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const info = hosted.tools.info!;
  hosted.tools.info = async (args, request) => {
    if (args.path !== notes.root) return info(args, request);
    // The pass's minute goes by while the call is under way, so the bridge does not send it again.
    await clock.shift(120_000);
    return null;
  };

  const downloaded = await houseThrough(hosted, bridge, folder, 'download');

  expect(downloaded.stdout).toContain('AGENTS.md kept as it was: House is unreachable; call again in a minute');
});

function updating(changes: Record<string, unknown>[]): string {
  return JSON.stringify({ changes });
}

function sent(rooms: Rooms): unknown[] {
  return rooms.edits().map((received) => (received.body as McpCall).params.arguments!.changes);
}

function operations(rooms: Rooms): unknown[] {
  return rooms.edits().map((received) => (received.body as McpCall).params._meta[OPERATION]);
}

function text(folder: string, path: string): Promise<string> {
  return readFile(join(folder, path), 'utf8');
}

function refusal({ status, stdout, stderr }: HouseRun): string {
  expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
  return stderr;
}

it("creates a document and replaces one with the text of the local file house write names, each as one write change, and the stored text is in the Room's folder when the command returns", async () => {
  const stage = await staged();
  const { hosted, rooms, notes, drafts } = stage;
  const plan = notes.revision('plan.md');
  await drafted(stage, 'new.md', 'Überschrift\n');
  await drafted(stage, 'plan.md', 'one\ntwo\nthree\nfour\n');

  const created = await house(hosted, drafts, 'write', 'rooms/notebook/beds/new.md', 'new.md');
  expect(created).toMatchObject({ status: 0, stderr: '' });
  expect(created.stdout).toContain(`revision: ${notes.revision('beds/new.md')}`);
  expect(await text(notes.repository, 'beds/new.md')).toBe('Überschrift\n');

  expect(await house(hosted, '/', 'write', 'rooms/notebook/plan.md', join(drafts, 'plan.md'))).toMatchObject({ status: 0, stderr: '' });
  expect(await text(notes.repository, 'plan.md')).toBe('one\ntwo\nthree\nfour\n');

  expect(sent(rooms)).toEqual([
    [{ op: 'write', path: 'rooms/notebook/beds/new.md', content: 'Überschrift\n' }],
    [{ op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo\nthree\nfour\n', base: plan }],
  ]);
  const { files } = await manifestOf(notes);
  expect(files['plan.md']!.revision).toBe(notes.revision('plan.md'));
  expect(files['beds/new.md']!.revision).toBe(notes.revision('beds/new.md'));
});

// Between the next write's sending and its answer House tells of a change, and the Kit's look for it lands. `another` is what another writer did by then, before House took the write or after it.
function toldUnderTheWrite(hosted: Hosted, room: Room, another: () => void, order: 'before House took it' | 'after House took it' = 'before House took it'): void {
  const update = hosted.tools.update!;
  hosted.tools.update = async (args, request) => {
    hosted.tools.update = update;
    const taken = order === 'after House took it' ? await update(args, request) : undefined;
    another();
    room.put('sign.md', 'sign\n');
    hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: room.ref });
    await until(() => existsSync(join(room.repository, 'sign.md')) || undefined);
    return taken === undefined ? update(args, request) : taken;
  };
}

it("holds a new document in the Room's folder when house write returns, where a change House told of was brought while the write was under way", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const draft = await drafted(stage, 'new.md', 'mine\n');
  toldUnderTheWrite(hosted, notes, () => undefined);

  expect(await house(hosted, '/', 'write', 'rooms/notebook/new.md', draft)).toMatchObject({ status: 0, stderr: '' });

  expect(await text(notes.repository, 'new.md')).toBe('mine\n');
});

it("shows a move in the Room's folder when house update returns, where a change House told of was brought while the move was under way", async () => {
  const { hosted, notes } = await staged();
  toldUnderTheWrite(hosted, notes, () => undefined);

  expect(await house(hosted, '/', 'update', updating([{ op: 'move', path: 'rooms/notebook/plan.md', to: 'rooms/notebook/moved.md' }]))).toMatchObject({ status: 0, stderr: '' });

  expect(await text(notes.repository, 'moved.md')).toBe('one\ntwo\nthree\n');
  expect(existsSync(join(notes.repository, 'plan.md'))).toBe(false);
});

it("holds the merged text when house write returns, where another writer's earlier change of the document was brought while the write was under way", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const draft = await drafted(stage, 'plan.md', 'one\ntwo\nthree\nfour\n');
  toldUnderTheWrite(hosted, notes, () => notes.put('plan.md', 'ONE\ntwo\nthree\n'));

  expect(await house(hosted, '/', 'write', 'rooms/notebook/plan.md', draft)).toMatchObject({ status: 0, stderr: '' });

  expect(await text(notes.repository, 'plan.md')).toBe('ONE\ntwo\nthree\nfour\n');
});

it("shows a delete in the Room's folder when house update returns, where the text the delete names was brought while it was under way", async () => {
  const { hosted, notes } = await staged();
  const base = notes.put('plan.md', 'theirs\n');
  toldUnderTheWrite(hosted, notes, () => undefined);

  expect(await house(hosted, '/', 'update', updating([{ op: 'delete', path: 'rooms/notebook/plan.md', base }]))).toMatchObject({ status: 0, stderr: '' });

  expect(existsSync(join(notes.repository, 'plan.md'))).toBe(false);
});

it("keeps a document absent that another writer deleted after House took the write, where that delete was brought before the write's answer", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const draft = await drafted(stage, 'new.md', 'mine\n');
  toldUnderTheWrite(hosted, notes, () => notes.remove('new.md'), 'after House took it');

  expect(await house(hosted, '/', 'write', 'rooms/notebook/new.md', draft)).toMatchObject({ status: 0, stderr: '' });

  expect(existsSync(join(notes.repository, 'new.md'))).toBe(false);
});

function replacing(path: string, revision: string, room = 'notebook'): RegExp {
  const call = `house info '{"path":"rooms/${room}/${revision}"}' shows its text and who saved it`;
  return new RegExp(`^rooms/${room}/${path}: this replaced the version that came here \\d+ seconds? ago; if you did not start from it, ${call.replace(/[{}.]/g, '\\$&')}$`, 'm');
}

const REPLACED = 'this replaced';

it("names in a Session's answer the version its write replaced where another writer saved it last, each document once, and says nothing of one the Session itself saved or created", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const write = (path: string, content: string) => houseThrough(hosted, bridge, folder, 'update', updating([{ op: 'write', path: `rooms/notebook/${path}`, content }]));

  const created = await write('new.md', 'mine\n');
  const again = await write('new.md', 'mine, again\n');
  await houseThrough(hosted, bridge, folder, 'update', updating([{ op: 'edit', path: 'rooms/notebook/new.md', find: 'again', replace: 'once more' }]));
  const edited = await write('new.md', 'mine, after an edit\n');
  for (const { status, stdout } of [created, again, edited]) {
    expect(status).toBe(0);
    expect(stdout).not.toContain(REPLACED);
  }

  const theirs = await house(hosted, '/', 'update', updating([{ op: 'write', path: 'rooms/notebook/new.md', content: 'theirs\n' }]));
  expect(theirs.status).toBe(0);
  const saved = notes.revision('new.md');
  const over = await write('new.md', 'mine, over theirs\n');

  expect(over).toMatchObject({ status: 0, stderr: '' });
  expect(over.stdout).toMatch(replacing('new.md', saved));
  expect(over.stdout.split(REPLACED)).toHaveLength(2);
  expect(notes.history.get(saved)).toBe('theirs\n');
  expect(await text(folder, 'new.md')).toBe('mine, over theirs\n');
  expect((await write('new.md', 'mine, over mine\n')).stdout).not.toContain(REPLACED);
});

it("names the version a write replaced where a change of another computer brought it here, and says nothing where the call names its base", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const draft = await drafted(stage, 'plan.md', 'mine\n');
  const [first, second] = [notes.put('plan.md', 'theirs\n'), 'theirs, again\n'];
  await rooms.download([notes]);

  const over = await houseThrough(hosted, bridge, folder, 'write', 'rooms/notebook/plan.md', draft);
  const base = notes.put('plan.md', second);
  await rooms.download([notes]);
  const named = await houseThrough(hosted, bridge, folder, 'update', updating([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'mine, read\n', base }]));

  expect(over.stdout).toMatch(replacing('plan.md', first));
  expect(named.status).toBe(0);
  expect(named.stdout).not.toContain(REPLACED);
});

it('names every version a write outside a Session replaced, and says it in one line with a text House merged', async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const draft = await drafted(stage, 'plan.md', 'one\ntwo\nthree\nfour\n');
  const first = notes.revision('plan.md');

  expect((await house(hosted, '/', 'write', 'rooms/notebook/plan.md', draft)).stdout).toMatch(replacing('plan.md', first));
  const second = notes.revision('plan.md');
  notes.put('plan.md', 'zero\none\ntwo\nthree\nfour\n');
  await writeFile(draft, 'one\ntwo\nthree\nfour\nfive\n');

  const merged = await house(hosted, '/', 'write', 'rooms/notebook/plan.md', draft);

  expect(merged.stdout.split('\n').filter((line) => line.startsWith('rooms/notebook/plan.md: '))).toEqual([
    expect.stringMatching(new RegExp(`^rooms/notebook/plan\\.md: the stored text differs from what you sent; this replaced the version that came here \\d+ seconds? ago; .*rooms/notebook/${second.replaceAll('.', '\\.')}"`)),
  ]);
  expect(await text(notes.repository, 'plan.md')).toBe('zero\none\ntwo\nthree\nfour\nfive\n');
});

it('sends the texts of the files a house update names beside a content as one batch, a relative file from its own folder', async () => {
  const stage = await staged();
  const { hosted, rooms, notes, drafts } = stage;
  await drafted(stage, 'a.md', 'from a\n');
  const b = await drafted(stage, 'b.md', 'from b\n');

  const ran = await house(
    hosted,
    drafts,
    'update',
    updating([
      { op: 'write', path: 'rooms/notebook/a.md', file: 'a.md' },
      { op: 'write', path: 'rooms/notebook/b.md', file: b },
      { op: 'write', path: 'rooms/notebook/c.md', content: 'from c\n' },
    ]),
  );

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(sent(rooms)).toEqual([
    [
      { op: 'write', path: 'rooms/notebook/a.md', content: 'from a\n' },
      { op: 'write', path: 'rooms/notebook/b.md', content: 'from b\n' },
      { op: 'write', path: 'rooms/notebook/c.md', content: 'from c\n' },
    ],
  ]);
  for (const name of ['a', 'b', 'c']) expect(await text(notes.repository, `${name}.md`)).toBe(`from ${name}\n`);
});

it('sends nothing of a call that names file and content on one change, or a file that is absent, a folder or no UTF-8 text, and names the file', async () => {
  const stage = await staged();
  const { hosted, drafts } = stage;
  const draft = await drafted(stage, 'draft.md', 'draft\n');
  const photo = await drafted(stage, 'photo.md', JPEG);
  const absent = join(drafts, 'absent.md');
  const calls = hosted.mcp.length;
  const update = async (change: Record<string, unknown>) =>
    refusal(await house(hosted, drafts, 'update', updating([{ op: 'write', path: 'rooms/notebook/first.md', content: 'first\n' }, { op: 'write', path: 'rooms/notebook/x.md', ...change }])));
  const write = async (file: string) => refusal(await house(hosted, drafts, 'write', 'rooms/notebook/x.md', file));

  expect(await update({ file: draft, content: 'x\n' })).toBe(`house: changes[1] names both "file", ${draft}, and "content"; send one of them; nothing was sent\n`);
  for (const refused of [await update({ file: absent }), await write(absent)]) expect(refused).toBe(`house: ${absent} is not a readable file; nothing was sent\n`);
  for (const refused of [await update({ file: drafts }), await write(drafts)]) expect(refused).toBe(`house: ${drafts} is a folder, not a text file; nothing was sent\n`);
  for (const refused of [await update({ file: photo }), await write(photo)]) {
    expect(refused).toBe(`house: ${photo} holds bytes that are no UTF-8 text; nothing was sent, and house upload sends an attachment\n`);
  }

  expect(hosted.mcp).toHaveLength(calls);
});

it("fills in the record's revision for a write over a held document and a delete of a held document or attachment that name none, and leaves every other change as written", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const [plan, old, cover] = ['plan.md', 'old.md', 'cover.jpg'].map((path) => notes.revision(path));
  notes.put('kept.md', 'kept\n');
  notes.put('moving.md', 'moving\n');
  await rooms.download([notes]);
  const kept = notes.revision('kept.md');
  const changes = [
    { op: 'write', path: 'rooms/notebook/plan.md', content: 'ONE\ntwo\nthree\n' },
    { op: 'delete', path: 'rooms/notebook/old.md' },
    { op: 'delete', path: 'rooms/notebook/cover.jpg' },
    { op: 'write', path: 'rooms/notebook/new.md', content: 'new\n' },
    { op: 'move', path: 'rooms/notebook/moving.md', to: 'rooms/notebook/moved.md' },
    { op: 'write', path: 'rooms/notebook/kept.md', content: 'kept, mine\n', base: kept },
  ];

  expect(await house(hosted, '/', 'update', updating(changes))).toMatchObject({ status: 0, stderr: '' });

  expect(sent(rooms)).toEqual([
    [{ ...changes[0], base: plan }, { ...changes[1], base: old }, { ...changes[2], base: cover }, changes[3], changes[4], changes[5]],
  ]);
  expect(await readdir(notes.repository)).toEqual(expect.not.arrayContaining(['old.md', 'moving.md']));
  expect((await manifestOf(notes)).files).not.toHaveProperty('cover.jpg');

  await house(hosted, '/', 'update', updating([{ op: 'delete', path: 'rooms/notebook/beds' }]));
  await house(hosted, '/', 'update', updating([{ op: 'edit', path: 'rooms/notebook/plan.md', find: 'two', replace: 'TWO' }]));
  await house(hosted, '/', 'update', JSON.stringify({ mount: 'rooms/notebook/plan.md', changes: [changes[0]] }));

  expect(sent(rooms).slice(1)).toEqual([
    [{ op: 'delete', path: 'rooms/notebook/beds' }],
    [{ op: 'edit', path: 'rooms/notebook/plan.md', find: 'two', replace: 'TWO' }],
    [changes[0]],
  ]);
});

it("sends the revision a call names over the record's", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const read = notes.revision('plan.md');
  notes.put('plan.md', 'zero\none\ntwo\nthree\n');
  await rooms.download([notes]);
  expect((await manifestOf(notes)).files['plan.md']!.revision).not.toBe(read);

  const ran = await house(hosted, '/', 'update', updating([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo\nthree\nfour\n', base: read }]));

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(sent(rooms)).toEqual([[{ op: 'write', path: 'rooms/notebook/plan.md', content: 'one\ntwo\nthree\nfour\n', base: read }]]);
  expect(await text(notes.repository, 'plan.md')).toBe('zero\none\ntwo\nthree\nfour\n');
});

it('says that a text House merged differs from what was sent, the file holding the merged text, and prints the marked text and the reason of a clash, leaving the file as it was', async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const draft = await drafted(stage, 'plan.md', 'one\ntwo\nthree\nfour\n');
  const clash = await drafted(stage, 'clash.md', 'one\ntwo\nthree, mine\nfour\n');
  notes.put('plan.md', 'zero\none\ntwo\nthree\n');

  const merged = await house(hosted, '/', 'write', 'rooms/notebook/plan.md', draft);

  expect(merged).toMatchObject({ status: 0, stderr: '' });
  expect(merged.stdout).toContain('rooms/notebook/plan.md: the stored text differs from what you sent; ');
  expect(await text(notes.repository, 'plan.md')).toBe('zero\none\ntwo\nthree\nfour\n');
  expect((await manifestOf(notes)).files['plan.md']!.revision).toBe(notes.revision('plan.md'));

  const unmerged = await house(hosted, '/', 'write', 'rooms/notebook/new.md', draft);
  expect(unmerged.stdout).not.toContain('differs from what you sent');

  notes.put('plan.md', 'zero\none\ntwo\nthree, theirs\nfour\n');
  const refused = refusal(await house(hosted, '/', 'write', 'rooms/notebook/plan.md', clash));

  expect(refused).toMatch(/^house: edit_conflict: nothing was written; /);
  for (const line of ['<<<<<<< current', 'three, theirs', '=======', 'three, mine', '>>>>>>> yours']) expect(refused).toContain(line);
  expect(await text(notes.repository, 'plan.md')).toBe('zero\none\ntwo\nthree\nfour\n');
  expect(notes.files.get('plan.md')!.content).toBe('zero\none\ntwo\nthree, theirs\nfour\n');
});

it('refuses a write at once while House is out of reach, in a Session and outside one, and sends nothing of it once House answers again', async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const draft = await drafted(stage, 'plan.md', 'one\n');
  const change = updating([{ op: 'write', path: 'rooms/notebook/plan.md', file: draft }]);
  const calls = hosted.mcp.length;
  const back = await hosted.house.leave();
  const began = Date.now();

  for (const through of [undefined, bridge]) {
    expect(refusal(await houseThrough(hosted, through, '/', 'write', 'rooms/notebook/plan.md', draft))).toBe(UNSENT);
    expect(refusal(await houseThrough(hosted, through, '/', 'update', change))).toBe(UNSENT);
  }
  expect(Date.now() - began).toBeLessThan(10_000);

  const connections = hosted.house.connections.length;
  await back();
  await until(() => hosted.house.connections.length > connections, 45_000);
  expect(await houseThrough(hosted, bridge, '/', 'search', '{"query":"after"}')).toMatchObject({ status: 0 });

  const named = hosted.mcp.slice(calls).map((received) => (received.body as McpCall).params.name);
  expect(named).toContain('search');
  expect(named).not.toContain('update');
  expect(await text(folder, 'plan.md')).toBe('one\ntwo\nthree\n');
}, 90_000);

it('asks again, under the same operation, for an answer lost after House took the write, in a Session and outside one, and the document is written once', async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);

  for (const through of [undefined, bridge]) {
    const [calls, written] = [rooms.edits().length, notes.batches.length];
    const draft = await drafted(stage, 'plan.md', `written ${through === undefined ? 'outside' : 'in'} a Session\n`);
    rooms.dropsEdits = 1;

    expect(await houseThrough(hosted, through, '/', 'write', 'rooms/notebook/plan.md', draft)).toMatchObject({ status: 0, stderr: '' });

    const resent = operations(rooms).slice(calls);
    expect(resent).toHaveLength(2);
    expect(resent[1]).toBe(resent[0]);
    expect(notes.batches).toHaveLength(written + 1);
    expect(await text(folder, 'plan.md')).toBe(`written ${through === undefined ? 'outside' : 'in'} a Session\n`);
    await rooms.download([notes]);
  }
});

it('says that a write may have taken effect where no answer comes back outside a Session, once it was sent four times as one operation', async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const draft = await drafted(stage, 'plan.md', 'one\n');
  rooms.dropsEdits = 10;

  expect(refusal(await house(hosted, '/', 'write', 'rooms/notebook/plan.md', draft))).toBe(
    'house: the call to House ended with no result; a write may or may not have taken effect, so read before you repeat it\n',
  );

  expect(operations(rooms)).toHaveLength(4);
  expect(new Set(operations(rooms)).size).toBe(1);
  expect(notes.batches).toHaveLength(1);
});

it("fills in no revision in a Room held at the Read level, prints House's refusal of a house write over a document there, and writes no file", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const draft = await drafted(stage, 'plan.md', 'mine\n');
  const shed = rooms.room('shed');
  shed.put('plan.md', 'Shed\n');
  rooms.open = [shed];
  await rooms.download([notes]);

  expect(refusal(await house(hosted, '/', 'write', 'rooms/shed/plan.md', draft))).toContain('path_exists');
  await house(hosted, '/', 'update', updating([{ op: 'delete', path: 'rooms/shed/plan.md' }]));
  expect(await house(hosted, '/', 'write', 'rooms/shed/new.md', draft)).toMatchObject({ status: 0, stderr: '' });

  expect(sent(rooms)).toEqual([
    [{ op: 'write', path: 'rooms/shed/plan.md', content: 'mine\n' }],
    [{ op: 'delete', path: 'rooms/shed/plan.md' }],
    [{ op: 'write', path: 'rooms/shed/new.md', content: 'mine\n' }],
  ]);
  expect(shed.files.get('plan.md')!.content).toBe('Shed\n');
  await expect(readdir(shed.repository)).rejects.toMatchObject({ code: 'ENOENT' });

  rooms.open = [shed, notes];
  await rooms.download([]);
  expect(refusal(await house(hosted, '/', 'write', 'rooms/notebook/plan.md', draft))).toContain('path_exists');
  expect(await text(notes.repository, 'plan.md')).toBe('one\ntwo\nthree\n');
});

it('writes into the Room that has a name now, though an earlier Room of that name is still recorded', async () => {
  const stage = await staged();
  const { hosted, rooms, notes, design, drafts } = stage;
  expect(await rooms.download([design])).toMatchObject({ status: 0 });
  notes.handle = 'notebook-before';
  const next = rooms.room('notebook');
  next.put('plan.md', 'newer\n');
  expect(await rooms.download([next, design])).toMatchObject({ status: 0 });
  const plan = next.revision('plan.md');
  await drafted(stage, 'new.md', 'New\n');
  await drafted(stage, 'plan.md', 'newest\n');

  expect(await house(hosted, drafts, 'write', 'rooms/notebook/new.md', 'new.md')).toMatchObject({ status: 0, stderr: '' });
  expect(await text(next.repository, 'new.md')).toBe('New\n');
  expect(await house(hosted, drafts, 'write', 'rooms/notebook/plan.md', 'plan.md')).toMatchObject({ status: 0, stderr: '' });
  expect(await text(next.repository, 'plan.md')).toBe('newest\n');

  expect(sent(rooms)).toEqual([
    [{ op: 'write', path: 'rooms/notebook/new.md', content: 'New\n' }],
    [{ op: 'write', path: 'rooms/notebook/plan.md', content: 'newest\n', base: plan }],
  ]);
});

it("reads a write against the Room that has a name now, and writes nothing into the folder of the Room that had it, while that folder is still to be renamed", async () => {
  const stage = await staged();
  const { hosted, rooms, notes, design, drafts } = stage;
  const old = notes.archive('old.md');
  const earlier = notes.repository;
  expect(await rooms.download([design, notes])).toMatchObject({ status: 0 });
  const released = Promise.withResolvers<void>();
  let held = false;
  rooms.beforeEnumerate = () => {
    held = true;
    return released.promise;
  };
  const restoring = house(hosted, '/', 'room_update', JSON.stringify({ op: 'restore', room: 'notebook', ref: old }));
  await until(() => held);
  rooms.beforeEnumerate = null;
  notes.handle = 'notebook-before';
  design.handle = 'drawings';
  const next = rooms.room('notebook');
  const downloading = rooms.download([design, notes, next]);
  const record = join(hosted.home, 'local-copies', 'rooms', `${design.ref}.json`);
  await until(async () => (JSON.parse(await readFile(record, 'utf8')) as { room_handle: string }).room_handle === 'drawings');
  await drafted(stage, 'plan.md', 'newest\n');
  await drafted(stage, 'new.md', 'New\n');

  const plan = house(hosted, drafts, 'write', 'rooms/notebook/plan.md', 'plan.md');
  await until(() => rooms.edits().length === 1);
  const added = house(hosted, drafts, 'write', 'rooms/notebook/new.md', 'new.md');
  await until(() => rooms.edits().length === 2);
  expect(sent(rooms)).toEqual([
    [{ op: 'write', path: 'rooms/notebook/plan.md', content: 'newest\n' }],
    [{ op: 'write', path: 'rooms/notebook/new.md', content: 'New\n' }],
  ]);
  expect(await readdir(earlier)).toContain('plan.md');
  released.resolve();

  expect(await plan).toMatchObject({ status: 0, stderr: '' });
  expect(await added).toMatchObject({ status: 0, stderr: '' });
  await restoring;
  expect(await downloading).toMatchObject({ status: 0 });
  expect(await text(next.repository, 'plan.md')).toBe('newest\n');
  expect(await text(next.repository, 'new.md')).toBe('New\n');
  expect(await text(notes.repository, 'plan.md')).toBe('one\ntwo\nthree\n');
  expect(await readdir(notes.repository)).not.toContain('new.md');
});

it("holds a document in the Room's folder when the room_update whose restore brings it back returns", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const [old, plan, cover] = ['old.md', 'plan.md', 'cover.jpg'].map((path) => notes.archive(path));
  await rooms.download([notes]);
  expect(await readdir(notes.repository)).not.toContain('old.md');

  expect(await house(hosted, '/', 'room_update', JSON.stringify({ op: 'restore', room: 'notebook', ref: old }))).toMatchObject({ status: 0, stderr: '' });
  expect(await text(notes.repository, 'old.md')).toBe('old\n');
  expect(await house(hosted, '/', 'room_update', JSON.stringify({ op: 'restore', room: 'notebook', ref: plan }))).toMatchObject({ status: 0, stderr: '' });
  expect(await text(notes.repository, 'plan.md')).toBe('one\ntwo\nthree\n');
  expect(await house(hosted, '/', 'room_update', JSON.stringify({ op: 'restore', room: notes.ref, ref: cover }))).toMatchObject({ status: 0, stderr: '' });
  expect((await manifestOf(notes)).files['cover.jpg']).toMatchObject({ revision: notes.revision('cover.jpg'), skipped: true });

  const again = notes.archive('old.md');
  expect(await houseThrough(hosted, bridge, folder, 'download')).toMatchObject({ status: 0 });
  expect(await readdir(folder)).not.toContain('old.md');
  expect(await houseThrough(hosted, bridge, folder, 'room_update', JSON.stringify({ op: 'restore', room: 'notebook', ref: again }))).toMatchObject({ status: 0, stderr: '' });
  expect(await text(folder, 'old.md')).toBe('old\n');
});

it("takes each document's revision from its own Room's record and writes each Room's file for a batch over two Rooms, from a Session working in one of them and from a folder outside every Room", async () => {
  const stage = await staged();
  const { hosted, rooms, notes, design } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const batch = (said: string) =>
    updating([
      { op: 'write', path: 'rooms/notebook/plan.md', content: `plan, ${said}\n` },
      { op: 'write', path: 'rooms/design/brief.md', content: `brief, ${said}\n` },
    ]);
  const bases = (call: number) => (sent(rooms)[call] as { base?: string }[]).map((change) => change.base);
  const before = [notes.revision('plan.md'), design.revision('brief.md')];

  expect(await house(hosted, stage.drafts, 'update', batch('outside'))).toMatchObject({ status: 0, stderr: '' });

  expect(bases(0)).toEqual(before);
  expect(await text(notes.repository, 'plan.md')).toBe('plan, outside\n');
  expect(await text(design.repository, 'brief.md')).toBe('brief, outside\n');
  expect(await houseThrough(hosted, bridge, folder, 'download')).toMatchObject({ status: 0 });
  const between = [notes.revision('plan.md'), design.revision('brief.md')];

  expect(await houseThrough(hosted, bridge, '/', 'update', batch('in a Session'))).toMatchObject({ status: 0, stderr: '' });

  expect(bases(1)).toEqual(between);
  expect(await text(folder, 'plan.md')).toBe('plan, in a Session\n');
  expect((await manifestAt(hosted.home, folder)).files['plan.md']!.revision).toBe(notes.revision('plan.md'));
  expect(await text(design.repository, 'brief.md')).toBe('brief, in a Session\n');
  expect((await manifestOf(design)).files['brief.md']!.revision).toBe(design.revision('brief.md'));
});

it("replaces a held document of another Room than the Session's and, from a folder outside every Room, one of any Room, with house write", async () => {
  const stage = await staged();
  const { hosted, rooms, notes, design, drafts } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const first = await drafted(stage, 'first.md', 'first\n');
  const second = await drafted(stage, 'second.md', 'second\n');
  const held = design.revision('brief.md');

  expect(await houseThrough(hosted, bridge, folder, 'write', 'rooms/design/brief.md', first)).toMatchObject({ status: 0, stderr: '' });
  expect(await text(design.repository, 'brief.md')).toBe('first\n');
  const between = design.revision('brief.md');
  expect(await house(hosted, drafts, 'write', 'rooms/design/brief.md', second)).toMatchObject({ status: 0, stderr: '' });
  expect(await text(design.repository, 'brief.md')).toBe('second\n');

  expect((sent(rooms) as { base?: string }[][]).map(([change]) => change!.base)).toEqual([held, between]);
});

it("sends a Session's batch above 4 MB, whose texts come from files, as one staged batch", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const { bridge, folder } = await sessionIn(stage, notes);
  const plan = notes.revision('plan.md');
  const line = 'a line of a long document\n';
  const long = line.repeat(Math.ceil(1_500_000 / line.length));
  const files = await Promise.all(['one', 'two', 'plan'].map((name) => drafted(stage, `${name}.md`, `${name}\n${long}`)));

  const ran = await houseThrough(
    hosted,
    bridge,
    '/',
    'update',
    updating([
      { op: 'write', path: 'rooms/notebook/two.md', file: files[1] },
      { op: 'write', path: 'rooms/notebook/one.md', file: files[0] },
      { op: 'write', path: 'rooms/notebook/plan.md', file: files[2] },
    ]),
  );

  expect(ran).toMatchObject({ status: 0, stderr: '' });
  expect(rooms.prepared).toEqual([expect.objectContaining({ paths: ['rooms/notebook/one.md', 'rooms/notebook/plan.md', 'rooms/notebook/two.md'] })]);
  expect(rooms.uploaded).toHaveLength(1);
  expect(JSON.parse(rooms.uploaded[0]!.toString('utf8'))).toEqual({
    changes: [
      { op: 'write', path: 'rooms/notebook/two.md', content: `two\n${long}` },
      { op: 'write', path: 'rooms/notebook/one.md', content: `one\n${long}` },
      { op: 'write', path: 'rooms/notebook/plan.md', content: `plan\n${long}`, base: plan },
    ],
  });
  expect(rooms.edits()).toHaveLength(1);
  expect((rooms.edits()[0]!.body as McpCall).params.arguments).toEqual({
    paths: ['rooms/notebook/one.md', 'rooms/notebook/plan.md', 'rooms/notebook/two.md'],
    upload: expect.objectContaining({ bytes: rooms.uploaded[0]!.length }),
  });
  expect(notes.batches).toHaveLength(1);
  for (const name of ['one', 'two', 'plan']) expect(await text(folder, `${name}.md`)).toBe(`${name}\n${long}`);
});

it("sends nothing to a Room whose files Kit keeps while Kit is stopped, and says how to start it, and writes straight to House in a Room Kit keeps no files of", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const draft = await drafted(stage, 'plan.md', 'mine\n');
  const shed = rooms.room('shed');
  hosted.kit.input.destroy();
  process.kill(hosted.kit.pid, 'SIGKILL');
  await hosted.kit.exited;

  expect(refusal(await house(hosted, '/', 'write', 'rooms/notebook/plan.md', draft))).toBe(
    "house: Kit, which keeps this Room's files here, is not running on this computer, so nothing was sent; house connect starts it\n",
  );
  expect(rooms.edits()).toEqual([]);

  expect(await house(hosted, '/', 'write', 'rooms/shed/new.md', draft)).toMatchObject({ status: 0, stderr: '' });
  expect(shed.files.get('new.md')!.content).toBe('mine\n');
  expect(await text(notes.repository, 'plan.md')).toBe('one\ntwo\nthree\n');
});

it('explains house write and refuses one that names no file', async () => {
  const stage = await staged();
  const { hosted, drafts } = stage;
  const usage = 'usage: house write <path> <file>, <path> a Room path, rooms/<handle>/<path>, and <file> a local file of UTF-8 text';

  const help = await house(hosted, drafts, 'help', 'write');
  expect(help).toMatchObject({ status: 0, stderr: '' });
  expect(help.stdout.split('\n')[0]).toBe(usage);
  expect(help.stdout).toContain('a "write" change of house update takes "file", a local file, in place of "content" too');
  expect(await house(hosted, drafts, 'write', '--help')).toEqual(help);
  expect(refusal(await house(hosted, drafts, 'write', 'rooms/notebook/plan.md'))).toBe(`house: ${usage}\n`);
  expect(refusal(await house(hosted, drafts, 'write', 'rooms/notebook/plan.md', 'a.md', 'b.md'))).toBe(`house: unexpected argument b.md; ${usage}\n`);
});
