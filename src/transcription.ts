import type { KitActRequest, TranscriptMade } from '@agentshouse/kit-wire';
import { setTimeout as delay } from 'node:timers/promises';
import { finalRefusal, resendDelay, type House } from './api.ts';

export type Made = Exclude<TranscriptMade, { outcome: 'released' }>;

export async function holdTranscript(house: House, linked: KitActRequest<'agent_update.transcript_make'>, signal: AbortSignal): Promise<Made> {
  for (let failures = 0; ; ) {
    try {
      const made = await house.act('agent_update.transcript_make', linked, signal);
      if (made.outcome !== 'released') return made;
      failures = 0;
    } catch (error) {
      if (signal.aborted || finalRefusal(error)) throw error;
      process.stderr.write(`kit: ${error instanceof Error ? error.message : String(error)}\n`);
      // An ask that did not reach House is asked again after the wait House names, else on the jittered curve, for as long as its message waits.
      await delay(resendDelay(error, failures++), undefined, { signal });
    }
  }
}
