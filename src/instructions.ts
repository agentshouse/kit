import { agentInstructions } from '@agentshouse/skills';
import { compiledInstructions } from '@agentshouse/skills/instructions';
import { writeRoomPath } from '@agentshouse/mdmodel';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Bridge } from './bridge.ts';
import { linkedOut } from './files.ts';
import { houseFolder, workspaceRoot } from './home.ts';
import { environmentTool, StillBusy, Unsettled } from './mcp.ts';

const EVERY_ROOM = { handle: 'private', path: 'my-instructions-for-every-room.md' };

function environment(until?: number): Pick<Bridge, 'tool'> {
  return {
    tool: async (name, args) => {
      try {
        return { content: [{ type: 'text', text: await environmentTool(name, args, until) }] };
      } catch (error) {
        if (error instanceof StillBusy || error instanceof Unsettled) throw error;
        return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  };
}

const UNREADABLE = /^(?:\S+: )?(?:path_not_found|room_not_found|operation_denied)\b/;
const FAILED = /^exit: [1-9]\d*$/;
const CUT = /^stderr: shell: output_cut (\d+) of \d+ bytes; (?:with long: true, )?continue with: (.+)$/;

function cutOf(lines: string[]): RegExpExecArray | null {
  const cut = CUT.exec(lines[0] ?? '');
  return cut !== null && Buffer.byteLength(lines.slice(1).join('\n')) === Number(cut[1]) ? cut : null;
}

export async function shellDocument(bridge: Pick<Bridge, 'tool'>, path: string): Promise<string | null> {
  let document = '';
  for (let command: string | undefined = `cat ${path}`; command !== undefined; ) {
    const read = await bridge.tool('shell', { command });
    const text = read.content.map((content) => content.text).join('\n');
    const lines = text.split('\n');
    if (read.isError === true || (FAILED.test(lines[0] ?? '') && lines[1]?.startsWith('stderr: '))) {
      const refusal = read.isError === true ? text : lines.slice(1).join('\n').replace(/^stderr: /gm, '');
      if (UNREADABLE.test(refusal)) return null;
      throw new Error(refusal);
    }
    const cut = cutOf(lines);
    document += lines.slice(cut === null ? 0 : 1).join('\n');
    command = cut?.[2];
  }
  return document;
}

export function houseLines(): string[] {
  const root = workspaceRoot();
  return agentInstructions(root === houseFolder() ? undefined : root);
}

export async function folderThenHead(folder: string, head: string): Promise<string> {
  const read = (await readFile(join(folder, 'AGENTS.md'), 'utf8').catch(() => '')).trim();
  const repeated = [agentInstructions(workspaceRoot()), agentInstructions()].map((lines) => lines.join('\n')).find((lines) => head.endsWith(lines));
  const rest = repeated !== undefined && read.startsWith(houseLines().join('\n')) ? head.slice(0, -repeated.length).trim() : head;
  return [read, rest].filter((part) => part !== '').join('\n\n');
}

export function everyRoomInstructions(until?: number): Promise<string | null> {
  return shellDocument(environment(until), writeRoomPath(EVERY_ROOM));
}

export function sessionInstructions(folder: string, everyRoom: string | null): string {
  return compiledInstructions({
    owner: { name: '', reader: true },
    ...(everyRoom === null ? {} : { everyRoom: linkedOut(EVERY_ROOM, folder, everyRoom) }),
  }).folder;
}
