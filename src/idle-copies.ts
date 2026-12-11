import type { LocalCopies } from './copies.ts';

// A copy whose conversation had no turn in it for a day goes: a person who comes back to a conversation within a working day keeps its copy, and one nobody comes back to stops holding the Room's files.
const IDLE_COPY_MS = 24 * 60 * 60_000;
// A harness session's copy whose watch saw no write for a day goes: a session that writes within a working day keeps its copy, and the copies of sessions their person closed stop holding the Room's files.
const UNWRITTEN_COPY_MS = 24 * 60 * 60_000;

function logged(error: unknown): void {
  process.stderr.write(`kit: ${error instanceof Error ? error.message : String(error)}\n`);
}

export class IdleCopies {
  private readonly copies: LocalCopies;
  private readonly runsIn: (directory: string) => boolean;
  private readonly holds: (conversation: string) => boolean;
  private readonly changed: () => void;
  private looking = false;

  constructor(copies: LocalCopies, runsIn: (directory: string) => boolean, holds: (conversation: string) => boolean, changed: () => void) {
    this.copies = copies;
    this.runsIn = runsIn;
    this.holds = holds;
    this.changed = changed;
  }

  idle(): boolean {
    return !this.looking;
  }

  look(): void {
    if (this.looking) return;
    this.looking = true;
    void this.copies
      .removedIdle(Date.now() - IDLE_COPY_MS, Date.now() - UNWRITTEN_COPY_MS, this.runsIn, this.holds)
      .catch(logged)
      .finally(() => {
        this.looking = false;
        this.changed();
      });
  }
}
