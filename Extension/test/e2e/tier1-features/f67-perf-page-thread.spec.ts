import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'playwright/test';
import { buildLargeDom } from '../../unit/_helpers/large-dom';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  askAndWaitForDone,
  assertNoHarnessErrors,
  getToolMessageByCallId,
  requireUserScriptsEnabled,
  seedConfiguredAgent,
  waitForNetworkHookRegistration
} from '../helpers/scenario-helpers';

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});
test.beforeEach(() => {
  suite.resetAll();
});
test.afterAll(async () => {
  await suite.stop();
});

const LONG_TASK_LIMIT_MS = 50;

type F67Probes = { __f67: { longTasks: number[]; gaps: number[]; stop: boolean } };
const NETWORK_GOLDEN = join(import.meta.dirname, '..', 'fixtures', 'f67-network-log-golden.json');

test.describe('F67 — heavy agent reads stay off the page main thread', () => {
  test('T1-F67-01: read_page on a 20k-element page never blocks the page for a long task', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const made = await tab.page.evaluate(`(${buildLargeDom.toString()})(document.body, 20000)`);
      expect(made).toBeGreaterThanOrEqual(20_000);
      const sp = await harness.openSidePanel(tab.tabId);

      // Warm up: the first call injects the page bridge, which is not the walk under test.
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-warm', name: 'read_page', arguments: { mode: 'text', selector: '#h-0' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Warm.'] });
      await askAndWaitForDone(sp, 'Warm up');

      // Two probes in the page's main world. A longtask PerformanceObserver catches long tasks attributed to the page.
      // Chrome does not attribute tasks dispatched to an extension's content script, so a heartbeat (a MessageChannel
      // loop, one task per beat) also records every gap in which the main thread could not run the page's tasks.
      await tab.page.evaluate(() => {
        void document.body.offsetHeight;
        const w = window as unknown as F67Probes;
        w.__f67 = { longTasks: [], gaps: [], stop: false };
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) w.__f67.longTasks.push(Math.round(entry.duration));
        }).observe({ type: 'longtask', buffered: false });
        let last = performance.now();
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          const now = performance.now();
          w.__f67.gaps.push(Math.round(now - last));
          last = now;
          if (!w.__f67.stop) channel.port2.postMessage(0);
        };
        channel.port2.postMessage(0);
      });

      const modes = ['interactive', 'structure', 'text'] as const;
      for (const mode of modes) {
        suite.ai.enqueueTurn({ toolCalls: [{ id: `tc-${mode}`, name: 'read_page', arguments: { mode } }] });
      }
      suite.ai.enqueueTurn({ textChunks: ['Read the big page.'] });
      const started = Date.now();
      await askAndWaitForDone(sp, 'Read the whole page three ways', 60_000);
      const elapsed = Date.now() - started;

      const lastRequest = suite.ai.requests.at(-1)?.json;
      for (const mode of modes) {
        expect(getToolMessageByCallId(lastRequest, `tc-${mode}`)?.length ?? 0).toBeGreaterThan(1_000);
      }
      expect(getToolMessageByCallId(lastRequest, 'tc-text')).toContain('Paragraph 12 text');

      // Let any trailing task finish and its entry be delivered.
      await tab.page.waitForTimeout(200);
      const probes = await tab.page.evaluate(() => {
        const w = window as unknown as F67Probes;
        w.__f67.stop = true;
        return w.__f67;
      });
      const worstGap = probes.gaps.reduce((max, ms) => Math.max(max, ms), 0);
      console.log(
        `[f67] read_page x3 on 20k elements: ${elapsed} ms wall; worst main-thread gap ${worstGap} ms over ${probes.gaps.length} beats; long tasks ${JSON.stringify(probes.longTasks)}`
      );
      expect(probes.gaps.length).toBeGreaterThan(20);
      expect(probes.longTasks.filter(ms => ms > LONG_TASK_LIMIT_MS)).toEqual([]);
      expect(probes.gaps.filter(ms => ms > LONG_TASK_LIMIT_MS)).toEqual([]);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F67-02: network_log output for fetch and XHR traffic matches the recorded redacted log', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { general: { developerMode: true } });
      await waitForNetworkHookRegistration(harness, true);
      const bodies: Record<string, { type: string; body: string }> = {
        '/f67/fetch-json': { type: 'application/json', body: JSON.stringify({ key: 'sk-ant-api03-F67FETCHSECRET0123456789', ok: 1 }) },
        '/f67/fetch-text': { type: 'text/plain', body: `${'x'.repeat(1_990)} Bearer ya29.a0F67BoundarySecretToken99 tail` },
        '/f67/xhr-text': { type: 'text/plain', body: `XHR body sk-ant-api03-F67XHRSECRET0123456789 ${'y'.repeat(30_000)}` },
        '/f67/xhr-json': { type: 'application/json', body: JSON.stringify({ auth: 'Bearer ya29.a0F67XhrJsonSecret999', n: [1, 2, 3] }) }
      };
      await harness.context.route('**/f67/**', route => {
        const path = new URL(route.request().url()).pathname;
        const entry = bodies[path] ?? { type: 'text/plain', body: 'missing' };
        return route.fulfill({ status: 200, contentType: entry.type, body: entry.body });
      });
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      await tab.page.evaluate(async () => {
        await (await fetch('/f67/fetch-json?token=F67_TOKEN&page=2')).text();
        await (await fetch('/f67/fetch-text?api_key=F67_APIKEY#access_token=F67_HASH')).text();
        await fetch('https://F67_USER:F67_PASS@127.0.0.1:1/f67/creds?password=F67_PW').catch(() => undefined);
        const xhr = (url: string, type: XMLHttpRequestResponseType): Promise<void> =>
          new Promise(resolve => {
            const req = new XMLHttpRequest();
            req.responseType = type;
            req.addEventListener('loadend', () => resolve());
            req.open('POST', url);
            req.send('{}');
          });
        await xhr('/f67/xhr-text?client_secret=F67_CS', '');
        await xhr('/f67/xhr-json?refresh_token=F67_RT', 'json');
        await new Promise(resolve => setTimeout(resolve, 300));
      });

      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-net', name: 'network_log', arguments: { url_filter: '/f67/', include_bodies: true, limit: 20 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Logged.'] });
      await askAndWaitForDone(sp, 'Show the f67 requests');

      const sentToModel = JSON.stringify(suite.ai.requests.map(r => r.json));
      for (const secret of ['F67_TOKEN', 'F67_APIKEY', 'F67_HASH', 'F67_USER', 'F67_PASS', 'F67_PW', 'F67_CS', 'F67_RT']) {
        expect(sentToModel).not.toContain(secret);
      }
      for (const secret of ['F67FETCHSECRET', 'F67BoundarySecret', 'F67XHRSECRET', 'F67XhrJsonSecret']) {
        expect(sentToModel).not.toContain(secret);
      }

      const toolText = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-net') ?? '';
      const origin = suite.web.url('/').replace(/\/$/, '');
      const entries = toolText
        .split('\n')
        .filter(line => line.startsWith('{"id":'))
        .map(line => {
          const { id: _id, durationMs: _d, timestamp: _t, isoTimestamp: _i, ...rest } = JSON.parse(line) as Record<string, unknown>;
          return JSON.parse(JSON.stringify(rest).split(origin).join('<origin>')) as Record<string, unknown>;
        });
      expect(entries).toHaveLength(5);
      if (process.env.RECORD_F67_GOLDEN === '1') {
        writeFileSync(NETWORK_GOLDEN, `${JSON.stringify(entries, null, 2)}\n`);
      }
      expect(entries).toEqual(JSON.parse(readFileSync(NETWORK_GOLDEN, 'utf8')));
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
