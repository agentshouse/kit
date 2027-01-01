import { spawn as spawnPiped } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { HouseOneWayCall, KitCallOf, KitCallResult, KitOneWayCall } from '@agentshouse/kit-wire';
import type { IPty } from '@lydell/node-pty';
import { openRunBridge, type Bridge } from './bridge.ts';
import type { RunWaits } from './run-waits.ts';
import type { Calls, Carried } from './calls.ts';
import { loginPath, onLoginPath } from './harnesses.ts';
import type { LocalCopies } from './copies.ts';
import { kitHome } from './home.ts';
import { childEnvironment } from './proxy.ts';
import { killTree } from './kill.ts';
import { launcher } from './supervisor.ts';

export type ScriptCall = KitCallOf<'run_wizard' | 'run_function'>;

const STOPPING: KitCallResult = { refused: 'The Kit is stopping. Run it again once it is back.' };

interface Size {
  cols: number;
  rows: number;
}

interface FunctionRun {
  input: unknown;
  timeCap: number;
  outputCap: number;
}

interface Plan {
  named: string;
  script: string;
  terminal: 'page' | 'at once' | null;
  function: FunctionRun | null;
}

interface Run {
  plan: Plan;
  input: string | null;
  bridge: Bridge | null;
  closed: AbortController;
  output: KeptOutput | null;
  process: { pid: number } | null;
  pipes: Readable[];
  terminal: IPty | null;
  size: Size | null;
  typed: string[];
  typedChars: number;
  unsent: string;
  waiting: ReturnType<typeof setTimeout> | null;
  ended: KitCallResult | null;
  cut: boolean;
  unstarted: PromiseWithResolvers<KitCallResult>;
  sized: PromiseWithResolvers<void>;
}

const TERMINAL = 'xterm-256color';
const FIRST_SIZE: Size = { cols: 80, rows: 24 };
const SIGNALLED = 128;
const KILLED = SIGNALLED + constants.signals.SIGKILL;
// A second lets House take the answers a stopping Kit gives of its scripts and the messages it gives back, and keeps no stop waiting on a House out of reach.
export const ANSWERING_MS = 1_000;
const NEWLINE = 0x0a;
const NO_BASH = "bash is not on the login shell's PATH";
const LOST: KitCallResult = { refused: 'the Kit lost its connection to House' };
const UNSENT_CHARS = 64_000;
// House holds a Web Wizard's run two minutes for its Kit to connect again, so the script waits as long for a dropped connection to come back.
const RETURN_MS = 120_000;
// House takes a run on again with its page's terminal size in the frames right after the Kit connects, so a script it sent nothing for in ten seconds is one House no longer carries.
const TAKEN_ON_MS = 10_000;

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failed(plan: Plan, cause: string): KitCallResult {
  process.stderr.write(`kit: ${plan.named} could not start: ${cause}\n`);
  return { refused: `the script could not start: ${cause}` };
}

function planned(call: ScriptCall): Plan {
  if (call.kind === 'run_wizard') return { named: 'a Web Wizard', script: call.script, terminal: 'page', function: null };
  return {
    named: 'an Environment function',
    script: call.script,
    terminal: call.terminal ? 'at once' : null,
    function: { input: call.input, timeCap: call.time_cap, outputCap: call.output_cap },
  };
}

function inputs(): string {
  return join(kitHome(), 'inputs');
}

