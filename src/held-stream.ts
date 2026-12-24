import type { AnyMessage, CreateElicitationRequest } from '@agentclientprotocol/sdk';
import { setImmediate as settled } from 'node:timers/promises';
import { readAt } from './clock.ts';
import type { Message } from './events.ts';
import type { HeldProcess, OwnEntry } from './held-process.ts';
import { connectionTakes, type Events, type MessageStream } from './messages.ts';
import { asksSecret } from './secret-input.ts';

type Fields = Record<string, any>;

interface Channel extends MessageStream {
  pass(message: Message): Promise<void> | void;
  act(message: Message, pass: (message: Message) => Promise<void> | void): Promise<void> | void;
}

function messageIn(line: string): Message | null {
  try {
    return JSON.parse(line) as Message;
  } catch {
    process.stderr.write('kit: a harness wrote a line that is no message\n');
    return null;
  }
}

function channel(held: HeldProcess, events: Events, request: (message: Message) => void): Channel {
  const secrets = new Set<unknown>();
  let open: ReadableStreamDefaultController<AnyMessage> | null = null;
  const pass = (message: Message) => {
    if (message.method === 'elicitation/create' && asksSecret(message.params as CreateElicitationRequest)) secrets.add(message.id);
    open?.enqueue(message as AnyMessage);
    return message.id === undefined ? undefined : settled();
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
    act: (message, passing) => {
      const applied = events(message);
      const taken = () => (connectionTakes(message) ? passing(message) : undefined);
      return applied === null ? taken() : applied.then(taken);
    },
  };
}

export function heldStream(held: HeldProcess, events: Events): MessageStream {
  const { pass, act, ...stream } = channel(held, events, (message) => held.write(message));
  held.read(
    ({ kind, text }) => {
      const message = kind === '<' ? messageIn(text) : null;
      return message === null ? undefined : act(message, pass);
    },
    (error) => {
      process.stderr.write(`kit: ${error.message}\n`);
      held.kill();
    },
  );
  return stream;
}

export interface Repeat {
  note(note: Fields): void;
  request(method: string, params: Fields): void;
  answered(method: string, params: Fields, answer: Message & { error?: unknown }): void;
  asked(): void;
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

export function takenOver(held: HeldProcess, own: OwnEntry[], logged: number, position: number, repeat: Repeat, live: Promise<unknown>): TakenOver {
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
    const { pass, act, ...ends } = channel(held, events, (message) => (repeating ? void made.push(message) : send(message)));
    const passing = (message: Message) => {
      const { id, method } = message;
      if (method !== undefined) return closed.has(id) ? repeat.asked() : pass(message);
      if (typeof id === 'string' && id.startsWith(prefix)) return pass({ ...message, id: Number(id.slice(prefix.length)) });
      const asked = open.get(id);
      open.delete(id);
      if (asked === undefined) return;
      return asked.made === undefined ? repeat.answered(asked.method, asked.params, message) : pass({ ...message, id: asked.made });
    };
    held.read(
      async ({ kind, time, text }, at) => {
        if (at > logged) await live;
        if (abandoned) return;
        if (at > logged) {
          const message = kind === '<' ? messageIn(text) : null;
          if (message !== null) await act(message, passing);
          return;
        }
        readAt(time);
        try {
          if (repeating) await repeatOwn(at - 1);
          const message = kind === '<' ? messageIn(text) : null;
          if (message !== null) await act(message, passing);
          if (at === position) {
            await repeatOwn(at);
            readAt(null);
            repeated.resolve();
            await goingOn.promise;
            repeating = false;
            for (const message of made.splice(0)) send(message);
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
