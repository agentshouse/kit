import { SESSION_META_KEY, type KitRunState } from '@agentshouse/kit-wire';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { stringify } from 'yaml';
import { WebSocket } from 'ws';
import { settle, startHouse, until, type KitConnection, type Received } from './double.ts';
import { hostKit, lastCall, opened, runs, type Hosted, type McpCall, type ToolResult } from './environment.ts';
import { holdersOf, killed, next, noneHeld, started } from './holders.ts';
import { accountOf, alive, runKit, stop, temporaryDirectory, temporaryHome } from './kit.ts';
import { deployed, servedAgain } from './release.ts';

const HOUSE = fileURLToPath(new URL('../src/house-main.ts', import.meta.url));
const ROOM = 'garden-club';
const WAITED_RUN = `rooms/${ROOM}/house/agent-runs/review/2026-12-03-090000.md`;
const REVIEW_ID = '019a0000-0000-7000-8000-00000000000a';
const PLAN_ID = '019a0000-0000-7000-8000-00000000000b';
const REVIEW = { room: ROOM, agent_function_id: REVIEW_ID, payload: 'the diff' };
const ALONE = { agent_function_id: REVIEW_ID, payload: 'the diff' };
const PLANNED = { room: ROOM, agent_function_id: PLAN_ID, payload: 'the plan', repository: 'https://example.com/garden.git', code: 'existing', branch: 'plan-1', worktree_path: '/srv/garden.worktrees/plan-1' };
const USAGE = `usage: house agent run '{"runs":[{"room":"<handle>","agent_function_id":"<id>","payload":"<brief>"}]}', "room" left out for a Run with no Room, whose document goes into your User's Private Room, each Run also taking repository, code, branch and worktree_path, or house agent run '{"refs":["<Run document>"]}' to wait again, each by its d_ reference or Room path; - reads them from stdin`;
const WRITTEN = (name: string, room = ROOM) => new RegExp(`^rooms/${room}/house/agent-runs/${name}/\\d{4}-\\d{2}-\\d{2}-\\d{6}(-\\d+)?\\.md$`, 'u');

interface Command {
  pid: number;
  stdout(): string;
  ended: Promise<{ status: number | null; stdout: string; stderr: string }>;
}

interface Write {
  path: string;
  content: string;
}

interface Find {
  refs: string[];
  session: string | null;
}

interface Held {
  writes: Write[];
  updates: Received[];
  finds: Find[];
  runs: Map<string, string>;
  names: Map<string, string>;
  ports?: Record<string, unknown>[];
  asked: Record<string, unknown>[];
  refusals: Map<string, string>;
  refusing: Map<number, string>;
  clashing: number;
}

function run(index: number): string {
  return `019a0000-0000-7000-8000-${String(index).padStart(12, '0')}`;
}

