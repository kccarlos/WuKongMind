import { mkdirSync } from 'node:fs';
import { expect, test } from 'playwright/test';
import { startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { seedConfiguredAgent } from '../helpers/scenario-helpers';
import { sidepanelLocators } from '../helpers/selectors';

const roles = Object.fromEntries(['agent', 'summary', 'scripts'].map(r => [r, { providerId: 'gemini', modelId: 'gemini-3.8-flash' }]));
for (const theme of ['light', 'dark'] as const) {
  for (const locale of ['en', 'zh-CN', 'zh-TW'] as const) {
    test(`shots ${theme} ${locale}`, async () => {
      mkdirSync('shots', { recursive: true });
      const suite = await startMockSuite();
      const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true, colorScheme: theme, deviceScaleFactor: 2 });
      try {
        const shot = (name: string) => ({ path: `shots/${name}-${theme}-${locale}.png`, animations: 'disabled' as const });
        await seedConfiguredAgent(harness, suite, {
          includeOpenAi: false,
          includeGemini: true,
          consentedProviders: [],
          roles,
          general: { theme, locale }
        });
        const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
        const sp = await harness.openSidePanel(tab.tabId, { theme, viewport: { width: 360, height: 760 } });
        const ui = sidepanelLocators(sp);
        await ui.composerMic.click();
        await expect(ui.consentDialog).toBeVisible();
        await sp.screenshot(shot('dialog-fresh'));
        await ui.consentDialog.locator('button').first().click();
        await expect(ui.consentDialog).toBeHidden();
        await sp.screenshot(shot('declined'));
        await ui.composerMic.click();
        await ui.consentDialog.locator('button').last().click();
        await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage)).toBe(true);
        await sp.screenshot(shot('allowed'));
      } finally {
        await harness.close();
      }
      const keyless = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true, colorScheme: theme, deviceScaleFactor: 2 });
      try {
        await seedConfiguredAgent(keyless, suite, { general: { theme, locale } });
        const tab = await keyless.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
        await keyless.context.addInitScript(() => {
          class Idle {
            onstart: (() => void) | null = null;
            start(): void {
              this.onstart?.();
            }
            stop(): void {}
            abort(): void {}
          }
          Object.assign(window, { SpeechRecognition: Idle, webkitSpeechRecognition: Idle });
        });
        const sp = await keyless.openSidePanel(tab.tabId, { theme, viewport: { width: 360, height: 760 } });
        await sidepanelLocators(sp).composerMic.click();
        await expect(sidepanelLocators(sp).voiceOverlay).toBeVisible();
        await sp.screenshot({ path: `shots/dictation-${theme}-${locale}.png`, animations: 'disabled' });
      } finally {
        await keyless.close();
        await suite.stop();
      }
    });
  }
}
