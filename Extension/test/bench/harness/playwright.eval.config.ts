import { defineConfig } from 'playwright/test';

// Evaluation only: runs driver.eval.ts, which never ends on its own (see README.md in this folder).
export default defineConfig({
  testDir: '.',
  testMatch: /driver\.eval\.ts/,
  timeout: 0,
  workers: 1,
  retries: 0,
  outputDir: '../../../test-results/eval-output',
  reporter: [['list']],
  use: { channel: 'chromium', headless: true, trace: 'off' }
});
