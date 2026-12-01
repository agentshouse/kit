import { idOf } from './double.ts';
import type { Hosted } from './environment.ts';

export const ATTACHMENTS = 'rooms/private/attachments/2026-10-21';

export function link(path: string): string {
  return `[${path.slice(path.lastIndexOf('/') + 1).replace(/\?.*/u, '')}](${path})`;
}

export function asked(hosted: Hosted): [string, string, string][] {
  return hosted.transcripts.map((received) => [idOf(received, 'conversation'), idOf(received, 'message'), idOf(received, 'path')]);
}
