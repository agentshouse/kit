import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONVERSATION_META_KEY } from '@agentshouse/kit-wire';
import { listSkills } from '@agentshouse/skills';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { settle, until, type Received } from './double.ts';
import { clocked, hostKit, lastCall, type Hosted, type Hosting, type McpCall } from './environment.ts';
import { accountOf, runKit } from './kit.ts';
import { house, manifestAt, serveRooms, type Room, type Rooms } from './rooms.ts';

const PROTECTED = 'protected_path: rooms/notebook/capture/x.md is not writable';
const MARKDOWN = 'it is Markdown, which holds text only: UTF-8 without NUL, at most 1000000 bytes';
const MARKED = '<<<<<<< mine\nPlant peas\n=======\nPlant corn\n>>>>>>> theirs\n';
const HOUR = 60 * 60_000;
// Twenty seconds outlast the three a save waits after the last change on a loaded runner.
const SAVED_MS = 20_000;

interface Staged {
  hosted: Hosted;
  rooms: Rooms;
  notes: Room;
  design: Room;
  takes: Received[];
  session: string;
}

interface Output {
  hookEventName: string;
  permissionDecision?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
}

interface Event {
  session?: string;
  cwd?: string;
  mode?: string;
  project?: string;
  environment?: Record<string, string>;
  fields?: Record<string, unknown>;
}

async function staged(hosting: Hosting = {}): Promise<Staged> {
  const hosted = await hostKit([{}], hosting);
  const rooms = serveRooms(hosted);
  const takes: Received[] = [];
  const names = new Map<string, string>();
  hosted.house.route('POST', '/kit/local-copies/session-names/take', (request) => {
    takes.push(request);
    const { cli, operation_id: operation } = request.body as { cli: string; operation_id: string };
    if (!names.has(operation)) names.set(operation, `${cli}-${names.size + 4}`);
    return { body: { name: names.get(operation) } };
  });
  const notes = rooms.room('notebook');
  notes.put('plan.md', 'Plant beans\n');
  notes.put('beds/north.md', 'Beans\n');
  const design = rooms.room('design');
  design.put('brief.md', 'Brief\n');
  rooms.answered = [notes, design];
  await rooms.download([notes, design]);
  return { hosted, rooms, notes, design, takes, session: randomUUID() };
}

async function commandOf(hosted: Hosted): Promise<string> {
  const settings = JSON.parse(await readFile(join(accountOf(hosted.home), '.claude', 'settings.json'), 'utf8')) as {
    hooks: { PreToolUse: { hooks: { command: string }[] }[] };
  };
  return settings.hooks.PreToolUse[0]!.hooks[0]!.command;
}

async function hooked(staged: Staged, tool: string, input: Record<string, unknown>, event: Event = {}): Promise<Output | null> {
  const { hosted } = staged;
  const command = await commandOf(hosted);
  const cwd = event.cwd ?? accountOf(hosted.home);
  const child = spawn('/bin/sh', ['-c', command], {
    env: { PATH: process.env.PATH, HOME: accountOf(hosted.home), CLAUDE_PROJECT_DIR: event.project ?? cwd, ...event.environment },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  child.stdin.end(
    JSON.stringify({
      session_id: event.session ?? staged.session,
      transcript_path: join(accountOf(hosted.home), '.claude', 'projects', 'transcript.jsonl'),
      cwd,
      prompt_id: randomUUID(),
      permission_mode: event.mode ?? 'bypassPermissions',
      effort: { level: 'high' },
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_input: input,
      tool_use_id: 'toolu_01',
      ...event.fields,
    }),
  );
  const status = await new Promise((resolve) => child.on('close', resolve));
  expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
  return stdout === '' ? null : (JSON.parse(stdout) as { hookSpecificOutput: Output }).hookSpecificOutput;
}

function copyOf({ hosted }: Staged, room: Room, name = 'claude-4'): string {
  return join(hosted.workspace, 'copies', name, room.handle);
}

function notice(room: Room, copy: string): string {
  return `your work in ${room.handle} happens in your copy ${copy}`;
}

async function bashed(staged: Staged, command: string, event: Event = {}): Promise<string> {
  const output = await hooked(staged, 'Bash', { command, description: 'a step' }, event);
  return output?.updatedInput === undefined ? command : (output.updatedInput.command as string);
}

function shell(hosted: Hosted, cwd: string, command: string): { status: number | null; stdout: string; cwd: string } {
  const ran = spawnSync('/bin/bash', ['-c', `eval "$1"; status=$?; printf '\\n%s' "$(pwd -P)"; exit $status`, 'bash', command], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: accountOf(hosted.home) },
  });
  const at = ran.stdout.lastIndexOf('\n');
  return { status: ran.status, stdout: ran.stdout.slice(0, at), cwd: ran.stdout.slice(at + 1) };
}

async function absent(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
}

async function disconnected({ hosted }: Staged): Promise<() => void> {
  const release = hosted.house.holdConnections();
  const closed = hosted.kit.stderr().split('connection closed').length;
  hosted.house.connections.at(-1)!.transport.terminate();
  await until(() => hosted.kit.stderr().split('connection closed').length > closed);
  return release;
}

function doorSaves(hosted: Hosted): Received[] {
  return hosted.house.requests.filter((request) => request.path === '/kit/door/update');
}

function refusedIn(hosted: Hosted, path: string, reason: string): Promise<true> {
  return until(() => (hosted.kit.stderr().includes(`${path}: not saved: ${reason}`) ? true : undefined), SAVED_MS);
}

function reportsOutside(hosted: Hosted): unknown[] {
  return hosted.unsaved.filter((received) => received.path === '/kit/local-copies/not-saved/report').map((received) => received.body);
}

function notSaved(...files: [string, string][]): string {
  return ['Not saved:', ...files.map(([path, reason]) => `- ${path}: ${reason}`)].join('\n');
}

async function opened(stage: Staged, room: Room | null, name: string): Promise<{ bridge: string; copy: string; event: Event }> {
  const { hosted } = stage;
  hosted.call({ kind: 'open', conversation_id: 'conversation-1', agent_id: 'agent-1', room_ref: room?.ref ?? null, name });
  const answer = (await hosted.result(lastCall())) as { provider_session_id?: string; refused?: string };
  if (answer.provider_session_id === undefined) throw new Error(`the open was refused: ${answer.refused}`);
  const started = await until(async () => (await hosted.adapterLog()).find((entry) => entry.method === 'initialize'));
  const bridge = (started.env as Record<string, string>).HOUSE_BRIDGE!;
  const copy = room === null ? hosted.workingDirectory : join(hosted.workspace, 'copies', name, room.handle);
  return { bridge, copy, event: { cwd: copy, project: copy, environment: { HOUSE_BRIDGE: bridge } } };
}

function labelled(rooms: Rooms, conversation: string): Received[] {
  return rooms.edits().filter((received) => (received.body as McpCall).params._meta[CONVERSATION_META_KEY] === conversation);
}

