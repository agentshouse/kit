import { readdir, readFile } from 'node:fs/promises';
import { agentInstructions } from '@agentshouse/skills';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { hostKit, lastCall } from './environment.ts';
import { serveRooms, type Room } from './rooms.ts';

const INSTRUCTIONS = 'Write dates as YYYY-MM-DD.\n';
const AGENTS = `${agentInstructions().join('\n')}\n\n${INSTRUCTIONS}`;

it("keeps the two generated files alone in each Room's folder where the system refuses root the read-only mount, naming the cause in its log, and keeps them through a restart", async () => {
  const hosted = await hostKit();
  const rooms = serveRooms(hosted);
  const garden = rooms.room('garden');
  garden.put('plan.md', 'Plant beans\n');
  garden.instructions = INSTRUCTIONS;
  garden.skills = [{ name: 'weeding', own: true, files: { 'SKILL.md': '---\nname: weeding\ndescription: Weed.\n---\n' } }];
  rooms.answered = [garden];

  expect((await rooms.download([garden])).status).toBe(0);

  expect((await readdir(garden.repository)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  expect(await readFile(join(garden.repository, 'AGENTS.md'), 'utf8')).toBe(AGENTS);
  expect(hosted.kit.stderr()).toContain(`kit: Kit runs as root and could not attach the Rooms' files read-only at ${join(hosted.workspace, 'rooms')}, so this computer keeps no Local copy: mount: `);
  expect(hosted.kit.stderr()).toMatch(/so this computer keeps no Local copy: mount: .*permission denied/);

  await hosted.restart();
  expect((await rooms.download([garden])).status).toBe(0);
  expect((await readdir(garden.repository)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  expect(await readdir(hosted.workspace)).not.toContain('set-aside');
});

it("starts a chat in the folder of a Room at the Keep level with its two files where this computer keeps no Local copy, and one of a Room below it in a folder of its own", async () => {
  const hosted = await hostKit([{}, {}]);
  const rooms = serveRooms(hosted);
  const [garden, shed] = ['garden', 'shed'].map((handle) => {
    const room = rooms.room(handle);
    room.instructions = INSTRUCTIONS;
    return room;
  }) as [Room, Room];
  rooms.answered = [garden];
  rooms.open = [shed];

  for (const [index, room] of [garden, shed].entries()) {
    hosted.call({ kind: 'open', session_id: `agent-session-${index}`, agent_id: `agent-${index + 1}`, room_ref: room.ref, name: `chat-${index + 1}` });
    expect(await hosted.result(lastCall())).toEqual({ harness_session_id: expect.any(String) });
  }

  const own = join(hosted.workspace, 'sessions', 'chat-2', 'shed');
  const opened = (await hosted.adapterLog()).filter(({ method }) => method === 'session/new').map(({ params }) => (params as { cwd: string }).cwd);
  expect(opened.filter((cwd) => cwd !== hosted.home)).toEqual([garden.repository, own]);
  for (const folder of [garden.repository, own]) {
    expect((await readdir(folder)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
    expect(await readFile(join(folder, 'AGENTS.md'), 'utf8')).toBe(AGENTS);
  }
  expect((await readdir(join(hosted.workspace, 'rooms'))).filter((name) => !name.startsWith('.'))).toEqual(['garden']);
});
