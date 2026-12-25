import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: '/tmp/vitest',
  test: {
    fsModuleCachePath: '/tmp/vitest-modules',
    setupFiles: ['test/guard.ts'],
    include: ['test/*.root.spec.ts'],
    // A spec starts real Kit and double processes, several in a row, so it gets sixty seconds before it counts as hung.
    testTimeout: 60_000,
  },
});
