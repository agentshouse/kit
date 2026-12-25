import type { Job, Turn, TurnBackground } from '@agentshouse/session-content';
import { expect } from 'vitest';
import { until, type Received } from './double.ts';
import { emit, type Hosted } from './environment.ts';
import { ended } from './holders.ts';

export const AT = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

export async function ends(hosted: Hosted, count: number): Promise<Received[]> {
  return until(() => (ended(hosted).length === count ? ended(hosted) : undefined));
}

export function contentOf(received: Received): Turn {
  return (received.body as { content: Turn }).content;
}

export function jobsAfter(received: Received): readonly Job[] {
  return (received.body as { content: TurnBackground }).content.jobs ?? [];
}

export function update(update: Record<string, unknown>, session?: string): string {
  return emit('session/update', { update }, session);
}

export function grokNotified(update: Record<string, unknown>): string {
  return emit('_x.ai/session_notification', { update });
}

export const ALONE = { stop: 'alone' } as const;

export function spawned(id: string, fields: Record<string, unknown> = {}, session?: string): string {
  return update({ sessionUpdate: 'async_task_spawned', asyncTaskId: id, name: id, taskType: 'shell', canStop: true, ...fields }, session);
}

export function jobEnds(id: string, state: string, session?: string): string {
  return update({ sessionUpdate: 'async_task_state_update', asyncTaskId: id, state }, session);
}

export function job(key: string, kind: Job['kind'], state: Job['state'], told: Record<string, unknown> = {}): Job {
  return { key, kind, started: AT, ...told, state, ...(state === 'running' ? {} : { ended: AT }) } as Job;
}

export function everythingSent(hosted: Hosted): string {
  return JSON.stringify([hosted.house.requests.map(({ body }) => body), hosted.house.connections.map(({ oneWayCalls }) => oneWayCalls)]);
}

export function shell(id: string, rawInput: Record<string, unknown>): string {
  return update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Terminal', kind: 'execute', status: 'pending', rawInput, _meta: { claudeCode: { toolName: 'Bash' } } });
}
