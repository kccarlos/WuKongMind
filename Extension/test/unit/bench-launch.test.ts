import { describe, expect, it } from 'vitest';
import { playwrightLauncher } from '../bench/launch.ts';

describe('playwrightLauncher', () => {
  it('runs the local Playwright CLI with this Node, never pnpm', () => {
    const launch = playwrightLauncher('/repo/Extension', '/usr/bin/node', () => true);
    expect(launch).toEqual({
      command: '/usr/bin/node',
      args: ['/repo/Extension/node_modules/playwright/cli.js', 'test', '-c', 'test/bench/playwright.bench.config.ts']
    });
    expect(JSON.stringify(launch)).not.toContain('pnpm');
  });

  it('says what to do when Playwright is not installed', () => {
    const launch = playwrightLauncher('/repo/Extension', '/usr/bin/node', () => false);
    expect('error' in launch && launch.error).toMatch(/node_modules\/playwright\/cli\.js.*pnpm install/);
  });
});
