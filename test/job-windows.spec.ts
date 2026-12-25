import { JOB_COMMAND_BYTES_MAX, JOB_FIRST_BYTES_MAX, JOB_NEXT_BYTES_MAX, KIT_ONE_WAY_CALLS } from '@agentshouse/kit-wire';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { idOf, settle, until } from './double.ts';
import { emit, lastCall, type Hosted } from './environment.ts';
import { CLAUDE, CODEX, GROK, hostedOn, killed, next } from './holders.ts';
import { ends, everythingSent, jobEnds, jobsAfter, shell, spawned, update } from './jobs.ts';
import { filesUnder } from './kit.ts';

const JOB = 'job-1';
const COMMAND = 'npm test -- --watch';
const MARKER = 'printed-7f3a';
const TOLD = 'told-9c1e';

type Part = Record<string, unknown> & { text: string; at: number };

interface Opened {
  hosted: Hosted;
  turn: string;
  output: string;
}

function grokJob(output: string, command = COMMAND, fields: Record<string, unknown> = {}): string {
  return emit('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: JOB, command, output_file: output, description: 'Watch the tests', ...fields } });
}

const STARTS: Record<string, (output: string, command?: string) => string[]> = {
  [CLAUDE]: (output, command = COMMAND) => [
    shell('call-1', { command, description: 'Watch the tests' }),
    spawned(JOB, { toolCallId: 'call-1' }),
    update({ sessionUpdate: 'async_task_progress', asyncTaskId: JOB, outputFilePath: output }),
  ],
  [CODEX]: (_output, command = COMMAND) => [shell('call-1', { command }), spawned(JOB, { toolCallId: 'call-1', name: command })],
  [GROK]: (output, command) => [grokJob(output, command)],
};

function ending(kind: string): string {
  if (kind !== GROK) return jobEnds(JOB, 'completed');
  return emit('_x.ai/task_completed', { update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: JOB, command: COMMAND, output: TOLD, exit_code: 0, explicitly_killed: false } } });
}

async function prints(kind: string, printed: string | Buffer, command?: string): Promise<Opened> {
  const hosted = await hostedOn(kind);
  const output = join(hosted.home, 'job.output');
  await writeFile(output, printed);
  hosted.watch(true);
  hosted.call({ kind: 'message', text: [...STARTS[kind]!(output, command), '@say launched'].join('\n'), first: false });
  const [first] = await ends(hosted, 1);
  return { hosted, turn: idOf(first!, 'turn'), output };
}

function place(turn_id: string, job: string): { session_id: string; turn_id: string; job: string } {
  return { session_id: 'agent-session-1', turn_id, job };
}

function asks({ hosted, turn }: Opened, type: 'job_open' | 'job_close', job = JOB): void {
  hosted.house.connections.at(-1)!.send({ type, ...place(turn, job) });
}

const seen = new WeakMap<object, number>();

function parts({ hosted }: Opened): Part[] {
  return hosted.house.connections
    .flatMap(({ oneWayCalls }) => oneWayCalls)
    .filter(({ type }) => type === 'job_output')
    .map((part) => {
      if (!seen.has(part)) seen.set(part, Date.now());
      return { ...part, at: seen.get(part)! } as unknown as Part;
    });
}

async function told(opened: Opened, count: number): Promise<Part[]> {
  return until(() => (parts(opened).length >= count ? parts(opened) : undefined));
}

function said({ turn }: Opened, part: Record<string, unknown>, job = JOB): Record<string, unknown> {
  return { type: 'job_output', ...place(turn, job), at: expect.any(Number), ...part };
}

const WHOLE = { command: { text: COMMAND, cut: false } };

async function ended({ hosted }: Opened, kind: string): Promise<void> {
  hosted.call({ kind: 'message', text: `${ending(kind)}\n@say ended`, first: false });
  await until(() => hosted.background.flatMap(jobsAfter).some(({ state }) => state !== 'running'));
}

function withinTheWire({ at: _at, ...part }: Part): boolean {
  return KIT_ONE_WAY_CALLS.job_output.safeParse({ ...part, session_id: randomUUID() }).success;
}

// A second and a half outlasts the second between two parts, so what the Kit has not sent by then it does not send.
const quiet = () => new Promise((resolve) => setTimeout(resolve, 1_500));

