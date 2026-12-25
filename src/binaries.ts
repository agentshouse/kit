import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { downloaded, fetched, type Address } from './files.ts';

const SENT_AT_ONCE = 10;

// A store that stops sending would otherwise hold the command, and a Room where a pass fetches, for good.
export const ATTACHMENT_MS = 1_200_000;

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

export async function receivedBinary(staging: string, name: string, address: () => Promise<Address>): Promise<string> {
  const file = `${staging}${randomUUID()}`;
  const givenUp = new AbortController();
  const limit = setTimeout(() => givenUp.abort(new Error('the download did not end in twenty minutes; download the file again')), ATTACHMENT_MS);
  try {
    await downloaded(address, (url) => fetched(url, givenUp.signal), file, name);
    return file;
  } catch (error) {
    await rm(file, { force: true });
    throw givenUp.signal.aborted ? givenUp.signal.reason : error;
  } finally {
    clearTimeout(limit);
  }
}
