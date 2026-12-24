import { KIT_WAITED_RUNS_MAX, type KitRunState } from '@agentshouse/kit-wire';
import { apply, create, HOUSE_MODEL_DECLARATION, readTypes, serialize, writeRoomPath, type Change } from '@agentshouse/mdmodel';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { createInterface } from 'node:readline';
import { text as textOf } from 'node:stream/consumers';
import { KIT_BACK_MS } from './bridge-wait.ts';
import { answerDocument } from './mcp.ts';
import { refusalOf } from './refusals.ts';

export const AGENT_RUN_USAGE = `usage: house agent run '{"runs":[{"room":"<handle>","agent_function_id":"<id>","payload":"<brief>"}]}', each Run also taking repository, code, branch and worktree_path, or house agent run '{"refs":["<Run document>"]}' to wait again, each by its d_ reference or Room path; - reads them from stdin`;

export const WAIT_PATH = '/runs/wait';

export const OUTPUT_MAX = 30_000;

const WRITES_MAX = OUTPUT_MAX / 2;

const LINE_MAX = 1000;

const CUT_NOTE = 80;

const BRIEF_FIELDS = ['repository', 'code', 'branch', 'worktree_path'] as const;

const ENTRY_KEYS: ReadonlySet<string> = new Set(['room', 'agent_function_id', 'payload', ...BRIEF_FIELDS]);

const BY_ID = `name its Agent Function by its id in "agent_function_id", which house agent '{"op":"room_agents","room":"<handle>"}' lists`;

const { repository, code, branch, worktree_path } = HOUSE_MODEL_DECLARATION['house-run'].properties;

const STARTED_RUN = readTypes(
  JSON.stringify({ run: { properties: { agent_function: { title: 'Agent function', type: 'string' }, repository, code, branch, worktree_path } } }),
).types.run;

export const ENDS: ReadonlySet<KitRunState> = new Set(['idle', 'failed', 'stopped', 'not_started', 'declined', 'withdrawn', 'deleted', 'unreadable']);

const WORDS: Readonly<Record<KitRunState, string>> = {
  waiting: 'waiting',
  undelivered: 'undelivered',
  working: 'working',
  idle: 'idle',
  failed: 'failed',
  stopped: 'stopped',
  not_started: 'not started',
  declined: 'declined',
  withdrawn: 'withdrawn',
  deleted: 'deleted',
  unreadable: 'no longer readable',
};

export interface Heard {
  document: string;
  name?: string;
  state: KitRunState;
  cause?: string;
  left?: true;
}

export interface Again {
  again: true;
}

export interface Refused {
  ref: string;
  refusal: string;
}

export interface Found {
  documents: string[];
  refused: Refused[];
}

export interface Asking {
  call(name: string, args: Record<string, unknown>): Promise<string>;
  socket: string;
  inside: boolean;
}

interface Entry {
  room: string;
  agent_function_id: string;
  payload?: string;
  [field: string]: unknown;
}

interface Waited {
  document: string;
  name: string | null;
  state: KitRunState | null;
  cause: string | null;
}

interface RoomAgents {
  agent_functions?: { agent_function_id: string; name: string }[];
  ports?: { kind: string; function_id: string; name: string }[];
}

type Given = { runs: Entry[] } | { refs: string[] };

function cutTo(text: string, length: number): string {
  return text.length <= length ? text : `${text.slice(0, length - 1)}…`;
}

class Printed {
  private used = 0;
  private cut = 0;

  line(text: string, limit: number): void {
    const line = `${cutTo(text.replaceAll('\n', ' '), LINE_MAX)}\n`;
    if (this.used + line.length > limit) {
      this.cut++;
      return;
    }
    this.used += line.length;
    process.stdout.write(line);
  }

  note(text: string): void {
    const line = `house: ${text}\n`;
    this.used += line.length;
    process.stderr.write(line);
  }

  left(): number {
    return OUTPUT_MAX - this.used - CUT_NOTE;
  }

  end(): void {
    if (this.cut > 0) process.stdout.write(`${this.cut} more lines cut to stay within 30,000 characters\n`);
  }
}

