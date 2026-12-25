import type { CreateElicitationRequest } from '@agentclientprotocol/sdk';
import type { SecretCeremonyStep } from '@agentshouse/kit-wire';
import { hold, type House } from './api.ts';

interface FormProperty {
  title?: string;
  description?: string;
  _meta?: Record<string, unknown> | null;
}

export function formProperties(request: CreateElicitationRequest): Record<string, FormProperty> {
  if (request?.mode !== 'form') return {};
  return (request as { requestedSchema?: { properties?: Record<string, FormProperty> } }).requestedSchema?.properties ?? {};
}

export function asksSecret(request: CreateElicitationRequest): boolean {
  return Object.values(formProperties(request)).some((property) =>
    Object.values(property?._meta ?? {}).some(
      (meta) => typeof meta === 'object' && meta !== null && (meta as { isSecret?: unknown }).isSecret === true,
    ),
  );
}

export async function holdSecretInput(
  house: House,
  subject: string,
  steps: SecretCeremonyStep[],
  waiting: () => boolean,
  signal?: AbortSignal,
): Promise<Record<string, string> | null> {
  const held = await hold(
    house,
    'secret-inputs/await',
    { subject, steps },
    (answer) => answer.outcome === 'released' && answer.release === 'held',
    waiting,
    signal,
  ).catch(() => null);
  return held?.outcome === 'collected' ? held.content : null;
}
