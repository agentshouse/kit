import type { AnyMessage } from '@agentclientprotocol/sdk';
import type { Message } from './events.ts';

export type Events = (message: Message) => Promise<void> | null;

export type Unread = (message: Message | null, error: unknown) => void;

function kindOf(message: Message | null): string {
  if (typeof message?.method !== 'string') return 'an answer';
  const inner: unknown = message.params?.update?.sessionUpdate ?? message.params?.message?.subtype ?? message.params?.message?.type;
  return typeof inner === 'string' ? `${message.method} ${inner}` : message.method;
}

function thrownAt(error: unknown): string {
  if (!(error instanceof Error)) return 'an error';
  const at = error.stack?.split('\n').find((line) => line.startsWith('    at '));
  return `${error.name}${at === undefined ? '' : ` ${at.trim()}`}`;
}

// Never the line or the error's message: both can hold what the AI or a person wrote.
export function skipping(program: string): Unread {
  const skipped = new Set<string>();
  return (message, error) => {
    const kind = kindOf(message);
    if (skipped.has(kind)) return;
    skipped.add(kind);
    process.stderr.write(`kit: skipped a line of ${program} it could not read (${kind}): ${thrownAt(error)}\n`);
  };
}

export interface HarnessStream {
  streamOpened(): void;
  streamed(line: string): void;
  streamLost(): void;
  asks(write: (message: object) => void): void;
}

export interface MessageStream {
  readable: ReadableStream<AnyMessage>;
  writable: WritableStream<AnyMessage>;
}

export function connectionTakes(message: Message): boolean {
  return message.id !== undefined || (typeof message.method === 'string' && message.method !== 'session/update' && !message.method.startsWith('_'));
}
