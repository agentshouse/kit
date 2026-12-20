import { listSkills } from '@agentshouse/skills';
import { expect, it } from 'vitest';
import { catalogue } from './catalogue.ts';
import { until } from './double.ts';
import { headOf, hostKit, shelled, type Hosted, type McpCall } from './environment.ts';

const OWN_RULES = '# Owner rules\n\nWork goes into the Room it belongs to.';

type Prompt = { type: string; text: string }[];

async function prompts(hosted: Hosted, count: number): Promise<Prompt[]> {
  return until(async () => {
    const sent = (await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt');
    return sent.length >= count ? sent.map((entry) => (entry.params as { prompt: Prompt }).prompt) : undefined;
  });
}

const SKILLS = listSkills().map(({ name }) => name);

it('begins a prompt with what House sent for it, then its text, each Agent\'s own and the same way for every harness, reading nothing through House for it', async () => {
  const kinds = ['codex-acp', 'claude-agent-acp', 'grok-build'];
  const hosted = await hostKit(kinds.map((kind) => ({ harness: kind })), { skills: 'all', tools: { guide: catalogue(SKILLS) } });
  hosted.tools.shell = () => shelled(OWN_RULES);

  for (const [index, kind] of kinds.entries()) {
    hosted.call({
      kind: 'message',
      session_id: `agent-session-${index + 1}`,
      agent_id: `agent-${index + 1}`,
      text: 'hello',
      first: true,
      head: headOf(kind),
    });
    await prompts(hosted, index + 1);
  }

  expect(await prompts(hosted, kinds.length)).toEqual(
    kinds.map((kind) => [
      { type: 'text', text: headOf(kind) },
      { type: 'text', text: 'hello' },
    ]),
  );
  expect(hosted.mcp.filter((received) => (received.body as McpCall).params.name !== 'guide')).toEqual([]);
});

it.each(['codex-acp', 'claude-agent-acp', 'grok-build'])('gives %s a first message House sent nothing with alone, as typed, and the next message what House sent with it, reading nothing through House', async (harness) => {
  const hosted = await hostKit([{ harness }]);

  hosted.call({ kind: 'message', text: '/review the week', first: true });
  expect(await prompts(hosted, 1)).toEqual([[{ type: 'text', text: '/review the week' }]]);
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/end'));
  hosted.call({ kind: 'message', text: 'hello', first: false, head: headOf('Writer') });

  expect((await prompts(hosted, 2))[1]).toEqual([
    { type: 'text', text: headOf('Writer') },
    { type: 'text', text: 'hello' },
  ]);
  expect(hosted.mcp).toEqual([]);
});
