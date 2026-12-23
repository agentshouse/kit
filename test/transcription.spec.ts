import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { asked, ATTACHMENTS, link } from './attachments.ts';
import { idOf, settle, until, type Answer, type Received } from './double.ts';
import { headOf, hostKit, lastCall, lastMessage, opened, type Hosted } from './environment.ts';
import { accountOf } from './kit.ts';

const NOTE = `${ATTACHMENTS}/note.ogg?key=k_1`;
const PLAN = `${ATTACHMENTS}/plan.pdf?key=k_2`;
const VOICE = `${ATTACHMENTS}/voice.ogg?key=k_3`;
const NOTE_SAID = 'ten dollars and fifty cents';
const VOICE_SAID = 'чудная ночь';
const TOO_LONG = 'an audio file this message links is longer than 60 minutes, so it has no text';
const INTERRUPTED = 'the chat was interrupted';
const KILLED = 'the chat was killed';

const started = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/start');
const ended = (hosted: Hosted) => hosted.turns.filter((turn) => turn.path === '/kit/turns/end');

function heard(said: Record<string, string>): (request: Received) => Answer {
  return (request) => {
    const text = said[idOf(request, 'path')];
    return { body: text === undefined ? { outcome: 'none' } : { outcome: 'transcript', text } };
  };
}

async function prompts(hosted: Hosted): Promise<Record<string, unknown>[]> {
  return (await hosted.adapterLog()).filter((entry) => entry.method === 'session/prompt');
}

async function prompted(hosted: Hosted, index: number): Promise<unknown[]> {
  const found = await until(async () => {
    const written = await prompts(hosted);
    return written.length > index ? written : undefined;
  });
  return (found[index]!.params as { prompt: unknown[] }).prompt;
}

function block(text: string): { type: 'text'; text: string } {
  return { type: 'text', text };
}

function transcribed(path: string, text: string): { type: 'text'; text: string } {
  return block(`${path}\nTranscript: ${text}`);
}

function starting(hosted: Hosted): unknown[] {
  return hosted.connection.oneWayCalls.filter((oneWayCall) => oneWayCall.type === 'starting').map((oneWayCall) => oneWayCall.step);
}

function infoReads(hosted: Hosted): unknown[] {
  return hosted.mcp.filter((received) => (received.body as { params?: { name?: string } }).params?.name === 'info');
}

function downloads(hosted: Hosted): string[] {
  return hosted.house.requests.filter((request) => request.path.startsWith('/kit-installer/')).map((request) => request.path);
}

function held(): { answer: Promise<Answer>; release(answer: Answer): void } {
  let release = (_answer: Answer): void => {};
  const answer = new Promise<Answer>((settled) => {
    release = settled;
  });
  onTestFinished(() => release({ body: { outcome: 'none' } }));
  return { answer, release };
}

async function refusedUnprompted(hosted: Hosted, call: string, reason: string): Promise<void> {
  expect(await hosted.result(call)).toEqual({ refused: reason });
  expect(await prompts(hosted)).toEqual([]);
}

it("asks House for each file a message links, one at a time in link order, then writes the text and each audio file's Room path with its Transcript line, keeping a file House answers none for as its link and reading no file", async () => {
  const hosted = await hostKit();
  const first = held();
  const answered = heard({ [NOTE]: NOTE_SAID, [VOICE]: VOICE_SAID });
  hosted.transcribed = (request) => (hosted.transcripts.length === 1 ? first.answer : answered(request));
  const text = `listen to ${link(NOTE)}, read ${link(PLAN)} and hear ${link(VOICE)}`;

  hosted.call({ kind: 'message', text, first: false });
  await until(() => hosted.transcripts[0]);
  // A second outlasts the Kit asking for a second file or writing a prompt while House still holds the first ask.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(hosted.transcripts).toHaveLength(1);
  expect(await prompts(hosted)).toEqual([]);
  first.release(answered(hosted.transcripts[0]!));

  expect(await hosted.result(lastCall())).toHaveProperty('harness_session_id');
  expect(await prompted(hosted, 0)).toEqual([block(text), transcribed(NOTE, NOTE_SAID), transcribed(VOICE, VOICE_SAID)]);
  expect(asked(hosted)).toEqual([NOTE, PLAN, VOICE].map((path) => ['agent-session-1', lastMessage(), path]));
  expect(infoReads(hosted)).toEqual([]);
  expect(hosted.store.requests).toEqual([]);
  expect(await readdir(hosted.agentFolder)).toEqual([]);
});

