import {
  appliedBackground,
  NO_BACKGROUND,
  type Background as Kept,
  type BackgroundOperation,
  type Job,
  type Subagent,
  type TurnBackground,
} from '@agentshouse/session-content';
import { now } from './clock.ts';
import type { JobTold, Named } from './events.ts';
import { Writer } from './writer.ts';

type Ended = Exclude<Job['state'], 'running'>;

export function filled({ subagents, jobs }: Kept): Partial<Kept> {
  return { ...(subagents.length === 0 ? {} : { subagents }), ...(jobs.length === 0 ? {} : { jobs }) };
}

export class Background {
  private held: Kept;
  private readonly emit: (operation: BackgroundOperation) => void;
  private readonly settled: () => void;
  private readonly writers = new Map<string, Writer>();
  private readonly unsent = new Set<string>();

  constructor(emit: (operation: BackgroundOperation) => void, settled: () => void, held: Kept = NO_BACKGROUND) {
    this.emit = emit;
    this.settled = settled;
    this.held = held;
  }

  subagent(key: string, parent: string | null, state: Subagent['state'], { label, stop, task }: Named): void {
    const held = this.find(key);
    if (held?.state === state && held.label === label && held.stop === stop && held.task === task) return;
    if (held?.state !== state) this.writers.get(key)?.close();
    const named = { key, parent: held?.parent ?? parent, started: held?.started ?? this.at(), ...(label === undefined ? {} : { label }), ...(stop === undefined ? {} : { stop }), ...(task === undefined ? {} : { task }) };
    this.change({ op: 'subagent', subagent: state === 'running' ? { ...named, state } : { ...named, state, ended: this.endOf(held) } });
  }

  job(key: string, told: JobTold, state: Job['state']): void {
    const held = this.held.jobs.find((job) => job.key === key);
    const named = { key, started: held?.started ?? this.at(), ...told };
    this.change({ op: 'job', job: state === 'running' ? { ...named, state } : { ...named, state, ended: this.endOf(held) } });
  }

  said(key: string, id: string | null, text: string): void {
    const held = this.find(key);
    if (held === undefined || text === '') return;
    const writer = this.writers.get(key) ?? new Writer((operation) => this.apply({ op: 'subagent_said', key, operation }));
    this.writers.set(key, writer);
    if (!writer.continues(id)) this.worked(key);
    writer.write(id, text, held.parts.length);
  }

  worked(key: string): void {
    if (this.writers.get(key)?.close() === true && this.unsent.has(key)) this.settled();
  }

  cut(state: Ended, cuts: (key: string) => boolean): void {
    for (const held of this.held.subagents) if (held.state === 'running' && cuts(held.key)) this.subagent(held.key, held.parent, state, held);
    for (const { key, started: _started, state: was, ...told } of this.held.jobs) if (was === 'running' && cuts(key)) this.job(key, told, state);
  }

  subagentRuns(): boolean {
    return this.held.subagents.some(({ state }) => state === 'running');
  }

  all(): Kept {
    return this.held;
  }

  whole(): Partial<Kept> {
    this.unsent.clear();
    return filled(this.held);
  }

  taken(): TurnBackground {
    const unsent = ({ key }: { readonly key: string }) => this.unsent.has(key);
    const taken = filled({ subagents: this.held.subagents.filter(unsent), jobs: this.held.jobs.filter(unsent) });
    this.unsent.clear();
    return taken as TurnBackground;
  }

  operations(): BackgroundOperation[] {
    return [
      ...this.held.subagents.flatMap(({ parts, ...subagent }): BackgroundOperation[] => [
        { op: 'subagent', subagent },
        ...parts.map((part, index): BackgroundOperation => ({ op: 'subagent_said', key: subagent.key, operation: { op: 'start', index, part } })),
      ]),
      ...this.held.jobs.map((job): BackgroundOperation => ({ op: 'job', job })),
    ];
  }

  private find(key: string): Subagent | undefined {
    return this.held.subagents.find((subagent) => subagent.key === key);
  }

  private at(): string {
    return new Date(now()).toISOString();
  }

  private endOf(held: Subagent | Job | undefined): string {
    return held === undefined || held.state === 'running' ? this.at() : held.ended;
  }

  private change(operation: Exclude<BackgroundOperation, { op: 'subagent_said' }>): void {
    this.apply(operation);
    this.settled();
  }

  private apply(operation: BackgroundOperation): void {
    this.held = appliedBackground(this.held, operation)!;
    this.unsent.add(operation.op === 'subagent' ? operation.subagent.key : operation.op === 'job' ? operation.job.key : operation.key);
    this.emit(operation);
  }
}
