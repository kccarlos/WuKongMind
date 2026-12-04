// Review screenshots of the side panel (mock data only). Not part of the test suites.
// Usage (from Extension/): pnpm build && CHROMIUM_PATH=/opt/pw-browsers/chromium node scripts/screenshots.mjs [outDir]
// Reuses the e2e harness and mock servers; Node strips the TypeScript types, a resolver hook adds the .ts extension.
import { register } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && !/\\.[mc]?[jt]s$/.test(specifier) && context.parentURL) {
    for (const suffix of ['.ts', '/index.ts']) {
      const url = new URL(specifier + suffix, context.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, context);
    }
  }
  return next(specifier, context);
}`),
  import.meta.url
);

const root = resolve(import.meta.dirname, '..');
const e2e = pathToFileURL(resolve(root, 'test/e2e')).href;
const { startMockSuite } = await import(`${e2e}/fixtures/index.ts`);
const { launchExtensionContext } = await import(`${e2e}/helpers/extension-harness.ts`);
const { seedConfiguredAgent, askInSidePanel } = await import(`${e2e}/helpers/scenario-helpers.ts`);

const outDir = resolve(process.argv[2] ?? resolve(root, '../docs/wukongmind/design/screenshots/extension-2026-12'));
mkdirSync(outDir, { recursive: true });
const WIDTHS = [360, 480];
const HEIGHT = 780;
const SCHEMES = ['light', 'dark'];
// The harness cannot set deviceScaleFactor, so capture 2x through CDP (clip with scale 2).
const shot = async (page, state, width, scheme) => {
  const cdp = await page.context().newCDPSession(page);
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: 0, y: 0, width, height: HEIGHT, scale: 2 }
  });
  writeFileSync(`${outDir}/${state}-${width}-${scheme}.png`, Buffer.from(data, 'base64'));
  await cdp.detach().catch(() => {});
};
const pause = ms => new Promise(r => setTimeout(r, ms));

const suite = await startMockSuite();
try {
  for (const scheme of SCHEMES) {
    const harness = await launchExtensionContext({ dismissOnboarding: true, colorScheme: scheme });
    try {
      const general = { theme: scheme };
      await seedConfiguredAgent(harness, suite, { general });
      const article = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const login = await harness.openTargetTab(suite.web.url('/login'), { waitUntil: 'load' });

      for (const width of WIDTHS) {
        const viewport = { width, height: HEIGHT };
        const open = async (tab, extra = {}) => harness.openSidePanel(tab.tabId, { theme: scheme, viewport, ...extra });

        // 1. Empty / welcome, and the page card.
        let sp = await open(article);
        await pause(800);
        await shot(sp, 'empty', width, scheme);
        await sp.getByTestId('this-page-btn').click();
        await sp.getByTestId('this-page-popover').waitFor({ state: 'visible' });
        await pause(400);
        await shot(sp, 'page-popover', width, scheme);
        await sp.close();

        // 2. Answer with actions (after a read step).
        suite.resetAll();
        suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'text' } }] });
        suite.ai.enqueueTurn({
          textChunks: [
            'This page is a short sample article. It explains how the mock site is laid out [1], and why the test fixtures keep it small.\n\n',
            '- The header names the page\n- The body holds two paragraphs\n- Nothing here is real data'
          ]
        });
        sp = await open(article);
        await askInSidePanel(sp, 'Summarize this page in three points');
        await sp.getByTestId('gold-ring').and(sp.locator('[data-state="done"]')).waitFor({ timeout: 25_000 }).catch(() => {});
        await pause(1200);
        await shot(sp, 'answer', width, scheme);
        await sp.close();

        // 3. Agent run handed over to the user (Your turn card) on a sign-in page.
        suite.resetAll();
        suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read2', name: 'read_page', arguments: { mode: 'text' } }] });
        suite.ai.enqueueTurn({
          toolCalls: [
            {
              id: 'tc-pw',
              name: 'run_js',
              arguments: { environment: 'isolated', code: "document.querySelector('input[type=password]').value = 'x'; return 'typed';" }
            }
          ]
        });
        suite.ai.enqueueTurn({ textChunks: ['Signed in.'] });
        await seedConfiguredAgent(harness, suite, { general, safety: { agentMode: 'ask' } });
        sp = await open(login);
        await askInSidePanel(sp, 'Sign me in to this site');
        await sp.getByTestId('your-step-card').waitFor({ state: 'visible', timeout: 25_000 });
        await pause(900);
        await shot(sp, 'agent-your-step', width, scheme);
        await sp.getByTestId('your-step-continue').click();
        await pause(2500);
        await sp.close();

        // 4. Settings (embedded in the panel).
        const settings = await harness.openSettings({ embedded: true, theme: scheme, viewport });
        await pause(800);
        await shot(settings, 'settings', width, scheme);
        await settings.close();
      }
    } finally {
      await harness.close();
    }
  }
} finally {
  await suite.stop();
}
console.log('done', outDir);
