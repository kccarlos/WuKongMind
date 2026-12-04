// Review screenshots of the side panel (mock data only). Not part of the test suites.
// Usage (from Extension/): pnpm build && CHROMIUM_PATH=/opt/pw-browsers/chromium node scripts/screenshots.mjs [outDir]
// SHOT_STATES=first-run,settings limits the run to those states.
// Reuses the e2e harness and mock servers; Node strips the TypeScript types, a resolver hook adds the .ts extension.
import { register } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

register(
  'data:text/javascript,'
    + encodeURIComponent(`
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
  // The clip is in page coordinates, so follow the scroll position of a state that scrolled.
  const y = await page.evaluate(() => window.scrollY).catch(() => 0);
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: 0, y, width, height: HEIGHT, scale: 2 }
  });
  writeFileSync(`${outDir}/${state}-${width}-${scheme}.png`, Buffer.from(data, 'base64'));
  await cdp.detach().catch(() => {});
};
const pause = ms => new Promise(r => setTimeout(r, ms));

const suite = await startMockSuite();
const articleUrl = () => suite.web.url('/article');

// Each state runs in its own browser profile so no earlier conversation shows up in a later image.
const STATES = {
  async empty({ sp, shot }) {
    await pause(800);
    await shot(sp);
  },
  // Fresh profile (no agent model, see FRESH_STATES): the setup card, then its model step after the key is checked.
  async 'first-run'({ sp, shot }) {
    await sp.getByTestId('setup-card').waitFor({ state: 'visible' });
    await sp.getByTestId('setup-provider').and(sp.locator('[value="openai"]')).click();
    await shot(sp);
  },
  async 'first-run-models'({ sp, shot }) {
    await sp.getByTestId('setup-card').waitFor({ state: 'visible' });
    await sp.getByTestId('setup-provider').and(sp.locator('[value="openai"]')).click();
    await sp.getByTestId('setup-key').fill('sk-mock');
    await sp.getByTestId('setup-test-save').click();
    await pause(800);
    await shot(sp);
  },
  // After setup: the composer's model seal names the chosen model (older builds save on the first click, without a model step).
  async 'first-run-done'({ sp, shot }) {
    await sp.getByTestId('setup-card').waitFor({ state: 'visible' });
    await sp.getByTestId('setup-provider').and(sp.locator('[value="openai"]')).click();
    await sp.getByTestId('setup-key').fill('sk-mock');
    await sp.getByTestId('setup-test-save').click();
    const finish = sp.getByTestId('setup-finish');
    await finish.waitFor({ state: 'visible', timeout: 3_000 }).catch(() => {});
    if (await finish.isVisible()) await finish.click();
    await sp.getByTestId('setup-card').waitFor({ state: 'hidden' });
    await pause(800);
    await shot(sp);
  },
  async 'page-popover'({ sp, shot }) {
    await pause(800);
    await sp.getByTestId('this-page-btn').click();
    await sp.getByTestId('this-page-popover').waitFor({ state: 'visible' });
    await pause(400);
    await shot(sp);
  },
  async answer({ sp, shot }) {
    // A read step, then an answer with a markdown link to the page, which the panel turns into a cited source.
    suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'text' } }] });
    suite.ai.enqueueTurn({
      textChunks: [
        `According to [WukongMind Mock Engineering Article](${articleUrl()}), the page is a short sample article [1]. `,
        'It explains how the mock site is laid out, and why the test fixtures keep it small.\n\n',
        '- The header names the page\n- The body holds two paragraphs\n- Nothing here is real data'
      ]
    });
    await askInSidePanel(sp, 'Summarize this page in three points');
    await sp
      .locator('[data-testid="gold-ring"][data-state="done"]')
      .waitFor({ timeout: 25_000 })
      .catch(() => {});
    await pause(1200);
    await shot(sp);
  },
  // No Gemini key and no Chrome speech: the mic says why and offers the key setup (opened in the sidepanel page below).
  async 'voice-no-key'({ sp, shot }) {
    await pause(800);
    await shot(sp);
  },
  async 'agent-your-step'({ sp, shot }) {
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
    await askInSidePanel(sp, 'Sign me in to this site');
    await sp.getByTestId('your-step-card').waitFor({ state: 'visible', timeout: 25_000 });
    await pause(900);
    await shot(sp);
  },
  // Ask mode on a form field: the card says "Type “…” into “Display name”", not the tool name or raw JSON.
  async 'ask-card'({ sp, shot }) {
    suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read3', name: 'read_page', arguments: { mode: 'interactive' } }] });
    suite.ai.enqueueTurn({ textChunks: ['Read the form.'] });
    await askInSidePanel(sp, 'What can I fill in?');
    await sp.locator('[data-testid="gold-ring"][data-state="done"]').waitFor({ timeout: 25_000 });
    suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-type3', name: 'type', arguments: { ref: 1, text: 'Ada Lovelace' } }] });
    suite.ai.enqueueTurn({ textChunks: ['Typed the name.'] });
    await askInSidePanel(sp, 'Fill in my name');
    await sp.getByTestId('confirmation-card').waitFor({ state: 'visible', timeout: 25_000 });
    await pause(900);
    await shot(sp);
  }
};

const FRESH_STATES = new Set(['first-run', 'first-run-models', 'first-run-done']);
// Settings states: the embedded Settings page, then an optional action before the shot.
const SETTINGS_STATES = {
  settings: null,
  // Opened at Voice & speech (?section=voice).
  'settings-voice': null,
  // Providers › Google Gemini: a key typed (not saved), then Refresh models; Gemini's base URL points at the mock.
  async 'settings-gemini-refresh'(page) {
    await page.locator('[data-testid="provider-radio"][data-provider-id="gemini"]').click();
    await page.locator('#wk-api-key-input').fill('AIza-mock');
    await page.getByRole('button', { name: 'Refresh models' }).click();
    await page
      .getByTestId('models-refresh-status')
      .waitFor({ state: 'visible' })
      .catch(() => {});
    await pause(800);
    await page.locator('#wk-api-key-input').evaluate(el => el.scrollIntoView({ block: 'start' }));
  }
};
const freshSeed = () => ({
  includeOpenAi: false,
  roles: { agent: null },
  secrets: { openai: { baseUrl: `${suite.ai.origin}/v1` } }
});
const only = process.env.SHOT_STATES?.split(',').filter(Boolean);

try {
  for (const scheme of SCHEMES) {
    for (const width of WIDTHS) {
      for (const state of [...Object.keys(STATES), ...Object.keys(SETTINGS_STATES), 'settings-providers', 'settings-models'].filter(
        name => !only || only.includes(name)
      )) {
        suite.resetAll();
        const harness = await launchExtensionContext({ dismissOnboarding: true, colorScheme: scheme });
        try {
          await seedConfiguredAgent(harness, suite, {
            general: { theme: scheme },
            safety: { agentMode: 'ask' },
            ...(FRESH_STATES.has(state) ? freshSeed() : {}),
            ...(state === 'settings-gemini-refresh' ? { secrets: { gemini: { baseUrl: `${suite.ai.origin}/v1beta` } } } : {})
          });
          const viewport = { width, height: HEIGHT };
          const take = page => shot(page, state, width, scheme);
          if (state in SETTINGS_STATES) {
            const settings = await harness.openSettings({
              embedded: true,
              theme: scheme,
              viewport,
              ...(state === 'settings-voice' ? { section: 'voice' } : {})
            });
            await pause(1200);
            await SETTINGS_STATES[state]?.(settings);
            await take(settings);
          } else if (state === 'settings-models') {
            // Models with no connected provider: OpenAI's key is removed, so both roles show as unavailable.
            for (const [kind, w] of [['embedded', width], ...(width === WIDTHS[0] ? [['desktop', 1280]] : [])]) {
              const page = await harness.openSettings({
                embedded: kind === 'embedded',
                theme: scheme,
                viewport: { width: w, height: HEIGHT }
              });
              await page.locator('[data-testid="provider-row"][data-provider-id="openai"] [data-testid="provider-remove"]').click();
              await page.evaluate(() => window.scrollTo(0, 0)); // Models is the first section
              await pause(800);
              await shot(page, state, w, scheme);
              await page.close();
              if (kind === 'embedded') {
                await seedConfiguredAgent(harness, suite, { general: { theme: scheme }, safety: { agentMode: 'ask' } });
              }
            }
          } else if (state === 'settings-providers') {
            // Providers in the embedded panel, then the desktop page at 1280 (once per scheme).
            const settings = await harness.openSettings({ embedded: true, theme: scheme, viewport });
            await settings
              .locator('[data-section-target="providers"], .wk-settings-nav-btn')
              .filter({ hasText: 'Providers' })
              .first()
              .click();
            await pause(800);
            await take(settings);
            if (width === WIDTHS[0]) {
              const desk = await harness.openSettings({ theme: scheme, viewport: { width: 1280, height: HEIGHT } });
              await desk.locator('.wk-settings-nav-btn').filter({ hasText: 'Providers' }).first().click();
              await pause(800);
              await shot(desk, state, 1280, scheme);
            }
          } else if (state === 'voice-no-key') {
            const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
            const sp = await harness.context.newPage();
            await sp.setViewportSize(viewport);
            await sp.addInitScript(() => {
              Object.defineProperty(window, 'SpeechRecognition', { value: undefined, configurable: true });
              Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined, configurable: true });
            });
            await sp.goto(harness.urlFor('src/sidepanel/sidepanel.html', { tabId: tab.tabId, theme: scheme }), {
              waitUntil: 'domcontentloaded'
            });
            await STATES[state]({ sp, shot: take });
          } else {
            const tab = await harness.openTargetTab(
              suite.web.url(state === 'agent-your-step' ? '/login' : state === 'ask-card' ? '/type-lab' : '/article'),
              {
                waitUntil: 'load'
              }
            );
            const sp = await harness.openSidePanel(tab.tabId, { theme: scheme, viewport });
            await STATES[state]({ sp, shot: take });
          }
        } finally {
          await harness.close();
        }
      }
    }
  }
} finally {
  await suite.stop();
}
console.log('done', outDir);
