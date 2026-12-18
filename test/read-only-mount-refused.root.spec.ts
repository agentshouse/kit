import { readdir, readFile } from 'node:fs/promises';
import { agentInstructions } from '@agentshouse/skills';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { hostKit } from './environment.ts';
import { serveRooms } from './rooms.ts';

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