async function sessionRecords(hosted: Hosted): Promise<Record<string, unknown>[]> {
  const folder = join(hosted.home, 'local-copies', 'cli-sessions');
  const names = (await readdir(folder)).filter((name) => name.endsWith('.json')).sort();
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(folder, name), 'utf8')) as Record<string, unknown>));
}

it("sends a file tool's path into the session's own copy, made at its first call from House's current state, and tells it once per copy", async () => {
  const stage = await staged();
  const { notes, design, takes } = stage;
  notes.put('late.md', 'Written in House after the folder was made\n');
  notes.instructions = 'Write dates as YYYY-MM-DD.\n';
  const copy = copyOf(stage, notes);

  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md'), limit: 5 })).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(copy, 'plan.md'), limit: 5 },
    additionalContext: notice(notes, copy),
  });
  expect(await readFile(join(copy, 'late.md'), 'utf8')).toBe('Written in House after the folder was made\n');
  expect(await readFile(join(copy, 'AGENTS.md'), 'utf8')).toContain('Write dates as YYYY-MM-DD.');
  expect(await readFile(join(copy, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');

  const written = { file_path: join(notes.repository, 'beds', 'new.md'), content: 'Peas\n' };
  expect(await hooked(stage, 'Write', written)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { ...written, file_path: join(copy, 'beds', 'new.md') } });
  const edited = { file_path: join(notes.repository, 'plan.md'), old_string: 'beans', new_string: 'peas', replace_all: false };
  expect(await hooked(stage, 'Edit', edited)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { ...edited, file_path: join(copy, 'plan.md') } });
  const cell = { notebook_path: join(notes.repository, 'a.ipynb'), new_source: '1' };
  expect(await hooked(stage, 'NotebookEdit', cell)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { ...cell, notebook_path: join(copy, 'a.ipynb') } });
  expect(await hooked(stage, 'Grep', { pattern: 'beans', path: 'notebook' }, { cwd: join(stage.hosted.workspace, 'rooms') })).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { pattern: 'beans', path: copy },
  });
  expect(await hooked(stage, 'Grep', { pattern: 'beans' }, { cwd: join(notes.repository, 'beds') })).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { pattern: 'beans', path: join(copy, 'beds') },
  });
  expect(await hooked(stage, 'Glob', { pattern: join(notes.repository, 'beds', '*.md') })).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { pattern: join(copy, 'beds', '*.md') },
  });

  expect(await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') })).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(copyOf(stage, design), 'brief.md') },
    additionalContext: notice(design, copyOf(stage, design)),
  });
  expect(takes.map((take) => (take.body as { cli: string }).cli)).toEqual(['claude']);
  expect(await readFile(join(notes.repository, 'plan.md'), 'utf8')).toBe('Plant beans\n');
});

it('gives each session a copy and a name of its own, and calls of one session that arrive together one copy and one notice', async () => {
  const stage = await staged();
  const { notes, takes } = stage;
  const read = { file_path: join(notes.repository, 'plan.md') };

  const together = await Promise.all([1, 2, 3].map(() => hooked(stage, 'Read', read)));
  expect(together.map((output) => output!.updatedInput)).toEqual([1, 2, 3].map(() => ({ file_path: join(copyOf(stage, notes), 'plan.md') })));
  expect(together.filter((output) => output!.additionalContext !== undefined)).toHaveLength(1);

  const other = await hooked(stage, 'Read', read, { session: randomUUID() });
  expect(other).toMatchObject({ updatedInput: { file_path: join(copyOf(stage, notes, 'claude-5'), 'plan.md') }, additionalContext: notice(notes, copyOf(stage, notes, 'claude-5')) });
  expect(takes).toHaveLength(2);
});

it("links into the copy each attachment another folder of the Room holds, and writes the Room's skills", async () => {
  const stage = await staged({ skills: [], tools: { guide: catalogue(listSkills().map((skill) => skill.name), () => ({})) } });
  const { notes, rooms, hosted } = stage;
  notes.upload('photo.jpg', Buffer.from('a photo'));
  notes.skills = [{ name: 'weeding', own: true, files: { 'SKILL.md': '---\nname: weeding\ndescription: Weed.\n---\n' } }];
  notes.instructions = 'Write dates as YYYY-MM-DD.\n';
  notes.approved = 2;
  expect(await rooms.download([notes, stage.design], '--with-attachments')).toMatchObject({ status: 0 });

  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });

  const copy = copyOf(stage, notes);
  expect((await stat(join(copy, 'photo.jpg'))).ino).toBe((await stat(join(notes.repository, 'photo.jpg'))).ino);
  expect(await readdir(join(copy, '.claude', 'skills'))).toEqual(await readdir(join(notes.repository, '.claude', 'skills')));
  expect(await readdir(join(copy, '.claude', 'skills'))).toEqual(['weeding']);
  expect(hosted.kit.stderr()).not.toContain('skills kept');
});

it("runs a Bash command whose working folder is in a Room's folder in the matching folder of the copy, and leaves the session's working folder where the command left it", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const copy = copyOf(stage, notes);
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });
  await writeFile(join(copy, 'plan.md'), 'In the copy\n');

  const read = shell(hosted, notes.repository, await bashed(stage, 'cat plan.md; pwd -P', { cwd: notes.repository }));
  expect(read).toEqual({ status: 0, stdout: `In the copy\n${copy}\n`, cwd: notes.repository });

  const moved = shell(hosted, notes.repository, await bashed(stage, 'cd beds && echo Peas > peas.md', { cwd: notes.repository }));
  expect(moved).toEqual({ status: 0, stdout: '', cwd: join(notes.repository, 'beds') });
  expect(await readFile(join(copy, 'beds', 'peas.md'), 'utf8')).toBe('Peas\n');
  await absent(join(notes.repository, 'beds', 'peas.md'));

  const below = shell(hosted, join(notes.repository, 'beds'), await bashed(stage, 'cat peas.md; (exit 3)', { cwd: join(notes.repository, 'beds') }));
  expect(below).toEqual({ status: 3, stdout: 'Peas\n', cwd: join(notes.repository, 'beds') });

  await mkdir(join(notes.repository, 'empty'));
  const empty = shell(hosted, join(notes.repository, 'empty'), await bashed(stage, 'echo first > first.md & wait', { cwd: join(notes.repository, 'empty') }));
  expect(empty).toEqual({ status: 0, stdout: '', cwd: join(notes.repository, 'empty') });
  expect(await readFile(join(copy, 'empty', 'first.md'), 'utf8')).toBe('first\n');
  await absent(join(notes.repository, 'empty', 'first.md'));

  const other = shell(hosted, notes.repository, await bashed(stage, 'cd / && true', { cwd: notes.repository }));
  expect(other).toEqual({ status: 0, stdout: '', cwd: '/' });
});

