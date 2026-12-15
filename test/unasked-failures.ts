import { HARNESSES } from '../src/harnesses.ts';

HARNESSES['codex-acp']!.air = HARNESSES['codex-acp']!.air.filter((capability) => capability !== 'sessionFailure');
