import { AsyncLocalStorage } from 'node:async_hooks';
import { unlessAborted } from './abort.ts';

interface Piece {
  open: boolean;
}

class Ended extends Error {}

export function never<T>(): Promise<T> {
  return new Promise(() => undefined);
}

export class Pieces {
  private readonly within = new AsyncLocalStorage<Piece>();
  private readonly ending = new AbortController();
  private readonly ended = Promise.withResolvers<void>();
  private open = 0;

  get signal(): AbortSignal {
    return this.ending.signal;
  }

  over(): boolean {
    return this.signal.aborted && !this.inside();
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.inside()) return work();
    if (this.signal.aborted) throw new Ended();
    const piece = { open: true };
    this.open++;
    try {
      return await this.within.run(piece, work);
    } finally {
      piece.open = false;
      this.open--;
      if (this.open === 0 && this.signal.aborted) this.ended.resolve();
    }
  }

  unlessEnded<T>(piece: Promise<T>): Promise<T> {
    return piece.catch((error: unknown) => (error instanceof Ended && !this.inside() ? never<T>() : Promise.reject(error)));
  }

  answer<T>(asked: Promise<T>): Promise<T> {
    return this.inside() ? unlessAborted(asked, this.signal) : asked;
  }

  end(): Promise<void> {
    this.ending.abort(new Ended('the workspace moves'));
    if (this.open === 0) this.ended.resolve();
    return this.ended.promise;
  }

  private inside(): boolean {
    return this.within.getStore()?.open === true;
  }
}