it("changes only the working folder of a Bash command Claude Code's own rules are to judge", async () => {
  const stage = await staged();
  const { notes } = stage;
  const copy = copyOf(stage, notes);

  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto']) {
    expect(await bashed(stage, 'touch a.md && npm test', { cwd: join(notes.repository, 'beds'), mode })).toBe(`cd ${copy}/beds\ntouch a.md && npm test`);
  }
});

it("points into the copy every word of a Bash command that names the Room's folder, and leaves longer text as written", async () => {
  const stage = await staged();
  const { hosted, notes, design } = stage;
  const account = accountOf(hosted.home);
  const [room, copy] = [notes.repository, copyOf(stage, notes)];
  await hooked(stage, 'Read', { file_path: join(room, 'plan.md') });
  const at = (command: string, cwd = account) => bashed(stage, command, { cwd });

  expect(await at(`cat ${room}/plan.md`)).toBe(`cat ${copy}/plan.md`);
  expect(await at('cat ~/house/rooms/notebook/plan.md')).toBe(`cat ${copy}/plan.md`);
  expect(await at('cat $HOME/house/rooms/notebook/plan.md "${HOME}/house/rooms/notebook/beds/north.md"')).toBe(`cat ${copy}/plan.md ${copy}/beds/north.md`);
  expect(await at('cat house/rooms/notebook/plan.md ./house/rooms/../rooms/notebook/plan.md')).toBe(`cat ${copy}/plan.md ${copy}/plan.md`);
  expect(await at('cat notebook/plan.md && ls notebook/', join(hosted.workspace, 'rooms'))).toBe(`cat ${copy}/plan.md && ls ${copy}/`);
  expect(await at(`echo Peas > ${room}/a.md 2>> ~/house/rooms/notebook/errors.md`)).toBe(`echo Peas > ${copy}/a.md 2>> ${copy}/errors.md`);
  expect(await at(`wc -l <${room}/plan.md`)).toBe(`wc -l <${copy}/plan.md`);
  await writeFile(join(copy, 'two words.md'), 'beans\n');
  expect(await at(`sed -i s/beans/peas/ '${room}/two words.md'`)).toBe(`sed -i s/beans/peas/ '${copy}/two words.md'`);
  expect(await at(`touch "${room}/new words.md" && echo x > "${room}/other words.md"`)).toBe(`touch '${copy}/new words.md' && echo x > '${copy}/other words.md'`);
  expect(await at(`ls ${room}/beds/*.md "$HOME/house/rooms/notebook/$name.md" ~/house/rooms/notebook/{a,b}.md`)).toBe(`ls ${copy}/beds/*.md ${copy}/"$name.md" ${copy}/{a,b}.md`);
  expect(await at(`for f in ${room}/*.md; do cat "$f"; done`)).toBe(`for f in ${copy}/*.md; do cat "$f"; done`);
  expect(await at(`text=$(cat ${room}/plan.md) && echo "$(wc -l < ${room}/plan.md) lines"`)).toBe(`text=$(cat ${copy}/plan.md) && echo "$(wc -l < ${copy}/plan.md) lines"`);
  expect(await at(`${room}/run.sh && diff <(cat ${room}/plan.md) /dev/null`)).toBe(`${copy}/run.sh && diff <(cat ${copy}/plan.md) /dev/null`);
  expect(await at(`cd ${room} && cat plan.md`)).toBe(`cd ${copy} && cat plan.md`);

  for (const written of [
    `cat > /tmp/note.md <<'EOF'\nsee ${room}/plan.md\nEOF`,
    `cat <<-END | wc -l\n\t${room}/plan.md\n\tEND`,
    `git commit -m "Moved ${room}/plan.md to the shed"`,
    `git commit -m "${room}/plan.md moved to the shed"`,
    'echo "$HOME/house/rooms/notebook/plan.md is done"',
    `echo "${room}/plan.md moved by $USER"`,
    `echo "${room} is done"`,
    `sed -i 's#${room}/plan.md#shed#' /tmp/note.md`,
    `grep -c x <<< ${room}/plan.md`,
    `echo done # ${room}/plan.md`,
    `echo ${room}s/plan.md ${account}/house/rooms/none/plan.md`,
    'ls /tmp',
  ]) {
    expect(await at(written)).toBe(written);
  }
  expect(await at(`cat <<EOF > ${room}/note.md\n${room}/plan.md\nEOF\ncat ${room}/note.md`)).toBe(`cat <<EOF > ${copy}/note.md\n${room}/plan.md\nEOF\ncat ${copy}/note.md`);

  await mkdir(join(hosted.workspace, 'agents'), { recursive: true });
  await writeFile(join(hosted.workspace, 'agents', 'x'), 'Outside\n');
  const inside = await at(`cat plan.md ../design/brief.md ../../agents/x ${room}/beds/north.md`, room);
  expect(inside.split('\n')[1]).toBe(`cat plan.md ../design/brief.md ${hosted.workspace}/agents/x ${copy}/beds/north.md`);
  expect(shell(hosted, room, inside).stdout).toBe('Plant beans\nBrief\nOutside\nBeans\n');
  expect(await readFile(join(copyOf(stage, design), 'brief.md'), 'utf8')).toBe('Brief\n');
});

it("takes a relative word of a Bash command against the folder the command's own cd left it in", async () => {
  const stage = await staged();
  const { hosted, notes, design } = stage;
  const account = accountOf(hosted.home);
  const [room, copy] = [notes.repository, copyOf(stage, notes)];
  await hooked(stage, 'Read', { file_path: join(room, 'plan.md') });
  await writeFile(join(copy, 'plan.md'), 'In the copy\n');
  await mkdir(join(account, 'code', 'sub'), { recursive: true });
  await writeFile(join(account, 'code', 'README.md'), 'Code\n');
  const line = async (command: string, cwd = room) =>
    (await bashed(stage, command, { cwd }))
      .split('\n')
      .filter((one) => !/^cd \S+ \|\| exit$/.test(one) && !one.startsWith('house_status='))
      .join('\n');

  for (const written of [
    'cd beds && echo x > ../plan.md',
    'cd beds && cat ../plan.md && cd ..',
    'cd ~/code/sub && cat ../README.md',
    'mkdir made && cd made && echo x > ../plan.md',
    '(cd beds && cat ../plan.md); cat plan.md',
    'cd "$folder" && cat ../../agents/x ../../../code/README.md',
    'for f in a b; do cat ../../../code/README.md; cd beds; done',
    'true || cd beds; cat ../../../code/README.md',
    'f() { cd beds; }; f; cat ../../../code/README.md',
    'case $x in a) cd beds;; esac; cat ../../../code/README.md',
  ]) {
    expect(await line(written)).toBe(written);
  }
  expect(await line('cd beds && cat ../../../../code/README.md')).toBe(`cd beds && cat ${account}/code/README.md`);
  expect(await line('(cd beds); cat ../../../code/README.md')).toBe(`(cd beds); cat ${account}/code/README.md`);
  expect(await line('cd beds | cat; cd beds & cat ../../../code/README.md')).toBe(`cd beds | cat; cd beds & cat ${account}/code/README.md`);
  expect(await line('cd beds &&\n  cat ../../../../code/README.md')).toBe(`cd beds &&\n  cat ${account}/code/README.md`);
  expect(await line('cd beds || exit 1; cat ../../../../code/README.md')).toBe(`cd beds || exit 1; cat ${account}/code/README.md`);
  expect(await line('cd .. && cat notebook/plan.md')).toBe(`cd ${hosted.workspace}/rooms && cat ${copy}/plan.md`);
  expect(await line('cd house/rooms && cat notebook/plan.md', account)).toBe(`cd house/rooms && cat ${copy}/plan.md`);
  expect(await line('cd /tmp && cat house/rooms/notebook/plan.md', account)).toBe('cd /tmp && cat house/rooms/notebook/plan.md');
  expect(await line(`cd ${room}/beds && cat ../plan.md ../../design/brief.md ../../../../code/README.md`, account)).toBe(
    `cd ${copy}/beds && cat ../plan.md ../../design/brief.md ${account}/code/README.md`,
  );
  expect(await readFile(join(copyOf(stage, design), 'brief.md'), 'utf8')).toBe('Brief\n');

  expect(shell(hosted, room, await bashed(stage, 'cd beds && echo x > ../plan.md && cd ..', { cwd: room }))).toEqual({ status: 0, stdout: '', cwd: room });
  expect(await readFile(join(copy, 'plan.md'), 'utf8')).toBe('x\n');
  await absent(join(hosted.workspace, 'rooms', 'plan.md'));
});

