import type { AnyMessage, CreateElicitationRequest } from '@agentclientprotocol/sdk';
import { setImmediate as settled } from 'node:timers/promises';
import { readAt } from './clock.ts';
import type { Message } from './events.ts';
import type { HeldProcess, OwnEntry } from './held-process.ts';
import type { Entry } from './holder-interface.ts';
import { connectionTakes, type Events, type HarnessStream, type MessageStream } from './messages.ts';
import { asksSecret } from './secret-input.ts';

type Fields = Record<string, any>;

type Passing = (message: Message) => Promise<void> | void;

interface Channel extends MessageStream {
  pass: Passing;
  act(entry: Entry, pass: Passing): Promise<void> | void;
  gone(pass: Passing): Promise<void>;
}

function messageIn(line: string): Message | null {
  try {
    return JSON.parse(line) as Message;
  } catch {
    process.stderr.write('kit: a harness wrote a line that is no message\n');
    return null;
  }
}

function channel(held: HeldProcess, events: Events, harness: HarnessStream, request: (message: Message) => void): Channel {
  const secrets = new Set<unknown>();
  const behind: Message[] = [];
  let waits = false;
  let released: (() => Promise<void> | void) | null = null;
  let open: ReadableStreamDefaultController<AnyMessage> | null = null;
  const pass: Passing = (message) => {
    if (message.method === 'elicitation/create' && asksSecret(message.params as CreateElicitationRequest)) secrets.add(message.id);
    open?.enqueue(message as AnyMessage);
    return message.id === undefined ? undefined : settled();
  };
  const said = (message: Message, passing: Passing): Promise<void> | void => {
    if (waits) return void behind.push(message);
    const applied = events(message);
    const taken = () => (connectionTakes(message) ? passing(message) : undefined);
    if (applied === null) return taken();
    waits = true;
    applied.then(
      () => (released = taken),
      (error: Error) => (released = () => Promise.reject(error)),
    );
  };
  const caughtUp = async (passing: Passing) => {
    await settled();
    if (released === null) return;
    const taken = released;
    released = null;
    waits = false;
    await taken();
    while (!waits && behind.length > 0) await said(behind.shift()!, passing);
  };
  const gone = async (passing: Passing) => {
    if (!waits) return;
    harness.streamLost();
    await caughtUp(passing);
  };
  return {
    readable: new ReadableStream({
      start: (controller) => {
        open = controller;
      },
      cancel: () => {
        open = null;
      },
    }),
    writable: new WritableStream({
      write: (sent) => {
        const message = sent as Message;
        if (message.method === undefined) held.write(message, secrets.delete(message.id));
        else request(message);
      },
    }),
    pass,
    act: ({ kind, text }, passing) => {
      if (kind === '<') {
        const message = messageIn(text);
        return message === null ? undefined : said(message, passing);
      }
      if (kind === 'x') return gone(passing);
      if (kind === 'o') harness.streamOpened();
      if (kind === '(') harness.streamed(text);
      if (kind === 'c') harness.streamLost();
      return waits ? caughtUp(passing) : undefined;
    },
    gone,
  };
}

export function heldStream(held: HeldProcess, events: Events, harness: HarnessStream): MessageStream {
  const { pass, act, gone, ...stream } = channel(held, events, harness, (message) => held.write(message));
  harness.asks((message) => held.ask(message));
  held.read(
    (entry) => act(entry, pass),
    (error) => {
      process.stderr.write(`kit: ${error.message}\n`);
      held.kill();
    },
    () => gone(pass),
  );
  return stream;
}

export interface Repeat {
  note(note: Fields): void;
  request(method: string, params: Fields): void;
  answered(method: string, params: Fields, answer: Message & { error?: unknown }): void;
  asked(method: string, params: Fields): void;
}

interface TakenOver {
  stream(events: Events): MessageStream;
  repeated: Promise<void>;
  goOn(): Promise<void>;
}

interface Asked {
  method: string;
  params: Fields;
  made?: unknown;
}

export function takenOver(held: HeldProcess, own: OwnEntry[], logged: number, position: number, repeat: Repeat, harness: HarnessStream, live: Promise<unknown>): TakenOver {
  const prefix = `kit-${position}-`;
  const closed = new Set(own.flatMap((one) => ('message' in one && one.message.method === undefined ? [one.message.id] : [])));
  const open = new Map<unknown, Asked>();
  const made: Message[] = [];
  const repeated = Promise.withResolvers<void>();
  const goingOn = Promise.withResolvers<void>();
  const caughtUp = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  let repeating = true;
  let read = false;
  let abandoned = false;

  failed.promise.catch(() => undefined);
  void held.ended.then((cause) => {
    abandoned = !read;
    failed.reject(new Error(cause));
  });

  const send = (message: Message) => held.write(message.id === undefined ? message : { ...message, id: `${prefix}${String(message.id)}` });

  const paired = (asked: Asked): boolean => {
    const at = made.findIndex(({ method }) => method === asked.method);
    if (at === -1) return false;
    asked.made = made.splice(at, 1)[0]!.id;
    return true;
  };

  const repeatOwn = async (at: number) => {
    while (own[0] !== undefined && own[0].acted <= at) {
      const one = own.shift()!;
      if ('note' in one) {
        repeat.note(one.note);
        continue;
      }
      const { id, method, params = {} } = one.message;
      if (method === undefined) continue;
      const asked: Asked = { method, params };
      if (id !== undefined) open.set(id, asked);
      if (id !== undefined && paired(asked)) continue;
      repeat.request(method, params);
      await settled();
      if (id !== undefined) paired(asked);
    }
  };

  const stream = (events: Events): MessageStream => {
    const { pass, act, gone, ...ends } = channel(held, events, harness, (message) => (repeating ? void made.push(message) : send(message)));
    const passing: Passing = (message) => {
      const { id, method } = message;
      if (method !== undefined) return closed.has(id) ? repeat.asked(method, message.params ?? {}) : pass(message);
      if (typeof id === 'string' && id.startsWith(prefix)) return pass({ ...message, id: Number(id.slice(prefix.length)) });
      const asked = open.get(id);
      open.delete(id);
      if (asked === undefined) return;
      if (asked.made !== undefined) return pass({ ...message, id: asked.made });
      repeat.answered(asked.method, asked.params, message);
      return settled();
    };
    held.read(
      async (entry, at) => {
        if (at > logged) await live;
        if (abandoned) return;
        if (at > logged) return act(entry, passing);
        readAt(entry.time);
        try {
          if (repeating) await repeatOwn(at - 1);
          await act(entry, passing);
          if (at === position) {
            await repeatOwn(at);
            readAt(null);
            repeated.resolve();
            await goingOn.promise;
            repeating = false;
            for (const message of made.splice(0)) send(message);
            harness.asks((message) => held.ask(message));
          }
        } finally {
          readAt(null);
        }
        if (at !== logged) return;
        read = true;
        caughtUp.resolve();
      },
      (error) => {
        process.stderr.write(`kit: ${error.message}\n`);
        failed.reject(error);
        held.kill();
      },
      async () => (read ? gone(passing) : undefined),
    );
    return ends;
  };

  return {
    stream,
    repeated: Promise.race([repeated.promise, failed.promise]),
    goOn: () => {
      goingOn.resolve();
      return Promise.race([caughtUp.promise, failed.promise]);
    },
  };
}
