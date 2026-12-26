import { defineConfig } from 'playwright/test';

// Voice bench only (see README.md in the voice folder). Kept out of playwright.config.ts, so tier0-4 are unchanged.
// The runs take real time (people talk), so three go side by side; each has its own browser, profile and ports.
export default defineConfig({
  testDir: '.',
  testMatch: /fake-run\.voice\.ts/,
  timeout: 180_000,
  workers: 3,
  retries: 0,
  fullyParallel: true,
  globalSetup: './fake-around.ts',
  outputDir: '../../../../../test-results/voice-bench-output',
  reporter: [['list']],
  use: { trace: 'off', screenshot: 'off', actionTimeout: 15_000 },
  projects: [
    { name: 'audio', grep: /@audio/ },
    { name: 'tasks', grep: /@task/, dependencies: ['audio'] }
  ]
});
