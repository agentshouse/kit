import { client, type SessionConfigOption, type SessionConfigSelectOptions } from '@agentclientprotocol/sdk';
import { KIT_WIRE, type DesiredAgentRoute, type KitActAnswer, type KitActRequest, type ReportedAgentKind } from '@agentshouse/kit-wire';
import { watch, type FSWatcher } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { signedOut, startAdapter, type Adapter } from './acp.ts';
import type { House } from './api.ts';
import { HARNESSES, KIT_RELEASE, below, harnessEnvironment, installHarness, locate, run, updateHarness, versionOf } from './harnesses.ts';
import { kitHome, reinstall } from './home.ts';
import { heldSettings } from './settings.ts';

type Model = ReportedAgentKind['models'][number];

type Offer = Pick<ReportedAgentKind, 'signed_in' | 'api_key' | 'provider' | 'models'> & {
  default_model: string | null;
  default_effort: string | null;
};

type Reading = Offer & Pick<ReportedAgentKind, 'release' | 'failure' | 'installing'>;

interface Link {
  harness: string;
  target: string | null;
  release: string | null;
  watcher: FSWatcher | null;
}

// A model read opens one session and reads each model's settings within seconds, so one unfinished after ten minutes has hung, and ending it frees the idle report.
export const MODEL_READ_MS = 10 * 60_000;

const UNNAMED = { default_model: null, default_effort: null };

const SIGNED_OUT: Offer = { signed_in: false, models: [], ...UNNAMED };

const INSTALLING: Reading = { release: null, failure: null, installing: true, ...SIGNED_OUT };

function select(options: SessionConfigOption[], category: string) {
  const option = options.find((candidate) => candidate.category === category);
  return option?.type === 'select' ? option : undefined;
}

function choices(options: SessionConfigSelectOptions) {
  return options.flatMap((entry) => ('group' in entry ? entry.options : [entry]));
}

export function values(options: SessionConfigSelectOptions): string[] {
  return choices(options).map((entry) => entry.value);
}

const HARNESS_DEFAULT = 'default';

function effortsOf(option: ReturnType<typeof select>): string[] {
  return option === undefined ? [] : values(option.options).filter((value) => value !== HARNESS_DEFAULT);
}

function named(options: SessionConfigSelectOptions) {
  const listed = choices(options).filter((entry) => entry.value !== HARNESS_DEFAULT);
  return listed.filter((entry, at) => listed.findIndex((first) => first.name === entry.name) === at);
}

