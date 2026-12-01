import type { SecretCeremonyStep } from '@agentshouse/kit-wire';
import { hold, type House } from './api.ts';

export async function holdSecretInput(
  house: House,
  subject: string,
  steps: SecretCeremonyStep[],
  waiting: () => boolean,
): Promise<Record<string, string> | null> {
  const held = await hold(
    house,
    'secret-inputs/await',
    { subject, steps },
    (answer) => answer.outcome === 'released' && answer.release === 'held',
    waiting,
  ).catch(() => null);
  return held?.outcome === 'collected' ? held.content : null;
}
