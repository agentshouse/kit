export const HOLDER_INTERFACE = 1;

export type HarnessEnd = { exited: number | string } | { unstarted: string };

export type EntryKind = '<' | '!' | 'x' | '>' | 'n';

export interface Entry {
  kind: EntryKind;
  time: number;
  acted: number;
  text: string;
}

const ENTRY = /^([<!x>n])(\d+) (.*)$/s;
const OWN = /^(\d+) (.*)$/s;

export function entryOf(line: string): Entry {
  const parsed = ENTRY.exec(line);
  const kind = parsed?.[1] as EntryKind | undefined;
  const own = kind === '>' || kind === 'n' ? OWN.exec(parsed![3]!) : null;
  if (parsed === null || kind === undefined || ((kind === '>' || kind === 'n') && own === null)) throw new Error('its process holder’s log holds a line that is no entry');
  return { kind, time: Number(parsed[2]), acted: own === null ? 0 : Number(own[1]), text: own === null ? parsed[3]! : own[2]! };
}
