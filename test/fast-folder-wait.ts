import { FOLDER_WAIT_MS } from '../src/copies.ts';

const timeout = AbortSignal.timeout.bind(AbortSignal);

// A test-only Kit gives up waiting for a Room's folder after a second, so a spec sees the wait end without the five minutes.
AbortSignal.timeout = (delay: number) => timeout(delay === FOLDER_WAIT_MS ? 1_000 : delay);