it.each([CLAUDE, GROK])('sends what a %s command prints only while it is open: its command, the end of what stood there, then what is added, until it is closed or over', async (kind) => {
  const opened = await prints(kind, `${MARKER} before\n`);
  const { hosted, output } = opened;
  await settle();
  expect(parts(opened)).toEqual([]);
  expect(everythingSent(hosted)).not.toContain(MARKER);
  expect(everythingSent(hosted)).not.toContain(COMMAND);

  asks(opened, 'job_open');
  await told(opened, 1);
  await appendFile(output, 'one\n');
  await told(opened, 2);
  await appendFile(output, 'two é');
  expect(await told(opened, 3)).toEqual([
    said(opened, { part: 'first', ...WHOLE, text: `${MARKER} before\n`, cut: false, over: false }),
    said(opened, { part: 'next', text: 'one\n', skipped: false, over: false }),
    said(opened, { part: 'next', text: 'two é', skipped: false, over: false }),
  ]);
  await quiet();
  expect(parts(opened)).toHaveLength(3);

  asks(opened, 'job_close');
  await appendFile(output, 'three\n');
  await quiet();
  expect(parts(opened)).toHaveLength(3);

  asks(opened, 'job_open');
  expect((await told(opened, 4))[3]).toEqual(said(opened, { part: 'first', ...WHOLE, text: `${MARKER} before\none\ntwo éthree\n`, cut: false, over: false }));
  await appendFile(output, 'four\n');
  await ended(opened, kind);
  const last = (await until(() => (parts(opened).at(-1)!.over === true ? parts(opened) : undefined))).slice(4);
  expect(last.map(({ text }) => text).join('')).toBe('four\n');
  await appendFile(output, 'five\n');
  await quiet();
  expect(parts(opened)).toHaveLength(4 + last.length);

  asks(opened, 'job_open');
  await quiet();
  expect(parts(opened).slice(4 + last.length)).toEqual([said(opened, { part: 'first', ...WHOLE, text: `${MARKER} before\none\ntwo éthree\nfour\nfive\n`, cut: false, over: true })]);

  expect(everythingSent(hosted)).not.toContain(TOLD);
  for (const printed of [MARKER, TOLD]) expect(hosted.kit.stderr()).not.toContain(printed);
  const kept = (await filesUnder(hosted.home)).filter((file) => file !== output);
  for (const file of kept) expect((await readFile(file)).includes(MARKER), file).toBe(false);
});

it('says that a job over with nothing more printed is over, and starts over with a new first part for one opened again while it is open', async () => {
  const opened = await prints(CLAUDE, 'all of it\n');
  asks(opened, 'job_open');
  await told(opened, 1);
  asks(opened, 'job_open');
  await told(opened, 2);
  await ended(opened, CLAUDE);
  await until(() => parts(opened).at(-1)!.over === true);
  await quiet();
  const first = said(opened, { part: 'first', ...WHOLE, text: 'all of it\n', cut: false, over: false });
  expect(parts(opened)).toEqual([first, first, said(opened, { part: 'next', text: '', skipped: false, over: true })]);
});

it('cuts a long command, what stood there and a burst to the bounds, at whole characters, and says where', async () => {
  const lines = (from: number, count: number) => Array.from({ length: count }, (_, index) => `${from + index} — € 😀\n`).join('');
  const command = `echo ${'é'.repeat(JOB_COMMAND_BYTES_MAX)}`;
  const stood = lines(0, 9_000);
  const opened = await prints(CLAUDE, stood, command);
  asks(opened, 'job_open');
  const [first] = await told(opened, 1);
  const sent = (first!.command as { text: string }).text;
  expect(first).toMatchObject({ part: 'first', command: { cut: true }, cut: true, over: false });
  expect(command.startsWith(sent)).toBe(true);
  expect(stood.endsWith(first!.text)).toBe(true);
  for (const [text, most] of [[sent, JOB_COMMAND_BYTES_MAX], [first!.text, JOB_FIRST_BYTES_MAX]] as const) {
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(most);
    expect(Buffer.byteLength(text)).toBeGreaterThan(most - 4);
  }

  const burst = lines(9_000, 3_000);
  await appendFile(opened.output, burst);
  const [, next] = await told(opened, 2);
  expect(next).toMatchObject({ part: 'next', skipped: true, over: false });
  expect(burst.endsWith(next!.text)).toBe(true);
  expect(Buffer.byteLength(next!.text)).toBeLessThanOrEqual(JOB_NEXT_BYTES_MAX);
  expect(Buffer.byteLength(next!.text)).toBeGreaterThan(JOB_NEXT_BYTES_MAX - 4);
});

