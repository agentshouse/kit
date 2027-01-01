import { KIT_WAITED_RUNS_MAX, KIT_WAITS_MAX, type HouseOneWayCallOf, type KitActAnswer, type KitOneWayCall } from '@agentshouse/kit-wire';
import { parseRoomPath } from '@agentshouse/mdmodel';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ENDS, type Again, type Found, type Heard } from './agent-run.ts';
import { received } from './bridge.ts';
import { kitHome, readHome, writeHome } from './home.ts';

const RECORDS = 'run-waits';

// A process's end closes the commands it holds moments before the Kit sees that end, so a wait closed this recently is still the ending process's.
const CLOSED_WITH_PROCESS_MS = 10_000;

interface WaitRecord {
  conversation_id: string;
  runs: string[];
  no_work?: Record<string, string>;
  closed?: true;
}

export interface RecordedWait {
  file: string;
  record: WaitRecord;
}

interface Wait {
  id: string;
  session: string | null;
  documents: Map<string, string>;
  work: Map<string, boolean>;
  ended: Set<string>;
  background: boolean;
  left: boolean;
  records: Promise<void>;
  heard(line: string): void;
}

interface Asking {
  session: string | null;
  refs: string[];
}

interface Closed {
  runs: Record<string, string>;
  at: number;
}

export type FoundRuns = KitActAnswer<'runs/find'>['runs'];

export type FindRuns = (refs: string[], agentSession: string | null, current: () => boolean) => Promise<FoundRuns>;

export interface WaitsHeld {
  send(oneWayCall: KitOneWayCall): boolean;
  find: FindRuns;
  keep(agentSession: string, runs: string[]): Promise<void>;
  background(agentSession: string): number;
  changed(agentSession: string): void;
}

export interface Told {
  none: number;
  counts: number;
  unknown: number;
}

export interface EndedWaits {
  held: ReadonlyMap<string, RecordedWait[]>;
  waits(takenOver: readonly string[], left: readonly string[]): { session_id: string; runs: string[] }[];
  forget(): Promise<void>;
}

function recordOf(id: string): string {
  return join(RECORDS, `${id}.json`);
}

function isRoomPath(ref: string): boolean {
  return parseRoomPath(ref) !== null;
}

function isFound(one: FoundRuns[number]): one is Extract<FoundRuns[number], { run: string }> {
  return 'run' in one;
}

function unworked(wait: Wait): Record<string, string> {
  return Object.fromEntries([...wait.documents].filter(([run]) => wait.work.get(run) === false && !wait.ended.has(run)));
}

function worked({ runs, no_work = {} }: WaitRecord): string[] {
  return runs.filter((run) => !Object.values(no_work).includes(run));
}

function logged(error: unknown): void {
  process.stderr.write(`kit: ${error instanceof Error ? error.message : String(error)}\n`);
}

export async function endedWaits(): Promise<EndedWaits> {
  const folder = join(kitHome(), RECORDS);
  const files = (await readdir(folder).catch(() => [] as string[])).filter((file) => file.endsWith('.json'));
  const held = new Map<string, RecordedWait[]>();
  for (const file of files) {
    const record = await readHome<WaitRecord>(join(RECORDS, file));
    if (record === null) continue;
    held.set(record.conversation_id, [...(held.get(record.conversation_id) ?? []), { file: join(RECORDS, file), record }]);
  }
  return {
    held,
    waits: (takenOver, left) =>
      [...held]
        .filter(([agentSession]) => !takenOver.includes(agentSession))
        .map(([agentSession, waits]) => {
          const runs = waits.flatMap(({ record }) => (left.includes(agentSession) ? worked(record) : record.runs)).filter(isRoomPath);
          return { session_id: agentSession, runs: [...new Set(runs)].slice(0, KIT_WAITED_RUNS_MAX) };
        })
        .filter(({ runs }) => runs.length > 0)
        .slice(0, KIT_WAITS_MAX),
    forget: async () => {
      await Promise.all(files.map((file) => rm(join(folder, file), { force: true })));
    },
  };
}

// A Kit signalled with its AI processes can read their end before its own signal, so an end it did not cause is told, and a record it ends forgotten, only this long after.
export const ENDING_MS = 1_250;

