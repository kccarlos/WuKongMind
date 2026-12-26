import { expect, type Page, test } from 'playwright/test';
import { CURSOR_COLORS, CURSOR_SIZE, CURSOR_TIP } from '../../../src/content/agent-cursor';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext, type LaunchExtensionOptions } from '../helpers/extension-harness';
import {
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessageByCallId,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';

// The pointer drawn while the agent works, in a real browser: what unit tests cannot see is whether it is really on the
// point, above the page and out of the way of real input. In the smoke tier so that CI runs it.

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

// Not the target outline (inert) nor the tab's gold edge.
const HOST = 'html > div[aria-hidden="true"]:not([inert], [data-wukong-gold-edge])';

interface CdpNode {
  readonly nodeId: number;
  readonly attributes?: string[];
  readonly children?: CdpNode[];
  readonly shadowRoots?: CdpNode[];
}

/** Where the arrow's tip is in the viewport, read through CDP: the closed shadow root hides it from the page. */
async function pointerTip(page: Page): Promise<{ x: number; y: number } | null> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = (await cdp.send('DOM.getDocument', { depth: -1, pierce: true })) as { root: CdpNode };
    const find = (node: CdpNode): CdpNode | undefined =>
      node.attributes?.includes('popover')
        ? node
        : [...(node.shadowRoots ?? []), ...(node.children ?? [])].reduce<CdpNode | undefined>(
            (hit, child) => hit ?? find(child),
            undefined
          );
    const pointer = find(root);
    if (!pointer) return null;
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId: pointer.nodeId });
    const [left = 0, top = 0, right = 0] = model.border;
    const scale = (right - left) / CURSOR_SIZE;
    return { x: left + CURSOR_TIP.x * scale, y: top + CURSOR_TIP.y * scale };
  } finally {
    await cdp.detach();
  }
}

/** How many pixels of a picture (base64), or of one box in it, have the pointer's gold. */
function goldPixels(page: Page, base64: string, box?: { x: number; y: number; width: number; height: number }): Promise<number> {
  return page.evaluate(
    async ({ base64, box, gold }) => {
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes]));
      const { x, y, width, height } = box ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
      const canvas = new OffscreenCanvas(width, height).getContext('2d') as OffscreenCanvasRenderingContext2D;
      canvas.drawImage(bitmap, -x, -y);
      const { data } = canvas.getImageData(0, 0, width, height);
      const want = [1, 3, 5].map(i => Number.parseInt(gold.slice(i, i + 2), 16));
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (want.every((value, c) => Math.abs((data[i + c] ?? 0) - value) <= 12)) count += 1;
      }
      return count;
    },
    { base64, box, gold: CURSOR_COLORS.gold }
  );
}

async function start(path: string, options: LaunchExtensionOptions = {}, arrange?: (page: Page) => Promise<void>) {
  const harness = await launchExtensionContext({ dismissOnboarding: true, ...options });
  await seedConfiguredAgent(harness, suite, {
    roles: {
      agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
      summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
      scripts: null,
      favorites: [],
      customModels: {}
    },
    safety: { agentMode: 'auto' }
  });
  const tab = await harness.openTargetTab(suite.web.url(path), { waitUntil: 'load' });
  await arrange?.(tab.page);
  const sp = await harness.openSidePanel(tab.tabId);
  suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
  suite.ai.enqueueTurn({ textChunks: ['Read the page.'] });
  await askAndWaitForDone(sp, 'What can I click?');
  const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
  const ref = (label: string): number => {
    const found = Number(read.match(new RegExp(`\\[(\\d+)\\]<button[^>]*>${label} />`))?.[1]);
    expect(found, `${label} in:\n${read}`).toBeGreaterThan(0);
    return found;
  };
  return { harness, page: tab.page, sp, ref };
}

// A reply slow enough to look at the page while the run is still going.
const slowReply = () => ({ textChunks: Array.from({ length: 40 }, (_, i) => `part ${i} `), chunkDelayMs: 400 });