it('leaves as written a relative word that climbs out of every Room and names nothing there', async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const account = accountOf(hosted.home);
  const room = notes.repository;
  const line = async (command: string, cwd = room) => (await bashed(stage, command, { cwd })).split('\n')[1];

  for (const written of [
    'grep -rn "../ledger/r177.md" .',
    "printf '%s\\n' '../../adrs/0221.md' >> beds/a.md",
    'sed -i "s/../../" plan.md',
    'grep -rn "../" .',
    "grep -rn '..' plan.md",
    'git commit -m "../plan.md moved to the shed"',
  ]) {
    expect(await line(written)).toBe(written);
  }
  expect(await line('ls .. && cp plan.md ../../../kept.md && echo x >> ../../../log.md')).toBe(
    `ls ${hosted.workspace}/rooms && cp plan.md ${account}/kept.md && echo x >> ${account}/log.md`,
  );
});

it("finds a Room's folder by its real path", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const link = join(accountOf(hosted.home), 'garden');
  await symlink(notes.repository, link);

  expect(await hooked(stage, 'Read', { file_path: join(link, 'plan.md') })).toMatchObject({ updatedInput: { file_path: join(copyOf(stage, notes), 'plan.md') } });
  expect(await bashed(stage, `cat ${link}/beds/new.md`)).toBe(`cat ${copyOf(stage, notes)}/beds/new.md`);
});

it("makes a Room's copy at a path into the session's own copies folder that has none there yet, and leaves the path as it is", async () => {
  const stage = await staged();
  const { notes, design, takes } = stage;
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });
  await absent(copyOf(stage, design));

  expect(await hooked(stage, 'Read', { file_path: join(copyOf(stage, design), 'brief.md') })).toEqual({
    hookEventName: 'PreToolUse',
    additionalContext: notice(design, copyOf(stage, design)),
  });
  expect(await readFile(join(copyOf(stage, design), 'brief.md'), 'utf8')).toBe('Brief\n');

  const other = randomUUID();
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') }, { session: other });
  expect(await hooked(stage, 'Bash', { command: 'cat ../design/brief.md' }, { session: other, cwd: copyOf(stage, notes, 'claude-5') })).toEqual({
    hookEventName: 'PreToolUse',
    additionalContext: notice(design, copyOf(stage, design, 'claude-5')),
  });
  expect(await readFile(join(copyOf(stage, design, 'claude-5'), 'brief.md'), 'utf8')).toBe('Brief\n');
  expect(await hooked(stage, 'Read', { file_path: join(copyOf(stage, notes), 'plan.md') }, { session: other })).toBeNull();
  expect(takes).toHaveLength(2);
});

it('lets through a call that touches no Room, one into a Room below the Keep level and one into a Git work tree a Room holds', async () => {
  const stage = await staged();
  const { hosted, rooms, notes, takes } = stage;
  const open = rooms.room('library');
  rooms.open = [open];
  await rooms.download([notes, stage.design]);
  await mkdir(join(notes.repository, 'code', '.git'), { recursive: true });

  expect(await hooked(stage, 'Read', { file_path: join(hosted.workingDirectory, 'a.md') })).toBeNull();
  expect(await hooked(stage, 'Bash', { command: 'ls' }, { cwd: hosted.workingDirectory })).toBeNull();
  expect(await hooked(stage, 'Read', { file_path: join(open.repository, 'AGENTS.md') })).toBeNull();
  expect(await hooked(stage, 'Bash', { command: 'cat AGENTS.md' }, { cwd: open.repository })).toBeNull();
  expect(await hooked(stage, 'Write', { file_path: join(notes.repository, 'code', 'a.ts'), content: '' })).toBeNull();
  expect(await hooked(stage, 'Bash', { command: 'git status' }, { cwd: join(notes.repository, 'code') })).toBeNull();
  expect(takes).toEqual([]);
  await absent(join(hosted.workspace, 'copies'));

  const inside = await bashed(stage, 'git -C code status && cat plan.md', { cwd: notes.repository });
  expect(inside.split('\n')[1]).toBe(`git -C ${notes.repository}/code status && cat plan.md`);
});

it('lets through a call whose House bridge does not answer and a Codex or Grok event', async () => {
  const stage = await staged();
  const { hosted, notes, takes } = stage;
  const read = { file_path: join(notes.repository, 'plan.md') };

  expect(await hooked(stage, 'Read', read, { environment: { HOUSE_BRIDGE: join(hosted.home, 'bridge.sock') } })).toBeNull();
  expect(await hooked(stage, 'Bash', { command: `cat ${read.file_path}` }, { fields: { turn_id: 'turn-1', model: 'gpt-5.5' } })).toBeNull();
  const grok = { hookEventName: 'pre_tool_use', sessionId: stage.session, toolName: 'run_terminal_command', toolInput: { command: `cat ${read.file_path}` }, permissionMode: 'default' };
  expect(await hooked(stage, 'run_terminal_command', {}, { fields: grok })).toBeNull();
  expect(await hooked(stage, 'Bash', { command: `cat ${read.file_path}` }, { fields: grok })).toBeNull();
  expect(takes).toEqual([]);
});

