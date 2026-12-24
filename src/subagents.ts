import { appliedSubagent, type Subagent, type SubagentOperation } from '@agentshouse/session-content';
import { now } from './clock.ts';
import { Writer } from './writer.ts';

export class Subagents {
  private held: readonly Subagent[];
  private readonly emit: (operation: SubagentOperation) => void;
  private readonly settled: () => void;
  private readonly writers = new Map<string, Writer>();
  private readonly unsent = new Set<string>();

  constructor(emit: (operation: SubagentOperation) => void, settled: () => void, held: readonly Subagent[] = []) {
    this.emit = emit;
    this.settled = settled;
    this.held = held;
  }

  stands(key: string, parent: string | null, state: Subagent['state']): void {
    const held = this.find(key);
    if (held?.state === state) return;
    this.writers.get(key)?.close();
    const at = new Date(now()).toISOString();
    const named = { key, parent: held?.parent ?? parent, started: held?.started ?? at };
    this.apply({ op: 'subagent', subagent: state === 'running' ? { ...named, state } : { ...named, state, ended: at } });
    this.settled();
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

  cut(): void {
    for (const { key, parent, state } of this.held) if (state === 'running') this.stands(key, parent, 'ended');
  }

  runs(): boolean {
    return this.held.some(({ state }) => state === 'running');
  }

  all(): readonly Subagent[] {
    return this.held;
  }

  whole(): readonly Subagent[] {
    this.unsent.clear();
    return this.held;
  }

  taken(): readonly Subagent[] {
    const taken = this.held.filter(({ key }) => this.unsent.has(key));
    this.unsent.clear();
    return taken;
  }

  operations(): SubagentOperation[] {
    return this.held.flatMap(({ parts, ...subagent }): SubagentOperation[] => [
      { op: 'subagent', subagent },
      ...parts.map((part, index): SubagentOperation => ({ op: 'subagent_said', key: subagent.key, operation: { op: 'start', index, part } })),
    ]);
  }

  private find(key: string): Subagent | undefined {
    return this.held.find((subagent) => subagent.key === key);
  }

  private apply(operation: SubagentOperation): void {
    this.held = appliedSubagent(this.held, operation)!;
    this.unsent.add(operation.op === 'subagent' ? operation.subagent.key : operation.key);
    this.emit(operation);
  }
}