function holding(hosted: Hosted, documents: Record<string, string> = {}): Held {
  const held: Held = { writes: [], updates: [], finds: [], runs: new Map(Object.entries(documents)), names: new Map([[REVIEW_ID, 'review'], [PLAN_ID, 'plan']]), asked: [], refusals: new Map(), refusing: new Map(), clashing: 0 };
  hosted.tools.agent = (args): ToolResult => {
    held.asked.push(args);
    const listed = [...held.names].map(([id, name]) => ({ agent_function_id: id, name, description: `Does ${name}`, input: '', agent: run(0) }));
    return { content: [{ type: 'text', text: stringify({ agent_functions: listed, ...(held.ports === undefined ? {} : { ports: held.ports }) }) }] };
  };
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
    const find = request.body as Find;
    held.finds.push(find);
    return {
      body: {
        runs: find.refs.map((ref) => {
          const refused = held.refusals.get(ref);
          if (refused !== undefined) return { refused };
          const found = held.runs.get(ref);
          return found === undefined ? { refused: `not_found: you read no Run whose document is ${ref}` } : { run: found, document: ref };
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

interface Waiting {
  wait: string;
  session: string | null;
  runs: string[];
}

function waitings(connection: KitConnection): Waiting[] {
  return connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'waiting') as unknown as Waiting[];
}

function named(hosted: Hosted, runs: string[]): Promise<Waiting> {
  return until(() => waitings(hosted.house.connections.at(-1)!).find((waiting) => JSON.stringify(waiting.runs) === JSON.stringify(runs)));
}

function naming(connection: KitConnection, run: string): string[] {
  const latest = new Map(waitings(connection).map((waiting) => [waiting.wait, waiting.runs]));
  return [...latest].filter(([, runs]) => runs.includes(run)).map(([wait]) => wait);
}

function told(hosted: Hosted, run: string, state: KitRunState, more: { name?: string; cause?: string; work?: boolean } = {}): void {
  const connection = hosted.house.connections.at(-1)!;
  const { work = true, ...said } = more;
  for (const wait of naming(connection, run)) connection.send({ type: 'run', run, wait, state, work, ...said });
}

function port(kind: string, id: string, name: string): Record<string, unknown> {
  return { kind, function_id: id, name, description: `Does ${name}`, input: '', owner: run(9), held: false };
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

it("files a Run started through another member's open Port under the Agent Function's name, its User's own name winning for one id", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  startingNothing(hosted);
  const bridge = await bridgeOf(hosted);
  const [ported, unlisted] = [run(21), run(22)];
  held.ports = [port('agent_function', ported, 'digest'), port('agent_function', REVIEW_ID, 'their-review'), port('house_function', unlisted, 'assign')];

  agentRun(hosted, { runs: [ported, REVIEW_ID, unlisted].map((id) => ({ room: ROOM, agent_function_id: id, payload: 'the diff' })) }, bridge);

  const [theirs, own, other] = await written(held, 3);
  expect(theirs).toMatch(WRITTEN('digest'));
  expect(own).toMatch(WRITTEN('review'));
  expect(other).toMatch(WRITTEN(unlisted));
});

it("writes each Run's document through update, naming its Agent Function by its id in the folder of the name House answers for it, prints each document and then its Session's name, starts nothing through request_send, and ends once both are idle with exit 0", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const starts = startingNothing(hosted);
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [REVIEW, PLANNED] }, bridge);

  const [review, plan] = await written(held, 2);
  expect(review).toMatch(WRITTEN('review'));
  expect(plan).toMatch(WRITTEN('plan'));
  expect(held.writes.map(({ content }) => content)).toEqual([
    `---\n---\n- **Agent function**: ${REVIEW_ID}\n\n---\nthe diff`,
    `---\n---\n- **Agent function**: ${PLAN_ID}\n- **Repository**: https://example.com/garden.git\n- **Code**: existing\n- **Branch**: plan-1\n- **Worktree path**: /srv/garden.worktrees/plan-1\n\n---\nthe plan`,
  ]);
  expect(held.asked).toEqual([{ op: 'room_agents', room: ROOM, long: true }]);
  expect(held.updates.map((request) => (request.body as McpCall).params._meta[SESSION_META_KEY])).toEqual(['agent-session-1', 'agent-session-1']);
  const { wait } = await named(hosted, [run(1), run(2)]);
  expect(held.finds).toEqual([{ refs: [review, plan], session: 'agent-session-1' }]);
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

it("writes a Run that names no Room into the Private Room, in its Agent Function's folder, saying it has no Room, which one started from the Private Room and one in another Room do not say, and ends once all are idle with exit 0", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [ALONE, { ...REVIEW, room: 'private' }, REVIEW, { ...ALONE, repository: 'https://example.com/garden.git', code: 'main' }] }, bridge);

  const documents = await written(held, 4);
  const [alone, riding, review, placed] = documents;
  for (const document of [alone, riding, placed]) expect(document).toMatch(WRITTEN('review', 'private'));
  expect(review).toMatch(WRITTEN('review'));
  expect(held.writes.map(({ content }) => content)).toEqual([
    `---\n---\n- **Agent function**: ${REVIEW_ID}\n- [x] No Room\n\n---\nthe diff`,
    `---\n---\n- **Agent function**: ${REVIEW_ID}\n\n---\nthe diff`,
    `---\n---\n- **Agent function**: ${REVIEW_ID}\n\n---\nthe diff`,
    `---\n---\n- **Agent function**: ${REVIEW_ID}\n- [x] No Room\n- **Repository**: https://example.com/garden.git\n- **Code**: main\n\n---\nthe diff`,
  ]);
  expect(held.asked).toEqual(['private', ROOM].map((room) => ({ op: 'room_agents', room, long: true })));
  const ids = documents.map((_document, index) => run(index + 1));
  await named(hosted, ids);
  expect(held.finds).toEqual([{ refs: documents, session: 'agent-session-1' }]);
  for (const [index, id] of ids.entries()) told(hosted, id, 'idle', { name: `rev-${index + 1}` });
  const lines = (end: string) => documents.map((document, index) => `rev-${index + 1} ${document}${end}\n`).join('');
  expect(await command.ended).toEqual({ status: 0, stdout: `${documents.join('\n')}\n${lines('')}${lines(' idle')}`, stderr: '' });
});

it("files a Run with no Room under the name of an Agent Function the Private Room does not list, as its Agent's details answer it, reading them once, and leaves an id no Agent holds to House's refusal", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const [first, second, digest, tidy, unknown] = [run(31), run(32), run(33), run(34), run(35)];
  const agents = new Map([[first, []], [second, [{ agent_function_id: digest, name: 'digest' }, { agent_function_id: tidy, name: 'Tidy up' }]]]);
  const roomAgents = hosted.tools.agent!;
  hosted.tools.agent = (args, request) => {
    if (args.op !== 'list') return roomAgents(args, request);
    held.asked.push(args);
    const page = args.cursor === undefined ? { agents: [{ id: first, name: 'Helper' }], next_cursor: 'more' } : { agents: [{ id: second, name: 'Editor' }] };
    return { content: [{ type: 'text', text: stringify(page) }] };
  };
  const details: unknown[] = [];
  hosted.tools.info = (args) => {
    details.push(args);
    const functions = agents.get(args.path as string)!;
    return { content: [{ type: 'text', text: stringify({ kind: 'agent', agent: args.path, ...(functions.length === 0 ? {} : { agent_functions: functions }) }) }] };
  };
  const refusal = `not_found: no Agent Function of yours is ${unknown}`;
  held.refusing.set(2, refusal);
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [digest, tidy, unknown].map((id) => ({ ...ALONE, agent_function_id: id })) }, bridge);

  const [digested, tidied] = await written(held, 2);
  expect(digested).toMatch(WRITTEN('digest', 'private'));
  expect(tidied).toMatch(WRITTEN('Tidy up', 'private'));
  await until(() => command.stdout() === `${digested}\n${tidied}\nruns[2] refused: ${refusal}\n`);
  expect(held.asked).toEqual([
    { op: 'room_agents', room: 'private', long: true },
    { op: 'list', long: true },
    { op: 'list', long: true, cursor: 'more' },
  ]);
  expect(details).toEqual([first, second].map((path) => ({ path, long: true })));
});