it('keeps what is no text within the bounds, and a character printed in two halves whole', async () => {
  const opened = await prints(GROK, Buffer.alloc(200_000, 0xff));
  asks(opened, 'job_open');
  const [first] = await told(opened, 1);
  expect(withinTheWire(first!)).toBe(true);
  expect(first).toMatchObject({ cut: true, text: '\ufffd'.repeat(Math.floor(JOB_FIRST_BYTES_MAX / 3)) });

  const euro = Buffer.from('€');
  await appendFile(opened.output, Buffer.concat([Buffer.from('a'), euro.subarray(0, 1)]));
  await told(opened, 2);
  await appendFile(opened.output, euro.subarray(1));
  expect((await told(opened, 3)).slice(1).map(({ text }) => text)).toEqual(['a', '€']);
});

function memory(pid: number, field: 'VmRSS' | 'VmHWM'): number {
  return Number(new RegExp(`${field}:\\s+(\\d+) kB`).exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]) * 1024;
}

it('sends no more than a part a second of a job that prints 100 MB while it is open, and holds none of it', async () => {
  const opened = await prints(CLAUDE, 'begins\n');
  asks(opened, 'job_open');
  await told(opened, 1);
  const { pid } = opened.hosted.kit;
  const before = memory(pid, 'VmRSS');
  const began = Date.now();
  const file = await open(opened.output, 'a');
  const megabyte = Buffer.alloc(1024 * 1024, 'printed line\n');
  for (let written = 0; written < 100; written++) {
    await file.write(megabyte);
    // Forty milliseconds a megabyte spreads the hundred over some seconds, so several parts are sent while it prints.
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await file.close();
  await quiet();
  const next = parts(opened).slice(1);
  expect(next.length).toBeGreaterThan(2);
  expect(next.length).toBeLessThanOrEqual(Math.ceil((Date.now() - began) / 1_000));
  for (const part of next) {
    expect(part).toMatchObject({ part: 'next', skipped: true });
    expect(withinTheWire(part)).toBe(true);
  }
  expect(memory(pid, 'VmHWM') - before).toBeLessThan(50 * 1024 * 1024);
});

it('answers that a job of Codex gives no output, with its command, and never follows it', async () => {
  const opened = await prints(CODEX, '');
  asks(opened, 'job_open');
  await quiet();
  expect(parts(opened)).toEqual([said(opened, { part: 'none', ...WHOLE, why: 'not_given' })]);
});

it('tells the command of a job Codex names once its turn has closed', async () => {
  const hosted = await hostedOn(CODEX);
  const item = { type: 'commandExecution', id: 'item-late', command: COMMAND };
  const tapped = `@codex ${JSON.stringify({ messages: [{ method: 'item/started', params: { threadId: '$SESSION', item } }] })}`;
  hosted.call({ kind: 'message', text: `@say launched`, first: false });
  const [first] = await ends(hosted, 1);
  const { sessionId } = (await hosted.adapterLog()).find(({ method }) => method === 'session/new')!;
  hosted.call({ kind: 'message', text: [tapped.replace('$SESSION', String(sessionId)), '@say again', `@unprompted 100 ${spawned('item-late', { toolCallId: 'item-late' })}`].join('\n'), first: false });
  await until(() => hosted.background.flatMap(jobsAfter)[0]);
  const opened = { hosted, turn: idOf(first!, 'turn'), output: '' };
  asks(opened, 'job_open', 'item-late');
  expect(await told(opened, 1)).toEqual([said(opened, { part: 'none', ...WHOLE, why: 'not_given' }, 'item-late')]);
});

it('says that an output is gone: a file that is no longer there, before the opening or while it is open, and a job the Kit does not know', async () => {
  const opened = await prints(CLAUDE, 'soon gone\n');
  asks(opened, 'job_open');
  await told(opened, 1);
  await rm(opened.output);
  await told(opened, 2);
  await writeFile(opened.output, 'made again\n');
  await quiet();
  await rm(opened.output);
  asks(opened, 'job_open');
  await told(opened, 3);
  asks(opened, 'job_open', 'job-unknown');
  const gone = said(opened, { part: 'none', ...WHOLE, why: 'gone' });
  expect((await told(opened, 4)).slice(1)).toEqual([gone, gone, said(opened, { part: 'none', command: null, why: 'gone' }, 'job-unknown')]);
});

it('gives the output of a command and a monitor alone, and of a monitor of Claude Code once its end names the file', async () => {
  const opened = await prints(CLAUDE, 'tick 1\n');
  const { hosted, output } = opened;
  const watched = 'tail -f log';
  const script = [
    shell('call-2', { command: watched, description: 'Watch the log' }),
    spawned('job-monitor', { taskType: 'monitor', toolCallId: 'call-2', canStop: false }),
    spawned('job-flow', { taskType: 'workflow', outputFilePath: output }),
    '@say more',
  ];
  hosted.call({ kind: 'message', text: script.join('\n'), first: false });
  await ends(hosted, 2);
  for (const job of ['job-monitor', 'job-flow']) asks(opened, 'job_open', job);
  const command = { text: watched, cut: false };
  expect(await told(opened, 2)).toEqual([
    said(opened, { part: 'none', command, why: 'not_given' }, 'job-monitor'),
    said(opened, { part: 'none', command: null, why: 'not_given' }, 'job-flow'),
  ]);

  const closing = update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'job-monitor', state: 'completed', outputFilePath: output });
  hosted.call({ kind: 'message', text: `${closing}\n@say over`, first: false });
  await ends(hosted, 3);
  asks(opened, 'job_open', 'job-monitor');
  expect((await told(opened, 3))[2]).toEqual(said(opened, { part: 'first', command, text: 'tick 1\n', cut: false, over: true }, 'job-monitor'));
});

