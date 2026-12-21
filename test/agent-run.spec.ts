import { SESSION_META_KEY, type KitRunState } from '@agentshouse/kit-wire';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { stringify } from 'yaml';
import { settle, startHouse, until, type KitConnection, type Received } from './double.ts';
import { hostKit, opened, runs, type Hosted, type McpCall, type ToolResult } from './environment.ts';
import { accountOf, runKit, stop, temporaryHome } from './kit.ts';

const HOUSE = fileURLToPath(new URL('../src/house-main.ts', import.meta.url));
const ROOM = 'garden-club';
const WAITED_RUN = `rooms/${ROOM}/house/agent-runs/review/2026-12-03-090000.md`;
const REVIEW = { room: ROOM, agent_function: 'review', payload: 'the diff' };
const PLANNED = { room: ROOM, agent_function: 'plan', payload: 'the plan', model: 'session-model', effort: 'high', repository: 'https://example.com/garden.git', code: 'existing', branch: 'plan-1', worktree_path: '/srv/garden.worktrees/plan-1' };
const USAGE = `usage: house agent run '{"runs":[{"room":"<handle>","agent_function":"<name>","payload":"<brief>"}]}', each Run also taking model, effort, repository, code, branch and worktree_path, or house agent run '{"refs":["<Run document or Session name>"]}' to wait again; - reads them from stdin`;
const WRITTEN = (name: string) => new RegExp(`^rooms/${ROOM}/house/agent-runs/${name}/\\d{4}-\\d{2}-\\d{2}-\\d{6}(-\\d+)?\\.md$`, 'u');

interface Command {
  pid: number;
  stdout(): string;
  ended: Promise<{ status: number | null; stdout: string; stderr: string }>;
}

interface Write {
  path: string;
  content: string;
}

interface Held {
  writes: Write[];
  updates: Received[];
  finds: string[][];
  runs: Map<string, string>;
  names: Map<string, string[]>;
  refusing: Map<number, string>;
  clashing: number;
}

function run(index: number): string {
  return `019a0000-0000-7000-8000-${String(index).padStart(12, '0')}`;
}

function holding(hosted: Hosted, documents: Record<string, string> = {}): Held {
  const held: Held = { writes: [], updates: [], finds: [], runs: new Map(Object.entries(documents)), names: new Map(), refusing: new Map(), clashing: 0 };
  hosted.tools.update = (args, request): ToolResult => {
    const [change] = (args as { changes: Write[] }).changes;
    held.updates.push(request);
    const refusal = held.refusing.get(held.updates.length - 1);
    if (refusal !== undefined) return { isError: true, content: [{ type: 'text', text: refusal }] };
    if (held.clashing > 0 || held.runs.has(change!.path)) {
      held.clashing = Math.max(0, held.clashing - 1);
      const conflicts = stringify({ conflicts: [{ change: 0, path: change!.path, code: 'path_exists', state: 'current', revision: 'v_held' }] }).trimEnd();
      return { isError: true, content: [{ type: 'text', text: `edit_conflict: nothing was written; fix each conflict listed, then send it again\n${conflicts}` }] };
    }
    held.writes.push(change!);
    held.runs.set(change!.path, run(held.runs.size + 1));
    return { content: [{ type: 'text', text: stringify({ results: [{ path: change!.path, revision: `v_${held.writes.length}` }] }) }] };
  };
  hosted.house.route('POST', '/kit/runs/find', (request) => {
    const { refs } = request.body as { refs: string[] };
    held.finds.push(refs);
    return {
      body: {
        runs: refs.map((ref) => {
          const named = held.names.get(ref);
          const document = named === undefined ? ref : named.length === 1 ? named[0]! : undefined;
          const found = document === undefined ? undefined : held.runs.get(document);
          return found === undefined ? null : { run: found, document };
        }),
      },
    };
  });
  return held;
}

function startingNothing(hosted: Hosted): Received[] {
  const asked: Received[] = [];
  hosted.tools.agent_update = (_args, request) => {
    asked.push(request);
    return { content: [{ type: 'text', text: 'agent_update answered' }] };
  };
  return asked;
}

async function bridgeOf(hosted: Hosted): Promise<string> {
  await opened(hosted);
  const entry = await until(async () =>
    (await hosted.adapterLog()).find((logged) => logged.method === 'initialize' && (logged.env as Record<string, string> | undefined)?.HOUSE_BRIDGE !== undefined),
  );
  return (entry.env as Record<string, string>).HOUSE_BRIDGE!;
}