it("prints House's refusal of an id the Room lists no Agent Function by, and writes a Run of a renamed one into the folder of its new name", async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const unknown = '019a0000-0000-7000-8000-00000000000c';
  held.names.set(REVIEW_ID, 'Deep review');
  held.refusing.set(0, `not_found: no Agent Function of yours is ${unknown}`);
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [{ ...REVIEW, agent_function_id: unknown }, REVIEW] }, bridge);

  const [document] = await written(held, 1);
  expect(document).toMatch(WRITTEN('Deep review'));
  const [refused] = held.updates.map((request) => ((request.body as McpCall).params.arguments as { changes: Write[] }).changes[0]!.content);
  expect(refused).toBe(`---\n---\n- **Agent function**: ${unknown}\n\n---\nthe diff`);
  await named(hosted, [run(1)]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect(await command.ended).toEqual({
    status: 1,
    stdout: `runs[0] refused: not_found: no Agent Function of yours is ${unknown}\n${document}\nrev-1 ${document}\nrev-1 ${document} idle\n`,
    stderr: '',
  });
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
  ['a failed Run, with its cause', 'failed' as const, { name: 'plan-1', cause: 'cli_limit_reached' }, 'plan-1 {plan} failed: cli_limit_reached'],
  ['a stopped Run, with no cause', 'stopped' as const, { name: 'plan-1' }, 'plan-1 {plan} stopped'],
  ['a stored declined Run', 'declined' as const, { name: 'plan-1' }, 'plan-1 {plan} declined'],
  ['a deleted document', 'deleted' as const, {}, '{plan} deleted'],
  ['a Run no longer readable', 'unreadable' as const, {}, '{plan} no longer readable'],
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

it('ends, prints stopped and exits 1 at the stop of the one Run it waits on', async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const bridge = await bridgeOf(hosted);
  const command = agentRun(hosted, { runs: [REVIEW] }, bridge);
  await named(hosted, [run(1)]);
  const [review] = await written(held, 1);

  told(hosted, run(1), 'stopped', { name: 'rev-1' });

  expect(await command.ended).toEqual({ status: 1, stdout: `${review}\nrev-1 ${review}\nrev-1 ${review} stopped\n`, stderr: '' });
});

it('prints a refused write and writes and waits on the others, ending with exit 1', async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  const refusal = 'agent_function_not_admitted: only the Agent’s owner starts its Runs, through nothing someone else started, and only where this Agent Function, or the Agent’s Ask your own words start, is offered in this Room; a message reaches only your own User’s live Sessions';
  held.refusing.set(0, refusal);
  const bridge = await bridgeOf(hosted);

  const command = agentRun(hosted, { runs: [PLANNED, REVIEW] }, bridge);

  const [review] = await written(held, 1);
  await named(hosted, [run(1)]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect(await command.ended).toEqual({
    status: 1,
    stdout: `runs[0] refused: ${refusal}\n${review}\nrev-1 ${review}\nrev-1 ${review} idle\n`,
    stderr: '',
  });
});

it("waits again on the Run documents House finds, naming its Session, writing nothing, and prints House's refusal of a Session's name, of a Run its owner did not start and of a document it finds no Run for, each for its own ref, ending with exit 1", async () => {
  const hosted = await hostKit();
  const [review, plan, gone] = [1, 2, 3].map((at) => `rooms/${ROOM}/house/agent-runs/review/2026-12-03-10000${at}.md`);
  const held = holding(hosted, { [review!]: run(1), [plan!]: run(2) });
  const byName = 'run_document_required: rev-1 is no Run document; wait on a Run by its document';
  const another = `run_started_by_another: your User did not start ${plan}, and a Session waits only on Runs its User started`;
  held.refusals.set('rev-1', byName);
  held.refusals.set(plan!, another);
  const starts = startingNothing(hosted);
  const bridge = await bridgeOf(hosted);

  const again = agentRun(hosted, { refs: ['rev-1', review, plan, gone] }, bridge);

  await named(hosted, [run(1)]);
  expect(held.finds).toEqual([{ refs: ['rev-1', review, plan, gone], session: 'agent-session-1' }]);
  told(hosted, run(1), 'working', { name: 'rev-1' });
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect(await again.ended).toEqual({
    status: 1,
    stdout: `rev-1 refused: ${byName}\n${plan} refused: ${another}\n${gone} refused: not_found: you read no Run whose document is ${gone}\nrev-1 ${review} idle\n`,
    stderr: '',
  });
  expect([...held.writes, ...starts]).toEqual([]);
});

it('names no Session in runs/find for a command outside any Session, and ends with exit 1 naming nothing to House where House refuses every ref', async () => {
  const hosted = await hostKit();
  const held = holding(hosted);
  held.refusals.set('rev-1', 'run_document_required: rev-1 is no Run document');
  await opened(hosted);

  const refused = await agentRun(hosted, { refs: ['rev-1', WAITED_RUN] }).ended;

  expect(refused).toEqual({
    status: 1,
    stdout: `rev-1 refused: run_document_required: rev-1 is no Run document\n${WAITED_RUN} refused: not_found: you read no Run whose document is ${WAITED_RUN}\n`,
    stderr: '',
  });
  expect(held.finds).toEqual([{ refs: ['rev-1', WAITED_RUN], session: null }]);
  expect(waitings(hosted.house.connections.at(-1)!)).toEqual([]);
});