it('asks House once for a file the message links twice', async () => {
  const hosted = await hostKit();
  hosted.transcribed = heard({ [NOTE]: NOTE_SAID });
  const text = `twice ${link(NOTE)} and ${link(NOTE)}`;

  hosted.call({ kind: 'message', text, first: false });

  expect(await prompted(hosted, 0)).toEqual([block(text), transcribed(NOTE, NOTE_SAID)]);
  expect(asked(hosted)).toEqual([['agent-session-1', lastMessage(), NOTE]]);
});

it("writes a first message as what House sent for it, then the primer it carries, then its text and its audio's transcripts, asking nothing for a link of the primer", async () => {
  const hosted = await hostKit();
  hosted.transcribed = heard({ [NOTE]: NOTE_SAID, [VOICE]: VOICE_SAID });
  const recent = `Earlier in this Session, the owner sent ${link(VOICE)}`;
  const text = `listen ${link(NOTE)}`;

  hosted.call({ kind: 'message', text, recent, first: true, head: headOf('Writer') });

  expect(await prompted(hosted, 0)).toEqual([block(headOf('Writer')), block(recent), block(text), transcribed(NOTE, NOTE_SAID)]);
  expect(asked(hosted)).toEqual([['agent-session-1', lastMessage(), NOTE]]);
});

it('asks House again at once each time it releases an ask, and writes the transcript it then answers', async () => {
  const hosted = await hostKit();
  hosted.transcribed = () => ({ body: hosted.transcripts.length < 3 ? { outcome: 'released' } : { outcome: 'transcript', text: NOTE_SAID } });
  const text = `listen ${link(NOTE)}`;

  hosted.call({ kind: 'message', text, first: false });

  expect(await prompted(hosted, 0)).toEqual([block(text), transcribed(NOTE, NOTE_SAID)]);
  expect(asked(hosted)).toEqual([NOTE, NOTE, NOTE].map((path) => ['agent-session-1', lastMessage(), path]));
});

it('asks House again for a file whose ask did not reach House, and writes the transcript it then answers', async () => {
  const hosted = await hostKit();
  hosted.transcribed = () => (hosted.transcripts.length === 1 ? { drop: true } : { body: { outcome: 'transcript', text: NOTE_SAID } });
  const text = `listen ${link(NOTE)}`;

  hosted.call({ kind: 'message', text, first: false });

  expect(await prompted(hosted, 0)).toEqual([block(text), transcribed(NOTE, NOTE_SAID)]);
  expect(asked(hosted)).toEqual([NOTE, NOTE].map((path) => ['agent-session-1', lastMessage(), path]));
});

it("refuses a message as not started with House's cause, keeping no transcript it answered before and asking nothing after it", async () => {
  const hosted = await hostKit();
  hosted.transcribed = (request) =>
    idOf(request, 'path') === PLAN ? { body: { outcome: 'refused', cause: TOO_LONG } } : { body: { outcome: 'transcript', text: NOTE_SAID } };

  hosted.call({ kind: 'message', text: `listen ${link(NOTE)}, ${link(PLAN)} and ${link(VOICE)}`, first: false });

  await refusedUnprompted(hosted, lastCall(), TOO_LONG);
  expect(asked(hosted)).toEqual([NOTE, PLAN].map((path) => ['agent-session-1', lastMessage(), path]));
});

it.each([
  ['no longer holding the Session', 404, 'session_not_found', 'this chat is gone; start a new one'],
  ['the Session of an Agent its owner deleted', 409, 'session_historical', 'the Agent was deleted'],
])('refuses a message whose ask House refuses as %s', async (_case, status, code, reason) => {
  const hosted = await hostKit();
  hosted.transcribed = () => ({ status, body: { error: { code, retryable: false } } });

  hosted.call({ kind: 'message', text: `listen ${link(NOTE)}`, first: false });

  await refusedUnprompted(hosted, lastCall(), reason);
  expect(hosted.transcripts).toHaveLength(1);
});

it("sends the transcription step while House holds a message's ask, then the session's start, then its end", async () => {
  const hosted = await hostKit();
  const ask = held();
  hosted.transcribed = () => ask.answer;
  await writeFile(join(hosted.home, 'hold-new'), '');

  hosted.call({ kind: 'message', text: `listen ${link(NOTE)}`, first: true });

  await until(() => starting(hosted).length > 0);
  expect(starting(hosted)).toEqual(['transcription']);
  ask.release({ body: { outcome: 'transcript', text: NOTE_SAID } });
  await until(() => starting(hosted).length > 1);
  expect(starting(hosted)).toEqual(['transcription', 'harness_session']);
  await rm(join(hosted.home, 'hold-new'));
  expect(await hosted.result(lastCall())).toHaveProperty('harness_session_id');
  await until(() => starting(hosted).length > 2);
  expect(starting(hosted)).toEqual(['transcription', 'harness_session', null]);
});

