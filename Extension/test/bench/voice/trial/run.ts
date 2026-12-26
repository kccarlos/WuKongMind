// Voice bench: starts the paid trial (see README.md in the voice folder). For the owner of the keys, on their own machine.
//   1. checks the arguments and that both keys are there;
//   2. prints the plan and checks the clips, without the keys (--dry-run ends here);
//   3. builds the extension, without the keys;
//   4. runs the trial.
// Node runs this file as it is, so it may import only files that import nothing without its ending.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { playwrightLauncher } from '../../launch.ts';
import { KEY_NAMES, parseTrialArgs, type TrialOptions, withoutKeys } from './args.ts';

const EXTENSION_ROOT = resolve(import.meta.dirname, '../../../..');
const CONFIG = 'test/bench/voice/trial/playwright.trial.config.ts';

/** Runs a script with this Node and returns its exit code. */
function start(args: readonly string[], env: NodeJS.ProcessEnv): number {
  const result = spawnSync(process.execPath, [...args], { cwd: EXTENSION_ROOT, env, stdio: 'inherit' });
  return result.status ?? 1;
}

function main(): number {
  const options = parseTrialArgs(process.argv.slice(2));
  if ('error' in options) {
    console.error(options.error);
    return 2;
  }
  const missing = KEY_NAMES.filter(name => !process.env[name]?.trim());
  if (!options.dryRun && missing.length > 0) {
    console.error(
      `${missing.join(' and ')} not set. Nothing was run. Keys come from the environment only, for example with "op run"; see trial.env.example.`
    );
    return 2;
  }
  if (!options.dryRun && KEY_NAMES.some(name => process.env[name]?.startsWith('op://'))) {
    console.error(
      'A key is still a 1Password reference. Start this with "op run --env-file=... --", which puts the real one in its place.'
    );
    return 2;
  }
  const launch = playwrightLauncher(EXTENSION_ROOT, process.execPath, existsSync);
  if ('error' in launch) {
    console.error(launch.error);
    return 2;
  }
  const [cli = ''] = launch.args;
  const phase = (name: 'plan' | 'run', chosen: TrialOptions, env: NodeJS.ProcessEnv): number =>
    start([cli, 'test', '-c', CONFIG], {
      ...env,
      VOICE_TRIAL: JSON.stringify(chosen),
      VOICE_TRIAL_PHASE: name,
      // Node's fetch and WebSocket follow HTTPS_PROXY only when asked to.
      ...(process.env.HTTPS_PROXY ? { NODE_USE_ENV_PROXY: '1' } : {})
    });

  const noKeys = withoutKeys(process.env);
  const planned = phase('plan', options, noKeys);
  if (planned !== 0 || options.dryRun) {
    return planned;
  }
  const built = start([join('node_modules', 'vite', 'bin', 'vite.js'), 'build', '--emptyOutDir', '--logLevel', 'warn'], noKeys);
  return built === 0 ? phase('run', options, process.env) : built;
}

process.exitCode = main();