export class RunWaits {
  private readonly waits = new Map<string, Wait>();
  private readonly keeping = new Map<string, Promise<void>>();
  private readonly asking = new Set<Asking>();
  private readonly closed = new Map<string, Closed[]>();
  private readonly returning = new Map<string, RecordedWait[]>();
  private frozen = false;
  private stopping = false;
  private readonly held: WaitsHeld;

  constructor(held: WaitsHeld) {
    this.held = held;
  }

  returns(agentSession: string, waits: RecordedWait[]): void {
    this.returning.set(agentSession, [...waits]);
  }

  runsOn(agentSession: string): void {
    this.returns(agentSession, (this.returning.get(agentSession) ?? []).filter(({ record }) => record.closed !== true));
  }

  freeze(): void {
    this.frozen = true;
  }

  async serve(agentSession: string | null, request: IncomingMessage, response: ServerResponse): Promise<void> {
    let wait: Wait | null = null;
    const asking: Asking = { session: agentSession, refs: [] };
    this.asking.add(asking);
    let gone = false;
    response.on('close', () => {
      gone = true;
      this.asking.delete(asking);
      if (wait !== null) void this.end(wait);
    });
    let refs: string[];
    try {
      ({ refs } = JSON.parse(await received(request)) as { refs: string[] });
    } catch {
      response.writeHead(400).end('house agent run sent no Runs to wait on');
      return;
    }
    asking.refs = refs;
    const found = await this.held.find(refs, agentSession, () => !gone);
    const documents = new Map(found.filter(isFound).map((one) => [one.run, one.document] as const));
    const answered: Found = {
      documents: found.filter(isFound).map((one) => one.document),
      refused: found.flatMap((one, index) => (isFound(one) ? [] : [{ ref: refs[index]!, refusal: one.refused }])),
    };
    if (documents.size === 0) {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(`${JSON.stringify(answered)}\n`);
      return;
    }
    const id = randomUUID();
    if (agentSession !== null) {
      await mkdir(join(kitHome(), RECORDS), { recursive: true, mode: 0o700 });
      await writeHome(recordOf(id), { conversation_id: agentSession, runs: [...new Set(documents.values())] } satisfies WaitRecord);
    }
    const held = [...this.waits.values()].reduce((sum, one) => sum + one.documents.size, 0);
    if (held + documents.size > KIT_WAITED_RUNS_MAX) {
      if (agentSession !== null) await rm(join(kitHome(), recordOf(id)), { force: true });
      response
        .writeHead(409, { 'content-type': 'text/plain; charset=utf-8' })
        .end(`this computer's waiting house agent run commands already wait on ${held} Runs, and together they wait on at most ${KIT_WAITED_RUNS_MAX}; wait on these ${documents.size} once one ends`);
      return;
    }
    wait = {
      id,
      session: agentSession,
      documents,
      work: new Map(),
      ended: new Set(),
      background: agentSession !== null && this.held.background(agentSession) > this.backgrounded(agentSession),
      left: false,
      records: Promise.resolve(),
      heard: (line) => response.write(line),
    };
    if (agentSession !== null) {
      this.unclose(agentSession, documents);
      for (const run of this.returned(agentSession, new Set(documents.values()))) if (documents.has(run)) wait.work.set(run, false);
    }
    this.asking.delete(asking);
    this.waits.set(id, wait);
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    response.write(`${JSON.stringify(answered)}\n`);
    this.name(wait);
    if (agentSession !== null) this.held.changed(agentSession);
    if (gone) void this.end(wait);
  }

  opened(): void {
    for (const wait of this.waits.values()) {
      wait.heard(`${JSON.stringify({ again: true } satisfies Again)}\n`);
      this.name(wait);
    }
  }

  heard(call: HouseOneWayCallOf<'run'>): void {
    const { type: _type, run, wait: id, work, ...state } = call;
    const wait = this.waits.get(id);
    const document = wait?.documents.get(run);
    if (wait === undefined || document === undefined) return;
    wait.work.set(run, work);
    if (ENDS.has(state.state)) wait.ended.add(run);
    else wait.ended.delete(run);
    if (wait.session !== null && !wait.background && !wait.left && !work && !ENDS.has(state.state)) this.leaveAtOnce(wait, wait.session, run, { document, ...state, left: true });
    else wait.heard(`${JSON.stringify({ document, ...state } satisfies Heard)}\n`);
    if (wait.session !== null) this.held.changed(wait.session);
  }

