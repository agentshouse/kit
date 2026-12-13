import { KIT_WAITED_RUNS_MAX, KIT_WAITS_MAX, type HouseOneWayCallOf, type KitActAnswer, type KitOneWayCall } from '@agentshouse/kit-wire';
import { parseRoomPath } from '@agentshouse/mdmodel';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Again, Found, Heard } from './agent-run.ts';
import { received } from './bridge.ts';
import { kitHome, readHome, writeHome } from './home.ts';

const RECORDS = 'run-waits';

interface WaitRecord {
  conversation_id: string;
  runs: string[];
}

interface Wait {
  id: string;
  documents: ReadonlyMap<string, string>;
  heard(line: string): void;
}

export type FoundRuns = KitActAnswer<'runs/find'>['runs'];

export type FindRuns = (refs: string[], current: () => boolean) => Promise<FoundRuns>;

export interface EndedWaits {
  waits: { session_id: string; runs: string[] }[];
  forget(): Promise<void>;
}

function recordOf(id: string): string {
  return join(RECORDS, `${id}.json`);
}

function isRoomPath(ref: string): boolean {
  return parseRoomPath(ref) !== null;
}

export async function endedWaits(): Promise<EndedWaits> {
  const folder = join(kitHome(), RECORDS);
  const files = (await readdir(folder).catch(() => [] as string[])).filter((file) => file.endsWith('.json'));
  const byAgentSession = new Map<string, Set<string>>();
  for (const file of files) {
    const record = await readHome<WaitRecord>(join(RECORDS, file));
    if (record === null) continue;
    const runs = byAgentSession.get(record.conversation_id) ?? new Set<string>();
    for (const run of record.runs.filter(isRoomPath)) runs.add(run);
    byAgentSession.set(record.conversation_id, runs);
  }
  return {
    waits: [...byAgentSession]
      .filter(([, runs]) => runs.size > 0)
      .map(([agentSession, runs]) => ({ session_id: agentSession, runs: [...runs].slice(0, KIT_WAITED_RUNS_MAX) }))
      .slice(0, KIT_WAITS_MAX),
    forget: async () => {
      await Promise.all(files.map((file) => rm(join(folder, file), { force: true })));
    },
  };
}

export class RunWaits {
  private readonly waits = new Map<string, Wait>();
  private stopping = false;
  private readonly send: (oneWayCall: KitOneWayCall) => boolean;
  private readonly find: FindRuns;

  constructor(send: (oneWayCall: KitOneWayCall) => boolean, find: FindRuns) {
    this.send = send;
    this.find = find;
  }

  async serve(agentSession: string | null, request: IncomingMessage, response: ServerResponse): Promise<void> {
    let wait: Wait | null = null;
    let gone = false;
    response.on('close', () => {
      gone = true;
      if (wait !== null) void this.end(wait, agentSession !== null);
    });
    let refs: string[];
    try {
      ({ refs } = JSON.parse(await received(request)) as { refs: string[] });
    } catch {
      response.writeHead(400).end('house agent run sent no Runs to wait on');
      return;
    }
    const found = await this.find(refs, () => !gone);
    const unnamed = refs.find((ref, index) => found[index] === null && !isRoomPath(ref));
    if (unnamed !== undefined) {
      response
        .writeHead(409, { 'content-type': 'text/plain; charset=utf-8' })
        .end(`${unnamed} names no Run, or more than one; wait on its Run document, the Room path house agent run printed when it wrote it, rooms/<handle>/house/agent-runs/<agent run>/<YYYY-MM-DD-HHMMSS>.md`);
      return;
    }
    const documents = new Map(found.flatMap((one) => (one === null ? [] : [[one.run, one.document] as const])));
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
    wait = { id, documents, heard: (line) => response.write(line) };
    this.waits.set(id, wait);
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    response.write(`${JSON.stringify({ documents: refs.map((ref, index) => found[index]?.document ?? ref) } satisfies Found)}\n`);
    for (const [index, ref] of refs.entries()) if (found[index] === null) wait.heard(`${JSON.stringify({ document: ref, state: 'deleted' } satisfies Heard)}\n`);
    this.name(wait);
    if (gone) void this.end(wait, agentSession !== null);
  }

  opened(): void {
    for (const wait of this.waits.values()) {
      wait.heard(`${JSON.stringify({ again: true } satisfies Again)}\n`);
      this.name(wait);
    }
  }

  heard(call: HouseOneWayCallOf<'run'>): void {
    const { type: _type, run, ...state } = call;
    for (const wait of this.waits.values()) {
      const document = wait.documents.get(run);
      if (document !== undefined) wait.heard(`${JSON.stringify({ document, ...state } satisfies Heard)}\n`);
    }
  }

  stop(): void {
    this.stopping = true;
  }

  private name(wait: Wait): void {
    this.send({ type: 'waiting', wait: wait.id, runs: [...wait.documents.keys()] });
  }

  private async end(wait: Wait, recorded: boolean): Promise<void> {
    if (this.stopping) return;
    this.waits.delete(wait.id);
    this.send({ type: 'waiting', wait: wait.id, runs: [] });
    if (recorded) await rm(join(kitHome(), recordOf(wait.id)), { force: true });
  }
}