function agentRun(hosted: Hosted, input: unknown, bridge?: string): Command {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: accountOf(hosted.home) };
  delete environment.HOUSE_BRIDGE;
  if (bridge !== undefined) environment.HOUSE_BRIDGE = bridge;
  const child = spawn(process.execPath, [HOUSE, 'agent', 'run', '-'], { env: environment });
  child.stdin.end(JSON.stringify(input));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const ended = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on('close', (status) => resolve({ status, stdout, stderr })),
  );
  onTestFinished(() => stop(child.pid!));
  return { pid: child.pid!, stdout: () => stdout, ended };
}

function waitings(connection: KitConnection): { wait: string; runs: string[] }[] {
  return connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'waiting') as unknown as { wait: string; runs: string[] }[];
}

function named(hosted: Hosted, runs: string[]): Promise<{ wait: string; runs: string[] }> {
  return until(() => waitings(hosted.house.connections.at(-1)!).find((waiting) => JSON.stringify(waiting.runs) === JSON.stringify(runs)));
}

function told(hosted: Hosted, run: string, state: KitRunState, more: { name?: string; cause?: string } = {}): void {
  hosted.house.connections.at(-1)!.send({ type: 'run', run, state, ...more });
}

function records(hosted: Hosted): Promise<Record<string, unknown>[]> {
  const folder = join(hosted.home, 'run-waits');
  return readdir(folder)
    .catch(() => [] as string[])
    .then((files) =>
      Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file) => JSON.parse(await readFile(join(folder, file), 'utf8')) as Record<string, unknown>)),
    );
}

function written(held: Held, count: number): Promise<string[]> {
  return until(() => (held.writes.length >= count ? held.writes.map(({ path }) => path) : undefined));
}

it("writes each Run's document through update, prints each document and then its Session's name, starts nothing through request_send, and ends once both are idle with exit 0", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const starts = startingNothing(hosted);
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [REVIEW, PLANNED] }, bridge);

  const [review, plan] = await written(held, 2);
  expect(review).toMatch(WRITTEN('review'));
  expect(plan).toMatch(WRITTEN('plan'));
  expect(held.writes.map(({ content }) => content)).toEqual([
    '---\n---\nthe diff',
    '---\n---\n- **Model**: session-model\n- **Effort**: high\n- **Repository**: https://example.com/garden.git\n- **Code**: existing\n- **Branch**: plan-1\n- **Worktree path**: /srv/garden.worktrees/plan-1\n\n---\nthe plan',
  ]);
  expect(held.updates.map((request) => (request.body as McpCall).params._meta[SESSION_META_KEY])).toEqual(['agent-session-1', 'agent-session-1']);
  const { wait } = await named(hosted, [run(1), run(2)]);
  expect(held.finds).toEqual([[review, plan]]);
  await until(() => command.stdout() === `${review}\n${plan}\n`);
  told(hosted, run(2), 'undelivered', { name: 'plan-1' });
  told(hosted, run(1), 'working', { name: 'rev-1' });
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  await settle();
  expect(command.stdout()).toBe(`${review}\n${plan}\nplan-1 ${plan}\nrev-1 ${review}\n`);

  told(hosted, run(2), 'idle', { name: 'plan-1' });

  expect(await command.ended).toEqual({
    status: 0,
    stdout: `${review}\n${plan}\nplan-1 ${plan}\nrev-1 ${review}\nrev-1 ${review} idle\nplan-1 ${plan} idle\n`,
    stderr: '',
  });
  expect(starts).toEqual([]);
  await until(() => waitings(hosted.house.connections.at(-1)!).find((waiting) => waiting.wait === wait && waiting.runs.length === 0));
});

it('writes a Run whose document path another holds at the next free one, -2, -3', async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  held.clashing = 2;
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [REVIEW] }, bridge);

  const [document] = await written(held, 1);
  const tried = held.updates.map((request) => ((request.body as McpCall).params.arguments as { changes: Write[] }).changes[0]!.path);
  expect(tried).toEqual([document!.replace(/-3\.md$/u, '.md'), document!.replace(/-3\.md$/u, '-2.md'), document]);
  await named(hosted, [run(1)]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect(await command.ended).toEqual({ status: 0, stdout: `${document}\nrev-1 ${document}\nrev-1 ${document} idle\n`, stderr: '' });
});

it("holds the wait in the foreground of a Session's turn, which ends once the command does", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  await opened(hosted);

  hosted.call({ kind: 'message', text: `@house agent run ${JSON.stringify({ runs: [REVIEW] })}\n@say done`, first: true });

  await named(hosted, [run(1)]);
  await settle();
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toEqual([]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  const [ran] = await runs(hosted, 1);
  const [document] = await written(held, 1);
  expect(ran).toMatchObject({ house: ['agent', 'run', JSON.stringify({ runs: [REVIEW] })], status: 0, stdout: `${document}\nrev-1 ${document}\nrev-1 ${document} idle\n` });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
});