  told(agentSession: string): Told {
    const told: Told = { none: 0, counts: 0, unknown: this.returning.get(agentSession)?.length ?? 0 };
    for (const wait of this.waits.values()) {
      if (wait.session !== agentSession || wait.left || wait.documents.size === 0) continue;
      const flags = [...wait.documents.keys()].map((run) => wait.work.get(run));
      if (flags.includes(true)) told.counts++;
      else if (!wait.background) continue;
      else if (flags.every((flag) => flag === false)) told.none++;
      else told.unknown++;
    }
    return told;
  }

  holds(agentSession: string): boolean {
    return (this.returning.get(agentSession)?.length ?? 0) > 0 || [...this.waits.values()].some((wait) => wait.session === agentSession);
  }

  async leave(agentSession: string, handOver: boolean): Promise<void> {
    if (this.stopping) return;
    const waits = [...this.waits.values()].filter((wait) => wait.session === agentSession);
    const runs = this.left(agentSession);
    if (!handOver || runs.length === 0) return;
    await this.keep(agentSession, runs);
    await this.unnamed(waits, runs);
  }

  async leaveEvery(agentSession: string): Promise<void> {
    const waits = [...this.waits.values()].filter((wait) => wait.session === agentSession);
    const returning = (this.returning.get(agentSession) ?? []).flatMap(({ record }) => worked(record));
    const refs = new Set([...returning, ...[...this.asking].flatMap((asking) => (asking.session === agentSession ? asking.refs : []))]);
    const runs = new Set([...waits.flatMap((wait) => [...wait.documents.keys()]), ...this.left(agentSession)]);
    const keep = async (left: string[]) => {
      if (left.length > 0) await this.keep(agentSession, left);
    };
    const found = async () => {
      if (refs.size > 0) await keep((await this.held.find([...refs], agentSession, () => true)).filter(isFound).map(({ run }) => run));
    };
    const kept = Promise.all([keep([...runs]), found()]);
    for (const wait of waits) wait.records = Promise.allSettled([wait.records, kept]).then(() => undefined);
    await kept;
  }

  async leaveAll(runningOn: ReadonlySet<string>): Promise<void> {
    const agentSessions = new Set([...this.waits.values()].flatMap((wait) => (wait.session === null ? [] : [wait.session])));
    for (const agentSession of [...this.closed.keys(), ...this.returning.keys()]) agentSessions.add(agentSession);
    const sending = [...this.keeping.values()];
    await Promise.all(
      [...agentSessions].map(async (agentSession) => {
        const waits = [...this.waits.values()].filter((wait) => wait.session === agentSession);
        const returning = this.returning.get(agentSession) ?? [];
        if (runningOn.has(agentSession)) {
          const closed = this.recentlyClosed(agentSession).map(({ runs }) => ({ file: recordOf(randomUUID()), record: { conversation_id: agentSession, runs: Object.values(runs), no_work: runs, closed: true } satisfies WaitRecord }));
          await Promise.all([...[...returning, ...closed].map(({ file, record }) => writeHome(file, record)), ...waits.map((wait) => this.recorded(wait, true))]);
          return;
        }
        for (const { file, record } of returning) await writeHome(file, { ...record, no_work: undefined } satisfies WaitRecord);
        const runs = this.left(agentSession);
        if (runs.length === 0) return;
        await this.keep(agentSession, runs);
        for (const { file, record } of returning) await writeHome(file, { conversation_id: agentSession, runs: worked(record) } satisfies WaitRecord);
        await this.unnamed(waits, runs);
      }),
    );
    await Promise.all(sending);
  }

  stop(): void {
    this.stopping = true;
  }

  private backgrounded(agentSession: string): number {
    return [...this.waits.values()].filter((wait) => wait.session === agentSession && wait.background).length;
  }

  private leaveAtOnce(wait: Wait, agentSession: string, run: string, heard: Heard): void {
    wait.documents.delete(run);
    wait.work.delete(run);
    wait.ended.delete(run);
    wait.heard(`${JSON.stringify(heard)}\n`);
    this.name(wait);
    this.keep(agentSession, [run])
      .then(() => this.recorded(wait))
      .catch(logged);
  }