function entryOf(run: unknown, index: number): Entry {
  if (typeof run !== 'object' || run === null || Array.isArray(run)) throw new Error(`each of "runs" is an object; ${AGENT_RUN_USAGE}`);
  const other = Object.keys(run).find((key) => !ENTRY_KEYS.has(key));
  if (other !== undefined) throw new Error(`runs[${index}] takes no "${other}"${other === 'agent_function' ? `: ${BY_ID}` : ''}; ${AGENT_RUN_USAGE}`);
  const { room, agent_function_id: id, payload } = run as Record<string, unknown>;
  if (typeof room !== 'string' || room === '' || typeof id !== 'string' || id === '' || (payload !== undefined && typeof payload !== 'string')) {
    throw new Error(`runs[${index}] names its "room" and "agent_function_id", and its "payload" is text; ${AGENT_RUN_USAGE}`);
  }
  return run as Entry;
}

function given(parsed: unknown): Given {
  const object = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const keys = object === null ? [] : Object.keys(object);
  if (object === null || keys.length !== 1 || !['runs', 'refs'].includes(keys[0]!)) throw new Error(AGENT_RUN_USAGE);
  const listed = object[keys[0]!];
  if (!Array.isArray(listed) || listed.length === 0) throw new Error(`"${keys[0]}" lists one or more entries; ${AGENT_RUN_USAGE}`);
  if (listed.length > KIT_WAITED_RUNS_MAX) throw new Error(`house agent run waits on at most ${KIT_WAITED_RUNS_MAX} Runs at once`);
  if (keys[0] === 'runs') return { runs: listed.map(entryOf) };
  if (!listed.every((ref) => typeof ref === 'string' && ref !== '')) throw new Error(`each of "refs" is a Run document; ${AGENT_RUN_USAGE}`);
  return { refs: listed as string[] };
}

async function argument(args: string[]): Promise<Given | null> {
  if (args.length === 1 && args[0] === '--help') return null;
  if (args.length !== 1 || (args[0]!.startsWith('-') && args[0] !== '-')) throw new Error(AGENT_RUN_USAGE);
  const text = args[0] === '-' ? await textOf(process.stdin) : args[0]!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(AGENT_RUN_USAGE);
  }
  return given(parsed);
}

function written(at: Date): string {
  return at.toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '');
}

function documentText(entry: Entry): string {
  const blank = create(undefined, STARTED_RUN);
  const changes: Change[] = [
    { kind: 'field', name: 'agent_function', value: entry.agent_function_id, prior: undefined },
    ...BRIEF_FIELDS.flatMap((name): Change[] => (entry[name] === undefined ? [] : [{ kind: 'field', name, value: entry[name], prior: blank.fields[name] }])),
    ...(entry.payload === undefined || entry.payload === '' ? [] : [{ kind: 'text' as const, value: entry.payload, prior: '' }]),
  ];
  const applied = apply(blank, changes, STARTED_RUN);
  if (applied.outcome === 'refuse') throw new Error(`${applied.refusal.rule}${applied.refusal.location === undefined ? '' : ` at ${applied.refusal.location}`}`);
  return serialize(applied.document);
}

function clashed(error: unknown): boolean {
  const refusal = error instanceof Error ? refusalOf(error.message) : null;
  return refusal?.code === 'edit_conflict' && refusal.conflicts.some((conflict) => conflict.code === 'path_exists');
}

async function namesIn(room: string, asking: Asking): Promise<Map<string, string>> {
  const { agent_functions: listed = [], ports = [] } = answerDocument<RoomAgents>(await asking.call('agent', { op: 'room_agents', room, long: true }));
  const ported = ports.filter(({ kind }) => kind === 'agent_function');
  return new Map([...ported.map(({ function_id: id, name }) => [id, name] as const), ...listed.map(({ agent_function_id: id, name }) => [id, name] as const)]);
}

