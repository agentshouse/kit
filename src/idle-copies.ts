import type { LocalCopies, RunProcesses } from './copies.ts';

// A copy whose conversation had no turn in it for a day goes: a person who comes back to a conversation within a working day keeps its copy, and one nobody comes back to stops holding the Room's files.
const IDLE_COPY_MS = 24 * 60 * 60_000;

function logged(error: unknown): void {
  process.stderr.write(`kit: ${error instanceof Error ? error.message : String(error)}\n`);
}

export class IdleCopies {
  private readonly copies: LocalCopies;
  private readonly runsIn: (directory: string) => boolean;
  private readonly runs: RunProcesses;
  private readonly changed: () => void;
  private looking = false;

  constructor(copies: LocalCopies, runsIn: (directory: string) => boolean, runs: RunProcesses, changed: () => void) {
    this.copies = copies;
    this.runsIn = runsIn;
    this.runs = runs;
    this.changed = changed;
  }

  idle(): boolean {
    return !this.looking;
  }

  look(): void {
    if (this.looking) return;
    this.looking = true;
    void this.copies
      .removedIdle(Date.now() - IDLE_COPY_MS, this.runsIn, this.runs)
      .catch(logged)
      .finally(() => {
        this.looking = false;
        this.changed();
      });
  }
}
