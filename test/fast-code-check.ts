import { CODE_CHECK_MS } from '../src/sign-in.ts';

const timeout = AbortSignal.timeout.bind(AbortSignal);

// A test-only Kit ends a login that answers nothing to its code after a second, so the spec sees the end a person sees after a minute.
AbortSignal.timeout = (delay: number) => timeout(delay === CODE_CHECK_MS ? 1_000 : delay);
