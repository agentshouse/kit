import type { SubagentOperation } from '@agentshouse/session-content';
import { now } from './clock.ts';

type TextOperation = Extract<SubagentOperation, { op: 'subagent_said' }>['operation'];

export class Writer {
  private readonly emit: (operation: TextOperation) => void;
  private writing: { id: string | null; index: number } | null = null;

  constructor(emit: (operation: TextOperation) => void) {
    this.emit = emit;
  }

  continues(id: string | null): boolean {
    return this.writing !== null && this.writing.id === id;
  }

  write(id: string | null, text: string, next: number): void {
    if (this.continues(id)) {
      this.emit({ op: 'append', index: this.writing!.index, text });
      return;
    }
    this.writing = { id, index: next };
    this.emit({ op: 'start', index: next, part: { type: 'text', text, at: new Date(now()).toISOString() } });
  }

  close(): boolean {
    const open = this.writing !== null;
    this.writing = null;
    return open;
  }
}