async function writtenRun(entry: Entry, folder: string, asking: Asking, tried: Map<string, number>): Promise<string> {
  const name = written(new Date());
  const content = documentText(entry);
  const stamp = writeRoomPath({ handle: entry.room, path: `house/agent-runs/${folder}/${name}` });
  for (let clash = (tried.get(stamp) ?? 0) + 1; ; clash++) {
    const path = `house/agent-runs/${folder}/${clash === 1 ? name : `${name}-${clash}`}.md`;
    try {
      const answer = answerDocument<{ results: { path: string }[] }>(
        await asking.call('update', { changes: [{ op: 'write', path: writeRoomPath({ handle: entry.room, path }), content }] }),
      );
      tried.set(stamp, clash);
      return answer.results[0]!.path;
    } catch (error) {
      if (!clashed(error)) throw error;
      tried.set(stamp, clash);
    }
  }
}

async function writtenRuns(runs: Entry[], asking: Asking, printed: Printed): Promise<{ documents: string[]; refused: boolean }> {
  const documents: string[] = [];
  const tried = new Map<string, number>();
  const named = new Map<string, Map<string, string>>();
  let refused = false;
  for (const [index, entry] of runs.entries()) {
    try {
      const names = named.get(entry.room) ?? (await namesIn(entry.room, asking));
      named.set(entry.room, names);
      const document = await writtenRun(entry, names.get(entry.agent_function_id) ?? entry.agent_function_id, asking, tried);
      documents.push(document);
      printed.line(document, WRITES_MAX);
    } catch (error) {
      refused = true;
      printed.line(`runs[${index}] refused: ${error instanceof Error ? error.message : String(error)}`, WRITES_MAX);
    }
  }
  return { documents, refused };
}

function ended(waited: Waited[]): boolean {
  return waited.length > 0 && waited.every(({ state }) => state !== null && ENDS.has(state));
}

function namedOf({ document, name }: Waited): string {
  return name === null ? document : `${name} ${document}`;
}

function stateLine(waited: Waited): string {
  const word = WORDS[waited.state!];
  return waited.cause === null ? `${namedOf(waited)} ${word}` : `${namedOf(waited)} ${word}: ${waited.cause}`;
}

function leftLine(waited: Waited): string {
  const said = waited.state === 'waiting' ? "waits for its owner's yes" : 'was not started by this Session';
  return `${namedOf(waited)} ${said}; House tells this Session when it ends`;
}

function refusedWait(answer: IncomingMessage, text: string): Error {
  return new Error(text.trim() === '' ? `the Kit refused the wait with ${answer.statusCode}` : text.trim());
}

class Lost extends Error {}

function waitedOnce(
  asking: Asking,
  refs: string[],
  waited: Waited[],
  named: (one: Waited) => void,
  refused: (all: Refused[]) => void,
  left: (one: Waited) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let sent: ClientRequest;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      sent.destroy();
      if (error === undefined) resolve();
      else reject(error);
    };
    sent = request({ socketPath: asking.socket, path: WAIT_PATH, method: 'POST', headers: { 'content-type': 'application/json' } }, (answer) => {
      if (answer.statusCode !== 200) {
        void textOf(answer).then((text) => settle(refusedWait(answer, text)), () => settle(new Lost()));
        return;
      }
      let first = true;
      const lines = createInterface({ input: answer });
      lines.on('line', (line) => {
        if (line === '') return;
        if (first) {
          first = false;
          const found = JSON.parse(line) as Found;
          const known = new Map(waited.map((one) => [one.document, one]));
          waited.splice(0, waited.length, ...[...new Set(found.documents)].map((document) => ({ document, name: known.get(document)?.name ?? null, state: null, cause: null })));
          refused(found.refused);
          if (waited.length === 0) settle();
          return;
        }
        const heard = JSON.parse(line) as Heard | Again;
        if ('again' in heard) {
          for (const one of waited) one.state = null;
          return;
        }
        if (heard.left === true) {
          const at = waited.findIndex((one) => one.document === heard.document);
          if (at === -1) return;
          const [one] = waited.splice(at, 1);
          left({ ...one!, name: heard.name ?? one!.name, state: heard.state, cause: heard.cause ?? null });
          if (waited.length === 0 || ended(waited)) settle();
          return;
        }
        for (const one of waited) {
          if (one.document !== heard.document) continue;
          one.state = heard.state;
          one.cause = heard.cause ?? null;
          if (heard.name !== undefined && one.name === null) {
            one.name = heard.name;
            named(one);
          }
        }
        if (ended(waited)) settle();
      });
      lines.on('error', () => settle(new Lost()));
      answer.on('error', () => settle(new Lost()));
      answer.on('close', () => settle(new Lost()));
    });
    sent.on('error', () => settle(new Lost()));
    sent.end(JSON.stringify({ refs }));
  });
}