it.each([
  ['a failed Run, with its cause', 'failed' as const, { name: 'plan-1', cause: 'harness_limit_reached' }, 'plan-1 {plan} failed: harness_limit_reached'],
  ['a stored declined Run', 'declined' as const, { name: 'plan-1' }, 'plan-1 {plan} declined'],
  ['a deleted document', 'deleted' as const, {}, '{plan} deleted'],
])('ends with exit 1 at %s', async (_case, state, more, line) => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const bridge = await bridgeOf(hosted);
  const command = agentRun(hosted, { runs: [REVIEW, PLANNED] }, bridge);
  await named(hosted, [run(1), run(2)]);
  const [review, plan] = await written(held, 2);

  told(hosted, run(1), 'idle', { name: 'rev-1' });
  told(hosted, run(2), state, more);

  const { status, stdout, stderr } = await command.ended;
  expect({ status, stderr }).toEqual({ status: 1, stderr: '' });
  expect(stdout.split('\n').slice(-3)).toEqual([`rev-1 ${review} idle`, line.replace('{plan}', plan!), '']);
});

it('prints a refused write and writes and waits on the others, ending with exit 1', async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  held.refusing.set(0, 'agent_function_not_admitted: you may not start the plan Agent run in garden-club');
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [PLANNED, REVIEW] }, bridge);

  const [review] = await written(held, 1);
  await named(hosted, [run(1)]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect(await command.ended).toEqual({
    status: 1,
    stdout: `runs[0] refused: agent_function_not_admitted: you may not start the plan Agent run in garden-club\n${review}\nrev-1 ${review}\nrev-1 ${review} idle\n`,
    stderr: '',
  });
});

it("waits again on refs, Run documents and Sessions' names House finds, writing nothing; reads a document House holds no Run for as deleted; and refuses a name House finds no single Run for, asking for the Run document by the Room path the command printed when it wrote it", async () => {
  const hosted = await hostKit();
  const [review, plan, gone] = [1, 2, 3].map((at) => `rooms/${ROOM}/house/agent-runs/review/2026-12-03-10000${at}.md`);
  const held = holding(hosted, { [review!]: run(1), [plan!]: run(2) });
  held.names.set('plan-1', [plan!]);
  held.names.set('rev-1', [review!, `rooms/other/house/agent-runs/review/2026-12-03-100000.md`]);
  const starts = startingNothing(hosted);
  const bridge = await bridgeOf(hosted);

  const again = agentRun(hosted, { refs: [review, 'plan-1', gone] }, bridge);

  await named(hosted, [run(1), run(2)]);
  expect(held.finds).toEqual([[review, 'plan-1', gone]]);
  told(hosted, run(1), 'working', { name: 'rev-1' });
  told(hosted, run(2), 'idle', { name: 'plan-1' });
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect(await again.ended).toEqual({ status: 1, stdout: `rev-1 ${review} idle\nplan-1 ${plan} idle\n${gone} deleted\n`, stderr: '' });
  expect([...held.writes, ...starts]).toEqual([]);

  for (const name of ['rev-1', 'rev-9'])
    expect(await agentRun(hosted, { refs: [name] }, bridge).ended).toEqual({
      status: 1,
      stdout: '',
      stderr: `house: ${name} names no Run, or more than one; wait on its Run document, the Room path house agent run printed when it wrote it, rooms/<handle>/house/agent-runs/<agent run>/<YYYY-MM-DD-HHMMSS>.md\n`,
    });
});

it("refuses a wait that would make this computer's waiting commands wait on more than 1000 Runs together, naming none of its Runs to House", async () => {
  const hosted = await hostKit();
  const documents = (from: number, count: number) => Array.from({ length: count }, (_unused, index) => `rooms/${ROOM}/house/agent-runs/review/run-${from + index}.md`);
  const [held, more, fitting] = [documents(1000, 600), documents(2000, 401), documents(3000, 400)];
  const ids = new Map([...held, ...more, ...fitting].map((document, index) => [document, run(index + 1)]));
  holding(hosted, Object.fromEntries(ids));
  const bridge = await bridgeOf(hosted);
  agentRun(hosted, { refs: held }, bridge);
  await named(hosted, held.map((document) => ids.get(document)!));

  expect(await agentRun(hosted, { refs: more }, bridge).ended).toEqual({
    status: 1,
    stdout: '',
    stderr: "house: this computer's waiting house agent run commands already wait on 600 Runs, and together they wait on at most 1000; wait on these 401 once one ends\n",
  });
  agentRun(hosted, { refs: fitting }, bridge);
  await named(hosted, fitting.map((document) => ids.get(document)!));
  const refused = new Set(more.map((document) => ids.get(document)!));
  expect(waitings(hosted.house.connections.at(-1)!).filter((waiting) => waiting.runs.some((one) => refused.has(one)))).toEqual([]);
  expect(await records(hosted)).toHaveLength(2);
});