async function finish(harness: ExtensionHarness): Promise<void> {
  try {
    assertNoHarnessErrors(harness);
  } finally {
    await harness.close();
  }
}

test.describe('T0-CUR — the agent’s pointer', () => {
  test('T0-CUR-01: slides to the button before the click, lets real clicks through, and goes when the user stops', async () => {
    const { harness, page, sp, ref } = await start('/click-lab');
    try {
      await page.evaluate(HOST => {
        const w = window as unknown as { drawnAt?: number; pressedAt?: number };
        new MutationObserver(() => {
          if (document.querySelector(HOST)) w.drawnAt ??= performance.now();
        }).observe(document.documentElement, { childList: true });
        document.getElementById('count-btn')?.addEventListener('pointerdown', () => {
          w.pressedAt ??= performance.now();
        });
      }, HOST);
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-count', name: 'click', arguments: { ref: ref('Add one') } }] });
      suite.ai.enqueueTurn(slowReply());
      await askInSidePanel(sp, 'Add one');
      await expect(page.locator('#count')).toHaveText('1');

      const { drawnAt = 0, pressedAt = 0 } = await page.evaluate(() => {
        const w = window as unknown as { drawnAt?: number; pressedAt?: number };
        return { drawnAt: w.drawnAt, pressedAt: w.pressedAt };
      });
      expect(pressedAt - drawnAt).toBeGreaterThan(100);

      const box = await page.locator('#count-btn').boundingBox();
      const centre = { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
      const tip = await pointerTip(page);
      expect(Math.abs((tip?.x ?? 0) - centre.x)).toBeLessThan(2);
      expect(Math.abs((tip?.y ?? 0) - centre.y)).toBeLessThan(2);

      // The user's own mouse, on the very spot the pointer covers.
      await page.mouse.click(centre.x + 6, centre.y + 6);
      await expect(page.locator('#count')).toHaveText('2');
      await expect(page.locator(HOST)).toHaveCount(1);

      await sp.getByTestId('composer-stop').click();
      await expect(page.locator(HOST)).toHaveCount(0);
      await expect(page.locator('#count')).toHaveText('2');
    } finally {
      await finish(harness);
    }
  });

  test('T0-CUR-02: shows on the button in a modal dialog, a shadow root and a zoomed page with a strict CSP and hostile CSS', async () => {
    const { harness, page, sp, ref } = await start('/click-lab', {}, page =>
      page.evaluate(() => {
        const style = document.createElement('style');
        style.textContent =
          'html > div { display: none !important; opacity: 0 !important; pointer-events: auto !important; } * { transition: none !important; }';
        const csp = document.createElement('meta');
        csp.httpEquiv = 'Content-Security-Policy';
        csp.content = "default-src 'none'; require-trusted-types-for 'script'";
        document.head.append(style, csp);
        document.documentElement.style.setProperty('zoom', '1.25');
        const button = document.createElement('button');
        button.textContent = 'Pick me';
        button.addEventListener('click', () =>
          document.body.setAttribute('data-picked', String(Number(document.body.dataset.picked ?? 0) + 1))
        );
        const host = document.createElement('section');
        host.attachShadow({ mode: 'open' }).append(button);
        const dialog = document.createElement('dialog');
        dialog.append(host);
        document.body.append(dialog);
        dialog.showModal();
      })
    );
    try {
      const button = page.getByRole('button', { name: 'Pick me' });
      const box = await button.boundingBox();
      const beside = {
        x: Math.round((box?.x ?? 0) + (box?.width ?? 0) / 2),
        y: Math.round((box?.y ?? 0) + (box?.height ?? 0) / 2),
        width: 40,
        height: 40
      };
      const look = async (): Promise<number> => goldPixels(page, (await page.screenshot()).toString('base64'), beside);
      expect(await look()).toBe(0);
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-pick', name: 'click', arguments: { ref: ref('Pick me') } }] });
      suite.ai.enqueueTurn(slowReply());
      await askInSidePanel(sp, 'Pick it');
      await expect(page.locator('body')).toHaveAttribute('data-picked', '1');
      expect(await look()).toBeGreaterThan(30);
    } finally {
      await finish(harness);
    }
  });

  test('T0-CUR-03: is not in the screenshot the model gets, and is back on the page after it', async () => {
    // captureVisibleTab needs <all_urls> (or activeTab from a user gesture), as in T1-F42-04.
    const { harness, page, sp, ref } = await start('/click-lab', { extraHostPermissions: ['<all_urls>'] });
    try {
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-count', name: 'click', arguments: { ref: ref('Add one') } },
          { id: 'tc-ss', name: 'screenshot', arguments: { area: 'visible' } }
        ]
      });
      suite.ai.enqueueTurn(slowReply());
      await askInSidePanel(sp, 'Add one, then look');
      await expect.poll(() => suite.ai.requests.length, { timeout: 20_000 }).toBeGreaterThan(3);
      const picture = JSON.stringify(suite.ai.requests[3]?.json).match(/data:image\/\w+;base64,([\w+/=]+)/)?.[1] ?? '';
      expect(picture.length).toBeGreaterThan(1_000);
      expect(await goldPixels(page, picture)).toBe(0);

      await expect(page.locator(HOST)).toHaveCount(1);
      expect(await goldPixels(page, (await page.screenshot()).toString('base64'))).toBeGreaterThan(30);
    } finally {
      await finish(harness);
    }
  });

  test('T0-CUR-04: six quick clicks all land, in order, with the slide and under Reduce Motion', async () => {
    const { harness, page, sp, ref } = await start('/click-lab', {}, page =>
      page.evaluate(() => {
        const w = window as unknown as { presses: Array<{ id: string; at: number }> };
        w.presses = [];
        const row = document.createElement('div');
        row.style.cssText = 'display: flex; justify-content: space-between';
        for (const id of ['Alpha', 'Omega']) {
          const button = document.createElement('button');
          button.textContent = id;
          button.addEventListener('click', () => {
            w.presses.push({ id, at: performance.now() });
            // A visible reaction, so the click's receipt does not wait its half second for one.
            document.getElementById('count')?.setAttribute('data-last', id);
            button.toggleAttribute('data-on');
          });
          row.append(button);
        }
        document.body.prepend(row);
      })
    );
    try {
      const order = ['Alpha', 'Omega', 'Alpha', 'Omega', 'Alpha', 'Omega'];
      const refs = { Alpha: ref('Alpha'), Omega: ref('Omega') } as Record<string, number>;
      for (const reducedMotion of ['reduce', 'no-preference'] as const) {
        await page.emulateMedia({ reducedMotion });
        await page.evaluate(() => {
          (window as unknown as { presses: unknown[] }).presses.length = 0;
        });
        suite.ai.enqueueTurn({
          toolCalls: order.map((id, i) => ({ id: `tc-${reducedMotion}-${i}`, name: 'click', arguments: { ref: refs[id] } }))
        });
        suite.ai.enqueueTurn({ textChunks: ['Clicked.'] });
        await askAndWaitForDone(sp, 'Click them in turn');
        const presses = () => page.evaluate(() => (window as unknown as { presses: Array<{ id: string; at: number }> }).presses);
        await expect.poll(async () => (await presses()).map(p => p.id), { timeout: 20_000 }).toEqual(order);
        const times = (await presses()).map(p => p.at);
        // Measured, never asserted: a slow machine must not fail the test.
        const each = Math.round(((times.at(-1) ?? 0) - (times[0] ?? 0)) / (order.length - 1));
        console.log(
          `[agent pointer] ${reducedMotion === 'reduce' ? 'without a slide' : 'with the slide'}: ${each} ms from one click to the next`
        );
      }
    } finally {
      await finish(harness);
    }
  });
});
