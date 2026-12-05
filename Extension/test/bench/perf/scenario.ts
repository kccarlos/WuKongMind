// Perf bench (test-only): one run of the browsing scenario in one configuration, returning flat metric values.
//
// Configurations: `none` (Chromium without the extension: the heartbeat baseline), `default` (the extension as
// installed, set up with a mock model) and `developer` (the same with Developer Mode on, which registers the MAIN-world
// network hook on every page).
//
// Phases, in order, all on the mock web server (test/e2e/fixtures):
//   browse  tab A loads six pages one after another, the last one heavy (/bench/heavy);
//   fetch   on the heavy page, a burst of 40 fetch calls with 60 KB JSON replies (the network hook's work);
//   spa     tab A on /spa changes route eight times (six pushState, two replaceState);
//   tabs    tabs A, B, C exist; six tab switches with no side panel open;
//   panel   the side panel opens (unbound, so it follows the active tab), then six more tab switches;
//   agent   on the heavy page, the agent answers one prompt with a scripted read_page (interactive) and a reply;
//   cold    the side panel closes; seven ordinary steps (navigate, reload, pushState, replaceState, tab switch, new
//           tab, close tab), each after the service worker was stopped: did the step wake it, and what did booting cost.
// In `none`, the extension-only phases (panel, agent's prompt, cold) are left out; the agent phase keeps the same
// window on the heavy page, so its heartbeat is the baseline for read_page.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, type Page, chromium } from 'playwright/test';
import type { MockSuite } from '../../e2e/fixtures';
import { launchExtensionContext } from '../../e2e/helpers/extension-harness';
import { askAndWaitForDone, seedConfiguredAgent, waitForNetworkHookRegistration } from '../../e2e/helpers/scenario-helpers';
import { CdpClient, WorkerProbe, readDevToolsEndpoint } from './cdp.ts';
import type { InstrumentedDist, WorkerCounters } from './instrument.ts';
import { median } from './metrics.ts';
import { HEARTBEAT_INIT_SCRIPT, type HeartbeatControl, type HeartbeatStats, benchDataJson, heavyPageHtml } from './pages.ts';
import { BROWSE_PATHS, COLD_STEPS, EXTENSION_CONFIGS, FETCHES, type PerfConfig, SETTLE_MS, SPA_CLICKS, SWITCHES } from './specs.ts';

export interface RunOutput {
  readonly values: Record<string, number>;
  readonly details: Record<string, unknown>;
  readonly browserVersion?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const sum = (o: Readonly<Record<string, number>> | undefined): number => Object.values(o ?? {}).reduce((a, b) => a + b, 0);

type HeartbeatWindow = Window & { __wkHeartbeat?: HeartbeatControl };

async function readHeartbeat(page: Page): Promise<HeartbeatStats> {
  const stats = await page.evaluate(() => (window as HeartbeatWindow).__wkHeartbeat?.read());
  return stats ?? { ticks: 0, longBlocks: 0, blockedMs: 0, maxGapMs: 0 };
}

async function rearmHeartbeat(page: Page): Promise<void> {
  await page.evaluate(() => (window as HeartbeatWindow).__wkHeartbeat?.rearm());
}

async function checkHeartbeat(page: Page): Promise<{ yielding: HeartbeatStats; block: HeartbeatStats }> {
  const result = await page.evaluate(
    async ({ sliceMs, slices, blockMs }) => {
      const hb = (window as HeartbeatWindow).__wkHeartbeat;
      if (!hb) {
        return null;
      }
      const busy = (ms: number): void => {
        const end = performance.now() + ms;
        while (performance.now() < end) {
          // Hold the thread.
        }
      };
      const yieldTask = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
      await yieldTask();
      hb.rearm();
      for (let i = 0; i < slices; i += 1) {
        busy(sliceMs);
        await yieldTask();
      }
      const yielding = hb.read();
      hb.rearm();
      busy(blockMs);
      await yieldTask();
      await yieldTask();
      return { yielding, block: hb.read() };
    },
    { sliceMs: 30, slices: 10, blockMs: 80 }
  );
  if (!result) {
    throw new Error('Heartbeat self-check: the init script did not install __wkHeartbeat.');
  }
  if (result.yielding.longBlocks !== 0 || result.block.longBlocks !== 1) {
    throw new Error(
      `Heartbeat self-check failed: 30 ms yielding slices gave ${result.yielding.longBlocks} long block(s) (max gap ${Math.round(result.yielding.maxGapMs)} ms, want 0); one 80 ms task gave ${result.block.longBlocks} (want 1).`
    );
  }
  return result;
}

function addHeartbeat(values: Record<string, number>, prefix: string, all: readonly HeartbeatStats[]): void {
  values[`${prefix}.longBlocks`] = all.reduce((a, s) => a + s.longBlocks, 0);
  values[`${prefix}.blockedMs`] = Math.round(all.reduce((a, s) => a + s.blockedMs, 0));
  values[`${prefix}.maxGapMs`] = Math.round(Math.max(0, ...all.map(s => s.maxGapMs)));
}

interface Probe {
  reset(): Promise<void>;
  read(): Promise<WorkerCounters | undefined>;
}

const NO_PROBE: Probe = { reset: async () => {}, read: async () => undefined };

async function launchPlain(): Promise<{ context: BrowserContext; close(): Promise<void> }> {
  const userDataDir = mkdtempSync(join(tmpdir(), 'wk-perf-profile-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' as const }),
    headless: process.env.E2E_HEADED !== '1',
    args: ['--no-first-run', '--no-default-browser-check']
  });
  return {
    context,
    close: async () => {
      await context.close().catch(() => {});
      rmSync(userDataDir, { recursive: true, force: true });
    }
  };
}