it('names its Runs again on a Kit connection that opens again and ends on the states House reads then', async () => {
  const hosted = await hostKit();
  holding(hosted);
  const bridge = await bridgeOf(hosted);
  const command = agentRun(hosted, { runs: [REVIEW, PLANNED] }, bridge);
  const { wait } = await named(hosted, [run(1), run(2)]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  told(hosted, run(2), 'working', { name: 'plan-1' });

  hosted.house.connections.at(-1)!.close(1001, 'shutting_down');
  const reopened = await until(() => hosted.house.connections[1]);

  expect(await named(hosted, [run(1), run(2)])).toEqual({ type: 'waiting', wait, runs: [run(1), run(2)] });
  told(hosted, run(2), 'idle', { name: 'plan-1' });
  await settle();
  expect(existsSync(`/proc/${command.pid}`)).toBe(true);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect((await command.ended).status).toBe(0);
  expect(reopened).toBe(hosted.house.connections.at(-1));
});

async function restarted(hosted: Hosted, signal: NodeJS.Signals): Promise<void> {
  const [connections, idles] = [hosted.house.connections.length, hosted.idles.length];
  process.kill(hosted.kit.pid, signal);
  await hosted.kit.exited;
  hosted.kit = runKit(['resident'], hosted.environment);
  await until(() => hosted.house.connections.length > connections);
  await until(() => hosted.idles.length > idles);
}

it.each([
  ['a crash', 'SIGKILL' as const, {}],
  ['a planned restart', 'SIGTERM' as const, { planned: true }],
])("records a Session's waiting Runs in Kit home by their documents, removes the record when the command ends, and reports a record %s left at the next start by its Runs' documents", async (_case, signal, planned) => {
  const hosted = await hostKit();
  const held = holding(hosted, { [WAITED_RUN]: run(9) });
  const bridge = await bridgeOf(hosted);
  const ending = agentRun(hosted, { runs: [REVIEW] }, bridge);
  await named(hosted, [run(2)]);
  const [first] = await written(held, 1);
  expect(await records(hosted)).toEqual([{ conversation_id: 'agent-session-1', runs: [first] }]);
  told(hosted, run(2), 'idle', { name: 'rev-1' });
  expect((await ending.ended).status).toBe(0);
  await until(async () => (await records(hosted)).length === 0);

  const cut = agentRun(hosted, { runs: [PLANNED] }, bridge);
  await named(hosted, [run(3)]);
  const [, second] = await written(held, 2);
  const turns = hosted.turns.filter((turn) => turn.path === '/kit/turns/end').length;
  hosted.call({ kind: 'message', text: '@runs\n@say waiting', first: true });
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/end')[turns]);
  await named(hosted, [run(9)]);
  await until(async () => (await records(hosted)).length === 2);
  const reports = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').length;
  hosted.house.connections.at(-1)!.transport.pause();
  await restarted(hosted, signal);

  const [report] = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').slice(reports);
  const { waits, ...rest } = report!.body as { waits: { session_id: string; runs: string[] }[] };
  expect(rest).toEqual(planned);
  expect(waits.map(({ session_id, runs }) => ({ session_id, runs: [...runs].sort() }))).toEqual([
    { session_id: 'agent-session-1', runs: [second!, WAITED_RUN].sort() },
  ]);
  expect(await cut.ended).toEqual({
    status: 1,
    stdout: `${second}\n`,
    stderr: `house: the Kit ended this wait before its Runs ended; house agent run '{"refs":["${second}"]}' waits again\n`,
  });
  await until(async () => (await records(hosted)).length === 0);
});

it("keeps the wait of a command your own agent holds outside any Session through a Kit restart, recording nothing, and reads its Runs' states again once the Kit is back", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);

  const command = agentRun(hosted, { runs: [REVIEW] });

  await named(hosted, [run(1)]);
  const [document] = await written(held, 1);
  expect((held.updates[0]!.body as McpCall).params._meta[SESSION_META_KEY]).toBeUndefined();
  expect(await records(hosted)).toEqual([]);
  told(hosted, run(1), 'working', { name: 'rev-1' });
  await hosted.restart();

  await until(() => waitings(hosted.house.connections.at(-1)!).find((waiting) => waiting.runs[0] === run(1)));
  expect(held.finds.at(-1)).toEqual([document]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect(await command.ended).toEqual({
    status: 0,
    stdout: `${document}\nrev-1 ${document}\nrev-1 ${document} idle\n`,
    stderr: 'house: the Kit process does not answer on this computer; house agent run waits until it does\n',
  });
  expect(hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').map((request) => request.body)).toEqual([{}, {}]);
});

it('keeps its output within 30,000 characters, cutting the lines past it and saying how many', async () => {
  const hosted = await hostKit();
  const count = 40;
  const held = holding(hosted);
  const bridge = await bridgeOf(hosted);
  const command = agentRun(hosted, { runs: Array.from({ length: count }, () => REVIEW) }, bridge);
  const ids = Array.from({ length: count }, (_unused, index) => run(index + 1));
  await named(hosted, ids);
  const documents = await written(held, count);

  for (const id of ids) told(hosted, id, 'failed', { cause: 'c'.repeat(4000) });

  const { status, stdout } = await command.ended;
  expect(status).toBe(1);
  expect(stdout.length).toBeLessThanOrEqual(30_000);
  expect(stdout.split('\n').slice(0, count)).toEqual(documents);
  expect(stdout).toMatch(/\n\d+ more lines cut to stay within 30,000 characters\n$/u);
});

it('keeps its output within 30,000 characters where its bridge closes, listing the Runs to wait on again that fit and saying how many it cut, writing each Run once where the Runs before it in this command took its time', async () => {
  const hosted = await hostKit();
  const count = 450;
  const held = holding(hosted);
  const bridge = await bridgeOf(hosted);
  const command = agentRun(hosted, { runs: Array.from({ length: count }, () => REVIEW) }, bridge);
  await named(hosted, Array.from({ length: count }, (_unused, index) => run(index + 1)));
  const documents = await written(held, count);
  expect(held.updates).toHaveLength(count);

  await restarted(hosted, 'SIGKILL');

  const { status, stdout, stderr } = await command.ended;
  expect(status).toBe(1);
  expect(stdout.length + stderr.length).toBeLessThanOrEqual(30_000);
  expect(stdout).toMatch(/\n\d+ more lines cut to stay within 30,000 characters\n$/u);
  const [, again, cut] =
    /^house: the Kit ended this wait before its Runs ended; house agent run '(.+)' waits again; (\d+) more of its Runs cut to stay within 30,000 characters\n$/u.exec(stderr)!;
  const { refs } = JSON.parse(again!) as { refs: string[] };
  expect(refs).toEqual(documents.slice(0, refs.length));
  expect(refs.length + Number(cut)).toBe(count);
});

it.each([
  [[], USAGE],
  [['{"runs":[]}'], `"runs" lists one or more entries; ${USAGE}`],
  [['{"runs":[{}],"refs":["rev-1"]}'], USAGE],
  [['{"runs":["review"]}'], `each of "runs" is an object; ${USAGE}`],
  ...['copy', 'copy_path', 'dedup_key', 'agent'].map((field) => [[JSON.stringify({ runs: [REVIEW, { ...REVIEW, [field]: 'new' }] })], `runs[1] takes no "${field}"; ${USAGE}`]),
  [[JSON.stringify({ runs: [{ ...PLANNED, read_only: true }] })], `runs[0] takes no "read_only"; ${USAGE}`],
  [[JSON.stringify({ runs: [{ room: ROOM, payload: 'the diff' }] })], `runs[0] names its "room" and "agent_function", and its "payload" is text; ${USAGE}`],
  [['{"refs":[""]}'], `each of "refs" is a Run document or a Session's name; ${USAGE}`],
  [[JSON.stringify({ refs: Array.from({ length: 1001 }, () => WAITED_RUN) })], 'house agent run waits on at most 1000 Runs at once'],
  [['{"refs":["rev-1"]}', '--wait'], USAGE],
])('refuses house agent run %j, calling nothing', async (argv, refusal) => {
  const house = await startHouse();
  const home = await temporaryHome();
  await writeFile(join(home, 'credential.json'), JSON.stringify({ house: house.origin, environment: 'environment-one', credential: 'ahk_kit' }));
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: accountOf(home) };
  delete environment.HOUSE_BRIDGE;
  const child = spawn(process.execPath, [HOUSE, 'agent', 'run', ...(argv as string[])], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const status = await new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));

  expect({ status, stderr }).toEqual({ status: 1, stderr: `house: ${refusal}\n` });
  expect(house.requests).toEqual([]);
});
