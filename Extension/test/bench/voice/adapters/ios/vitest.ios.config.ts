import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Voice bench only (see README.md in the voice folder). Vitest is just the loader here: it is one long run, one app at a time.
export default defineConfig({
  resolve: { alias: { '@': resolve(import.meta.dirname, '../../../../../src') } },
  test: {
    root: import.meta.dirname,
    include: ['fake-run.voice.ts'],
    environment: 'node',
    testTimeout: 6 * 60 * 60_000,
    retry: 0
  }
});
