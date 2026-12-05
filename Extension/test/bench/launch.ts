// Agent bench (test-only): how the CLI starts Playwright. It runs the locally installed CLI with the current Node, never
// through pnpm: in a git worktree whose node_modules links to another checkout, a pnpm call can reinstall packages and
// repoint the shared node_modules.
import { join } from 'node:path';

export type Launch = { readonly command: string; readonly args: readonly string[] } | { readonly error: string };

export function playwrightLauncher(extensionRoot: string, nodePath: string, exists: (path: string) => boolean): Launch {
  const cli = join(extensionRoot, 'node_modules', 'playwright', 'cli.js');
  if (!exists(cli)) {
    return { error: `${cli} is missing: run pnpm install in Extension/ first.` };
  }
  return { command: nodePath, args: [cli, 'test', '-c', 'test/bench/playwright.bench.config.ts'] };
}