export async function runOnce(config: PerfConfig, suite: MockSuite, dist: InstrumentedDist): Promise<RunOutput> {
  const values: Record<string, number> = {};
  const details: Record<string, unknown> = {};
  const ext = EXTENSION_CONFIGS.includes(config);
  const url = (path: string): string => suite.web.url(path);

  let context: BrowserContext;
  let closeAll: () => Promise<void>;
  let probe: Probe = NO_PROBE;
  let worker: WorkerProbe | undefined;
  let cdp: CdpClient | undefined;
  let browserVersion: string | undefined;
  let harness: Awaited<ReturnType<typeof launchExtensionContext>> | undefined;

  if (ext) {
    harness = await launchExtensionContext({ distDir: dist.dir, dismissOnboarding: true, extraArgs: ['--remote-debugging-port=0'] });
    const h = harness;
    context = h.context;
    closeAll = async () => {
      cdp?.close();
      await h.close();
    };
  } else {
    const plain = await launchPlain();
    context = plain.context;
    closeAll = plain.close;
  }

  try {
    if (harness) {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' }, general: { developerMode: config === 'developer' } });
      await waitForNetworkHookRegistration(harness, config === 'developer');
      cdp = await CdpClient.connect(await readDevToolsEndpoint(harness.userDataDir));
      browserVersion = String((await cdp.send('Browser.getVersion')).product ?? '');
      const w = await WorkerProbe.attach(cdp, harness.extensionId);
      worker = w;
      probe = { reset: () => w.resetCounters(), read: () => w.counters() };
      const sw = await harness.getServiceWorker();
      details.registeredContentScripts = await sw.evaluate(async () =>
        (await chrome.scripting.getRegisteredContentScripts()).map(s => `${s.id} (${s.world ?? 'ISOLATED'})`)
      );
    }
    await context.addInitScript(HEARTBEAT_INIT_SCRIPT);
    await context.route(`${suite.web.origin}/bench/heavy*`, route =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: heavyPageHtml() })
    );
    const data = benchDataJson();
    await context.route(`${suite.web.origin}/bench/data*`, route =>
      route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: data })
    );
    await delay(SETTLE_MS);

    const phaseCounters = async (name: string, run: () => Promise<void>): Promise<WorkerCounters | undefined> => {
      await probe.reset();
      await run();
      await delay(SETTLE_MS);
      const counters = await probe.read();
      if (counters) {
        details[name] = { listenerCalls: counters.listenerCalls, messages: counters.messages };
      }
      return counters;
    };

    // A self-check of the heartbeat in this browser: work that yields every 30 ms must show no long block, and one
    // 80 ms task must show one. Otherwise the run's page timings would be wrong, so the run fails.
    const tabA = await context.newPage();
    await tabA.goto(url('/article'), { waitUntil: 'load' });
    await delay(SETTLE_MS);
    details.heartbeatCheck = await checkHeartbeat(tabA);

    // browse
    const browseBeats: HeartbeatStats[] = [];
    const browse = await phaseCounters('browse', async () => {
      for (const path of BROWSE_PATHS) {
        await tabA.goto(url(path), { waitUntil: 'load' });
        await delay(SETTLE_MS);
        browseBeats.push(await readHeartbeat(tabA));
      }
    });
    addHeartbeat(values, `${config}.browse`, browseBeats);
    if (browse) {
      values[`${config}.browse.swListenerCalls`] = sum(browse.listenerCalls);
      values[`${config}.browse.contentMessages`] = sum(browse.messages.content);
    }

    // fetch: tab A is on the heavy page; a burst of fetch calls with 60 KB JSON replies
    // The developer-mode network hook marks the page when it installs (Symbol.for('wukongmind.networkHook.v1')).
    details.networkHookInstalled = await tabA.evaluate(() => Symbol.for('wukongmind.networkHook.v1') in window);
    await rearmHeartbeat(tabA);
    await phaseCounters('fetch', async () => {
      await tabA.evaluate(n => (window as unknown as { __benchFetchBurst(n: number): Promise<unknown> }).__benchFetchBurst(n), FETCHES);
    });
    addHeartbeat(values, `${config}.fetch`, [await readHeartbeat(tabA)]);

    // spa
    await tabA.goto(url('/spa'), { waitUntil: 'load' });
    await delay(SETTLE_MS);
    await rearmHeartbeat(tabA);
    const spa = await phaseCounters('spa', async () => {
      for (const selector of SPA_CLICKS) {
        await tabA.click(selector);
        await delay(150);
      }
    });
    addHeartbeat(values, `${config}.spa`, [await readHeartbeat(tabA)]);
    if (spa) {
      values[`${config}.spa.swListenerCalls`] = sum(spa.listenerCalls);
      values[`${config}.spa.contentMessages`] = sum(spa.messages.content);
    }

    // tabs
    const tabB = await context.newPage();
    await tabB.goto(url('/article'), { waitUntil: 'load' });
    const tabC = await context.newPage();
    await tabC.goto(url('/bench/heavy'), { waitUntil: 'load' });
    await delay(SETTLE_MS);
    const cycle = [tabA, tabB, tabC];
    const switchTabs = async (pauseMs: number): Promise<void> => {
      for (let i = 0; i < SWITCHES; i += 1) {
        await cycle[i % cycle.length]?.bringToFront();
        await delay(pauseMs);
      }
    };
    const tabs = await phaseCounters('tabs', () => switchTabs(250));
    if (tabs) {
      values[`${config}.tabs.swListenerCalls`] = sum(tabs.listenerCalls);
    }

    // panel and agent
    let sidepanel: Page | undefined;
    if (harness) {
      sidepanel = await harness.openSidePanel();
      await delay(1500);
      const panel = await phaseCounters('panel', () => switchTabs(SETTLE_MS));
      if (panel) {
        values[`${config}.panel.sidepanelMessagesPerSwitch`] = Math.round((sum(panel.messages.sidepanel) / SWITCHES) * 100) / 100;
        values[`${config}.panel.swListenerCallsPerSwitch`] = Math.round((sum(panel.listenerCalls) / SWITCHES) * 100) / 100;
      }
    }
    await tabC.bringToFront();
    await delay(SETTLE_MS);
    await rearmHeartbeat(tabC);
    const agent = await phaseCounters('agent', async () => {
      if (sidepanel) {
        suite.ai.enqueueTurn({ toolCalls: [{ id: 'perf-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
        suite.ai.enqueueTurn({ textChunks: ['The page is a long table of rows.'] });
        await askAndWaitForDone(sidepanel, 'What is on this page?', 30_000);
      } else {
        await delay(1500);
      }
    });
    addHeartbeat(values, `${config}.agent`, [await readHeartbeat(tabC)]);
    if (agent) {
      values[`${config}.agent.contentMessages`] = sum(agent.messages.content);
    }

    // cold
    if (worker && sidepanel) {
      await sidepanel.close();
      await delay(SETTLE_MS);
      values[`${config}.warm.heapBytes`] = await worker.heapUsed();
      let tabD: Page | undefined;
      const steps: Record<(typeof COLD_STEPS)[number], { prep?: () => Promise<unknown>; act: () => Promise<unknown> }> = {
        navigate: { prep: () => tabA.bringToFront(), act: () => tabA.goto(url('/article'), { waitUntil: 'load' }) },
        reload: { act: () => tabA.reload({ waitUntil: 'load' }) },
        'spa-push': { prep: () => tabA.goto(url('/spa'), { waitUntil: 'load' }), act: () => tabA.click('#nav-thread-1') },
        'spa-replace': { act: () => tabA.click('#nav-replace') },
        'tab-switch': { act: () => tabB.bringToFront() },
        'new-tab': {
          act: async () => {
            tabD = await context.newPage();
            await tabD.goto(url('/article'), { waitUntil: 'load' });
          }
        },
        'close-tab': { act: async () => tabD?.close() }
      };
      const cold: Record<string, unknown> = {};
      const starts: number[] = [];
      const evals: number[] = [];
      const heaps: number[] = [];
      let wakes = 0;
      for (const name of COLD_STEPS) {
        const step = steps[name];
        if (step.prep) {
          await step.prep();
          await delay(SETTLE_MS);
        }
        const beforeStop = worker.starts;
        await worker.stop();
        await delay(300);
        const before = worker.starts;
        if (before > beforeStop) {
          // The worker came back before the step ran: the step cannot be judged, so the run fails instead of guessing.
          throw new Error(`Cold step ${name}: the service worker restarted on its own after being stopped.`);
        }
        await step.act();
        await delay(1000);
        if (worker.starts > before) {
          wakes += 1;
          const counters = await worker.counters();
          starts.push(counters.scriptStartMs);
          if (typeof counters.topLevelEvalMs === 'number') {
            evals.push(counters.topLevelEvalMs);
          }
          heaps.push(await worker.heapUsed());
          cold[name] = { woke: true, listenerCalls: counters.listenerCalls, messages: counters.messages };
        } else {
          cold[name] = { woke: false };
        }
      }
      details.cold = cold;
      values[`${config}.cold.wakes`] = wakes;
      if (starts.length > 0) {
        values[`${config}.cold.scriptStartMs`] = median(starts);
        values[`${config}.cold.topLevelEvalMs`] = median(evals);
        values[`${config}.cold.heapAfterWakeBytes`] = median(heaps);
      }
    }
    values['static.backgroundJsBytes'] = dist.backgroundBytes;
    return { values, details, ...(browserVersion ? { browserVersion } : {}) };
  } finally {
    await closeAll();
  }
}