it("is refused by the House double in the earlier wire's shape, a runs/find that names no Session", async () => {
  const house = await startHouse();
  house.route('POST', '/kit/runs/find', () => ({ body: { runs: [] } }));
  const posted = (body: unknown) =>
    fetch(`${house.origin}/kit/runs/find`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (answer) => ({ status: answer.status, body: await answer.json() }));

  expect(await posted({ refs: [WAITED_RUN] })).toEqual({
    status: 400,
    body: { error: { code: 'invalid_request', message: 'runs/find needs session', retryable: false } },
  });
  expect(await posted({ refs: [WAITED_RUN], session: null })).toEqual({ status: 200, body: { runs: [] } });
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

  expect(await named(hosted, [run(1), run(2)])).toEqual({ type: 'waiting', wait, session: 'agent-session-1', runs: [run(1), run(2)] });
  told(hosted, run(2), 'idle', { name: 'plan-1' });
  await settle();
  expect(existsSync(`/proc/${command.pid}`)).toBe(true);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  expect((await command.ended).status).toBe(0);
  expect(reopened).toBe(hosted.house.connections.at(-1));
});

const HELD_LINE = "waits for its owner's yes; House tells this Session when it ends";
const ANOTHER_LINE = 'was not started by this Session; House tells this Session when it ends';

function kept(hosted: Hosted): unknown[] {
  return hosted.keeps.map((request) => request.body).sort((one, other) => JSON.stringify(one).localeCompare(JSON.stringify(other)));
}

async function waitingInBackground(hosted: Hosted, output = ''): Promise<void> {
  await opened(hosted);
  hosted.call({ kind: 'message', text: `@job job-1 house agent run -\n@runs ${output}\n@say waiting`.replace(' \n', '\n'), first: true });
  await named(hosted, [run(9)]);
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
}

it("in the foreground of a Session prints a held Run and a Run this Session did not start, leaves each with House at once and waits on the others, and outside a Session waits on both", async () => {
  const hosted = await hostKit();
  const [held, theirs, own] = [1, 2, 3].map((at) => `rooms/${ROOM}/house/agent-runs/review/2026-12-03-10000${at}.md`);
  holding(hosted, { [held!]: run(1), [theirs!]: run(2), [own!]: run(3) });
  const bridge = await bridgeOf(hosted);

  const inside = agentRun(hosted, { refs: [held, theirs, own] }, bridge);
  await named(hosted, [run(1), run(2), run(3)]);
  told(hosted, run(1), 'waiting', { name: 'rev-1', work: false });
  told(hosted, run(2), 'working', { name: 'rev-2', work: false });
  told(hosted, run(3), 'working', { name: 'rev-3' });

  await until(() => hosted.keeps.length === 2);
  expect(kept(hosted)).toEqual([
    { session: 'agent-session-1', runs: [run(1)] },
    { session: 'agent-session-1', runs: [run(2)] },
  ]);
  await named(hosted, [run(3)]);
  await until(async () => JSON.stringify(await records(hosted)) === JSON.stringify([{ conversation_id: 'agent-session-1', runs: [own] }]));
  expect(inside.stdout()).toBe(`rev-1 ${held} ${HELD_LINE}\nrev-2 ${theirs} ${ANOTHER_LINE}\n`);
  told(hosted, run(3), 'idle', { name: 'rev-3' });
  expect(await inside.ended).toEqual({
    status: 1,
    stdout: `rev-1 ${held} ${HELD_LINE}\nrev-2 ${theirs} ${ANOTHER_LINE}\nrev-3 ${own} idle\n`,
    stderr: '',
  });

  const outside = agentRun(hosted, { refs: [held, theirs] });
  const { wait } = await until(() => waitings(hosted.house.connections.at(-1)!).find((waiting) => waiting.session === null));
  expect(wait).toBeDefined();
  told(hosted, run(1), 'waiting', { name: 'rev-1', work: false });
  told(hosted, run(2), 'working', { name: 'rev-2', work: false });
  await settle();
  expect(outside.stdout()).toBe('');
  told(hosted, run(1), 'declined', { name: 'rev-1', work: false });
  told(hosted, run(2), 'idle', { name: 'rev-2', work: false });
  expect(await outside.ended).toEqual({ status: 1, stdout: `rev-1 ${held} declined\nrev-2 ${theirs} idle\n`, stderr: '' });
  expect(hosted.keeps).toHaveLength(2);
});

it("in the background of a Session waits on a held Run and a Run another Session started as no work, printing nothing, and leaves them with House only at its process's end", async () => {
  const hosted = await hostKit();
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted, 'runs.out');

  told(hosted, run(9), 'waiting', { name: 'rev-9', work: false });
  told(hosted, run(9), 'working', { name: 'rev-9', work: false });
  await settle();
  expect(hosted.keeps).toEqual([]);
  expect(await readFile(join(hosted.home, 'runs.out'), 'utf8')).toBe('');
  expect(await records(hosted)).toEqual([{ conversation_id: 'agent-session-1', runs: [WAITED_RUN] }]);

  hosted.call({ kind: 'message', text: '@exit 1', first: false });

  await until(() => hosted.keeps[0]);
  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
});

it.each([
  ['and ends its turn', '@signedout', 0],
  ['and the turn goes on in another process', '@say again', 1],
])("leaves with House the no-work waits of a Session whose AI rejects its next message %s", async (_then, text, left) => {
  const hosted = await hostKit();
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'working', { name: 'rev-9', work: false });
  await settle();
  expect(hosted.keeps).toEqual([]);
  await writeFile(join(hosted.home, 'failing-prompts'), JSON.stringify({ left, failure: '@fail Overloaded' }));

  hosted.call({ kind: 'message', text, first: false });

  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/end').length === 2);
  await until(() => hosted.keeps[0]);
  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
});

