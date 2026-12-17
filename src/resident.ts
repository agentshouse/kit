import { once } from 'node:events';
import { watch } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Agents } from './agents.ts';
import { house } from './api.ts';
import { agentSessionCaller, environmentWrite, received } from './bridge.ts';
import { AgentSessions } from './agent-sessions.ts';
import { ASIDE_PATH, DEFAULT_MAX_SIZE, LocalCopies, UPDATE_PATH, type Answered, type Updating } from './copies.ts';
import { restart, restartPlaced } from './end.ts';
import { agentBase, enrolled, forgetRecordedRelay, kitHome, ownerSocket, recordPlannedRestart, takePlannedRestart } from './home.ts';
import { Calls } from './calls.ts';
import { KIT_RELEASE } from './harnesses.ts';
import { moveEarlier } from './earlier.ts';
import { IdleCopies } from './idle-copies.ts';
import { foldKitIntoHouse } from './one-command.ts';
import { placeHook } from './hook.ts';
import { holdOwner } from './owner.ts';
import { killDescendants } from './kill.ts';
import { endedWaits, RunWaits } from './run-waits.ts';
import { removeInputs, Scripts } from './scripts.ts';
import { applySettings, enrolledRoutes, launchDirectories, moveIntoHouse, resumeWorkspaceMove, type Applied, type SettingsChange } from './settings.ts';
import { installShim } from './shell.ts';
import { routed, SESSION_CALL_PATH, type SessionAnswer, type SessionCall } from './sessions.ts';
import { SignIns } from './sign-in.ts';
import { placeSkills } from './skills.ts';
import { boundLog, keepSupervisor } from './supervisor.ts';
import { holdConnection, type Connection } from './connection.ts';
import { KitUpdate } from './update.ts';
import { takeUnservedRelease } from './wire.ts';
import { codexLauncher } from './work.ts';
import { WAIT_PATH } from './agent-run.ts';

const RESIDENT_TITLE = 'house-resident';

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