function starting(model: NonNullable<ReturnType<typeof select>>, effort: ReturnType<typeof select>): Pick<Offer, 'default_model' | 'default_effort'> {
  const current = choices(model.options).find((entry) => entry.value === model.currentValue);
  const name = current?.value === HARNESS_DEFAULT ? current.description : current?.name;
  return {
    default_model: named(model.options).find((entry) => entry.name === name)?.value ?? null,
    default_effort: effort === undefined || effort.currentValue === HARNESS_DEFAULT ? null : effort.currentValue,
  };
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logged(error: unknown): void {
  process.stderr.write(`kit: ${causeOf(error)}\n`);
}

type Form = NonNullable<KitActRequest<'agents/report'>['form']>;

const LAPTOP_CHASSIS = new Set(['8', '9', '10', '14', '30', '31', '32']);
const DESKTOP_CHASSIS = new Set(['3', '4', '5', '6', '7', '15', '16']);
const SERVER_CHASSIS = new Set(['17', '18', '19', '20', '21', '22', '23', '24']);

export function chassisForm(value: string): Form | undefined {
  const chassis = value.trim();
  if (LAPTOP_CHASSIS.has(chassis)) return 'laptop';
  if (DESKTOP_CHASSIS.has(chassis)) return 'desktop';
  if (SERVER_CHASSIS.has(chassis)) return 'server';
  return undefined;
}

export function hostVm(version: string): boolean {
  return /docker desktop|microsoft|wsl|linuxkit/i.test(version);
}

type Offered = (offer: Offer) => void;

async function models(kind: string, adapter: Adapter, known: Model[], opens: (named: Omit<Offer, 'signed_in'>) => void): Promise<Omit<Offer, 'signed_in'>> {
  const agent = adapter.connection.agent;
  const opened = await agent.request('session/new', { cwd: kitHome(), mcpServers: [] });
  let options = opened.configOptions ?? [];
  const model = select(options, 'model');
  if (model === undefined) return { models: [], ...UNNAMED };
  const started = starting(model, select(options, 'thought_level'));
  const listed = named(model.options);
  const heldEfforts = (value: string) => known.find((entry) => entry.model === value)?.efforts ?? [];
  opens({ models: listed.map(({ value, name }) => ({ model: value, name, efforts: heldEfforts(value) })), ...started });
  const offered: Model[] = [];
  for (const { value, name } of listed) {
    if (select(options, 'model')?.currentValue !== value) {
      try {
        options = (
          await agent.request('session/set_config_option', { sessionId: opened.sessionId, configId: model.id, value })
        ).configOptions;
      } catch (error) {
        process.stderr.write(`kit: ${kind} refused its model ${value}: ${causeOf(error)}\n`);
        offered.push({ model: value, name, efforts: heldEfforts(value) });
        continue;
      }
    }
    offered.push({ model: value, name, efforts: effortsOf(select(options, 'thought_level')) });
  }
  return { models: offered, ...started };
}

function ended(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function keyedOf({ api_key, provider }: Pick<Offer, 'api_key' | 'provider'>): Pick<Offer, 'api_key' | 'provider'> {
  return { ...(api_key === undefined ? {} : { api_key }), ...(provider === undefined ? {} : { provider }) };
}

export type SignIn = Pick<Offer, 'signed_in' | 'api_key' | 'provider'>;

export async function signInBefore(kind: string, harness: string, signal?: AbortSignal): Promise<SignIn> {
  const { signedIn: probe, key } = HARNESSES[kind]!;
  const keyed = await key.read();
  // A sign-in check that has not answered in half a minute counts as signed out rather than stalling the report or the launch.
  if ('command' in probe && !keyed.api_key && (await run(harness, probe.command, 30_000, false, signal, await harnessEnvironment(kind))).status !== 0) {
    return { signed_in: false, ...keyed };
  }
  return { signed_in: true, ...keyed };
}

export function signInInitialized(kind: string, before: SignIn, adapter: Adapter): SignIn {
  const probe = HARNESSES[kind]!.signedIn;
  if (!('initializeMeta' in probe)) return before;
  const method = adapter.initialized._meta?.[probe.initializeMeta];
  if (typeof method !== 'string' || method.length === 0) return { ...before, signed_in: false };
  return method === probe.apiKey ? { ...before, api_key: true } : before;
}

async function offer(
  kind: string,
  harness: string,
  known: Offer,
  signal = AbortSignal.timeout(MODEL_READ_MS),
  opened: Offered = () => undefined,
): Promise<Offer> {
  let signIn = await signInBefore(kind, harness, signal);
  if (!signIn.signed_in) return { ...SIGNED_OUT, ...keyedOf(signIn) };
  let adapter: Adapter | undefined;
  try {
    adapter = await startAdapter(kind, harness, kitHome(), client({ name: '@agentshouse/kit' }), () => null, {}, signal);
    signal.throwIfAborted();
    signIn = signInInitialized(kind, signIn, adapter);
    if (!signIn.signed_in) return { ...SIGNED_OUT, ...keyedOf(signIn) };
    const signedIn = { signed_in: true, ...keyedOf(signIn) };
    return { ...signedIn, ...(await models(kind, adapter, known.models, (named) => opened({ ...signedIn, ...named }))) };
  } catch (error) {
    if (!signal.aborted) process.stderr.write(`kit: ${kind} did not offer its models: ${causeOf(error)}\n`);
    if (signedOut(error)) return { ...SIGNED_OUT, ...keyedOf(signIn) };
    const unread = adapter === undefined && 'initializeMeta' in HARNESSES[kind]!.signedIn;
    return {
      signed_in: unread ? known.signed_in : true,
      ...keyedOf({ api_key: unread ? known.api_key : signIn.api_key, provider: signIn.provider }),
      models: known.models,
      default_model: known.default_model,
      default_effort: known.default_effort,
    };
  } finally {
    adapter?.retire();
  }
}

function reported(kind: string, reading: Reading): ReportedAgentKind {
  const { minimum, update } = HARNESSES[kind]!;
  return {
    kind,
    release: reading.release,
    ...(reading.release !== null && below(reading.release, minimum) ? { minimum, update } : {}),
    failure: reading.failure,
    ...(reading.installing === undefined ? {} : { installing: reading.installing }),
    signed_in: reading.signed_in,
    ...keyedOf(reading),
    models: reading.models,
    ...(reading.default_model === null ? {} : { default_model: reading.default_model }),
    ...(reading.default_effort === null ? {} : { default_effort: reading.default_effort }),
  };
}

const NOT_READY = 'the Agent’s AI is not ready on its server';

async function sshHostKey(): Promise<string | null> {
  // Listing a local host key takes a moment, so ten seconds only bounds a stuck ssh-keygen.
  const listed = await run('ssh-keygen', ['-l', '-E', 'sha256', '-f', '/etc/ssh/ssh_host_ed25519_key.pub'], 10_000);
  return listed.status === 0 ? (/^\d+ (SHA256:\S+)/.exec(listed.output)?.[1] ?? null) : null;
}

async function operatingSystem(): Promise<string> {
  // sw_vers answers at once, so ten seconds only bounds a stuck call.
  if (process.platform === 'darwin') return `macOS ${(await run('sw_vers', ['-productVersion'], 10_000)).output.trim()}`;
  const release = await readFile('/etc/os-release', 'utf8');
  return /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(release)?.[1] ?? release;
}

async function hostForm(): Promise<Form | undefined> {
  if (process.platform === 'darwin') {
    const battery = await run('pmset', ['-g', 'batt'], 10_000);
    return battery.status === 0 && battery.output.includes('InternalBattery') ? 'laptop' : 'desktop';
  }
  if (process.platform !== 'linux') return undefined;
  const [container, version, chassis] = await Promise.all([
    readFile('/.dockerenv', 'utf8').then(() => true).catch(() => false),
    readFile('/proc/version', 'utf8').catch(() => ''),
    readFile('/sys/class/dmi/id/chassis_type', 'utf8').catch(() => ''),
  ]);
  if (container && hostVm(version)) return undefined;
  return chassisForm(chassis);
}

export class Agents {
  desired: KitActAnswer<'agents/desired/list'> = { agents: [], routes: [] };
  private readonly house: House;
  private reading: Promise<unknown> = Promise.resolve();
  private readonly queues = new Map<string, Promise<unknown>>();
  private installing: Promise<unknown> = Promise.resolve();
  private readonly installs = new Map<string, object>();
  private readonly readings = new Map<string, Reading>();
  private readonly reads = new Map<string, number>();
  private readonly asking = new Set<string>();
  // The AIs whose provider refused a chat the sign-in this computer still holds, which the AI's own check cannot see, until a sign-in or an answer.
  private readonly refused = new Set<string>();
  private sending: Promise<void> = Promise.resolve();
  private sent: string | null = null;
  private refreshing = 0;
  private loaded: Promise<unknown> = Promise.resolve();
  private updating: Promise<void> | null = null;
  private commands = 0;
  private leaving = false;
  private readonly links = new Map<string, Link>();
  private readonly relinks = new Set<string>();
  private readonly changed: () => void;

  constructor(house: House, changed: () => void = () => undefined) {
    this.house = house;
    this.changed = changed;
  }

  idle(): boolean {
    return this.refreshing === 0 && this.updating === null && this.asking.size === 0;
  }

  harnessesWhole(): boolean {
    return this.commands === 0;
  }

  leaves(): void {
    this.leaving = true;
  }

  read(): Promise<void> {
    return this.reading.then(
      () => undefined,
      () => undefined,
    );
  }

  release(kind: string): string {
    return this.readings.get(kind)?.release ?? 'of an unread release';
  }

  route(agentId: string): DesiredAgentRoute | undefined {
    return this.desired.routes.find((route) => route.agent_id === agentId);
  }

  refresh(): Promise<void> {
    this.refreshing++;
    this.changed();
    const reading = this.read().then(async () => {
      const held = this.desired.agents;
      this.desired = await this.house.deliver('agents/desired/list', {});
      return this.desired.agents.filter((kind) => !held.includes(kind));
    });
    this.reading = reading;
    this.loaded = reading
      .then((chosen) =>
        Promise.all(chosen.map((kind) => this.load(kind)))
          .then(() => this.report())
          .catch(logged),
      )
      .catch(() => undefined)
      .finally(() => {
        this.refreshing--;
        this.changed();
      });
    return reading.then(() => undefined);
  }

  updateHarnesses(): void {
    this.updating = this.loaded
      .then(async () => {
        for (const kind of this.desired.agents) {
          if (this.installs.has(kind) || !this.readings.get(kind)?.release) continue;
          const failure = await this.changes(() => updateHarness(kind));
          if (failure !== null) process.stderr.write(`kit: ${kind} did not update: ${failure}\n`);
        }
      })
      .catch(logged)
      .finally(() => {
        this.updating = null;
        this.changed();
      });
    this.changed();
  }

  harness(kind: string): Promise<string> {
    return this.queue(kind, async () => {
      const owner = {};
      const missing = this.readings.get(kind)?.release === null;
      const resolved = await this.resolve(kind, undefined, owner);
      if (!('harness' in resolved)) {
        this.update(kind, resolved);
        throw new Error(NOT_READY);
      }
      if (missing || this.installs.get(kind) === owner) this.readModels(kind, resolved).catch(logged);
      return resolved.harness;
    });
  }

  located(kind: string, signal: AbortSignal): Promise<string> {
    const owner = {};
    return this.queue(kind, () => this.ensure(kind, signal, owner).finally(() => this.settle(kind, owner)), signal);
  }

  startedSignedOut(kind: string): void {
    if (this.readings.get(kind)?.signed_in === true) this.askAgain(kind);
  }

  turnSignedOut(kind: string): void {
    const reading = this.readings.get(kind);
    if (reading?.signed_in !== true || this.installs.has(kind)) return;
    this.refused.add(kind);
    this.update(kind, reading);
  }

  answered(kind: string): void {
    if (this.readings.get(kind)?.signed_in !== false) return;
    this.refused.delete(kind);
    this.askAgain(kind);
  }

  signedInAgain(kind: string): void {
    this.refused.delete(kind);
  }

  private askAgain(kind: string): void {
    if (this.leaving || this.asking.has(kind) || this.installs.has(kind) || !this.desired.agents.includes(kind)) return;
    this.asks(kind, this.recheck(kind, AbortSignal.timeout(MODEL_READ_MS))).catch(logged);
  }

  private asks(kind: string, reading: Promise<void>): Promise<void> {
    this.asking.add(kind);
    this.changed();
    return reading.finally(() => {
      this.asking.delete(kind);
      this.changed();
    });
  }

  reportSignIn(kind: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      this.asks(
        kind,
        this.recheck(kind, signal, () => void this.report().then(resolve, reject)),
      ).then(resolve, (error: unknown) => {
        logged(error);
        reject(error);
      });
    });
  }

  private async recheck(kind: string, signal: AbortSignal, opened?: () => void): Promise<void> {
    const known = this.readings.get(kind) ?? SIGNED_OUT;
    const owner = {};
    try {
      await this.examine(
        kind,
        known,
        (kind, harness, known, hold) =>
          offer(kind, harness, known, AbortSignal.any([signal, AbortSignal.timeout(MODEL_READ_MS)]), (named) => {
            if (opened !== undefined && hold(named)) opened();
          }),
        signal,
        owner,
      );
    } finally {
      this.settle(kind, owner);
    }
    if (!signal.aborted) await this.report();
  }

  report(): Promise<void> {
    const sending = this.sending.catch(() => undefined).then(() => this.send());
    this.sending = sending;
    return sending;
  }

  private async changes(command: () => Promise<string | null>): Promise<string | null> {
    if (this.leaving) return new Promise(() => undefined);
    this.commands++;
    return command().finally(() => {
      this.commands--;
      this.changed();
    });
  }

  private nextRead(kind: string): number {
    const read = (this.reads.get(kind) ?? 0) + 1;
    this.reads.set(kind, read);
    return read;
  }

  private hold(kind: string, reading: Reading): void {
    this.readings.set(kind, this.refused.has(kind) ? { ...reading, ...SIGNED_OUT } : reading);
    this.installs.delete(kind);
  }

  private update(kind: string, reading: Reading): void {
    this.hold(kind, reading);
    this.report().catch(logged);
  }

  private settle(kind: string, owner: object): void {
    if (this.installs.get(kind) !== owner) return;
    this.installs.delete(kind);
    this.report().catch(logged);
  }

  private queue<T>(kind: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const queued = (this.queues.get(kind) ?? Promise.resolve()).then(() => {
      signal?.throwIfAborted();
      return work();
    });
    this.queues.set(
      kind,
      queued.catch(() => undefined),
    );
    return signal === undefined ? queued : Promise.race([queued, ended(signal)]);
  }

  private async ensure(kind: string, signal?: AbortSignal, owner: object = {}): Promise<string> {
    const found = await locate(kind, signal);
    if (found !== null) return found;
    this.installs.set(kind, owner);
    this.report().catch(logged);
    const installing = this.installing.catch(() => undefined).then(() => this.changes(() => installHarness(kind, signal)));
    this.installing = installing;
    const failure = await installing;
    if (failure !== null) throw new Error(failure);
    const installed = await locate(kind, signal);
    if (installed === null) throw new Error(`the login shell does not find ${HARNESSES[kind]!.bin} after its install`);
    return installed;
  }

  private async resolve(
    kind: string,
    signal?: AbortSignal,
    owner?: object,
  ): Promise<{ harness: string; release: string } | Reading> {
    let harness: string;
    try {
      harness = await this.ensure(kind, signal, owner);
    } catch (error) {
      const failure = causeOf(error);
      process.stderr.write(`kit: ${kind} did not install: ${failure}\n`);
      return { release: null, failure, ...SIGNED_OUT };
    }
    const release = await versionOf(kind, harness, signal);
    await this.linked(kind, harness, release);
    if (release === null) return { release: null, failure: `${harness} --version names no version`, ...SIGNED_OUT };
    return { harness, release };
  }

  private async linked(kind: string, harness: string, release: string | null): Promise<void> {
    const known = this.links.get(kind);
    if (known?.harness === harness && known.watcher !== null) return;
    const target = await realpath(harness).catch(() => null);
    const watcher =
      known !== undefined && known.watcher !== null && dirname(known.harness) === dirname(harness) ? known.watcher : this.watchFolder(kind, harness, known?.watcher ?? null);
    this.links.set(kind, { harness, target, release, watcher });
  }

  private watchFolder(kind: string, harness: string, replaced: FSWatcher | null): FSWatcher | null {
    replaced?.close();
    try {
      return watch(dirname(harness), () => this.folderChanged(kind)).on('error', (error) => {
        logged(error);
        this.links.delete(kind);
      });
    } catch (error) {
      process.stderr.write(`kit: Kit does not watch ${dirname(harness)} for ${kind}: ${causeOf(error)}\n`);
      return null;
    }
  }

  private folderChanged(kind: string): void {
    if (this.relinks.has(kind) || !this.desired.agents.includes(kind)) return;
    this.relinks.add(kind);
    this.queue(kind, () => {
      this.relinks.delete(kind);
      return this.readLink(kind);
    })
      .then((moved) => (moved === null ? undefined : this.readModels(kind, moved)))
      .catch(logged);
  }

  private async readLink(kind: string): Promise<{ harness: string; release: string } | null> {
    const link = this.links.get(kind);
    if (link === undefined) return null;
    const target = await realpath(link.harness).catch(() => null);
    const release = await versionOf(kind, link.harness);
    if (target === null || (await realpath(link.harness).catch(() => null)) !== target) return null;
    this.links.set(kind, { ...link, target, release });
    return release === null || (target === link.target && release === link.release) ? null : { harness: link.harness, release };
  }

  private async readModels(kind: string, { harness, release }: { harness: string; release: string }): Promise<void> {
    const read = this.nextRead(kind);
    const offered = await offer(kind, harness, this.readings.get(kind) ?? SIGNED_OUT);
    if (this.reads.get(kind) === read) this.update(kind, { release, failure: null, ...offered });
  }

  private async examine(
    kind: string,
    known: Offer,
    read: (kind: string, harness: string, known: Offer, hold: (offer: Offer) => boolean) => Promise<Offer>,
    signal?: AbortSignal,
    owner?: object,
  ): Promise<void> {
    const current = this.nextRead(kind);
    const resolved = await this.queue(kind, () => this.resolve(kind, signal, owner), signal);
    const hold = (reading: Reading) => {
      const latest = this.reads.get(kind) === current && !signal?.aborted;
      if (latest) this.hold(kind, reading);
      return latest;
    };
    if (!('harness' in resolved)) {
      hold(resolved);
      return;
    }
    const found = { release: resolved.release, failure: null };
    hold({ ...found, ...(await read(kind, resolved.harness, known, (offered) => hold({ ...found, ...offered }))) });
  }

  private async load(kind: string): Promise<void> {
    this.refused.delete(kind);
    await this.examine(kind, SIGNED_OUT, (kind, harness, known) => offer(kind, harness, known));
    await this.report();
  }

  private async send(): Promise<void> {
    const agents = this.desired.agents.flatMap((kind) => {
      const reading = this.installs.has(kind) ? INSTALLING : this.readings.get(kind);
      return reading === undefined ? [] : [reported(kind, reading)];
    });
    const hostKey = await sshHostKey();
    const form = await hostForm();
    const body = {
      os: await operatingSystem(),
      ...(form === undefined ? {} : { form }),
      kit_release: KIT_RELEASE,
      wire: KIT_WIRE,
      ...(reinstall() === undefined ? {} : { reinstall: reinstall() }),
      settings: await heldSettings(),
      own_folders: true as const,
      agents,
      ...(hostKey === null ? {} : { ssh_host_key: hostKey }),
    };
    const state = JSON.stringify(body);
    if (state === this.sent) return;
    await this.house.deliver('agents/report', body);
    this.sent = state;
  }
}