it('leaves with House the no-work waits of a Session process a workspace move ends, whose Kit hands it to no next one, and reports none of them at its next start', async () => {
  const hosted = await hostKit();
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'waiting', { name: 'rev-9', work: false });
  await settle();
  const reports = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').length;

  await workspaceMoved(hosted);

  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
  const [report] = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').slice(reports);
  expect(report!.body).toEqual({ planned: true });
});

it.each<[string, (hosted: Hosted) => Promise<number>]>([
  ['whose process holder went with the Kit', async (hosted) => holdersOf(hosted.home)[0]!.pid],
  ['whose harness ended while no Kit ran', async (hosted) => (await hosted.adapterLog()).find(({ method }) => method === 'session/prompt')!.pid as number],
])('leaves with House at its next start the no-work waits of a Claude Code Session process %s, and tells House none of them ended', async (_ended, ending) => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'working', { name: 'rev-9', work: false });
  await settle();

  await next(hosted, async () => process.kill(await ending(hosted), 'SIGKILL'));

  await until(() => hosted.keeps[0]);
  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
  expect(hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').at(-1)!.body).not.toHaveProperty('waits');
  await noneHeld(hosted.home);
});

function processesOf(account: string): number[] {
  return readdirSync('/proc').flatMap((entry) => {
    try {
      return /^\d+$/u.test(entry) && readFileSync(`/proc/${entry}/environ`, 'utf8').split('\0').includes(`HOME=${account}`) ? [Number(entry)] : [];
    } catch {
      return [];
    }
  });
}

function terminate(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
}

it('tells House of no turn that failed, and keeps a wait once, where its AI processes end just before it is signalled', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }, { harness: 'codex-acp' }]);
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'working', { name: 'rev-9', work: false });
  await opened(hosted, 'agent-session-2', 'agent-2');
  hosted.call({ kind: 'message', session_id: 'agent-session-2', agent_id: 'agent-2', text: '@gate never', first: true });
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start').length === 2);
  const others = () => processesOf(accountOf(hosted.home)).filter((pid) => pid !== hosted.kit.pid);

  terminate(others());
  await until(() => others().length === 0);
  await settle();
  process.kill(hosted.kit.pid, 'SIGTERM');
  await hosted.kit.exited;
  await started(hosted);

  await until(() => hosted.keeps[0]);
  await settle();
  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toHaveLength(1);
  await noneHeld(hosted.home);
});

it('tells House of no turn that failed where its AI processes end while the signal sent to it first still waits to be read', async () => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }, { harness: 'codex-acp' }]);
  for (const at of [1, 2]) {
    await opened(hosted, `agent-session-${at}`, `agent-${at}`);
    hosted.call({ kind: 'message', session_id: `agent-session-${at}`, agent_id: `agent-${at}`, text: '@gate never', first: true });
  }
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start').length === 2);
  const others = () => processesOf(accountOf(hosted.home)).filter((pid) => pid !== hosted.kit.pid);
  const signalled = others();

  process.kill(hosted.kit.pid, 'SIGSTOP');
  process.kill(hosted.kit.pid, 'SIGTERM');
  terminate(signalled);
  await until(() => others().length === 0);
  process.kill(hosted.kit.pid, 'SIGCONT');
  await hosted.kit.exited;
  await started(hosted);

  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toEqual([]);
  const [report] = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').slice(-1);
  expect(report!.body).toEqual({ planned: true });
  await noneHeld(hosted.home);
});

it.each([
  ['no work', false],
  ['work', true],
])("loses no wait that counts as %s of a Claude Code Session whose processes the supervisor ends with the Kit, beside a Codex Session's wait, and tells House of no turn that they failed", async (_counts, work) => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }, { harness: 'codex-acp' }, { harness: 'codex-acp' }, { harness: 'claude-agent-acp' }]);
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  await opened(hosted, 'agent-session-2', 'agent-2');
  hosted.call({ kind: 'message', session_id: 'agent-session-2', agent_id: 'agent-2', text: '@job job-1 house agent run -\n@runs\n@say waiting', first: true });
  const connection = hosted.house.connections.at(-1)!;
  const waits = () => new Map(waitings(connection).map(({ session, wait }) => [session, wait]));
  await until(() => waits().size === 2 && hosted.turns.filter((turn) => turn.path === '/kit/turns/end').length === 2);
  for (const [session, wait] of waits()) connection.send({ type: 'run', run: run(9), wait, state: 'working', work: session === 'agent-session-1' && work, name: 'rev-9' });
  await settle();
  const keeps: unknown[] = [];
  hosted.house.route('POST', '/kit/waits/keep', ({ body }) => {
    keeps.push(body);
    return { body: {} };
  });
  const kept = { session: 'agent-session-1', runs: [run(9)] };
  for (const at of [3, 4]) {
    await opened(hosted, `agent-session-${at}`, `agent-${at}`);
    hosted.call({ kind: 'message', session_id: `agent-session-${at}`, agent_id: `agent-${at}`, text: '@gate never', first: true });
  }
  await until(() => hosted.turns.filter((turn) => turn.path === '/kit/turns/start').length === 4);

  connection.transport.pause();
  terminate([hosted.kit.pid, ...processesOf(accountOf(hosted.home)).filter((pid) => pid !== hosted.kit.pid)]);
  await until(() => processesOf(accountOf(hosted.home)).every((pid) => pid === hosted.kit.pid));
  await settle();
  connection.transport.resume();
  await hosted.kit.exited;
  await started(hosted);

  const [report] = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').slice(-1);
  expect(report!.body).toEqual({ planned: true, ...(work ? { waits: [{ session_id: 'agent-session-1', runs: [WAITED_RUN] }] } : {}) });
  await until(() => keeps.length >= (work ? 1 : 2));
  await settle();
  expect(keeps.filter((body) => (body as typeof kept).session === kept.session)).toEqual(work ? [] : [kept]);
  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/end')).toHaveLength(2);
  await noneHeld(hosted.home);
});

