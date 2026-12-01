import { defineConfig } from 'playwright/test';

export default defineConfig({
  testDir: './test/e2e',
  timeout: 60_000,
  expect: {
    timeout: 10_000
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  outputDir: './test-results',
  reporter: [['list']],
  use: {
    channel: 'chromium',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000
  },
  projects: [
    {
      name: 'smoke',
      testMatch: /tier0-smoke\/.*\.spec\.ts/
    },
    {
      name: 'tier1',
      testMatch: /tier1-features\/.*\.spec\.ts/
    },
    {
      name: 'tier2',
      testMatch: /tier2-boundaries\/.*\.spec\.ts/
    },
    {
      name: 'tier3',
      testMatch: /tier3-combinations\/.*\.spec\.ts/
    },
    {
      name: 'tier4',
      testMatch: /tier4-workloads\/.*\.spec\.ts/,
      timeout: 90_000
    }
  ]
});
