import type { AnyMessage } from '@agentclientprotocol/sdk';
import type { Message } from './events.ts';

export type Events = (message: Message) => Promise<void> | null;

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
  return message.id !== undefined || (message.method !== 'session/update' && !message.method!.startsWith('_'));
}