  private keep(agentSession: string, runs: string[]): Promise<void> {
    const of = (run: string) => `${agentSession} ${run}`;
    const fresh = runs.filter((run) => !this.keeping.has(of(run)));
    if (fresh.length > 0) {
      const sent = this.held.keep(agentSession, fresh).finally(() => {
        for (const run of fresh) this.keeping.delete(of(run));
      });
      for (const run of fresh) this.keeping.set(of(run), sent);
    }
    return Promise.all(runs.map((run) => this.keeping.get(of(run)))).then(() => undefined);
  }

  private async unnamed(waits: readonly Wait[], runs: readonly string[]): Promise<void> {
    for (const wait of waits) {
      for (const run of runs) wait.documents.delete(run);
      await this.recorded(wait);
    }
  }

  private left(agentSession: string): string[] {
    const runs = new Set<string>();
    for (const wait of this.waits.values()) {
      if (wait.session !== agentSession) continue;
      wait.left = true;
      for (const run of Object.keys(unworked(wait))) runs.add(run);
    }
    for (const closed of this.recentlyClosed(agentSession)) for (const run of Object.keys(closed.runs)) runs.add(run);
    for (const { record } of this.returning.get(agentSession) ?? []) for (const run of Object.keys(record.no_work ?? {})) runs.add(run);
    this.closed.delete(agentSession);
    this.returning.delete(agentSession);
    return [...runs];
  }

  private recentlyClosed(agentSession: string): Closed[] {
    const now = Date.now();
    return (this.closed.get(agentSession) ?? []).filter((closed) => now - closed.at <= CLOSED_WITH_PROCESS_MS);
  }

  private unclose(agentSession: string, documents: ReadonlyMap<string, string>): void {
    const closed = this.recentlyClosed(agentSession)
      .map((one) => ({ ...one, runs: Object.fromEntries(Object.entries(one.runs).filter(([run]) => !documents.has(run))) }))
      .filter((one) => Object.keys(one.runs).length > 0);
    if (closed.length === 0) this.closed.delete(agentSession);
    else this.closed.set(agentSession, closed);
  }

  private name(wait: Wait): void {
    this.held.send({ type: 'waiting', wait: wait.id, session: wait.session, runs: [...wait.documents.keys()] });
  }

  private returned(agentSession: string, documents: ReadonlySet<string>): string[] {
    const returning = this.returning.get(agentSession) ?? [];
    const at = returning.findIndex(({ record }) => record.runs.some((run) => documents.has(run)));
    const [wait] = returning.splice(Math.max(at, 0), 1);
    return Object.keys(wait?.record.no_work ?? {});
  }

  private recorded(wait: Wait, runsOn = false): Promise<void> {
    if (wait.session === null) return Promise.resolve();
    const session = wait.session;
    wait.records = wait.records.then(async () => {
      if (!this.waits.has(wait.id)) return;
      const runs = [...new Set(wait.documents.values())];
      if (runs.length === 0) await rm(join(kitHome(), recordOf(wait.id)), { force: true });
      else await writeHome(recordOf(wait.id), { conversation_id: session, runs, ...(runsOn ? { no_work: unworked(wait) } : {}) } satisfies WaitRecord);
    });
    return wait.records;
  }

  private async end(wait: Wait): Promise<void> {
    if (this.frozen) return;
    this.waits.delete(wait.id);
    this.held.send({ type: 'waiting', wait: wait.id, session: wait.session, runs: [] });
    if (wait.session === null) return;
    const session = wait.session;
    const runs = wait.left ? {} : unworked(wait);
    if (Object.keys(runs).length > 0) this.closed.set(session, [...this.recentlyClosed(session), { runs, at: Date.now() }]);
    const working = wait.left ? [] : [...wait.documents].filter(([run]) => !Object.hasOwn(runs, run) && !wait.ended.has(run)).map(([, document]) => document);
    if (working.length > 0) wait.records = wait.records.then(() => writeHome(recordOf(wait.id), { conversation_id: session, runs: working, closed: true } satisfies WaitRecord));
    this.held.changed(session);
    if (working.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, ENDING_MS));
      if (this.frozen) return;
    }
    wait.records = wait.records.then(() => rm(join(kitHome(), recordOf(wait.id)), { force: true }));
    await wait.records;
  }
}
