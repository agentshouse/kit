import type { KitCallOf, SecretCeremonyStep } from '@agentshouse/kit-wire';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Agents } from './agents.ts';
import type { House } from './api.ts';
import { HARNESSES, harnessEnvironment } from './harnesses.ts';
import type { Calls, Carried } from './calls.ts';
import { killTree } from './kill.ts';
import { holdSecretInput } from './secret-input.ts';

export type SignInCall = KitCallOf<'sign_in'>;

const ESCAPE = /\u001b\[[\d;]*m/g;
const LINK = /https:\/\/\S+/;
const CODE = /^[A-Z0-9]+-[A-Z0-9]+$/;

// A login trades its code for a credential within seconds, so one that has said nothing a minute after it took the code is ended, and the page asks for another.
export const CODE_CHECK_MS = 60_000;

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function keySteps(name: string): SecretCeremonyStep[] {
  return [
    { kind: 'collect', label: 'API key', name: 'key' },
    {
      kind: 'collect',
      label: 'Endpoint, for another provider',
      name: 'endpoint',
      description: `Leave Endpoint empty for ${name}’s own. Both stay on this computer.`,
      optional: true,
    },
  ];
}

function endpointOf(given: string): string | null {
  const endpoint = given.trim();
  if (endpoint === '') return null;
  let protocol: string;
  try {
    protocol = new URL(endpoint).protocol;
  } catch {
    protocol = '';
  }
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error('the endpoint is no http or https address');
  return endpoint;
}

function endOf(signal: AbortSignal): Promise<true> {
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(true), { once: true }));
}

export class SignIns {
  private readonly house: House;
  private readonly agents: Agents;
  private readonly calls: Calls;
  private readonly carried = new Map<string, Promise<void>>();

  constructor(house: House, agents: Agents, calls: Calls) {
    this.house = house;
    this.agents = agents;
    this.calls = calls;
  }

  start(call: SignInCall): void {
    const carried = this.calls.carry(call.input_id, () => this.signIn(call));
    this.carried.set(call.input_id, carried);
    void carried.finally(() => this.carried.delete(call.input_id));
  }

  running(): Promise<void>[] {
    return [...this.carried.values()];
  }

  ids(): string[] {
    return [...this.carried.keys()];
  }

  private async signIn(call: SignInCall): Promise<Carried> {
    const ending = new AbortController();
    // House stops waiting for a sign-in ten minutes after it wrote it and sends the seconds left, so its install and login end with the page.
    const timer = setTimeout(() => ending.abort(), call.ends_in * 1000);
    const ended = await Promise.race([this.signedIn(call, ending.signal), endOf(ending.signal)]);
    clearTimeout(timer);
    if (ended) process.stderr.write(`kit: the ${call.harness} sign-in reached the end House set for it\n`);
    return { result: {} };
  }

  private async signedIn(call: SignInCall, signal: AbortSignal): Promise<false> {
    if (await (call.api_key === true ? this.keyed(call, signal) : this.login(call, signal))) this.agents.signedInAgain(call.harness);
    if (!signal.aborted) await this.agents.reportSignIn(call.harness, signal);
    return false;
  }

  private async keyed(call: SignInCall, signal: AbortSignal): Promise<boolean> {
    const { name, key } = HARNESSES[call.harness]!;
    let secret = '';
    try {
      const harness = await this.agents.located(call.harness, signal);
      const given = await holdSecretInput(this.house, call.input_id, keySteps(name), () => !signal.aborted);
      if (given === null || signal.aborted) return false;
      secret = given.key!.trim();
      await key.write(secret, endpointOf(given.endpoint!), harness, signal);
      return true;
    } catch (error) {
      const cause = secret === '' ? causeOf(error) : causeOf(error).replaceAll(secret, 'the key');
      if (!signal.aborted) process.stderr.write(`kit: the ${call.harness} sign-in failed: ${cause}\n`);
      return false;
    }
  }

  private async login(call: SignInCall, signal: AbortSignal): Promise<boolean> {
    let harness: string;
    let env: NodeJS.ProcessEnv;
    try {
      harness = await this.agents.located(call.harness, signal);
      env = await harnessEnvironment(call.harness);
    } catch (error) {
      if (!signal.aborted) process.stderr.write(`kit: the ${call.harness} sign-in failed: ${causeOf(error)}\n`);
      return false;
    }
    if (signal.aborted) return false;
    const login = HARNESSES[call.harness]!.login;
    const child = spawn(harness, login.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      env,
    });
    const running = () => child.exitCode === null && child.signalCode === null;
    const stop = () => killTree(child);
    signal.addEventListener('abort', stop, { once: true });
    let link: string | undefined;
    let code: string | undefined;
    let last = '';
    let held = false;
    let unanswered = false;
    const read = (line: string) => {
      const plain = line.replace(ESCAPE, '').trim();
      if (plain === '') return;
      last = plain;
      if (login.code === 'collect' && plain.includes(login.rejected)) killTree(child);
      link ??= LINK.exec(plain)?.[0];
      if (CODE.test(plain)) code ??= plain;
      const step: SecretCeremonyStep | undefined =
        login.code === 'collect'
          ? { kind: 'collect', label: 'Code shown after you sign in', name: 'code' }
          : code === undefined
            ? undefined
            : { kind: 'show', label: 'One-time code', text: code };
      if (held || link === undefined || step === undefined) return;
      held = true;
      const steps: SecretCeremonyStep[] = [{ kind: 'visit', label: 'Open this link and sign in', url: link }, step];
      void holdSecretInput(this.house, call.input_id, steps, running).then((content) => {
        if (!running()) return;
        if (content === null) killTree(child);
        else {
          child.stdin.end(`${content.code}\n`);
          if (login.code === 'collect')
            AbortSignal.timeout(CODE_CHECK_MS).addEventListener('abort', () => {
              if (!running()) return;
              unanswered = true;
              killTree(child);
            });
        }
      });
    };
    for (const output of [child.stdout, child.stderr]) createInterface({ input: output }).on('line', read);
    const failed = await new Promise<string | null>((resolve) => {
      child.on('error', (error) => resolve(error.message));
      child.on('close', (status, killed) =>
        resolve(status === 0 ? null : unanswered ? 'no answer to the code' : `exited with ${status ?? killed}${last ? `: ${last}` : ''}`),
      );
    });
    signal.removeEventListener('abort', stop);
    if (failed !== null && !signal.aborted) process.stderr.write(`kit: the ${call.harness} sign-in failed: ${failed}\n`);
    return failed === null;
  }
}