async function serveOwner(lock: DatabaseSync, copies: LocalCopies, waits: RunWaits, settling: Settling, connected: () => boolean): Promise<void> {
  const server = createServer(async (request, response) => {
    try {
      if (request.url === WAIT_PATH) {
        await waits.serve(null, request, response);
        return;
      }
      const text = await received(request);
      let answered: Answered | Applied | SessionAnswer;
      if (request.url === ASIDE_PATH) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ line: await copies.asideTold(JSON.parse(text)) }));
        return;
      }
      if (request.url === '/resident') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pid: process.pid, release: KIT_RELEASE }));
        return;
      }
      if (request.url === '/copy/download') {
        const { attachments = false, max_size: maxSize = DEFAULT_MAX_SIZE, cwd } = JSON.parse(text) as { attachments?: boolean; max_size?: number; cwd: string };
        answered = await copies.download(copies.owner, { attachments, maxSize }, cwd);
      } else if (request.url === UPDATE_PATH) {
        const written = await environmentWrite(copies, JSON.parse(text) as Updating);
        response.writeHead(written.status, { 'content-type': 'application/json' }).end(written.text);
        return;
      } else if (request.url === '/copy/upload') {
        const { cwd } = JSON.parse(text) as { cwd: string };
        answered = await copies.upload(cwd, copies.owner);
      } else if (request.url === SESSION_CALL_PATH) {
        const { agentSession: _agentSession, ...call } = JSON.parse(text) as SessionCall;
        answered = await routed(copies, call, { connected, listening: () => !response.destroyed });
      } else if (request.url === '/settings') {
        const applied = await settling.settle(JSON.parse(text) as SettingsChange);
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

async function started(): Promise<void> {
  await connected();
  await mkdir(agentBase(), { recursive: true, mode: 0o700 });
  await rm(join(kitHome(), 'shim'), { recursive: true, force: true });
  await rm(join(kitHome(), 'transcription'), { recursive: true, force: true });
  await installShim(codexLauncher(), 'codex-main');
  await placeHook();
}

export async function resident(): Promise<void> {
  process.title = RESIDENT_TITLE;
  await moveEarlier();
  await mkdir(kitHome(), { recursive: true, mode: 0o700 });
  const lock = await holdOwner();
  await boundLog();
  await foldKitIntoHouse();
  await keepSupervisor();
  const forgotten = await forgetRecordedRelay();
  if (forgotten !== null) process.stderr.write(`kit: Kit forgot the relay ${forgotten} an earlier install recorded; it takes a relay only from HOUSE_KIT_RELAY\n`);
  await resumeWorkspaceMove();
  const copies = new LocalCopies(house, launchDirectories, {
    caller: agentSessionCaller,
    changed: () => {
      agentSessions.timeIdleEnds();
      changed();
    },
    made: () => idleCopies.look(),
  });
  await copies.load();
  const moved = await moveIntoHouse(copies);
  if (moved !== null) restart(moved);
  const planned = takePlannedRestart();
  let running: { agentSessions: AgentSessions; agents: Agents; calls: Calls; stop(then: () => void): Promise<void> } | null = null;
  let settings: Promise<unknown> = Promise.resolve();
  const settle = (change: SettingsChange): Promise<Applied> => {
    const applied = settings.then(() =>
      applySettings(change, {
        working: () => running !== null && (running.agentSessions.turnRuns() || running.calls.busy() || copies.savesRun()),
        end: () => {
          copies.halted();
          running?.agentSessions.stopped();
          killDescendants();
        },
        routes: async () => {
          if (running === null) return enrolledRoutes();
          await running.agents.read();
          return running.agents.desired.routes;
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
  const waits = new RunWaits(
    (oneWayCall) => connection?.send(oneWayCall) ?? false,
    async (refs, current) => (await house.deliver('runs/find', { refs }, current)).runs,
  );
  await serveOwner(lock, copies, waits, { settle, answered }, () => connection?.open() ?? false);
  await started().catch((error: unknown) => {
    report(error);
    process.exit(1);
  });
  process.env.HOUSE_KIT_RESIDENT = String(process.pid);
  const restartEnded = await endedWaits();
  const agents = new Agents(house, () => changed());
  let reported = false;
  let stopping = false;
  const stop = async (then: () => void): Promise<void> => {
    if (stopping) return;
    stopping = true;
    waits.stop();
    agentSessions.stopped();
    killDescendants();
    await connection?.close();
    then();
  };
  const working = () => !calls.idle() || !agentSessions.stoppable() || !agents.idle();
  const idle = () => !working() && idleCopies.idle();
  const changed = () => {
    if (!idle()) {
      reported = false;
    } else if (update.placedRelease() !== null && agentSessions.idle() && process.env.HOUSE_KIT_SANDBOX !== '1') {
      const placed = update.placedRelease()!;
      void stop(() => restartPlaced(placed));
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
    connected: () => connection?.open() ?? false,
    changed,
  });
  const idleCopies = new IdleCopies(copies, (directory) => agentSessions.runsIn(directory), (agentSession) => agentSessions.holdsProcess(agentSession), changed);
  const signIns = new SignIns(house, agents, calls);
  const update = new KitUpdate(calls);
  takeUnservedRelease((release) => logged(update.takeRefused(release)));
  removeInputs();
  const scripts = new Scripts(calls, (oneWayCall) => connection?.send(oneWayCall) ?? false, copies, waits);
  running = { agentSessions, agents, calls, stop };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      recordPlannedRestart();
      void stop(() => {
        removeInputs();
        process.kill(process.pid, signal);
      });
    });
  }
  const unenrolled = () => {
    if (!enrolled()) void stop(() => process.exit(1));
  };
  watch(kitHome(), unenrolled);
  unenrolled();

  await house
    .deliver('kits/report-restart', { ...(planned ? { planned } : {}), ...(restartEnded.waits.length > 0 ? { waits: restartEnded.waits } : {}) })
    .then(() => restartEnded.forget())
    .catch(report);
  logged(agents.refresh());
  agents.updateHarnesses();
  connection = holdConnection({
    opened: () => {
      agentSessions.opened();
      waits.opened();
      scripts.connected();
      changed();
      logged(copies.connected());
      void placeSkills();
    },
    closed: () => scripts.disconnected(),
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
