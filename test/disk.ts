import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const DISK_WRITES = fileURLToPath(new URL('./disk-writes.ts', import.meta.url));

function moved(paths: Set<string>, from: string, to: string): string[] {
  const arrived = [...paths].filter((held) => held.startsWith(`${from}/`)).map((held) => [held, `${to}${held.slice(from.length)}`] as const);
  for (const [held, now] of arrived) {
    paths.delete(held);
    paths.add(now);
  }
  return arrived.map(([, now]) => now);
}

export async function stopAfter(log: string): Promise<{ placed: string[]; emptied: string[] }> {
  const entries = (await readFile(log, 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, string>);
  const placed = new Set<string>();
  const unsynced = new Set<string>();
  const emptied = new Set<string>();
  for (const entry of entries) {
    if (entry.wrote !== undefined) {
      placed.add(entry.wrote);
      unsynced.add(entry.wrote);
    }
    if (entry.synced !== undefined) unsynced.delete(entry.synced);
    if (entry.renamed !== undefined && entry.to !== undefined) {
      moved(placed, entry.renamed, entry.to);
      for (const now of moved(unsynced, entry.renamed, entry.to)) emptied.add(now);
      if (placed.delete(entry.renamed)) placed.add(entry.to);
      unsynced.delete(entry.to);
      if (unsynced.delete(entry.renamed)) {
        unsynced.add(entry.to);
        emptied.add(entry.to);
      }
    }
  }
  return { placed: [...placed].sort(), emptied: [...emptied].sort() };
}