it('reports no idle while a message waits on House for its transcripts through several releases, and reports idle once its Result is returned', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  await until(() => hosted.idles[1]);
  const idled = hosted.idles.length;
  hosted.transcribed = async () => {
    // A second before each answer outlasts the Kit's reaction, so an idle report it sent while waiting would reach House before the next ask.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return { body: hosted.transcripts.length < 4 ? { outcome: 'released' } : { outcome: 'transcript', text: NOTE_SAID } };
  };

  hosted.call({ kind: 'message', text: `listen ${link(NOTE)}`, first: false });
  const message = lastCall();

  await until(() => hosted.transcripts.length === 4);
  expect(hosted.idles).toHaveLength(idled);
  await hosted.result(message);
  const idle = await until(() => hosted.idles[idled]);
  const returned = hosted.house.requests.findIndex((request) => request.path === '/kit/kit-calls/results/return' && idOf(request, 'call') === message);
  expect(hosted.house.requests.indexOf(idle)).toBeGreaterThan(returned);
});

it('ends its wait on House on an interrupt, refuses its message and writes no prompt for it, asking nothing more', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@wait', first: false });
  const turn = idOf(await until(() => started(hosted)[0]), 'turn');
  hosted.transcribed = () => held().answer;
  hosted.call({ kind: 'message', text: `@say heard ${link(NOTE)}`, first: false });
  const message = lastCall();
  await until(() => hosted.transcripts[0]);

  hosted.call({ kind: 'interrupt', turn_id: turn });

  expect(await hosted.result(message)).toEqual({ refused: INTERRUPTED });
  await until(() => ended(hosted)[0]);
  await settle();
  expect(hosted.transcripts).toHaveLength(1);
  expect((await prompts(hosted)).map((prompt) => prompt.text)).toEqual(['@wait']);
});

it("asks House for a message's links after an interrupt whose cancel could not reach the harness", async () => {
  const hosted = await hostKit();
  hosted.transcribed = heard({ [NOTE]: NOTE_SAID });
  await opened(hosted);
  hosted.call({ kind: 'message', text: '@deaf\n@gate exit\n@exit 0', first: false });
  const turn = idOf(await until(() => started(hosted)[0]), 'turn');
  await until(async () => (await hosted.adapterLog()).some((entry) => entry.deaf === true));
  hosted.call({ kind: 'interrupt', turn_id: turn });
  await hosted.result(lastCall());
  hosted.call({ kind: 'interrupt', turn_id: turn });
  await until(() => hosted.kit.stderr().includes('EPIPE'));
  const text = `listen ${link(NOTE)}`;

  hosted.call({ kind: 'message', text, first: false });
  await writeFile(join(hosted.home, 'exit'), '');

  expect(await hosted.result(lastCall())).not.toHaveProperty('refused');
  expect(asked(hosted)).toEqual([['agent-session-1', lastMessage(), NOTE]]);
  expect(await prompted(hosted, 1)).toEqual([block(text), transcribed(NOTE, NOTE_SAID)]);
});

it('ends its wait on House on a kill and refuses its message', async () => {
  const hosted = await hostKit();
  await opened(hosted);
  hosted.transcribed = () => held().answer;
  hosted.call({ kind: 'message', text: `listen ${link(NOTE)}`, first: false });
  const message = lastCall();
  await until(() => hosted.transcripts[0]);

  hosted.call({ kind: 'kill' });

  await refusedUnprompted(hosted, message, KILLED);
  await settle();
  expect(hosted.transcripts).toHaveLength(1);
});

it('downloads no speech engine, decoder or model, at its start or for an audio file a message links', async () => {
  const hosted = await hostKit();
  hosted.transcribed = heard({ [NOTE]: NOTE_SAID });

  hosted.call({ kind: 'message', text: `listen ${link(NOTE)}`, first: false });

  expect(await hosted.result(lastCall())).toHaveProperty('harness_session_id');
  expect(downloads(hosted)).toEqual([]);
  expect(existsSync(join(hosted.home, 'transcription'))).toBe(false);
});

it("deletes the folder in Kit home an earlier release's speech engine and model lived in at its first start, and nothing else", async () => {
  const hosted = await hostKit([{}], {
    prepare: async (home) => {
      await mkdir(join(home, 'transcription'));
      await writeFile(join(home, 'transcription', 'ggml-parakeet-tdt-0.6b-v3-q4_k.bin'), "an earlier release's model");
      await mkdir(join(accountOf(home), 'transcription'));
      await writeFile(join(accountOf(home), 'transcription', 'notes.md'), 'my own notes\n');
    },
  });

  expect(existsSync(join(hosted.home, 'transcription'))).toBe(false);
  expect(await readFile(join(accountOf(hosted.home), 'transcription', 'notes.md'), 'utf8')).toBe('my own notes\n');
  expect(downloads(hosted)).toEqual([]);
});
