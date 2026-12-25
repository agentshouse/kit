import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { settle, until } from './double.ts';
import { hostKit, lastCall, outcome, type Hosted } from './environment.ts';
import { alive } from './kit.ts';

const SLOW = { node: ['--import', fileURLToPath(new URL('./slow-endings.ts', import.meta.url))] };

async function working(text: string): Promise<{ hosted: Hosted; session: string }> {
  const hosted = await hostKit([{ harness: 'claude-agent-acp' }], SLOW);
  hosted.call({ kind: 'open' });
  const { harness_session_id: session } = (await hosted.result(lastCall())) as { harness_session_id: string };
  hosted.call({ kind: 'message', text, first: true });
  await until(() => hosted.turns.find((turn) => turn.path === '/kit/turns/start'));
  return { hosted, session };
}

function ends(hosted: Hosted): unknown[] {
  return hosted.turns.filter((turn) => turn.path === '/kit/turns/end').map((turn) => outcome(turn.body));
}

async function died(hosted: Hosted): Promise<void> {
  const harness = (await until(async () => (await hosted.adapterLog()).findLast(({ method }) => method === 'session/prompt'))).pid as number;
  process.kill(harness, 'SIGKILL');
  await until(() => !alive(harness));
  await settle();
}

it('tells the end of a turn whose process died once a message comes, and runs that message on a new process', async () => {
  const { hosted, session } = await working('@gate never');
  await died(hosted);
  expect(ends(hosted)).toEqual([]);

  hosted.call({ kind: 'message', text: '@say after', first: false, harness_session_id: session });

  await until(() => ends(hosted).length === 2);
  expect(ends(hosted)).toEqual([{ failed: 'exited' }, { text: 'after' }]);
});

it('tells the end of a turn whose process died once a Stop comes', async () => {
  const { hosted } = await working('@gate never');
  await died(hosted);
  expect(ends(hosted)).toEqual([]);
  const { turn } = hosted.turns.find((report) => report.path === '/kit/turns/start')!.body as { turn: string };

  hosted.call({ kind: 'interrupt', turn_id: turn });

  expect(await hosted.result(lastCall())).toEqual({});
  await until(() => ends(hosted).length === 1);
  expect(ends(hosted)).toEqual([{ failed: 'exited' }]);
});

it('tells the end of a turn whose process died once the answer to its question comes, and gives the answer to a new process', async () => {
  const { hosted, session } = await working('@ask');
  const question = (await until(() => hosted.interactions[0])).body as { interaction_id: string; request: unknown };
  await died(hosted);
  expect(ends(hosted)).toEqual([]);

  hosted.call({ kind: 'answer', harness_session_id: session, interaction_id: question.interaction_id, request: question.request, response: { outcome: { outcome: 'selected', optionId: 'allow' } } });

  await until(() => ends(hosted).length === 2);
  expect(ends(hosted)[0]).toEqual({ failed: 'exited' });
  const prompts = (await hosted.adapterLog()).filter(({ method }) => method === 'session/prompt');
  expect(prompts.at(-1)!.text).toContain('The User answered a question you asked earlier.');
});

it('tells the end of a turn whose process the Kit ends itself at once', async () => {
  const { hosted } = await working('@gate never');

  hosted.call({ kind: 'kill' });

  await hosted.result(lastCall());
  await until(() => ends(hosted).length === 1);
});

it('tells at once that a process ended whose turn had ended with its answer', async () => {
  const { hosted } = await working('@say done');
  await until(() => ends(hosted).length === 1);

  await died(hosted);

  await until(() => hosted.connection.oneWayCalls.find((oneWayCall) => oneWayCall.type === 'process' && oneWayCall.running === false));
});
