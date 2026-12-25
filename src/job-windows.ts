import { JOB_COMMAND_BYTES_MAX, JOB_FIRST_BYTES_MAX, JOB_NEXT_BYTES_MAX, type KitOneWayCallOf } from '@agentshouse/kit-wire';
import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';

type Part = KitOneWayCallOf<'job_output'>;

type Place = Pick<Part, 'session_id' | 'turn_id' | 'job'>;

export interface HeldJob {
  over: boolean;
  alone: boolean;
  command: Extract<Part, { part: 'first' }>['command'];
  path: string | null;
}

interface Printed {
  text: string;
  skipped: boolean;
}

// A person reads what a job prints no faster than once a second, and House takes a part no oftener.
const NEXT_PART_MS = 1_000;

const CHARACTER_BYTES_MAX = 4;

function insideCharacter(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function fromCharacter(bytes: Buffer, at: number): Buffer {
  let start = at;
  while (start - at < CHARACTER_BYTES_MAX - 1 && insideCharacter(bytes[start])) start++;
  return bytes.subarray(start);
}

export function commandOf(text: string): HeldJob['command'] {
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, JOB_COMMAND_BYTES_MAX);
  while (insideCharacter(bytes[end])) end--;
  return { text: bytes.toString('utf8', 0, end), cut: end < bytes.length };
}

class OutputFile {
  private readonly path: string;
  private decoder = new StringDecoder('utf8');
  private read = 0;

  constructor(path: string) {
    this.path = path;
  }

  async newest(most: number, last: boolean): Promise<Printed | null> {
    const file = await open(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (file === null) return null;
    try {
      const { size } = await file.stat();
      const from = Math.min(this.read, size);
      const start = Math.max(from, size - most);
      const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(most), position: start, length: size - start });
      this.read = start + bytesRead;
      return this.printed(buffer.subarray(0, bytesRead), start > from, most, last);
    } finally {
      await file.close();
    }
  }

  private printed(bytes: Buffer, skipped: boolean, most: number, last: boolean): Printed {
    if (skipped) this.decoder = new StringDecoder('utf8');
    const text = this.decoder.write(skipped ? fromCharacter(bytes, 0) : bytes) + (last ? this.decoder.end() : '');
    const written = Buffer.from(text);
    if (written.length <= most) return { text, skipped };
    return { text: fromCharacter(written, written.length - most).toString('utf8'), skipped: true };
  }
}

export class JobWindows {
  private readonly send: (part: Part) => void;
  private readonly windows = new Map<string, AbortController>();

  constructor(send: (part: Part) => void) {
    this.send = send;
  }

  async open({ session_id, turn_id, job }: Place, held: HeldJob | undefined): Promise<void> {
    const place: Place = { session_id, turn_id, job };
    this.close(place);
    const key = JSON.stringify(place);
    const window = new AbortController();
    this.windows.set(key, window);
    try {
      await this.follow(place, held, window.signal);
    } finally {
      if (this.windows.get(key) === window) this.windows.delete(key);
    }
  }

  close({ session_id, turn_id, job }: Place): void {
    const key = JSON.stringify({ session_id, turn_id, job });
    this.windows.get(key)?.abort();
    this.windows.delete(key);
  }

  closeAll(): void {
    for (const window of this.windows.values()) window.abort();
    this.windows.clear();
  }

  private async follow(place: Place, held: HeldJob | undefined, closed: AbortSignal): Promise<void> {
    const none = (why: 'not_given' | 'gone') => this.send({ type: 'job_output', ...place, part: 'none', command: held?.command ?? null, why });
    if (held === undefined) return none('gone');
    if (held.path === null) return none('not_given');
    const output = new OutputFile(held.path);
    let { over } = held;
    const first = await output.newest(JOB_FIRST_BYTES_MAX, over);
    if (closed.aborted) return;
    if (first === null) return none('gone');
    this.send({ type: 'job_output', ...place, part: 'first', command: held.command, text: first.text, cut: first.skipped, over });
    while (!over) {
      await delay(NEXT_PART_MS, undefined, { signal: closed }).catch(() => undefined);
      over = held.over;
      const next = await output.newest(JOB_NEXT_BYTES_MAX, over);
      if (closed.aborted) return;
      if (next === null && !over) return none('gone');
      const { text, skipped } = next ?? { text: '', skipped: false };
      if (text !== '' || over) this.send({ type: 'job_output', ...place, part: 'next', text, skipped, over });
    }
  }
}
