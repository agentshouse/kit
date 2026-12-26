import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { watch } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Agents } from './agents.ts';
import { house } from './api.ts';
import { closeBridges, environmentWrite, received } from './bridge.ts';
import { AgentSessions } from './agent-sessions.ts';
import { ASIDE_PATH, DEFAULT_MAX_SIZE, LocalCopies, UPDATE_PATH, type Answered, type Updating } from './copies.ts';
import { restart, restartPlaced } from './end.ts';
import { enrolled, forgetRecordedRelay, kitHome, ownerSocket } from './home.ts';
import { endHolder, heldNow } from './held-process.ts';
import { heardWaiting } from './mcp.ts';
import { recordPlannedRestart, recordRestarts, takeRecord, type HandedOver } from './planned-restart.ts';
import { Calls } from './calls.ts';
import { KIT_RELEASE, INSTALL_MS } from './harnesses.ts';
import { moveEarlier } from './earlier.ts';
import { foldKitIntoHouse } from './one-command.ts';
import { holdOwner } from './owner.ts';
import { killDescendants } from './kill.ts';
import { endLeftRunning, leaveNoneRunning, markStarted } from './left-running.ts';
import { endedWaits, RunWaits } from './run-waits.ts';
import { ANSWERING_MS, removeInputs, Scripts } from './scripts.ts';
import { applySettings, moveIntoHouse, resumeWorkspaceMove, type Applied, type SettingsChange } from './settings.ts';
import { installShim } from './shell.ts';
import { SignIns } from './sign-in.ts';
import { readOnlyStep, reportReadOnlyStep } from './read-only-step.ts';
import { placeSkills } from './skills.ts';
import { boundLog, keepSupervisor } from './supervisor.ts';
import { holdConnection, type Connection } from './connection.ts';
import { turnLink } from './placement.ts';
import { handOver, KitUpdate, type PlacedRelease } from './update.ts';
import { takeUnservedRelease } from './wire.ts';
import { codexLauncher } from './work.ts';
import { WAIT_PATH } from './agent-run.ts';

const RESIDENT_TITLE = 'house-resident';

// Ten seconds lets House take the waits a stopping Kit leaves it and still ends the Kit well inside a Sandbox's stop.
const LEAVING_MS = 10_000;

function report(error: unknown): void {
  process.stderr.write(`kit: ${error instanceof Error ? error.message : String(error)}\n`);
}

function logged(work: Promise<unknown>): void {
  work.catch(report);
}

interface Settling {
  settle(change: SettingsChange): Promise<Applied>;
  answered(applied: Applied): void;
}

async function serveOwner(lock: DatabaseSync, copies: LocalCopies, waits: RunWaits, settling: Settling): Promise<void> {
  const server = createServer(async (request, response) => {
    try {
      if (request.url === WAIT_PATH) {
        await waits.serve(null, request, response);
        return;
      }
      const text = await received(request);
      let answered: Answered | Applied;
      if (request.url === ASIDE_PATH) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ line: await copies.asideTold(JSON.parse(text)) }));
        return;
      }
      if (request.url === '/resident') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pid: process.pid, release: KIT_RELEASE, turns_link: true }));
        return;
      }
      if (request.url === '/copy/download') {
        const { attachments = false, max_size: maxSize = DEFAULT_MAX_SIZE, under } = JSON.parse(text) as { attachments?: boolean; max_size?: number; under?: string };
        answered = await heardWaiting(response, () => copies.download(copies.owner, { attachments, maxSize, under }));
      } else if (request.url === UPDATE_PATH) {
        const written = await heardWaiting(response, () => environmentWrite(copies, JSON.parse(text) as Updating));
        response.writeHead(written.status, { 'content-type': 'application/json' }).end(written.text);
        return;
      } else if (request.url === '/settings') {
        const applied = await heardWaiting(response, () => settling.settle(JSON.parse(text) as SettingsChange));
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(applied), () => settling.answered(applied));
        return;
      } else {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answered));
    } catch (error) {
      response.writeHead(502).end(error instanceof Error ? error.message : String(error));
    }
  });
  server.on('close', () => lock.close());
  await rm(ownerSocket(), { force: true });
  server.listen(ownerSocket());
  await once(server, 'listening');
}

function connected(): Promise<void> {
  return new Promise((resolve) => {
    const watcher = watch(kitHome(), () => {
      if (!enrolled()) return;
      watcher.close();
      resolve();
    });
    if (!enrolled()) {
      process.stderr.write('kit: this Environment is not connected; run house login\n');
      return;
    }
    watcher.close();
    resolve();
  });
}

async function endHolders(but: readonly HandedOver[]): Promise<void> {
  const named = new Set(but.map(({ socket }) => socket));
  for (const holder of await heldNow()) if (!named.has(holder.socket)) await endHolder(holder);
}

async function takeOver(agentSessions: AgentSessions, handedOver: readonly HandedOver[]): Promise<string[]> {
  recordPlannedRestart([]);
  await endHolders(handedOver);
  return agentSessions.takeOver(handedOver);
}