it('takes no message for a Session while the Kit a workspace move ends still leaves another its waits', async () => {
  const hosted = await hostKit([{}, {}]);
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'working', { name: 'rev-9', work: false });
  const idle = { session_id: 'agent-session-2', agent_id: 'agent-2' };
  await opened(hosted, idle.session_id, idle.agent_id);
  hosted.call({ kind: 'message', ...idle, text: '@say idle', first: true });
  const turns = (path: string) => hosted.turns.filter((turn) => turn.path === path).length;
  await until(() => turns('/kit/turns/end') === 2);
  await settle();
  const release = Promise.withResolvers<void>();
  const keep = new Promise<void>((resolve) =>
    hosted.house.route('POST', '/kit/waits/keep', async () => {
      resolve();
      await release.promise;
      return { body: {} };
    }),
  );

  await workspaceMoved(hosted, async () => {
    await keep;
    hosted.call({ kind: 'message', ...idle, text: '@say lost', first: false });
    await settle();
    release.resolve();
  });

  expect(turns('/kit/turns/start')).toBe(2);
  expect(hosted.results.filter(({ body }) => (body as { call: string }).call === lastCall())).toEqual([]);
});

it('takes no message for a Session while a workspace is moved, its processes ended and its Kit not yet leaving', async () => {
  const hosted = await hostKit([{}], { node: ['--import', fileURLToPath(new URL('./held-move.ts', import.meta.url))] });
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@say idle', first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  await settle();
  await writeFile(join(hosted.home, 'hold-move'), '');

  await workspaceMoved(hosted, async () => {
    await until(() => existsSync(join(hosted.home, 'workspace-move.json')));
    hosted.call({ kind: 'message', text: '@say lost', first: false });
    await settle();
    await rm(join(hosted.home, 'hold-move'));
  });

  expect(hosted.turns.filter((turn) => turn.path === '/kit/turns/start')).toHaveLength(1);
  expect(hosted.results.filter(({ body }) => (body as { call: string }).call === lastCall())).toEqual([]);
});

it('leaves nothing with House for a killed process', async () => {
  const hosted = await hostKit();
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'waiting', { name: 'rev-9', work: false });
  await settle();

  hosted.call({ kind: 'kill' });

  expect(await hosted.result(lastCall())).toEqual({});
  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));
  await until(() => waitings(hosted.house.connections.at(-1)!).findLast((waiting) => waiting.runs.length === 0));
  await settle();
  expect(hosted.keeps).toEqual([]);
});

const RESULT = '/kit/kit-calls/results/return';
const KEEP = '/kit/waits/keep';

async function waitingInForeground(hosted: Hosted): Promise<void> {
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@runs\n@gate never', first: true });
  await named(hosted, [run(9)]);
}

it('keeps a wait once where the Kit leaves while House still takes it', async () => {
  const hosted = await hostKit();
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'waiting', { name: 'rev-9', work: false });
  await settle();
  const release = Promise.withResolvers<void>();
  const keeps: unknown[] = [];
  hosted.house.route('POST', '/kit/waits/keep', async ({ body }) => {
    keeps.push(body);
    await release.promise;
    return { body: {} };
  });
  hosted.call({ kind: 'change_engine' });
  await until(() => keeps[0]);

  process.kill(hosted.kit.pid, 'SIGTERM');
  await settle();
  release.resolve();
  await hosted.kit.exited;

  expect(keeps).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
});

it('waits for a wait it is still handing House before it leaves', async () => {
  const hosted = await hostKit();
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInForeground(hosted);
  const release = Promise.withResolvers<void>();
  const keeps: unknown[] = [];
  hosted.house.route('POST', '/kit/waits/keep', async ({ body }) => {
    keeps.push(body);
    await release.promise;
    return { body: {} };
  });
  told(hosted, run(9), 'waiting', { name: 'rev-9', work: false });
  await until(() => keeps[0]);

  process.kill(hosted.kit.pid, 'SIGTERM');
  await settle();
  const leaving = alive(hosted.kit.pid);
  release.resolve();
  await hosted.kit.exited;

  expect(leaving).toBe(true);
});

it('tells at its next start of a wait that counted as work whose command ended just before a workspace move ended the Kit, and keeps the other Run once', async () => {
  const hosted = await hostKit([{}], { node: ['--import', fileURLToPath(new URL('./slow-endings.ts', import.meta.url))] });
  const [worked, other] = [9, 8].map((at) => `rooms/${ROOM}/house/agent-runs/review/2026-12-03-09000${at}.md`);
  holding(hosted, { [worked!]: run(9), [other!]: run(8) });
  await opened(hosted);
  hosted.call({ kind: 'message', text: `@job job-1 house agent run -\n@waits ${worked} ${other}\n@say waiting`, first: true });
  await named(hosted, [run(9), run(8)]);
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  told(hosted, run(9), 'working', { name: 'rev-9', work: true });
  told(hosted, run(8), 'working', { name: 'rev-8', work: false });
  await settle();
  const command = (await until(async () => (await hosted.adapterLog()).find(({ waiting }) => waiting !== undefined))).waiting as number;

  process.kill(command, 'SIGKILL');
  await until(() => waitings(hosted.house.connections.at(-1)!).findLast((waiting) => waiting.runs.length === 0));
  await settle();
  expect(await records(hosted)).toEqual([{ conversation_id: 'agent-session-1', runs: [worked], closed: true }]);
  await workspaceMoved(hosted);

  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(8)] }]);
  const [report] = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').slice(-1);
  expect(report!.body).toEqual({ planned: true, waits: [{ session_id: 'agent-session-1', runs: [worked] }] });
});