async function inputFile(value: unknown): Promise<string> {
  await mkdir(inputs(), { recursive: true, mode: 0o700 });
  const path = join(inputs(), `${randomUUID()}.json`);
  await writeFile(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  return path;
}

export function removeInputs(): void {
  rmSync(inputs(), { recursive: true, force: true });
}

function latest(screen: string): string {
  if (screen.length <= UNSENT_CHARS) return screen;
  const line = screen.indexOf('\n', screen.length - UNSENT_CHARS);
  return screen.slice(line < 0 ? screen.length - UNSENT_CHARS : line + 1);
}

function struck(line: string, typed: string[]): boolean {
  return typed.some((typedLine) => line.includes(typedLine));
}

class KeptOutput {
  private readonly cap: number;
  private typedText = '';
  private text = '';
  private bytes = 0;
  private line = '';
  private lineBytes = 0;
  private dropping = false;
  private cut = false;

  constructor(cap: number) {
    this.cap = cap;
  }

  typed(data: string): void {
    this.typedText += data;
  }

  add(data: string): void {
    const pieces = data.split('\n');
    const rest = pieces.pop()!;
    for (const piece of pieces) this.ended(piece);
    this.extend(rest);
  }

  kept(): { output: string; cut: boolean } {
    const typed = this.typedLines(true);
    this.text = [...this.text.split(/(?<=\n)/), this.line].filter((line) => line !== '' && !struck(line, typed)).join('');
    this.bytes = Buffer.byteLength(this.text);
    this.trim();
    return { output: this.text, cut: this.cut };
  }

  private typedLines(all: boolean): string[] {
    const lines = this.typedText.split(/\r\n|\r|\n/);
    if (!all) lines.pop();
    return lines.filter((line) => line !== '');
  }

  private ended(piece: string): void {
    const line = `${this.line}${piece}\n`;
    const dropped = this.dropping;
    this.line = '';
    this.lineBytes = 0;
    this.dropping = false;
    if (dropped || struck(line, this.typedLines(false))) return;
    this.text += line;
    this.bytes += Buffer.byteLength(line);
    if (this.bytes > 2 * this.cap) this.trim();
  }

  private extend(piece: string): void {
    if (this.dropping) return;
    this.line += piece;
    this.lineBytes += Buffer.byteLength(piece);
    if (this.lineBytes <= this.cap) return;
    this.text = '';
    this.bytes = 0;
    this.line = '';
    this.lineBytes = 0;
    this.dropping = true;
    this.cut = true;
  }

  private trim(): void {
    if (this.bytes <= this.cap) return;
    const bytes = Buffer.from(this.text);
    const start = bytes.indexOf(NEWLINE, bytes.length - this.cap - 1) + 1;
    this.text = bytes.subarray(start).toString('utf8');
    this.bytes = bytes.length - start;
    this.cut = true;
  }
}

export class Scripts {
  private readonly calls: Calls;
  private readonly send: (oneWayCall: KitOneWayCall) => boolean;
  private readonly copies: LocalCopies;
  private readonly waits: RunWaits;
  private readonly runs = new Map<string, Run>();
  private readonly carried = new Map<string, Promise<void>>();
  private readonly functions = new Set<string>();
  private readonly answers: (Promise<void> | undefined)[] = [];
  private closed = false;

  constructor(calls: Calls, send: (oneWayCall: KitOneWayCall) => boolean, copies: LocalCopies, waits: RunWaits) {
    this.calls = calls;
    this.send = send;
    this.copies = copies;
    this.waits = waits;
  }

  start(call: ScriptCall): void {
    const carried = this.calls.carry(call.input_id, this.closed ? async () => ({ result: STOPPING }) : () => this.run(call.input_id, planned(call)));
    this.carries(call.input_id, carried, call.kind === 'run_function');
    if (this.closed) this.answers.push(carried);
  }

  returnKept(): void {
    for (const [id, carried] of this.calls.returnRuns()) this.carries(id, carried, true);
  }

  running(): Promise<void>[] {
    return [...this.carried.values()];
  }

  ids(): string[] {
    return [...this.carried.keys()];
  }

  close(): void {
    this.closed = true;
  }

  cut(): Promise<unknown> {
    for (const [id, carried] of this.carried) if (!this.runs.has(id)) this.answers.push(carried);
    for (const [id, run] of this.runs) {
      if (run.ended !== null) continue;
      run.cut = true;
      if (run.process === null) {
        run.unstarted.resolve(STOPPING);
        run.sized.resolve();
      } else if (run.plan.function === null) this.stop(run);
      else continue;
      this.answers.push(this.carried.get(id));
    }
    return Promise.all(this.answers).then(() => Promise.all(this.answers));
  }

  notified(oneWayCall: HouseOneWayCall): void {
    if (!('wizard' in oneWayCall)) return;
    const run = this.runs.get(oneWayCall.wizard);
    if (run === undefined) return;
    this.waited(run, null);
    if (oneWayCall.type === 'wizard_input') this.typed(run, oneWayCall.data);
    if (oneWayCall.type === 'wizard_size') this.resized(run, { cols: oneWayCall.cols, rows: oneWayCall.rows });
    if (oneWayCall.type === 'wizard_end' && run.plan.terminal === 'page') this.end(run, {});
  }

  disconnected(): void {
    for (const run of this.runs.values()) if (run.plan.terminal === 'page') this.waited(run, RETURN_MS);
  }

  connected(): void {
    this.send({ type: 'function_runs', runs: [...this.functions].map((run) => ({ run, typed: this.runs.get(run)?.typedChars ?? 0 })) });
    for (const [id, run] of this.runs) {
      if (run.waiting !== null) this.waited(run, TAKEN_ON_MS);
      if (run.unsent !== '' && this.send({ type: 'wizard_output', wizard: id, data: run.unsent })) run.unsent = '';
    }
  }

  private carries(id: string, carried: Promise<void>, isFunction: boolean): void {
    this.carried.set(id, carried);
    if (isFunction) this.functions.add(id);
    void carried.finally(() => {
      this.carried.delete(id);
      this.functions.delete(id);
    });
  }

  private async run(id: string, plan: Plan): Promise<Carried> {
    const size = plan.terminal === 'page' ? null : FIRST_SIZE;
    const output = plan.function === null ? null : new KeptOutput(plan.function.outputCap);
    const run: Run = {
      plan,
      input: null,
      bridge: null,
      closed: new AbortController(),
      output,
      process: null,
      pipes: [],
      terminal: null,
      size,
      typed: [],
      typedChars: 0,
      unsent: '',
      waiting: null,
      ended: null,
      cut: false,
      unstarted: Promise.withResolvers(),
      sized: Promise.withResolvers(),
    };
    if (size !== null) run.sized.resolve();
    this.runs.set(id, run);
    try {
      const result = await Promise.race([this.ran(id, run), run.unstarted.promise]);
      if (result === null) await new Promise<never>(() => undefined);
      if (this.closed && result !== null && 'output' in result) this.calls.keepResult(id, result);
      return { result: result!, release: plan.function !== null };
    } finally {
      this.runs.delete(id);
      run.bridge?.close();
      if (run.input !== null) await rm(run.input, { force: true });
    }
  }

  private async ran(id: string, run: Run): Promise<KitCallResult | null> {
    const { plan, output } = run;
    let exited: Promise<number>;
    try {
      const { spawn } = await import('@lydell/node-pty');
      const shell = await onLoginPath('bash');
      if (shell === null) return failed(plan, NO_BASH);
      const path = await loginPath();
      await run.sized.promise;
      if (plan.function !== null) {
        run.input = await inputFile(plan.function.input);
        run.bridge = await openRunBridge(this.copies, this.waits, id);
      }
      if (run.ended !== null) return run.ended;
      if (run.cut) return STOPPING;
      const environment = {
        ...childEnvironment(),
        ...run.bridge?.env,
        PATH: [dirname(launcher()), path].join(delimiter),
        ...(run.input === null ? {} : { HOUSE_INPUT: run.input }),
      };
      if (plan.terminal === null) {
        ({ exited } = await this.piped(plan.script, shell, environment, run));
      } else {
        const terminal = spawn(shell, ['-c', plan.script], { name: TERMINAL, ...run.size!, cwd: process.cwd(), env: environment });
        run.process = terminal;
        run.terminal = terminal;
        terminal.onData((data) => {
          if (!this.send({ type: 'wizard_output', wizard: id, data })) run.unsent = latest(`${run.unsent}${data}`);
          output?.add(data);
        });
        for (const data of run.typed.splice(0)) terminal.write(data);
        exited = new Promise((resolve) => terminal.onExit(({ exitCode, signal }) => resolve(signal ? SIGNALLED + signal : exitCode)));
      }
    } catch (error) {
      return run.ended ?? failed(plan, causeOf(error));
    }
    let timedOut = false;
    // House sends a function run's time cap in seconds, and a run still going at its cap ends with its process group and the output pipes it holds.
    const capped = plan.function === null ? undefined : setTimeout(() => {
      timedOut = true;
      this.stop(run);
    }, plan.function.timeCap * 1000);
    const code = await exited;
    clearTimeout(capped);
    if (run.cut && !timedOut && code === KILLED) return plan.function === null ? STOPPING : null;
    if (run.ended !== null) return run.ended;
    if (output === null) return { exit_code: code };
    const kept = output.kept();
    return timedOut ? { timed_out: true, ...kept } : { exit_code: code, ...kept };
  }

  private async piped(script: string, shell: string, environment: NodeJS.ProcessEnv, run: Run): Promise<{ exited: Promise<number> }> {
    const child = spawnPiped(shell, ['-c', script], { cwd: process.cwd(), env: environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise<number>((resolve) =>
      child.once('close', (code, signal) => resolve(signal === null ? code! : SIGNALLED + constants.signals[signal])),
    );
    if (child.pid !== undefined) run.process = { pid: child.pid };
    await once(child, 'spawn');
    run.pipes = [child.stdout, child.stderr];
    for (const pipe of run.pipes) {
      pipe.setEncoding('utf8');
      pipe.on('data', (data: string) => run.output!.add(data));
    }
    if (run.ended !== null) this.stop(run);
    return { exited };
  }

  private typed(run: Run, data: string): void {
    run.output?.typed(data);
    run.typedChars += data.length;
    if (run.terminal === null) run.typed.push(data);
    else run.terminal.write(data);
  }

  private resized(run: Run, size: Size): void {
    run.size = size;
    run.sized.resolve();
    try {
      run.terminal?.resize(size.cols, size.rows);
    } catch {}
  }

  private end(run: Run, result: KitCallResult): void {
    if (run.ended !== null) return;
    this.waited(run, null);
    run.ended = result;
    run.closed.abort();
    run.sized.resolve();
    this.stop(run);
  }

  private waited(run: Run, ms: number | null): void {
    if (run.waiting !== null) clearTimeout(run.waiting);
    run.waiting = ms === null ? null : setTimeout(() => this.end(run, LOST), ms);
    run.waiting?.unref();
  }

  private stop(run: Run): void {
    if (run.process !== null) killTree(run.process);
    for (const pipe of run.pipes) pipe.destroy();
  }
}
