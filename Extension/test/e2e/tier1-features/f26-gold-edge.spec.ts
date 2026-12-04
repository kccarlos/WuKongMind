import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askInSidePanel, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator } from '../helpers/selectors';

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

const EDGE = '[data-wukong-gold-edge]';

async function slowRun(agentGoldEdge: boolean) {
  const harness = await launchExtensionContext({ dismissOnboarding: true });
  await seedConfiguredAgent(harness, suite, { general: { agentGoldEdge } });
  const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
  const sp = await harness.openSidePanel(tab.tabId);
  suite.ai.enqueueTurn({
    textChunks: Array.from({ length: 12 }, (_, i) => `part ${i} `),
    chunkDelayMs: 400,
    usage: { inputTokens: 100, outputTokens: 20 }
  });
  await askInSidePanel(sp, 'Say something slowly');
  await expect(goldRingLocator(sp, 'working')).toBeVisible();
  return { harness, sp, page: tab.page };
}

test.describe('F26 — Gold edge on the tab the agent works on', () => {
  test('T1-F26-01: 2px click-through gold edge while the run is active, gone after it ends', async () => {
    const { harness, sp, page } = await slowRun(true);
    try {
      const edge = page.locator(EDGE);
      await expect(edge).toHaveCount(1);
      const style = await edge.evaluate(el => {
        const s = getComputedStyle(el);
        return { pe: s.pointerEvents, bw: s.borderTopWidth, anim: s.animationName };
      });
      expect(style).toEqual({ pe: 'none', bw: '2px', anim: 'none' });

      await page.evaluate(() => {
        (window as unknown as { __clicked: number }).__clicked = 0;
        document.querySelector('#submit-btn')?.addEventListener('click', () => {
          (window as unknown as { __clicked: number }).__clicked += 1;
        });
      });
      await page.locator('#submit-btn').click();
      expect(await page.evaluate(() => (window as unknown as { __clicked: number }).__clicked)).toBe(1);

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(EDGE)).toHaveCount(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F26-02: the edge never appears when the setting is off', async () => {
    const { harness, sp, page } = await slowRun(false);
    try {
      await page.waitForTimeout(1_200);
      await expect(page.locator(EDGE)).toHaveCount(0);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