async function changed(hosted: Hosted): Promise<void> {
  hosted.call({ kind: 'change_engine' });
  const change = lastCall();
  expect(await hosted.result(change)).toEqual({});
  const { requests } = hosted.house;
  const answered = requests.findIndex(({ path, body }) => path === RESULT && (body as { call: string }).call === change);
  expect(requests.findLastIndex(({ path }) => path === KEEP)).toBeLessThan(answered);
}

it.each([
  ['in the background', 'a Run it started itself', true, waitingInBackground],
  ['in the background', 'a Run it did not start', false, waitingInBackground],
  ['in the background', 'a Run House has said nothing of yet', null, waitingInBackground],
  ['in the foreground', 'a Run it started itself', true, waitingInForeground],
  ['in the foreground', 'a Run it did not start', false, waitingInForeground],
])('leaves with House once, before it answers a change of the Engine of its Session, a wait held %s on %s', async (_held, _on, work, waiting) => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waiting(hosted);
  if (work !== null) told(hosted, run(9), 'working', { name: 'rev-9', work });
  await settle();

  await changed(hosted);

  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
  await until(async () => (await records(hosted)).length === 0);
  await noneHeld(hosted.home);
  await settle();
  expect(hosted.keeps).toHaveLength(1);
});

it("leaves with House at a change of its Session's Engine a Run that ended while its command still waits on another, since the command has told its harness of neither", async () => {
  const hosted = await hostKit();
  const [over, going] = [1, 2].map((at) => `rooms/${ROOM}/house/agent-runs/review/2026-12-03-10000${at}.md`);
  holding(hosted, { [over!]: run(1), [going!]: run(2) });
  await opened(hosted);
  hosted.call({ kind: 'message', text: `@waits ${over} ${going}\n@gate never`, first: true });
  await named(hosted, [run(1), run(2)]);
  told(hosted, run(1), 'idle', { name: 'rev-1' });
  told(hosted, run(2), 'working', { name: 'rev-2' });
  await settle();

  await changed(hosted);

  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(1), run(2)] }]);
});

it("leaves with House at a change of its Session's Engine the Runs of a command whose wait House has not found yet", async () => {
  const hosted = await hostKit();
  holding(hosted);
  const asked = Promise.withResolvers<void>();
  let finds = 0;
  hosted.house.route('POST', '/kit/runs/find', async () => {
    if (++finds === 1) await asked.promise;
    return { body: { runs: [{ run: run(9), document: WAITED_RUN }] } };
  });
  onTestFinished(() => asked.resolve());
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@runs\n@gate never', first: true });
  await until(() => finds === 1);

  await changed(hosted);

  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
});

it.each([
  ['work', true],
  ['no work', false],
])("leaves with House at a change of its Session's Engine a wait that counts as %s of a Claude Code Session it took over, whose command has not come back to it", async (_counts, work) => {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }]);
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'working', { name: 'rev-9', work });
  await settle();
  const command = (await hosted.adapterLog()).find(({ waiting }) => waiting !== undefined)!.waiting as number;
  await next(hosted, () => process.kill(command, 'SIGSTOP'));

  await changed(hosted);

  expect(kept(hosted)).toEqual([{ session: 'agent-session-1', runs: [run(9)] }]);
  await noneHeld(hosted.home);
  await until(() => !alive(command));
});

it.each([
  ['crashed', 'SIGKILL' as const, {}],
  ['stopped', 'SIGTERM' as const, { planned: true }],
])("names to House at the next start the waits a Kit that %s could not leave at a change of its Session's Engine, one that counts as work too", async (_ended, signal, planned) => {
  const hosted = await hostKit();
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted);
  told(hosted, run(9), 'working', { name: 'rev-9' });
  await settle();
  let dropped = false;
  hosted.house.route('POST', KEEP, () => {
    dropped = true;
    return { drop: true };
  });
  hosted.call({ kind: 'change_engine' });
  await until(() => dropped);
  await settle();

  await restarted(hosted, signal);

  expect(hosted.results.filter(({ body }) => (body as { call: string }).call === lastCall())).toEqual([]);
  expect(hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').at(-1)!.body).toEqual({
    ...planned,
    waits: [{ session_id: 'agent-session-1', runs: [WAITED_RUN] }],
  });
});

it("is refused by the House double in the earlier wire's shape, a run call naming no wait and no work and a waiting call naming no Session", async () => {
  const hosted = await hostKit();
  const connection = hosted.house.connections.at(-1)!;

  expect(() => connection.send({ type: 'run', run: run(1), state: 'idle' } as never)).toThrow(
    'the House double sends nothing outside the pinned wire: the run call needs wait, work',
  );
  const kit = new WebSocket(`${hosted.house.origin.replace('http', 'ws')}/kit/stream`, ['house.kit.stream.earlier']);
  await once(kit, 'open');
  kit.send(JSON.stringify({ type: 'waiting', wait: run(1), runs: [] }));
  await until(() => hosted.house.refused.length > 0);
  kit.close();
  expect(hosted.house.refused.splice(0)).toEqual(['the waiting call needs session']);
});

async function workspaceMoved(hosted: Hosted, leaving: () => Promise<void> = async () => undefined): Promise<void> {
  const root = join(await temporaryDirectory(), 'workspace');
  await restarted(hosted, async () => {
    const moving = runKit(['settings', 'workspace', root], { HOME: accountOf(hosted.home) });
    await leaving();
    expect(await moving.exited).toBe(0);
  });
}

