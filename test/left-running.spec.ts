import type { HouseOneWayCall } from '@agentshouse/kit-wire';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { until } from './double.ts';
import { directed, lastCall, restartReports, type Hosted } from './environment.ts';
import { claude, ended, held, next, noneHeld } from './holders.ts';
import { accountOf, alive, stop } from './kit.ts';

const SHELL_CHILD_AND_ESCAPED_DEAF_TO_HANGUP = `trap '' HUP; echo $$ >> "$HOME/NAME"; sleep 300 & echo $! >> "$HOME/NAME"; (setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $! >> "$HOME/NAME"); wait`;
const ONE_ESCAPED = 'trap "" HUP; (setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $! >> "$HOME/NAME")';

function naming(script: string, name: string): string {
  return script.replaceAll('NAME', name);
}

function named(hosted: Hosted, name: string, count: number): Promise<number[]> {
  return until(async () => {
    const pids = (await readFile(join(accountOf(hosted.home), name), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number);
    if (pids.length < count) return undefined;
    onTestFinished(() => pids.forEach(stop));
    return pids;
  });
}

function runWizard(hosted: Hosted, script: string): string {
  hosted.call({ kind: 'run_wizard', session_id: null, agent_id: null, script });
  const wizard = lastCall();
  hosted.house.connections.at(-1)!.send({ type: 'wizard_size', wizard, cols: 80, rows: 24 } satisfies HouseOneWayCall);
  return wizard;
}

function runFunction(hosted: Hosted, script: string): void {
  hosted.call({ kind: 'run_function', session_id: null, agent_id: null, script, input: null, terminal: false, time_cap: 60, output_cap: 65_536 });
}

it('ends at its next start the turn, the Environment function run and the Web Wizard a killed Kit left running, each with every process of its tree and what left that tree', async () => {
  const hosted = await claude();
  directed(hosted, '@gate go');
  const harness = (await until(async () => (await hosted.adapterLog()).find(({ method }) => method === 'session/prompt'))).pid as number;
  runFunction(hosted, naming(SHELL_CHILD_AND_ESCAPED_DEAF_TO_HANGUP, 'function'));
  runWizard(hosted, naming(SHELL_CHILD_AND_ESCAPED_DEAF_TO_HANGUP, 'wizard'));
  const left = [(await held(hosted)).pid, harness, ...(await named(hosted, 'function', 3)), ...(await named(hosted, 'wizard', 3))];

  await hosted.restart(async () => expect(left.filter(alive)).toEqual(left));

  expect(left.filter(alive)).toEqual([]);
  await noneHeld(hosted.home);
  expect(restartReports(hosted.house)).toEqual([{}, {}]);
  expect(ended(hosted)).toEqual([]);
});

it('leaves running through a planned restart what a Web Wizard that ended left on purpose', async () => {
  const hosted = await claude();
  const wizard = runWizard(hosted, naming(ONE_ESCAPED, 'wizard'));
  expect(await hosted.result(wizard)).toEqual({ exit_code: 0 });
  const left = await named(hosted, 'wizard', 1);

  await next(hosted);

  expect(left.filter(alive)).toEqual(left);
});

it('leaves running after a crash what a chat’s AI started outside its tree, as every end of its process does', async () => {
  const hosted = await claude();
  directed(hosted, `@sh ${naming(ONE_ESCAPED, 'chat')}`);
  await until(() => ended(hosted)[0]);
  const left = await named(hosted, 'chat', 1);

  await hosted.restart();

  await noneHeld(hosted.home);
  expect(left.filter(alive)).toEqual(left);
});
