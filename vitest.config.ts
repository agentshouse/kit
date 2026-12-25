import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['test/guard.ts', 'test/part.ts'],
    exclude: [...configDefaults.exclude, '.claude/**', 'tmp/**', 'test/*.root.spec.ts'],
    // A spec starts real Kit and double processes, several in a row, so it gets thirty seconds before it counts as hung.
    testTimeout: 30_000,
  },
});