async function restarted(hosted: Hosted, end: NodeJS.Signals | (() => Promise<void>), meanwhile: () => void = () => undefined): Promise<void> {
  const [connections, idles] = [hosted.house.connections.length, hosted.idles.length];
  if (typeof end === 'string') process.kill(hosted.kit.pid, end);
  else await end();
  await hosted.kit.exited;
  meanwhile();
  hosted.kit = runKit(['resident'], hosted.environment);
  await until(() => hosted.house.connections.length > connections);
  await until(() => hosted.idles.length > idles);
}

it.each([
  ['a crash', 'SIGKILL' as const, {}],
  ['a planned restart that ended the process', 'SIGTERM' as const, { planned: true }],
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
  await restarted(hosted, signal, () => stop(holdersOf(hosted.home)[0]!.pid));

  const [report] = hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').slice(reports);
  const { waits, ...rest } = report!.body as { waits: { session_id: string; runs: string[] }[] };
  expect(rest).toEqual(planned);
  expect(waits.map(({ session_id, runs }) => ({ session_id, runs: [...runs].sort() }))).toEqual([
    { session_id: 'agent-session-1', runs: [second!, WAITED_RUN].sort() },
  ]);
  await until(async () => (await records(hosted)).length === 0);
  await settle();
  expect(alive(cut.pid)).toBe(true);
  expect(cut.stdout()).toBe(`${second}\n`);
});

async function redeployed(hosted: Hosted): Promise<void> {
  const { place } = await deployed(hosted);
  place();
  await servedAgain(hosted);
}

it.each<[string, string, (hosted: Hosted) => Promise<void>]>([
  ['claude-agent-acp', 'a planned restart', next],
  ['codex-acp', 'a planned restart', next],
  ['claude-agent-acp', 'the placement of a Kit whose wire House refuses', redeployed],
])("waits on in a %s Session through %s, printing nothing of it, and reports its Run once it is idle, House told of no ended wait and the Session's process kept from its idle end meanwhile", async (harness, _way, through) => {
  const hosted = await hostKit([{ harness }]);
  holding(hosted, { [WAITED_RUN]: run(9) });
  await waitingInBackground(hosted, 'runs.out');
  told(hosted, run(9), 'working', { name: 'rev-9' });
  await settle();

  await through(hosted);

  expect(hosted.house.requests.filter((request) => request.path === '/kit/kits/report-restart').at(-1)!.body).toEqual({ planned: true, taken_over: ['agent-session-1'] });
  await named(hosted, [run(9)]);
  told(hosted, run(9), 'working', { name: 'rev-9' });
  const activity = () => hosted.house.connections.at(-1)!.oneWayCalls.findLast((oneWayCall) => oneWayCall.type === 'activity');
  await until(() => activity()?.background === 'runs');
  expect(await records(hosted)).toEqual([{ conversation_id: 'agent-session-1', runs: [WAITED_RUN] }]);
  told(hosted, run(9), 'idle', { name: 'rev-9' });

  const printed = () => readFile(join(hosted.home, 'runs.out'), 'utf8');
  await until(async () => (await printed()).endsWith(' idle\n'));
  expect(await printed()).toBe(`rev-9 ${WAITED_RUN} idle\n`);
  expect(hosted.keeps).toEqual([]);
  await killed(hosted);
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
  expect(held.finds.at(-1)).toEqual({ refs: [document], session: null });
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

it('writes each of 450 Runs once where the Runs before it in this command took its time', async () => {
  const hosted = await hostKit();
  const count = 450;
  const held = holding(hosted);
  const bridge = await bridgeOf(hosted);
  agentRun(hosted, { runs: Array.from({ length: count }, () => REVIEW) }, bridge);

  await named(hosted, Array.from({ length: count }, (_unused, index) => run(index + 1)));

  expect(new Set(await written(held, count)).size).toBe(count);
  expect(held.updates).toHaveLength(count);
});

it.each([
  [[], USAGE],
  [['{"runs":[]}'], `"runs" lists one or more entries; ${USAGE}`],
  [['{"runs":[{}],"refs":["rev-1"]}'], USAGE],
  [['{"runs":["review"]}'], `each of "runs" is an object; ${USAGE}`],
  ...['copy', 'copy_path', 'dedup_key', 'agent'].map((field) => [[JSON.stringify({ runs: [REVIEW, { ...REVIEW, [field]: 'new' }] })], `runs[1] takes no "${field}"; ${USAGE}`]),
  ...Object.entries({ model: 'session-model', effort: 'high', read_only: true }).map(([field, value]) => [[JSON.stringify({ runs: [{ ...PLANNED, [field]: value }] })], `runs[0] takes no "${field}"; ${USAGE}`]),
  [
    [JSON.stringify({ runs: [REVIEW, { room: ROOM, agent_function: 'review', payload: 'the diff' }] })],
    `runs[1] takes no "agent_function": name its Agent Function by its id in "agent_function_id", which house agent '{"op":"room_agents","room":"<handle>"}' lists; ${USAGE}`,
  ],
  ...[{ room: ROOM, payload: 'the diff' }, { payload: 'the diff' }, { ...REVIEW, room: '' }, { ...REVIEW, room: null }, { ...ALONE, payload: 1 }].map((entry) => [
    [JSON.stringify({ runs: [entry] })],
    `runs[0] names its "agent_function_id", its "room" is a Room or left out, and its "payload" is text; ${USAGE}`,
  ]),
  [['{"refs":[""]}'], `each of "refs" is a Run document; ${USAGE}`],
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