it('makes no copy while the Kit holds no connection to House, keeps a session in the copy it has, and makes one once the connection is back', async () => {
  const stage = await staged();
  const { hosted, notes, design } = stage;
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });
  const release = await disconnected(stage);

  expect(await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') })).toBeNull();
  expect(await hooked(stage, 'Bash', { command: 'cat brief.md' }, { cwd: design.repository })).toBeNull();
  expect(await hooked(stage, 'Read', { file_path: join(copyOf(stage, design), 'brief.md') })).toBeNull();
  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') }, { session: randomUUID() })).toBeNull();
  await absent(copyOf(stage, design));
  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') })).toMatchObject({ updatedInput: { file_path: join(copyOf(stage, notes), 'plan.md') } });

  const opened = hosted.house.connections.length;
  release();
  await until(() => hosted.house.connections.length > opened);
  expect(await until(async () => (await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') })) ?? undefined)).toMatchObject({
    updatedInput: { file_path: join(copyOf(stage, design), 'brief.md') },
    additionalContext: notice(design, copyOf(stage, design)),
  });
});

it('lets a call through where House refuses the copy or its name, and asks for the name again under the same operation', async () => {
  const stage = await staged();
  const { hosted, rooms, notes, takes } = stage;
  const read = { file_path: join(notes.repository, 'plan.md') };
  let refusing = true;
  const named = (request: Received) => {
    takes.push(request);
    return refusing ? { drop: true } : { body: { name: 'claude-9' } };
  };
  hosted.house.route('POST', '/kit/local-copies/session-names/take', named);

  expect(await hooked(stage, 'Read', read)).toBeNull();
  refusing = false;
  rooms.unreadable.add(notes.ref);
  expect(await hooked(stage, 'Read', read)).toBeNull();
  rooms.unreadable.clear();
  expect(await hooked(stage, 'Read', read)).toMatchObject({ updatedInput: { file_path: join(copyOf(stage, notes, 'claude-9'), 'plan.md') }, additionalContext: notice(notes, copyOf(stage, notes, 'claude-9')) });

  expect(takes).toHaveLength(2);
  expect(new Set(takes.map((take) => (take.body as { operation_id: string }).operation_id)).size).toBe(1);
});

it('keeps the notice for the next call where Claude Code gave up on the hook while the copy was made', async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  hosted.house.route('POST', '/kit/local-copies/session-names/take', async () => {
    asked++;
    await held;
    return { body: { name: 'claude-4' } };
  });
  const event = { session_id: stage.session, cwd: '/', permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(notes.repository, 'plan.md') } };
  const child = spawn(join(hosted.home, 'launchers', 'hook'), [], { env: { PATH: process.env.PATH, HOME: accountOf(hosted.home) } });
  child.stdin.end(JSON.stringify(event));
  await until(() => asked === 1);
  child.kill('SIGKILL');
  await new Promise((resolve) => child.on('close', resolve));
  release();
  await until(() => lstat(join(copyOf(stage, notes), 'plan.md')).catch(() => undefined));

  expect(await hooked(stage, 'Read', event.tool_input)).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(copyOf(stage, notes), 'plan.md') },
    additionalContext: notice(notes, copyOf(stage, notes)),
  });
});

it("records the copy's path before it makes the copy, and answers a call into a standing copy while the copy's save runs", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const copy = copyOf(stage, notes);
  const read = { file_path: join(notes.repository, 'plan.md') };
  let letRead!: () => void;
  const reading = new Promise<void>((resolve) => (letRead = resolve));
  let discovering = 0;
  hosted.house.route('POST', '/kit/door/rooms/discover', async () => {
    discovering++;
    await reading;
    return { body: { bounds: { max_authored_file_bytes: 1_000_000, max_prefixes: 256 }, authorities: [notes.authority()] } };
  });
  const first = hooked(stage, 'Read', read);
  await until(() => discovering > 0);
  expect(await sessionRecords(hosted)).toMatchObject([{ name: 'claude-4', rooms: { [notes.ref]: { path: copy } } }]);
  await absent(copy);
  const beside = hooked(stage, 'Read', read);
  letRead();
  expect([await first, await beside].map((output) => output!.updatedInput)).toEqual([{ file_path: join(copy, 'plan.md') }, { file_path: join(copy, 'plan.md') }]);

  let letSave!: () => void;
  const saving = new Promise<void>((resolve) => (letSave = resolve));
  let saves = 0;
  hosted.house.route('POST', '/kit/door/update', async () => {
    saves++;
    await saving;
    return { status: 503, body: { error: { code: 'house_unavailable', retryable: false } } };
  });
  await writeFile(join(copy, 'plan.md'), 'Plant peas\n');
  await until(() => saves > 0);
  expect(await hooked(stage, 'Read', read)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });
  expect(await bashed(stage, 'cat plan.md', { cwd: notes.repository })).toContain(`cd ${copy} || exit`);
  letSave();
  expect(rooms.edits()).toEqual([]);
});

it('answers allow only where the permission mode would have run the call in the working folder without asking', async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const room = notes.repository;
  await hooked(stage, 'Read', { file_path: join(room, 'plan.md') });
  const decided = async (mode: string, tool: string, input: Record<string, unknown>, event: Event = {}) =>
    (await hooked(stage, tool, input, { mode, cwd: room, ...event }))!.permissionDecision;
  const read = { file_path: join(room, 'plan.md') };
  const write = { file_path: join(room, 'new.md'), content: '' };
  const edit = { file_path: join(room, 'plan.md'), old_string: 'a', new_string: 'b' };
  const ran = (command: string) => ({ command });

  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto']) {
    expect(await decided(mode, 'Read', read)).toBe('allow');
    expect(await decided(mode, 'Grep', { pattern: 'beans' })).toBe('allow');
    expect(await decided(mode, 'Read', read, { cwd: hosted.workingDirectory })).toBeUndefined();
    for (const command of ['ls', 'cat plan.md | head -3', 'ls beds/*.md 2>/dev/null; pwd', 'grep -rn beans . && wc -l plan.md', `cat ${room}/plan.md`]) {
      expect([command, await decided(mode, 'Bash', ran(command))]).toEqual([command, 'allow']);
    }
    for (const command of [
      'touch a.md',
      'rm plan.md',
      'node -e 1',
      'ls > list.md',
      'cat /etc/hostname',
      'cat ../design/brief.md',
      'cat $(echo plan.md)',
      'cat "$file"',
      'cd beds && ls',
      'ls & rm plan.md',
      'grep -f/etc/hostname plan.md',
      'PATH=/tmp ls',
      'cat plan.md <<< x',
      '(ls)',
    ]) {
      expect([command, await decided(mode, 'Bash', ran(command))]).toEqual([command, undefined]);
    }
  }
  expect(await decided('acceptEdits', 'Write', write)).toBe('allow');
  expect(await decided('acceptEdits', 'Edit', edit)).toBe('allow');
  expect(await decided('acceptEdits', 'Write', write, { cwd: hosted.workingDirectory })).toBeUndefined();
  for (const mode of ['default', 'plan', 'dontAsk', 'auto']) expect(await decided(mode, 'Write', write)).toBeUndefined();
  for (const [tool, input] of [['Read', read], ['Write', write], ['Bash', ran('ls')], ['Bash', ran('rm plan.md')]] as const) {
    expect(await decided('bypassPermissions', tool, input)).toBeUndefined();
  }

  await symlink('/etc', join(copyOf(stage, notes), 'linked'));
  expect(await decided('default', 'Bash', ran('cat linked/hostname'))).toBeUndefined();
  expect(await decided('default', 'Read', { file_path: join(room, 'linked', 'hostname') })).toBeUndefined();
});

