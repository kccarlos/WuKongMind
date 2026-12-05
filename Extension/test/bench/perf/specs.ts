// Perf bench (test-only): the scenario's fixed sizes and the list of metrics it reports. Pure, so unit tests can
// import it without Playwright.
import type { MetricSpec } from './metrics.ts';
import { LONG_BLOCK_MS } from './pages.ts';

export type PerfConfig = 'none' | 'default' | 'developer';
export const ALL_CONFIGS: readonly PerfConfig[] = ['none', 'default', 'developer'];
export const EXTENSION_CONFIGS: readonly PerfConfig[] = ['default', 'developer'];

export const SETTLE_MS = 400;
export const BROWSE_PATHS = ['/article', '/interactive', '/labels-lab', '/scroll-lab', '/select-lab', '/bench/heavy'] as const;
/** Six pushState and two replaceState route changes. */
export const SPA_CLICKS = [
  '#nav-thread-1',
  '#nav-thread-2',
  '#nav-settings',
  '#nav-replace',
  '#nav-home',
  '#nav-thread-1',
  '#nav-replace',
  '#nav-thread-2'
];
export const SWITCHES = 6;
export const FETCHES = 40;
export const COLD_STEPS = ['navigate', 'reload', 'spa-push', 'spa-replace', 'tab-switch', 'new-tab', 'close-tab'] as const;

/** Every metric the bench can report, so medians and the table keep a stable order. */
export function metricSpecs(configs: readonly PerfConfig[]): MetricSpec[] {
  const specs: MetricSpec[] = [];
  const heartbeat = (c: PerfConfig, phase: string, what: string): void => {
    specs.push(
      { name: `${c}.${phase}.longBlocks`, kind: 'blocks', description: `Page main-thread gaps ≥ ${LONG_BLOCK_MS} ms during ${what}` },
      { name: `${c}.${phase}.blockedMs`, kind: 'ms', description: `Sum of those gaps during ${what}`, tolerance: { ratio: 1, abs: 150 } },
      {
        name: `${c}.${phase}.maxGapMs`,
        kind: 'ms',
        description: `Longest page main-thread gap during ${what}`,
        tolerance: { ratio: 1, abs: 100 }
      }
    );
  };
  if (configs.some(c => c !== 'none')) {
    specs.push({
      name: 'static.backgroundJsBytes',
      kind: 'bytes',
      description: 'Size of the worker script evaluated on every wake (manifest background.service_worker)'
    });
  }
  for (const c of configs) {
    const ext = c !== 'none';
    if (ext) {
      specs.push(
        { name: `${c}.browse.swListenerCalls`, kind: 'count', description: 'Extension listener calls in the worker while loading 6 pages' },
        { name: `${c}.browse.contentMessages`, kind: 'count', description: 'Runtime messages from content scripts while loading 6 pages' },
        { name: `${c}.spa.swListenerCalls`, kind: 'count', description: 'Worker listener calls during 8 SPA route changes' },
        { name: `${c}.spa.contentMessages`, kind: 'count', description: 'Content-script messages during 8 SPA route changes' },
        {
          name: `${c}.tabs.swListenerCalls`,
          kind: 'count',
          description: `Worker listener calls during ${SWITCHES} tab switches, no side panel`
        },
        { name: `${c}.panel.sidepanelMessagesPerSwitch`, kind: 'count', description: 'Side panel → worker messages per tab switch' },
        {
          name: `${c}.panel.swListenerCallsPerSwitch`,
          kind: 'count',
          description: 'Worker listener calls per tab switch with the side panel open'
        },
        { name: `${c}.agent.contentMessages`, kind: 'count', description: 'Content-script messages during one agent turn with read_page' }
      );
    }
    heartbeat(c, 'browse', 'the 6 page loads');
    heartbeat(c, 'fetch', `a burst of ${FETCHES} fetch calls with 60 KB JSON replies`);
    heartbeat(c, 'spa', 'the SPA route changes');
    heartbeat(c, 'agent', ext ? 'the agent turn with read_page on the heavy page' : 'the same window on the heavy page');
    if (ext) {
      specs.push(
        {
          name: `${c}.cold.wakes`,
          kind: 'count',
          description: `Service-worker starts caused by ${COLD_STEPS.length} ordinary steps (worker stopped before each)`
        },
        {
          name: `${c}.cold.scriptStartMs`,
          kind: 'ms',
          description: 'Worker start to first line of the worker script (start, fetch, compile), median of the wakes'
        },
        {
          name: `${c}.cold.topLevelEvalMs`,
          kind: 'ms',
          description: 'Top-level evaluation of the worker script on a wake, median (the core loads later, inside a listener)',
          tolerance: { ratio: 1, abs: 25 }
        },
        { name: `${c}.cold.heapAfterWakeBytes`, kind: 'bytes', description: 'Worker JS heap 1 s after a wake, after GC, median' },
        { name: `${c}.warm.heapBytes`, kind: 'bytes', description: 'Worker JS heap after the warm phases, after GC' }
      );
    }
  }
  return specs;
}
