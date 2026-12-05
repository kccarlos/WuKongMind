import { defineConfig } from 'playwright/test';

// Agent bench only (see README.md in this folder). Kept out of playwright.config.ts, so tier0-4 and CI are unchanged.
export default defineConfig({
  testDir: '.',
  testMatch: /runner\.bench\.ts/,
  timeout: 0,
  workers: 1,
  retries: 0,
  fullyParallel: false,
  outputDir: '../../test-results/bench-output',
  reporter: [['list']],
  use: { channel: 'chromium', headless: true, trace: 'off', screenshot: 'off', actionTimeout: 15_000 }
});