it("answers no allow where one of the person's ask or deny rules may name the call", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const room = notes.repository;
  notes.put('journal/a.md', 'Private\n');
  await hooked(stage, 'Read', { file_path: join(room, 'plan.md') });
  const user = join(accountOf(hosted.home), '.claude', 'settings.json');
  const added = JSON.parse(await readFile(user, 'utf8')) as Record<string, unknown>;
  const decided = async (tool: string, input: Record<string, unknown>, mode = 'acceptEdits') => (await hooked(stage, tool, input, { mode, cwd: room }))!.permissionDecision;
  const read = (path: string) => decided('Read', { file_path: join(room, path) });
  const write = (path: string) => decided('Write', { file_path: join(room, path), content: '' });
  const ran = (command: string) => decided('Bash', { command });
  const ruled = async (permissions: Record<string, string[]>, file = user) => {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, JSON.stringify({ ...(file === user ? added : {}), permissions }));
  };

  for (const rule of ['~/house/rooms/notebook/journal/**', `/${room}/journal/**`, './journal/**', '/journal/**', 'journal/', 'journal/*.md', '**/a.md', 'a.*', 'A.md']) {
    for (const list of ['ask', 'deny']) {
      await ruled({ allow: ['Bash(git status)'], [list]: [`Read(${rule})`, 'Bash(rm *)', 'WebFetch'] });
      expect([rule, await read('journal/a.md'), await ran('cat journal/a.md'), await decided('Grep', { pattern: 'x' }), await ran('grep -rn x .')]).toEqual([
        rule,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect([rule, await read('plan.md'), await ran('cat plan.md'), await write('journal/a.md')]).toEqual([rule, 'allow', 'allow', 'allow']);
    }
  }
  await ruled({ deny: ['Edit(beds/**)'] });
  expect([await write('beds/north.md'), await write('plan.md'), await read('beds/north.md')]).toEqual([undefined, 'allow', 'allow']);
  await ruled({ ask: ['Bash(cat:*)'] });
  expect([await ran('cat plan.md'), await ran('ls | cat'), await ran('ls'), await read('plan.md')]).toEqual([undefined, undefined, 'allow', 'allow']);
  for (const rule of ['Bash', 'Bash(*plan*)', 'Read']) {
    await ruled({ ask: [rule] });
    expect([rule, await ran('cat plan.md')]).toEqual([rule, undefined]);
  }

  await ruled({});
  expect(await read('plan.md')).toBe('allow');
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = join(room, '.claude', name);
    await ruled({ deny: ['Read(plan.md)'] }, file);
    expect([name, await read('plan.md'), await read('beds/north.md')]).toEqual([name, undefined, 'allow']);
    await writeFile(file, '{ // theirs');
    expect([name, await read('beds/north.md')]).toEqual([name, undefined]);
    await rm(file);
  }
});

it("saves the copy as the Environment's own upload with no conversation's label, follows the Room, and reports no file it could not save", async () => {
  const stage = await staged();
  const { hosted, rooms, notes } = stage;
  const copy = copyOf(stage, notes);
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });

  await writeFile(join(copy, 'plan.md'), 'Plant peas\n');
  const [save] = await until(() => (doorSaves(hosted).length > 0 ? doorSaves(hosted) : undefined));
  expect((save!.body as { changes: unknown }).changes).toMatchObject([{ op: 'write', path: 'rooms/notebook/plan.md', content: 'Plant peas\n' }]);
  expect(rooms.edits()).toEqual([]);
  expect(notes.files.get('plan.md')!.content).toBe('Plant peas\n');

  notes.put('beds/north.md', 'Peas, from House\n');
  hosted.house.connections.at(-1)!.send({ type: 'work_available', subject: 'rooms', room_ref: notes.ref });
  await until(async () => ((await readFile(join(copy, 'beds', 'north.md'), 'utf8')) === 'Peas, from House\n' ? true : undefined));

  await mkdir(join(copy, 'capture'), { recursive: true });
  await writeFile(join(copy, 'capture', 'x.md'), 'not mine\n');
  await until(() => (hosted.kit.stderr().includes(`rooms/notebook/capture/x.md: not saved: ${PROTECTED}`) ? true : undefined));
  await settle();
  expect(hosted.unsaved).toEqual([]);
});

it('records each session by its CLI and identifier with its name, its copies, their last write and what it was told, and keeps it over a restart', async () => {
  const stage = await staged();
  const { hosted, notes, design, takes, session } = stage;
  const copy = copyOf(stage, notes);
  const before = Date.now();
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });
  const record = async () => (await sessionRecords(hosted))[0] as { cli: string; session: string; name: string; rooms: Record<string, { path: string; written: number; told: unknown }> };

  expect(await record()).toMatchObject({ cli: 'claude', session, name: 'claude-4', rooms: { [notes.ref]: { path: copy, told: { copy: true } } } });
  const made = (await record()).rooms[notes.ref]!.written;
  expect(made).toBeGreaterThanOrEqual(before);
  await writeFile(join(copy, 'plan.md'), 'Plant peas\n');
  await until(async () => ((await record()).rooms[notes.ref]!.written > made ? true : undefined));
  await until(() => doorSaves(hosted)[0]);

  await hosted.restart();

  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') })).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });
  expect(await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') })).toMatchObject({ updatedInput: { file_path: join(copyOf(stage, design), 'brief.md') } });
  expect(takes).toHaveLength(1);
  const saves = doorSaves(hosted).length;
  await writeFile(join(copy, 'plan.md'), 'Plant corn\n');
  await until(() => doorSaves(hosted).length > saves);
});

it("keeps a session copy's manifest in Kit home beside its record, with no file in the copy, and house upload and house download find the copy by the records", async () => {
  const stage = await staged();
  const { hosted, notes, session } = stage;
  const copy = copyOf(stage, notes);
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });

  expect((await readdir(join(hosted.home, 'local-copies', 'sessions'))).sort()).toEqual([`claude.${session}.${notes.ref}.house`, `claude.${session}.${notes.ref}.json`]);
  expect(await readdir(join(hosted.home, 'local-copies', 'cli-sessions'))).toEqual([`claude.${session}.json`]);
  expect(Object.keys((await manifestAt(hosted.home, copy)).files).sort()).toEqual(['beds/north.md', 'plan.md']);
  await absent(join(copy, '.house'));

  await writeFile(join(copy, 'plan.md'), 'Plant peas\n');
  expect(await house(hosted, join(copy, 'beds'), 'upload')).toEqual({ status: 0, stdout: 'House accepted 1 file of rooms/notebook.\n', stderr: '' });
  notes.put('late.md', 'Late\n');
  expect(await house(hosted, copy, 'download')).toEqual({ status: 0, stdout: 'rooms/notebook: 1 file updated from House\n', stderr: '' });
  expect(await readFile(join(copy, 'late.md'), 'utf8')).toBe('Late\n');
});