it('ends what it sends with the process of the chat, whose job it still shows as over once the chat runs on in another', async () => {
  const opened = await prints(CLAUDE, 'begins\n');
  const { hosted } = opened;
  asks(opened, 'job_open');
  await told(opened, 1);
  hosted.call({ kind: 'message', text: '@exit 1', first: false });
  const over = said(opened, { part: 'next', text: '', skipped: false, over: true });
  expect((await told(opened, 2))[1]).toEqual(over);

  hosted.call({ kind: 'message', text: '@say on', first: false });
  await hosted.result(lastCall());
  asks(opened, 'job_open');
  expect((await told(opened, 3))[2]).toEqual(said(opened, { part: 'first', ...WHOLE, text: 'begins\n', cut: false, over: true }));
});

it('still shows what a job printed once the chat changed its Engine, as a job that is over', async () => {
  const opened = await prints(CLAUDE, 'begins\n');
  const { hosted, turn } = opened;
  hosted.call({ kind: 'change_engine' });
  expect(await hosted.result(lastCall())).toEqual({});
  asks(opened, 'job_open');
  expect(await told(opened, 1)).toEqual([said(opened, { part: 'first', ...WHOLE, text: 'begins\n', cut: false, over: true })]);
  hosted.call({ kind: 'stop_job', turn_id: turn, job: JOB });
  expect(await hosted.result(lastCall())).toEqual({});
});

it('sends nothing more of a job once its connection closed, until House asks again on the next one', async () => {
  const opened = await prints(CLAUDE, 'begins\n');
  const { hosted, output } = opened;
  asks(opened, 'job_open');
  await told(opened, 1);
  const count = hosted.house.connections.length;
  hosted.house.connections.at(-1)!.close(1001, 'restart');
  await until(() => hosted.house.connections.length > count);
  await appendFile(output, 'more\n');
  await quiet();
  expect(parts(opened)).toHaveLength(1);
  asks(opened, 'job_open');
  expect((await told(opened, 2))[1]).toMatchObject({ part: 'first', text: 'begins\nmore\n' });
});

it.each([CLAUDE, GROK])('shows a %s command that runs on through a planned restart to the next Kit', async (kind) => {
  const opened = await prints(kind, 'begins\n');
  await next(opened.hosted);
  asks(opened, 'job_open');
  await told(opened, 1);
  await appendFile(opened.output, 'goes on\n');
  expect(await told(opened, 2)).toEqual([
    said(opened, { part: 'first', ...WHOLE, text: 'begins\n', cut: false, over: false }),
    said(opened, { part: 'next', text: 'goes on\n', skipped: false, over: false }),
  ]);
  await killed(opened.hosted);
});
