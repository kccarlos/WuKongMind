import { defineConfig } from 'playwright/test';

// The paid voice trial. Never start it directly: run.ts checks the arguments and the plan first.
export default defineConfig({
  testDir: '.',
  testMatch: /trial\.voice\.ts/,
  timeout: 0,
  workers: 1,
  retries: 0,
  outputDir: '../../../../test-results/voice-bench-output',
  reporter: [['line']],
  use: { trace: 'off', screenshot: 'off', actionTimeout: 15_000 }
});
