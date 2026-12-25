import {
  KIT_WIRE,
  KIT_WIRE_HEADER,
  type KitActAnswer,
  type KitActName,
  type KitActRequest,
  kitActRoute,
  type KitDoorAct,
} from '@agentshouse/kit-wire';
import { setTimeout as delay } from 'node:timers/promises';
import { signInAgain } from './end.ts';
import { carried, doubled, holding, resent, Superseded } from './hold.ts';
import { readEnrolment } from './home.ts';
import { namedWait, retryable } from './refusals.ts';
import { endUnserved } from './wire.ts';

export class HouseRefusal extends Error {
  readonly status: number;
  readonly text: string;

  constructor(path: string, status: number, text: string) {
    super(`House refused ${path} with ${status}: ${text}`);
    this.status = status;
    this.text = text;
  }
}

export function finalRefusal(error: unknown): error is HouseRefusal {
  return error instanceof HouseRefusal && retryable(error.text) === false;
}

export function retryDelay(attempt: number): number {
  // Full jitter, doubling from one second to a 30-second cap, spreads the Kit processes one outage dropped and retries within half a minute of House's return.
  return Math.random() * doubled(1000, attempt, 30_000);
}

export function resendDelay(error: unknown, attempt: number): number {
  return (error instanceof HouseRefusal ? namedWait(error.text) : null) ?? (holding() ? 0 : retryDelay(attempt));
}

export async function retrying<T>(
  sent: () => Promise<T>,
  signal?: AbortSignal,
  pause: (attempt: number, refusal: HouseRefusal) => number = (attempt, refusal) => resendDelay(refusal, attempt),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let refusal: HouseRefusal;
    try {
      return await sent();
    } catch (error) {
      if (!(error instanceof HouseRefusal) || retryable(error.text) !== true) throw error;
      refusal = error;
    }
    // A request House refused as retryable is sent again after the caller's pause: the wait House names, else the jittered curve, unless the caller names its own.
    await delay(pause(attempt, refusal), undefined, { signal });
  }
}

export async function post<T>(
  house: string,
  path: string,
  body: unknown,
  credential?: string,
  signal?: AbortSignal,
  current?: () => boolean,
): Promise<T> {
  const answer = await carried(
    new URL(path, house),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [KIT_WIRE_HEADER]: KIT_WIRE,
        ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }),
      },
      body: JSON.stringify(body),
      signal,
    },
    current,
  );
  const text = await answer.text();
  if (!answer.ok) endUnserved(text);
  if (!answer.ok) throw new HouseRefusal(path, answer.status, text);
  return JSON.parse(text) as T;
}

export function kitAct<Name extends KitActName>(
  house: string,
  act: Name,
  request: KitActRequest<Name>,
  credential: string,
  signal?: AbortSignal,
): Promise<KitActAnswer<Name>> {
  const { path, body } = routed(act, request);
  return post(house, path, body, credential, signal);
}

function routed(act: KitActName, request: object): { path: string; body: object } {
  const { path, op } = kitActRoute(act);
  return { path, body: op === null ? request : { op, ...request } };
}

export interface House {
  act<Name extends KitActName>(act: Name, request: KitActRequest<Name>, signal?: AbortSignal): Promise<KitActAnswer<Name>>;
  door<T>(act: KitDoorAct, body: object, signal?: AbortSignal): Promise<T>;
  deliver<Name extends KitActName>(act: Name, request: KitActRequest<Name>, current?: () => boolean, failed?: (error: unknown) => void, withdrawn?: AbortSignal): Promise<KitActAnswer<Name>>;
  once<Name extends KitActName>(act: Name, request: KitActRequest<Name>, signal?: AbortSignal): Promise<KitActAnswer<Name>>;
}

async function enrolledPost<T>(path: string, body: unknown, signal?: AbortSignal, current?: () => boolean): Promise<T> {
  const { house, credential } = (await readEnrolment())!;
  try {
    return await post<T>(house, path, body, credential, signal, current);
  } catch (error) {
    if (error instanceof HouseRefusal && error.status === 401) await signInAgain(credential);
    throw error;
  }
}

function answeredPost<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return resent(`${path} did not reach House`, () => enrolledPost<T>(path, body, signal), signal);
}

export const house: House = {
  act: (act, request, signal) => {
    const { path, body } = routed(act, request);
    return answeredPost(path, body, signal);
  },
  door: (act, body, signal) => answeredPost(`/kit/door/${act}`, body, signal),
  deliver: async (act, request, current = () => true, failed, withdrawn) => {
    const { path, body } = routed(act, request);
    for (let attempt = 0; ; attempt++) {
      try {
        return await enrolledPost(path, body, undefined, current);
      } catch (error) {
        if (finalRefusal(error) || error instanceof Superseded) throw error;
        process.stderr.write(`kit: ${path} did not reach House: ${(error as Error).message}\n`);
        failed?.(error);
        // A delivery House did not take is sent again after the wait House names, else on the jittered curve, for as long as it is still current.
        await delay(resendDelay(error, attempt), undefined, { signal: withdrawn }).catch(() => undefined);
        if (!current()) throw error;
      }
    }
  },
  once: (act, request, signal) => {
    const { path, body } = routed(act, request);
    return enrolledPost(path, body, signal);
  },
};

export async function hold<Name extends KitActName>(
  house: House,
  act: Name,
  request: KitActRequest<Name>,
  again: (answer: KitActAnswer<Name>) => boolean,
  waiting: () => boolean,
  signal?: AbortSignal,
): Promise<KitActAnswer<Name> | null> {
  for (let failures = 0; waiting(); ) {
    try {
      const answer = await house.once(act, request, signal);
      if (!again(answer)) return answer;
      failures = 0;
    } catch (error) {
      if (signal?.aborted || finalRefusal(error)) throw error;
      process.stderr.write(`kit: ${error instanceof Error ? error.message : String(error)}\n`);
      // An ask that did not reach House is asked again after the wait House names, else on the jittered curve, for as long as its asker still waits.
      await delay(resendDelay(error, failures++), undefined, { signal });
    }
  }
  return null;
}
