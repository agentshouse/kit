import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { downloaded, fetched, type Address } from './files.ts';

const SENT_AT_ONCE = 10;

// A store silent this long has stopped, and would otherwise hold the command, and a Room where a pass fetches, for good.
export const ATTACHMENT_SILENCE_MS = 150_000;

const MARKDOWN = /\.md$/i;

export function isDocument(path: string): boolean {
  return MARKDOWN.test(path);
}

export async function eachAtOnce<T>(items: readonly T[], work: (item: T) => Promise<void>, atOnce = SENT_AT_ONCE): Promise<void> {
  let next = 0;
  const working = async () => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, working));
}

export async function receivedBinary(staging: string, name: string, address: () => Promise<Address>, ending: AbortSignal): Promise<string> {
  const file = `${staging}${randomUUID()}`;
  const givenUp = new AbortController();
  let silence: NodeJS.Timeout | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => givenUp.abort(new Error('the store went silent; download the file again')), ATTACHMENT_SILENCE_MS);
  };
  const listened = async (url: string) => {
    heard();
    const { status, body } = await fetched(url, AbortSignal.any([givenUp.signal, ending]));
    const passed = async function* () {
      for await (const chunk of body) {
        heard();
        yield chunk;
      }
    };
    return { status, body: Readable.from(passed(), { objectMode: false }) };
  };
  try {
    await downloaded(address, listened, file, name);
    return file;
  } catch (error) {
    await rm(file, { force: true });
    throw givenUp.signal.aborted ? givenUp.signal.reason : error;
  } finally {
    clearTimeout(silence);
  }
}