it("keeps a session copy, its record and its manifest through a rename of the Room's handle", async () => {
  const stage = await staged();
  const { hosted, rooms, notes, design } = stage;
  const copy = copyOf(stage, notes);
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });
  const manifest = await manifestAt(hosted.home, copy);

  notes.rehandle('garden');
  expect(await rooms.download([notes, design])).toMatchObject({ status: 0 });
  await stat(join(hosted.workspace, 'rooms', 'garden', 'plan.md'));

  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') })).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });
  expect(await hooked(stage, 'Read', { file_path: join(hosted.workspace, 'copies', 'claude-4', 'garden', 'plan.md') })).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });
  expect(await manifestAt(hosted.home, copy)).toEqual(manifest);
  await writeFile(join(copy, 'plan.md'), 'Plant peas\n');
  expect(await house(hosted, copy, 'upload')).toEqual({ status: 0, stdout: 'House accepted 1 file of rooms/garden.\n', stderr: '' });
});

it("carries a session copy, its record's paths and its manifest with a workspace move", async () => {
  const stage = await staged();
  const { hosted, notes, design, takes } = stage;
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });
  const manifest = await manifestAt(hosted.home, copyOf(stage, notes));
  const moved = join(accountOf(hosted.home), 'garden');

  const ran = runKit(['settings', 'workspace', moved], { HOME: accountOf(hosted.home) });
  expect(await ran.exited).toBe(0);
  await hosted.kit.exited;
  await hosted.restart();

  const copy = join(moved, 'copies', 'claude-4', 'notebook');
  expect(await sessionRecords(hosted)).toMatchObject([{ name: 'claude-4', rooms: { [notes.ref]: { path: copy } } }]);
  expect(await manifestAt(hosted.home, copy)).toEqual(manifest);
  expect(await hooked(stage, 'Read', { file_path: join(moved, 'rooms', 'notebook', 'plan.md') })).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });
  expect(await hooked(stage, 'Read', { file_path: join(moved, 'rooms', 'design', 'brief.md') })).toMatchObject({ updatedInput: { file_path: join(moved, 'copies', 'claude-4', 'design', 'brief.md') } });
  expect(takes).toHaveLength(1);
  expect(design.files.size).toBe(1);
});

it('makes the copy again at its path where its folder is gone, sending nothing from it and telling the session nothing new', async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const copy = copyOf(stage, notes);
  await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') });
  await rm(copy, { recursive: true });

  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') })).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });
  expect(await readFile(join(copy, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect(notes.files.get('plan.md')!.content).toBe('Plant beans\n');
  expect(doorSaves(hosted)).toEqual([]);
});

it("tells the session at its next call each file a save of one of its copies left refused or holding markers, by its path in the copy, once per file and reason, and nothing of one saved before that call", async () => {
  const stage = await staged();
  const { hosted, notes } = stage;
  const copy = copyOf(stage, notes);
  const read = { file_path: join(notes.repository, 'plan.md') };
  await hooked(stage, 'Read', read);

  await mkdir(join(copy, 'capture'));
  await writeFile(join(copy, 'capture', 'x.md'), 'held\n');
  await writeFile(join(copy, 'marked.md'), MARKED);
  await writeFile(join(copy, 'mended.md'), MARKED);
  await refusedIn(hosted, 'rooms/notebook/capture/x.md', PROTECTED);
  await writeFile(join(copy, 'mended.md'), 'Plant peas\n');
  await until(() => notes.files.get('mended.md'), SAVED_MS);

  expect(await hooked(stage, 'Read', read)).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(copy, 'plan.md') },
    additionalContext: notSaved([join(copy, 'capture', 'x.md'), PROTECTED], [join(copy, 'marked.md'), 'it holds conflict markers']),
  });
  expect(await hooked(stage, 'Read', read)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });

  await writeFile(join(copy, 'capture', 'x.md'), Buffer.from([0xff, 0xfe, 0x00]));
  await refusedIn(hosted, 'rooms/notebook/capture/x.md', MARKDOWN);
  expect(await hooked(stage, 'Bash', { command: 'ls /' })).toEqual({ hookEventName: 'PreToolUse', additionalContext: notSaved([join(copy, 'capture', 'x.md'), MARKDOWN]) });
  expect(await hooked(stage, 'Bash', { command: 'ls /' })).toBeNull();
});

it("sends a House-started session's call into its own Room's folder to its conversation's copy and into another Room's folder, or a relative link to one from its copy, to a session copy beside that copy, kept in the session's record and saved under the conversation's label", async () => {
  const stage = await staged();
  const { hosted, rooms, notes, design, takes, session } = stage;
  const ledger = rooms.room('ledger');
  ledger.put('r1.md', 'One\n');
  const archive = rooms.room('archive');
  archive.put('a.md', 'Old\n');
  rooms.answered = [notes, design, ledger, archive];
  await rooms.download([notes, design, ledger, archive]);
  const { copy, event } = await opened(stage, notes, 'Plan');
  const besides = (room: Room) => join(hosted.workspace, 'copies', 'Plan', room.handle);

  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') }, event)).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(copy, 'plan.md') },
  });
  expect(await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') }, event)).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(besides(design), 'brief.md') },
    additionalContext: notice(design, besides(design)),
  });
  expect(await hooked(stage, 'Bash', { command: 'cat ../ledger/r1.md' }, event)).toEqual({ hookEventName: 'PreToolUse', additionalContext: notice(ledger, besides(ledger)) });
  expect(await readFile(join(besides(ledger), 'r1.md'), 'utf8')).toBe('One\n');
  expect(await bashed(stage, `cat ${join(notes.repository, 'plan.md')} ${join(design.repository, 'brief.md')}`, event)).toBe(`cat ${join(copy, 'plan.md')} ${join(besides(design), 'brief.md')}`);
  expect(takes).toEqual([]);

  expect(await sessionRecords(hosted)).toEqual([
    {
      cli: 'claude',
      session,
      conversation: 'conversation-1',
      name: 'Plan',
      rooms: {
        [design.ref]: { path: besides(design), written: expect.any(Number), told: { copy: true } },
        [ledger.ref]: { path: besides(ledger), written: expect.any(Number), told: { copy: true } },
      },
    },
  ]);
  const place = JSON.parse(await readFile(join(hosted.home, 'local-copies', 'places', 'conversation-1.json'), 'utf8')) as { copy: unknown };
  expect(place.copy).toEqual({ room: notes.ref, path: copy });
  expect(JSON.stringify(place)).not.toContain(design.ref);

  await writeFile(join(besides(design), 'brief.md'), 'Brief, from the conversation\n');
  await until(() => (design.files.get('brief.md')!.content === 'Brief, from the conversation\n' ? true : undefined), SAVED_MS);
  expect(labelled(rooms, 'conversation-1')).toHaveLength(1);
  expect(doorSaves(hosted)).toEqual([]);

  const release = await disconnected(stage);
  const next = { ...event, session: 'next' };
  expect(await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') }, next)).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(besides(design), 'brief.md') },
    additionalContext: notice(design, besides(design)),
  });
  expect(await hooked(stage, 'Read', { file_path: join(archive.repository, 'a.md') }, next)).toBeNull();
  await absent(besides(archive));
  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') }, next)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(copy, 'plan.md') } });
  expect((await sessionRecords(hosted)).map((record) => (record.rooms as Record<string, { path: string }>)[design.ref]!.path)).toEqual([besides(design), besides(design)]);
  expect((await readdir(join(hosted.home, 'local-copies', 'sessions'))).filter((name) => name.includes(design.ref))).toEqual([
    `house.conversation-1.${design.ref}.house`,
    `house.conversation-1.${design.ref}.json`,
  ]);
  release();
});