async function waitedOn(
  asking: Asking,
  refs: string[],
  printed: Printed,
  named: (one: Waited) => void,
  refused: (all: Refused[]) => void,
): Promise<{ waited: Waited[]; left: boolean } | null> {
  const waited: Waited[] = [];
  let left = false;
  const leaving = (one: Waited) => {
    left = true;
    printed.line(leftLine(one), WRITES_MAX);
  };
  let told = false;
  for (;;) {
    if (left && waited.length === 0) return { waited, left };
    try {
      await waitedOnce(asking, waited.length === 0 ? refs : waited.map(({ document }) => document), waited, named, refused, leaving);
      return { waited, left };
    } catch (error) {
      if (!(error instanceof Lost)) throw error;
      if (asking.inside) return waited.length === 0 && !left ? null : { waited, left };
      if (!told) printed.note('the Kit process does not answer on this computer; house agent run waits until it does');
      told = true;
    }
    await new Promise((resolve) => setTimeout(resolve, KIT_BACK_MS));
  }
}

function waitAgain(waited: Waited[], asked: string[], length: number): string {
  const refs = waited.length === 0 ? asked : waited.map(({ document }) => document);
  const said = (kept: string[]) => `the Kit ended this wait before its Runs ended; house agent run '${JSON.stringify({ refs: kept })}' waits again`;
  const whole = said(refs);
  if (whole.length <= length) return whole;
  const cutNote = (cut: number) => `; ${cut} more of its Runs cut to stay within 30,000 characters`;
  let used = said([]).length + cutNote(refs.length).length;
  const kept: string[] = [];
  for (const ref of refs) {
    used += JSON.stringify(ref).length + 1;
    if (used > length) break;
    kept.push(ref);
  }
  return `${said(kept)}${cutNote(refs.length - kept.length)}`;
}

export async function agentRun(args: string[], asking: Asking, about: string): Promise<void> {
  const input = await argument(args);
  if (input === null) {
    process.stdout.write(`${AGENT_RUN_USAGE}\n${about}\n`);
    return;
  }
  const printed = new Printed();
  const { documents: refs, refused } = 'runs' in input ? await writtenRuns(input.runs, asking, printed) : { documents: input.refs, refused: false };
  process.exitCode = 1;
  if (refs.length === 0) {
    printed.end();
    return;
  }
  const named = 'runs' in input ? (one: Waited) => printed.line(`${one.name} ${one.document}`, WRITES_MAX) : () => undefined;
  let found = false;
  let refusedRef = false;
  const refusedRefs = (all: Refused[]) => {
    if (found) return;
    found = true;
    refusedRef = all.length > 0;
    for (const { ref, refusal } of all) printed.line(`${ref} refused: ${refusal}`, WRITES_MAX);
  };
  let held: { waited: Waited[]; left: boolean } | null;
  try {
    held = await waitedOn(asking, refs, printed, named, refusedRefs);
  } catch (error) {
    printed.end();
    throw new Error(cutTo(error instanceof Error ? error.message : String(error), printed.left()));
  }
  if (held !== null && held.waited.length === 0 && (found || held.left)) {
    printed.end();
    return;
  }
  if (held === null || !ended(held.waited)) {
    printed.end();
    throw new Error(waitAgain(held?.waited ?? [], refs, printed.left()));
  }
  const { waited, left } = held;
  for (const one of waited) printed.line(stateLine(one), OUTPUT_MAX - CUT_NOTE);
  printed.end();
  if (!refused && !refusedRef && !left && waited.every(({ state }) => state === 'idle')) process.exitCode = 0;
}
