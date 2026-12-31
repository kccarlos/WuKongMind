// Voice bench: starts and stops the app in a simulator that is already running with the app installed
// (scripts/voice-bench-ios-cloud.sh does both).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Simulator {
  /** Starts the app anew, connected to this address. A run before it leaves nothing behind: the app saves nothing. */
  launch(address: string): Promise<void>;
  terminate(): Promise<void>;
}

export function simulator(udid: string, bundleId: string): Simulator {
  const simctl = (...args: string[]): Promise<unknown> => run('xcrun', ['simctl', ...args], { timeout: 120_000 });
  return {
    launch: async address => void (await simctl('launch', '--terminate-running-process', udid, bundleId, '-dc-voice-bench', address)),
    terminate: async () => void (await simctl('terminate', udid, bundleId).catch(() => undefined))
  };
}