it("gives a House-started session of a conversation with no copy of its own, as one opened with no Room, its copy of each Room it touches in one folder named by the conversation, asking House for no name", async () => {
  const stage = await staged();
  const { hosted, notes, design, takes, session } = stage;
  await mkdir(join(hosted.workspace, 'copies', 'Loose'), { recursive: true });
  const { event } = await opened(stage, null, 'Loose');
  const folder = join(hosted.workspace, 'copies', 'Loose 2');

  expect(await hooked(stage, 'Read', { file_path: join(notes.repository, 'plan.md') }, event)).toEqual({
    hookEventName: 'PreToolUse',
    updatedInput: { file_path: join(folder, notes.handle, 'plan.md') },
    additionalContext: notice(notes, join(folder, notes.handle)),
  });
  expect(await hooked(stage, 'Read', { file_path: join(folder, design.handle, 'brief.md') }, event)).toEqual({
    hookEventName: 'PreToolUse',
    additionalContext: notice(design, join(folder, design.handle)),
  });
  expect(await readFile(join(folder, design.handle, 'brief.md'), 'utf8')).toBe('Brief\n');
  expect(takes).toEqual([]);
  expect(await sessionRecords(hosted)).toEqual([
    {
      cli: 'claude',
      session,
      conversation: 'conversation-1',
      name: 'Loose 2',
      rooms: {
        [notes.ref]: { path: join(folder, notes.handle), written: expect.any(Number), told: { copy: true } },
        [design.ref]: { path: join(folder, design.handle), written: expect.any(Number), told: { copy: true } },
      },
    },
  ]);
  const place = JSON.parse(await readFile(join(hosted.home, 'local-copies', 'places', 'conversation-1.json'), 'utf8')) as Record<string, unknown>;
  expect(place.copy).toBeUndefined();
  expect(JSON.stringify(place)).not.toContain(notes.ref);
});

it("holds the idle report while a save of a House-started session's copy of another Room is due or runs, and tells that session of a file refused in its conversation's copy beside the turn's Not saved", async () => {
  const stage = await staged();
  const { hosted, rooms, notes, design } = stage;
  const { copy, event } = await opened(stage, notes, 'Plan');
  const beside = join(hosted.workspace, 'copies', 'Plan', design.handle);
  await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') }, event);
  await until(() => hosted.idles[1]);
  await settle();

  let release!: () => void;
  const holding = new Promise<void>((resolve) => (release = resolve));
  const update = hosted.tools.update!;
  hosted.tools.update = async (args, request) => {
    await holding;
    return update(args, request);
  };
  const idled = hosted.idles.length;
  await writeFile(join(beside, 'brief.md'), 'Brief, held\n');
  await until(() => (labelled(rooms, 'conversation-1').length === 1 ? true : undefined), SAVED_MS);
  await settle();
  expect(hosted.idles).toHaveLength(idled);
  release();
  await until(() => (hosted.idles.length > idled ? true : undefined), SAVED_MS);
  expect(design.files.get('brief.md')!.content).toBe('Brief, held\n');

  hosted.call({ kind: 'message', conversation_id: 'conversation-1', agent_id: 'agent-1', text: '@sh mkdir -p capture && echo held > capture/x.md', first: false });
  await until(() => hosted.unsaved.find((received) => received.path === '/kit/turns/not-saved/report'), SAVED_MS);
  expect(await hooked(stage, 'Read', { file_path: join(copy, 'plan.md') }, event)).toEqual({
    hookEventName: 'PreToolUse',
    additionalContext: notSaved([join(copy, 'capture', 'x.md'), PROTECTED]),
  });
});

it("removes a session's copy its watch saw no write in for 24 hours with nothing left to upload only when it makes a new copy, makes it again at its path at the session's next call telling nothing new, and reports each file still refused in a copy past its day with the copy's path once, keeping that copy", async () => {
  const clock = await clocked();
  const stage = await staged(clock.hosting);
  const { hosted, notes, design } = stage;
  const read = { file_path: join(notes.repository, 'plan.md') };
  const clean = copyOf(stage, notes);
  const kept = copyOf(stage, notes, 'claude-5');
  await hooked(stage, 'Read', read);
  await hooked(stage, 'Read', read, { session: 'kept' });
  await mkdir(join(kept, 'capture'));
  await writeFile(join(kept, 'capture', 'x.md'), 'held\n');
  await refusedIn(hosted, 'rooms/notebook/capture/x.md', PROTECTED);

  await clock.shift(25 * HOUR);
  await hosted.restart();
  expect(await hooked(stage, 'Read', read)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(clean, 'plan.md') } });
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(await readFile(join(clean, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  expect(reportsOutside(hosted)).toEqual([]);

  await hooked(stage, 'Read', { file_path: join(design.repository, 'brief.md') }, { session: 'fresh' });
  await until(() => (existsSync(clean) ? undefined : true));
  await absent(join(hosted.workspace, 'copies', 'claude-4'));
  const reported = { room_ref: notes.ref, path: 'rooms/notebook/capture/x.md', refused: PROTECTED, copy: kept };
  await until(() => reportsOutside(hosted)[0]);
  expect(reportsOutside(hosted)).toEqual([reported]);
  expect(await readFile(join(kept, 'capture', 'x.md'), 'utf8')).toBe('held\n');

  expect(await hooked(stage, 'Read', read)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { file_path: join(clean, 'plan.md') } });
  expect(await readFile(join(clean, 'plan.md'), 'utf8')).toBe('Plant beans\n');
  await new Promise((resolve) => setTimeout(resolve, 2000));
  await hooked(stage, 'Read', read, { session: 'later' });
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(reportsOutside(hosted)).toEqual([reported]);
  await stat(join(copyOf(stage, design, 'claude-6'), 'brief.md'));
  await stat(join(clean, 'plan.md'));
});