async function started(): Promise<void> {
  await connected();
  await rm(join(kitHome(), 'shim'), { recursive: true, force: true });
  await rm(join(kitHome(), 'transcription'), { recursive: true, force: true });
  await installShim(codexLauncher(), 'codex-main');
}

export async function resident(): Promise<void> {
  process.title = RESIDENT_TITLE;
  await moveEarlier();
  await mkdir(kitHome(), { recursive: true, mode: 0o700 });
  const lock = await holdOwner();
  endLeftRunning();
  const placed = turnLink();
  if (placed !== null) restartPlaced(placed);
  await boundLog();
  await foldKitIntoHouse();
  await keepSupervisor();
  markStarted();
  const forgotten = await forgetRecordedRelay();
  if (forgotten !== null) process.stderr.write(`kit: Kit forgot the relay ${forgotten} an earlier install recorded; it takes a relay only from HOUSE_KIT_RELAY\n`);
  await resumeWorkspaceMove();
  const copies = new LocalCopies(house);
  await copies.load();
  const moved = await moveIntoHouse(copies);
  if (moved !== null) restart(moved);
  await readOnlyStep();
  await copies.load();
  const { planned, handedOver } = takeRecord();
  let running: { agentSessions: AgentSessions; agents: Agents; calls: Calls; stop(then: () => void): Promise<void> } | null = null;
  let settings: Promise<unknown> = Promise.resolve();
  const settle = (change: SettingsChange): Promise<Applied> => {
    const applied = settings.then(() =>
      applySettings(change, {
        working: () => running !== null && (running.agentSessions.turnMayRun() || running.calls.busy()),
        end: () => {
          running?.agentSessions.stopped();
          killDescendants();
        },
      }, copies),
    );
    settings = applied.catch(() => undefined);
    return applied.then((answer) => {
      if ('settings' in answer && !answer.moved) running?.agents.report().catch(report);
      return answer;
    });
  };
  const answered = (applied: Applied) => {
    if ('settings' in applied ? !applied.moved : !applied.ended) return;
    const ended =
      'settings' in applied
        ? `the workspace moved to ${applied.settings.workspace}; its supervisor starts Kit there`
        : 'the workspace stays where it was; its supervisor starts Kit again';
    if (running === null) restart(ended);
    else void running.stop(() => restart(ended));
  };
  await copies.swept();
  await copies.guarded().then(() => copies.unrecordedMoved()).catch((error: unknown) => {
    report(error);
    process.exit(1);
  });
  let connection: Connection | null = null;
  const waits = new RunWaits({
    send: (oneWayCall) => connection?.send(oneWayCall) ?? false,
    find: async (refs, session, current) => (await house.deliver('runs/find', { refs, session }, current)).runs,
    keep: async (session, runs) => {
      await house.deliver('waits/keep', { session, runs });
    },
    background: (session) => agentSessions.runsWaits(session),
    changed: (session) => agentSessions.waited(session),
  });
  await serveOwner(lock, copies, waits, { settle, answered });
  if (!enrolled()) await endHolders([]);
  await started().catch((error: unknown) => {
    report(error);
    process.exit(1);
  });
  process.env.HOUSE_KIT_RESIDENT = String(process.pid);
  const restartEnded = await endedWaits();
  const agents = new Agents(house, () => changed());
  let reported = false;
  let stopping = false;
  let takingOver: Promise<string[]> = Promise.resolve([]);
  let letGo: Promise<void> | null = null;
  const leave = async (handsOver: boolean, close: () => void): Promise<void> => {
    waits.freeze();
    agentSessions.leaves();
    agents.leaves();
    scripts.close();
    recordPlannedRestart();
    await takingOver;
    if (handsOver) {
      await agentSessions.letGo();
      recordPlannedRestart(agentSessions.handedOver());
    }
    const answered = close === handOver ? scripts.cut() : undefined;
    await Promise.all([
      Promise.race([waits.leaveAll(agentSessions.runningOn()).catch(report), delay(LEAVING_MS, undefined, { ref: false })]),
      Promise.race([answered, new Promise((resolve) => setTimeout(resolve, ANSWERING_MS).unref())]),
    ]);
    waits.stop();
    agentSessions.stopped();
    close();
    await connection?.close();
    if (handsOver) recordPlannedRestart(agentSessions.handedOver());
  };
  const stop = async (then: () => void, handsOver = true): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (letGo === null) await leave(handsOver, handOver);
    else {
      await letGo;
      if (!handsOver) {
        await endHolders([]);
        recordPlannedRestart([]);
      }
      handOver();
    }
    then();
  };
  const working = () => !calls.idle() || !agentSessions.stoppable() || !agents.idle();
  const idle = () => !working();
  let spared: boolean | null = null;
  const sparedEnded = (): boolean => {
    if (spared === null) {
      const running = [...scripts.running(), ...signIns.running()];
      spared = running.length === 0;
      if (!spared) {
        // What runs once nothing else holds the restart gets as long to end as the install of an AI gets, so an open page or a long script holds no update back for good.
        const late = new Promise<void>((resolve) => setTimeout(resolve, INSTALL_MS).unref());
        void Promise.race([Promise.all(running), late]).then(() => {
          spared = true;
          changed();
        });
      }
    }
    return spared;
  };
  const onlySparedHold = ({ keepsProcesses }: PlacedRelease): boolean =>
    !calls.settling() &&
    agents.harnessesWhole() &&
    (agentSessions.handsOver(keepsProcesses) || (calls.idleBut([...scripts.ids(), ...signIns.ids()]) && agentSessions.stoppable() && agents.idle() && agentSessions.idle()));
  const changed = () => {
    const placed = update.placedRelease();
    if (placed !== null && onlySparedHold(placed) && sparedEnded()) {
      void stop(() => restartPlaced(placed.version));
    } else if (!idle()) {
      reported = false;
    } else if (!reported && agents.linksRead()) {
      reported = true;
      logged(house.deliver('kits/report-idle', {}, idle));
    }
  };
  const calls = new Calls(house, changed);
  const agentSessions: AgentSessions = new AgentSessions({
    house,
    agents,
    copies,
    calls,
    waits,
    send: (oneWayCall) => connection?.send(oneWayCall) ?? false,
    changed,
  });
  const signIns = new SignIns(house, agents, calls);
  const update = new KitUpdate(calls);
  takeUnservedRelease((release) => {
    if (stopping) return;
    letGo = leave(true, closeBridges);
    void letGo.then(() => update.takeRefused(release, (placed) => void stop(() => restartPlaced(placed))));
  });
  removeInputs();
  const scripts = new Scripts(calls, (oneWayCall) => connection?.send(oneWayCall) ?? false, copies, waits);
  running = { agentSessions, agents, calls, stop: (then) => stop(then, false) };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void stop(() => {
        removeInputs();
        leaveNoneRunning();
        process.kill(process.pid, signal);
      }, process.env.HOUSE_KIT_SANDBOX !== '1');
    });
  }
  const unenrolled = () => {
    if (enrolled()) return;
    void stop(() => {
      leaveNoneRunning();
      process.exit(1);
    }, false);
  };
  watch(kitHome(), unenrolled);
  unenrolled();

  for (const { session } of handedOver) waits.returns(session, restartEnded.held.get(session) ?? []);
  takingOver = takeOver(agentSessions, handedOver);
  const takenOver = await takingOver;
  for (const session of takenOver) waits.runsOn(session);
  const ended = restartEnded.waits(takenOver, handedOver.map(({ session }) => session));
  await house
    .deliver('kits/report-restart', {
      ...(planned ? { planned } : {}),
      ...(takenOver.length > 0 ? { taken_over: takenOver } : {}),
      ...(ended.length > 0 ? { waits: ended } : {}),
    })
    .then(() => restartEnded.forget())
    .catch(report);
  agentSessions.reportedRestart();
  logged(agents.refresh());
  agents.updateHarnesses();
  scripts.returnKept();
  connection = holdConnection({
    opened: () => {
      recordRestarts();
      agentSessions.opened();
      waits.opened();
      scripts.connected();
      changed();
      logged(copies.connected());
      reportReadOnlyStep(house);
      void placeSkills();
    },
    closed: () => {
      scripts.disconnected();
      agentSessions.closeJobs();
    },
    call: (call) => {
      if (call.kind === 'sign_in') signIns.start(call);
      else if (call.kind === 'update') update.take(call);
      else if (call.kind === 'settings') {
        void calls.carrySettings(call.input_id, async () => {
          const applied = await settle(call);
          const result = 'refused' in applied ? { refused: applied.refused } : { settings: applied.settings };
          if ('settings' in applied ? !applied.moved : !applied.ended) return { result };
          calls.keepResult(call.input_id, result);
          return new Promise<never>(() => answered(applied));
        });
      }
      else if (call.kind === 'run_wizard' || call.kind === 'run_function') scripts.start(call);
      else agentSessions.call(call);
    },
    oneWayCall: (oneWayCall) => {
      if (oneWayCall.type === 'watching') agentSessions.watching(oneWayCall.watching);
      if (oneWayCall.type === 'idle_end') agentSessions.idleEnd(oneWayCall.seconds);
      if (oneWayCall.type === 'job_open') agentSessions.openJob(oneWayCall);
      if (oneWayCall.type === 'job_close') agentSessions.closeJob(oneWayCall);
      if (oneWayCall.type === 'run') waits.heard(oneWayCall);
      if (oneWayCall.type === 'work_available' && oneWayCall.subject === 'agents') logged(agents.refresh());
      if (oneWayCall.type === 'work_available' && oneWayCall.subject === 'rooms') {
        if (copies.isPrivate(oneWayCall.room_ref)) void placeSkills();
        logged(copies.noticed(oneWayCall.room_ref));
      }
      scripts.notified(oneWayCall);
    },
  });
}
