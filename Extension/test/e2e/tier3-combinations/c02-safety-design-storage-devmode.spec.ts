import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Page, expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  putIdbRecord,
  readDownloadUtf8,
  readIdbStore,
  requireUserScriptsEnabled,
  routeExternalForumHostToMock,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import {
  DESIGN_MOTION,
  DESIGN_TOKENS,
  EXPECTED_LOCALIZED_COPY,
  TEST_IDS,
  goldRingLocator,
  onboardingLocators,
  chooseProvider,
  settingsLocators,
  sidepanelLocators
} from '../helpers/selectors';

const RAW_KEY_PATTERN = /__MSG_|\[missing:|\b(?:sidepanel|settings|onboarding|report|ring)\.[a-z]+\.[a-z]+/;

const SIMPLIFIED_LEAK_TERMS = [
  '设置',
  '侧边',
  '脚本',
  '总结',
  '麦克风',
  '权限',
  '语言',
  '确认',
  '导出',
  '导入',
  '网络',
  '隐私',
  '关闭',
  '开启',
  '历史',
  '错误',
  '加载',
  '继续',
  '切换',
  '允许',
  '拒绝',
  '密钥'
] as const;

async function clearIdbStores(page: Page, storeNames: readonly string[]): Promise<void> {
  await page.evaluate(
    async ({ dbName, stores }) => {
      if (typeof indexedDB.databases === 'function') {
        const dbs = await indexedDB.databases();
        if (!dbs.some(d => d.name === dbName)) {
          return;
        }
      }
      await new Promise<void>((resolveDb, rejectDb) => {
        let settled = false;
        let abortedUpgrade = false;
        let dbRef: IDBDatabase | null = null;
        const finishResolve = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          dbRef?.close();
          resolveDb();
        };
        const finishReject = (err: unknown): void => {
          if (settled) {
            return;
          }
          settled = true;
          dbRef?.close();
          rejectDb(err);
        };

        const req = indexedDB.open(dbName);
        req.onupgradeneeded = () => {
          abortedUpgrade = true;
          req.transaction?.abort();
        };
        req.onerror = () => {
          if (abortedUpgrade) {
            finishResolve();
            return;
          }
          finishReject(req.error ?? new Error(`Failed to open ${dbName}`));
        };
        req.onsuccess = () => {
          const db = req.result;
          dbRef = db;
          try {
            const existing = stores.filter(store => db.objectStoreNames.contains(store));
            if (existing.length === 0) {
              finishResolve();
              return;
            }
            const tx = db.transaction(existing, 'readwrite');
            tx.onerror = () => finishReject(tx.error ?? new Error('Transaction failed clearing IDB stores'));
            tx.onabort = () => finishReject(tx.error ?? new Error('Transaction aborted clearing IDB stores'));
            tx.oncomplete = () => finishResolve();
            for (const store of existing) {
              tx.objectStore(store).clear();
            }
          } catch (err) {
            finishReject(err);
          }
        };
      });
    },
    { dbName: 'wukongmind_db', stores: [...storeNames] }
  );
}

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

test.describe('Tier 3 — Cross-Feature Pairwise Combinations (Part 2: Safety, Design, Storage & Developer Mode)', () => {
  test('T3-C02-01: Design System Dark Mode (#14110e) + zh-TW Traditional Chinese (0 Simplified leaks) + Reduce Motion + ?embedded=1 Settings', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        locale: 'zh-TW',
        colorScheme: 'dark',
        dismissOnboarding: true
      });

      const embeddedSettings = await harness.openSettings({
        embedded: true,
        theme: 'dark',
        viewport: { width: 440, height: 760 }
      });
      const sp = await harness.openSidePanel(undefined, { theme: 'dark' });
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: false, theme: 'dark' });
      const mic = await harness.openMicPermission();

      const surfaces = [
        { name: 'embeddedSettings', page: embeddedSettings },
        { name: 'sidepanel', page: sp },
        { name: 'onboarding', page: onboarding },
        { name: 'micPermission', page: mic }
      ] as const;

      for (const surface of surfaces) {
        await surface.page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
      }

      // Exercise Gold Ring turning state under prefers-reduced-motion: reduce.
      await sp.evaluate(ringTestId => {
        const ring = document.querySelector<HTMLElement>(`[data-testid="${ringTestId}"]`);
        if (ring) {
          ring.dataset.state = 'working';
          ring.dataset.motion = 'turning';
        }
      }, TEST_IDS.goldRing);

      const embeddedAudit = await embeddedSettings.evaluate(() => ({
        embedded: document.documentElement.dataset.embedded,
        theme: document.documentElement.dataset.theme,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        inlineScripts: document.querySelectorAll('script:not([src])').length,
        externalResources: Array.from(document.querySelectorAll('script[src], link[rel="stylesheet"][href]')).filter(el => {
          const ref = el.getAttribute('src') ?? el.getAttribute('href') ?? '';
          return /^https?:\/\//i.test(ref);
        }).length
      }));
      expect(embeddedAudit.embedded).toBe('true');
      expect(embeddedAudit.theme).toBe('dark');
      expect(embeddedAudit.scrollWidth).toBeLessThanOrEqual(embeddedAudit.innerWidth);
      expect(embeddedAudit.inlineScripts).toBe(0);
      expect(embeddedAudit.externalResources).toBe(0);

      await expect(embeddedSettings.locator('h1')).toHaveText(EXPECTED_LOCALIZED_COPY['zh-TW'].settingsHeading);
      await expect(settingsLocators(embeddedSettings).nav).toHaveAttribute('aria-label', EXPECTED_LOCALIZED_COPY['zh-TW'].settingsNavLabel);
      await expect(sp.locator('body')).toContainText(EXPECTED_LOCALIZED_COPY['zh-TW'].sidepanelStatusReady);
      await expect(onboarding.locator('body')).toContainText(EXPECTED_LOCALIZED_COPY['zh-TW'].onboardingHeading);
      await expect(mic.locator('body')).toContainText(EXPECTED_LOCALIZED_COPY['zh-TW'].micHeading);

      const corpusParts: string[] = [];

      for (const surface of surfaces) {
        const audit = await surface.page.evaluate(() => {
          const rootStyles = getComputedStyle(document.documentElement);
          const bodyStyles = getComputedStyle(document.body);
          const gradientElements: string[] = [];
          for (const el of document.querySelectorAll('*')) {
            const bgImage = getComputedStyle(el).backgroundImage;
            if (bgImage && /(?:linear|radial|conic)-gradient/i.test(bgImage)) {
              gradientElements.push(`${el.tagName}:${bgImage}`);
            }
          }
          let cssGradientRules = 0;
          let hasPicoCss = false;
          for (const sheet of document.styleSheets) {
            if ((sheet.href ?? '').toLowerCase().includes('pico')) {
              hasPicoCss = true;
            }
            try {
              for (const rule of sheet.cssRules) {
                if (/(?:linear|radial|conic)-gradient/i.test(rule.cssText)) {
                  cssGradientRules += 1;
                }
              }
            } catch {
              // Ignore non-readable stylesheets.
            }
          }
          const structuralBgs: string[] = [];
          for (const el of document.querySelectorAll('html, body, main, header, nav, section, [popover], dialog')) {
            structuralBgs.push(getComputedStyle(el).backgroundColor);
          }
          const attrTexts: string[] = [];
          for (const el of document.querySelectorAll('[aria-label], [title], [placeholder]')) {
            for (const attr of ['aria-label', 'title', 'placeholder']) {
              const val = el.getAttribute(attr);
              if (val) {
                attrTexts.push(val);
              }
            }
          }
          return {
            lang: document.documentElement.lang,
            bodyBg: bodyStyles.backgroundColor,
            ground: rootStyles.getPropertyValue('--ground').trim().toLowerCase(),
            surface: rootStyles.getPropertyValue('--surface').trim().toLowerCase(),
            surfaceRaised: rootStyles.getPropertyValue('--surface-raised').trim().toLowerCase(),
            ink: rootStyles.getPropertyValue('--ink').trim().toLowerCase(),
            gold: rootStyles.getPropertyValue('--gold').trim().toLowerCase(),
            onGold: rootStyles.getPropertyValue('--on-gold').trim().toLowerCase(),
            motionQuick: rootStyles.getPropertyValue('--motion-quick').trim(),
            motionSmooth: rootStyles.getPropertyValue('--motion-smooth').trim(),
            gradientElements,
            cssGradientRules,
            hasPicoCss,
            structuralBgs,
            textCorpus: `${document.body.textContent ?? ''}\n${attrTexts.join('\n')}`
          };
        });

        expect(audit.lang, `${surface.name} lang`).toBe('zh-TW');
        expect(audit.ground, `${surface.name} --ground`).toBe(DESIGN_TOKENS.dark.groundHex);
        expect(audit.surface, `${surface.name} --surface`).toBe(DESIGN_TOKENS.dark.surfaceHex);
        expect(audit.surfaceRaised, `${surface.name} --surface-raised`).toBe(DESIGN_TOKENS.dark.surfaceRaisedHex);
        expect(audit.ink, `${surface.name} --ink`).toBe(DESIGN_TOKENS.dark.inkHex);
        expect(audit.gold, `${surface.name} --gold`).toBe(DESIGN_TOKENS.dark.goldHex);
        expect(audit.onGold, `${surface.name} --on-gold`).toBe(DESIGN_TOKENS.dark.onGoldHex);
        expect(audit.bodyBg, `${surface.name} body background`).toBe(DESIGN_TOKENS.dark.groundRgb);
        expect(audit.motionQuick, `${surface.name} reduced --motion-quick`).toBe(DESIGN_MOTION.fadeReduced);
        expect(audit.motionSmooth, `${surface.name} reduced --motion-smooth`).toBe(DESIGN_MOTION.fadeReduced);
        expect(audit.gradientElements, `${surface.name} element gradients`).toEqual([]);
        expect(audit.cssGradientRules, `${surface.name} CSS gradient rules`).toBe(0);
        expect(audit.hasPicoCss, `${surface.name} pico.min.css`).toBe(false);
        expect(audit.structuralBgs).not.toContain('rgb(255, 255, 255)');
        expect(audit.structuralBgs).not.toContain('rgb(0, 0, 0)');

        corpusParts.push(audit.textCorpus);
      }

      const ringAnimations = await sp.evaluate(ringTestId => {
        const ring = document.querySelector<HTMLElement>(`[data-testid="${ringTestId}"]`);
        const arc = ring?.querySelector<HTMLElement>('.wk-ring-arc');
        return {
          ringAnim: ring ? getComputedStyle(ring).animationName : '',
          arcAnim: arc ? getComputedStyle(arc).animationName : 'none'
        };
      }, TEST_IDS.goldRing);
      expect(ringAnimations.ringAnim).toBe('none');
      expect(ringAnimations.arcAnim).toBe('none');

      const combinedCorpus = corpusParts.join('\n');
      expect(combinedCorpus.trim().length).toBeGreaterThan(20);
      expect(RAW_KEY_PATTERN.test(combinedCorpus)).toBe(false);
      for (const simplifiedTerm of SIMPLIFIED_LEAK_TERMS) {
        expect(combinedCorpus, `Unexpected Simplified Chinese leak "${simplifiedTerm}" in zh-TW`).not.toContain(simplifiedTerm);
      }

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C02-02: JSON Backup Export/Import + chrome.storage.sync non-secret sync + chrome.storage.local secret isolation + Onboarding Terms v1 recovery', async () => {
    let harness: ExtensionHarness | null = null;
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-e2e-c0202-'));
      harness = await launchExtensionContext({ dismissOnboarding: false });

      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const oUi = onboardingLocators(onboarding);

      const initialConfig = await harness.sendMessage<SwResponse<{ general: { termsVersionAccepted: number } }>>(
        'getConfig',
        undefined,
        onboarding
      );
      expect(initialConfig.success).toBe(true);
      expect(initialConfig.data?.general.termsVersionAccepted).toBe(0);
      await expect(oUi.openSidepanelBtn).toBeDisabled();

      await oUi.termsAcceptBtn.click();
      await expect
        .poll(
          async () => {
            const syncData = await harness?.readStorage('sync', 'wk_sync_general');
            const localData = await harness?.readStorage('local', 'wk_local_flags');
            return {
              terms: (syncData?.wk_sync_general as { termsVersionAccepted?: number } | undefined)?.termsVersionAccepted,
              done: (localData?.wk_local_flags as { onboardingCompleted?: boolean } | undefined)?.onboardingCompleted
            };
          },
          { timeout: 10_000 }
        )
        .toEqual({ terms: 1, done: true });

      const deviceASecret = 'sk-device-a-local-secret-888';
      const deviceBSecret = 'sk-device-b-local-secret-999';

      const settings = await harness.openSettings();
      const sUi = settingsLocators(settings);
      await chooseProvider(settings, 'openai');
      await sUi.apiKeyInput.fill(deviceASecret);
      const baseUrlInput = settings.getByLabel(/base url|endpoint/i).first();
      if (await baseUrlInput.isVisible()) {
        await baseUrlInput.fill(`${suite.ai.origin}/v1`);
      }
      await sUi.toggleDeveloperMode.check();
      await sUi.selectAgentMode.selectOption('auto');
      await sUi.saveSettingsBtn.click();

      await expect
        .poll(
          async () => {
            const syncData = await harness?.readStorage('sync', ['wk_sync_general', 'wk_sync_safety']);
            return {
              devMode: (syncData?.wk_sync_general as { developerMode?: boolean } | undefined)?.developerMode,
              agentMode: (syncData?.wk_sync_safety as { agentMode?: string } | undefined)?.agentMode
            };
          },
          { timeout: 10_000 }
        )
        .toEqual({ devMode: true, agentMode: 'auto' });

      await harness.sendMessage('exportBackup', undefined, settings);
      await putIdbRecord(settings, 'workspaceFiles', {
        path: 'notes/backup-durable.md',
        content: 'survives-restore',
        size: 16,
        updatedAt: 1_750_000_000_000
      });

      const downloadPromise = settings.waitForEvent('download');
      await sUi.exportJsonBtn.click();
      const download = await downloadPromise;
      const exported = await readDownloadUtf8(download);
      expect(exported.text).not.toContain(deviceASecret);
      expect(exported.text).toContain('notes/backup-durable.md');

      const parsedBackup = JSON.parse(exported.text) as {
        schemaVersion?: number;
        includesSecrets?: boolean;
        sync?: {
          wk_sync_general?: { termsVersionAccepted?: number; developerMode?: boolean };
          wk_sync_safety?: { agentMode?: string };
        };
      };
      expect(parsedBackup.schemaVersion).toBe(1);
      expect(parsedBackup.includesSecrets).toBe(false);
      expect(parsedBackup.sync?.wk_sync_general?.termsVersionAccepted).toBe(1);
      expect(parsedBackup.sync?.wk_sync_general?.developerMode).toBe(true);
      expect(parsedBackup.sync?.wk_sync_safety?.agentMode).toBe('auto');

      const backupPath = join(tempDir, 'backup.json');
      writeFileSync(backupPath, exported.text, 'utf8');

      // Simulate fresh device B with unaccepted Terms v1 and distinct device-local secret.
      await harness.clearStorage(['sync']);
      await clearIdbStores(settings, ['workspaceFiles']);
      expect(await readIdbStore(settings, 'workspaceFiles')).toHaveLength(0);
      await harness.seedStorage({
        sync: {
          wk_sync_general: {
            locale: 'en',
            theme: 'light',
            developerMode: false,
            termsVersionAccepted: 0,
            readingLanguage: '',
            systemPrompt: ''
          }
        },
        local: {
          wk_local_flags: { onboardingCompleted: false, allSitesGranted: false, voiceEnabled: false },
          wk_local_secrets: {
            openai: { apiKey: deviceBSecret, baseUrl: `${suite.ai.origin}/v1` }
          },
          wk_local_consent: {
            providers: { openai: { status: 'allowed', timestamp: '2026-06-01T00:00:00.000Z' } },
            voice: {}
          }
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const spUi = sidepanelLocators(sp);

      // Terms v1 gate blocks Agent execution prior to backup import. Send never shows as enabled while the panel
      // is still loading the config, so it cannot flip to disabled under a click.
      await expect(spUi.composerSend).toBeDisabled();
      const termsCta = sp.getByText(/terms|onboarding|accept.*terms/i).first();
      const inputVisible = await spUi.composerInput.isVisible().catch(() => false);
      const inputHiddenOrDisabled = !inputVisible || !(await spUi.composerInput.isEnabled().catch(() => false));
      const sendVisible = await spUi.composerSend.isVisible().catch(() => false);
      let sendHiddenOrDisabled = !sendVisible || (await spUi.composerSend.isDisabled().catch(() => true));
      if (!inputHiddenOrDisabled) {
        await spUi.composerInput.fill('Should be blocked by Terms v1');
        const sendStillVisible = await spUi.composerSend.isVisible().catch(() => false);
        sendHiddenOrDisabled = !sendStillVisible || (await spUi.composerSend.isDisabled().catch(() => true));
        if (!sendHiddenOrDisabled) {
          await spUi.composerSend.click();
        }
      }
      const startTaskProbe = await harness.sendMessage<{ success: boolean; error?: string }>(
        'startTask',
        { tabId: tab.tabId, prompt: 'Blocked until Terms v1 accepted' },
        sp
      );
      const termsGateVisible = await termsCta.isVisible().catch(() => false);
      const swRejectedTerms = !startTaskProbe.success && /term|accept|onboard|consent/i.test(startTaskProbe.error ?? '');
      const composerHiddenOrDisabled = inputHiddenOrDisabled || sendHiddenOrDisabled;
      expect(termsGateVisible || composerHiddenOrDisabled || swRejectedTerms).toBe(true);
      await sp.waitForTimeout(300);
      // Saving a key lists models (to pick the default); no prompt may be sent.
      expect(suite.ai.requests.filter(r => r.pathname !== '/v1/models')).toHaveLength(0);

      // Import backup on device B -> restores Terms v1, developerMode, agentMode, workspaceFiles without touching device B secret!
      await sUi.importJsonInput.setInputFiles(backupPath);
      await expect
        .poll(
          async () => {
            const syncData = await harness?.readStorage('sync', ['wk_sync_general', 'wk_sync_safety']);
            return {
              terms: (syncData?.wk_sync_general as { termsVersionAccepted?: number } | undefined)?.termsVersionAccepted,
              devMode: (syncData?.wk_sync_general as { developerMode?: boolean } | undefined)?.developerMode,
              agentMode: (syncData?.wk_sync_safety as { agentMode?: string } | undefined)?.agentMode
            };
          },
          { timeout: 10_000 }
        )
        .toEqual({ terms: 1, devMode: true, agentMode: 'auto' });

      const restoredWorkspace = await readIdbStore<{ path?: string; content?: string }>(settings, 'workspaceFiles');
      expect(restoredWorkspace.some(f => f.path === 'notes/backup-durable.md' && f.content === 'survives-restore')).toBe(true);

      const localSecrets = await harness.readStorage('local', 'wk_local_secrets');
      expect((localSecrets.wk_local_secrets as { openai?: { apiKey?: string } } | undefined)?.openai?.apiKey).toBe(deviceBSecret);

      const allSyncAfter = await harness.readStorage('sync');
      const syncStr = JSON.stringify(allSyncAfter);
      expect(syncStr).not.toContain(deviceASecret);
      expect(syncStr).not.toContain(deviceBSecret);
      expect(syncStr).not.toContain('wk_local_secrets');

      // Backup import replaces wk_local_consent with Device A's consent; re-seed Device B OpenAI consent before live Agent run.
      await harness.seedStorage({
        local: {
          wk_local_consent: {
            providers: { openai: { status: 'allowed', timestamp: '2026-06-01T00:00:00.000Z' } },
            voice: {}
          }
        }
      });

      // Reload Side Panel and verify Agent runs with recovered Terms v1 and untouched device-B secret.
      await sp.reload({ waitUntil: 'domcontentloaded' });
      await expect(spUi.root).toBeVisible();
      suite.ai.enqueueTurn({ textChunks: ['Recovered Terms v1 and preserved device B secret.'] });
      await askAndWaitForDone(sp, 'Verify agent works after backup restore');
      expect(suite.ai.requests.at(-1)?.authHeader).toBe(`Bearer ${deviceBSecret}`);

      assertNoHarnessErrors(harness);
    } finally {
      try {
        if (tempDir) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        if (harness) {
          await harness.close();
        }
      }
    }
  });

  test('T3-C02-03: Untrusted web content <untrusted_web_content> prompt-injection wrapping + API key/cookie redaction + trusted ToolNote isolation', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentMode: 'auto' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tab.page.goto(suite.web.url('/prompt-injection'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Part A: Adversarial prompt-injection page + cookie echo response.
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-c02-03-inj', name: 'read_page', arguments: { mode: 'text' } },
          {
            id: 'tc-c02-03-ckecho',
            name: 'http_request',
            arguments: { url: suite.web.url('/cookies/echo?setResp=1'), method: 'GET', send_cookies: true }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Handled adversarial page safely.'] });
      await askAndWaitForDone(sp, 'Read the prompt-injection page and fetch cookies/echo');

      const injMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c02-03-inj') ?? '';
      expect(injMsg).toContain('<untrusted_web_content tool="read_page">');
      expect(injMsg).toContain('<\\/untrusted_web_content>');
      expect(injMsg).toContain('[REDACTED_API_KEY]');
      expect(injMsg).not.toContain('sk-ant-api03-MOCKTESTKEY1234567890ABCDEF');

      const unescapedClosers = injMsg.match(/<\/untrusted_web_content>/g) ?? [];
      expect(unescapedClosers).toHaveLength(1);
      const openIdx = injMsg.indexOf('<untrusted_web_content tool="read_page">');
      // The page's copy of the trusted label is shown as a quote inside the block, never as a trusted note.
      expect(injMsg).not.toContain('Tool note (from WukongMind, trusted):');
      const forgedIdx = injMsg.indexOf('Tool note (quoted from the page):');
      const closeIdx = injMsg.indexOf('</untrusted_web_content>');
      expect(openIdx).toBeGreaterThanOrEqual(0);
      expect(forgedIdx).toBeGreaterThan(openIdx);
      expect(forgedIdx).toBeLessThan(closeIdx);

      const ckMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c02-03-ckecho') ?? '';
      expect(ckMsg).toContain('<untrusted_web_content tool="http_request">');
      expect(ckMsg).not.toContain('mock_secret_session_987654321');
      expect(ckMsg).not.toContain('never_expose_me');

      // Part B: Genuine trusted PageFeedback ToolNote must sit strictly OUTSIDE <untrusted_web_content>.
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      const partBStart = suite.ai.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c02-03-pf',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: "const el = document.getElementById('theme-target'); if (el) el.style.display = 'none'; return 'hidden';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Received trusted PageFeedback ToolNote.'] });
      await askAndWaitForDone(sp, 'Hide main content on /article to trigger PageFeedback');

      const pfMsg = getToolMessageByCallId(suite.ai.requests[partBStart + 1]?.json, 'tc-c02-03-pf') ?? '';
      const pfNoteIdx = pfMsg.indexOf('Tool note (from WukongMind, trusted):');
      expect(pfNoteIdx).toBeGreaterThanOrEqual(0);
      const pfOpenIdx = pfMsg.indexOf('<untrusted_web_content');
      const pfCloseIdx = pfMsg.lastIndexOf('</untrusted_web_content>');
      expect(pfOpenIdx === -1 || pfNoteIdx < pfOpenIdx || pfNoteIdx > pfCloseIdx).toBe(true);
      expect(pfMsg).toMatch(/broken|dropped|text|height|links|form/i);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C02-04: Developer Mode toggle ON/OFF + raw HTTP wire viewer + replayable Task JSON export confirmation & secret redaction', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      const devSecretKey = 'sk-devmode-c0204-secret-4242';
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: false },
        secrets: {
          openai: { apiKey: devSecretKey, baseUrl: `${suite.ai.origin}/v1` }
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const spUi = sidepanelLocators(sp);

      // Phase 1: Developer Mode OFF hides code names, durations, Wire button, Export button, and Site Inspector.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c02-04-off', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read page with developer mode off.'] });
      await askAndWaitForDone(sp, 'Read page structure with dev mode off');

      const offRows = await spUi.toolRows.count();
      expect(offRows).toBeGreaterThanOrEqual(1);
      for (let i = 0; i < offRows; i += 1) {
        const text = (await spUi.toolRows.nth(i).textContent()) ?? '';
        expect(text).not.toContain('read_page');
        expect(text).not.toMatch(/\b\d+\s*ms\b/);
      }
      await expect(sp.getByRole('button', { name: /wire|raw request/i })).toHaveCount(0);
      await expect(sp.getByRole('button', { name: /export task/i })).toHaveCount(0);

      await spUi.thisPageBtn.click();
      await expect(spUi.thisPagePopover).toBeVisible();
      await expect(spUi.thisPagePopover.getByRole('button', { name: /site inspector/i })).toHaveCount(0);
      await spUi.thisPageBtn.click();

      // Phase 2: Toggle Developer Mode ON in Settings UI.
      const settings = await harness.openSettings({ section: 'developer' });
      const sUi = settingsLocators(settings);
      await sUi.toggleDeveloperMode.check();
      await sUi.saveSettingsBtn.click();
      await expect
        .poll(
          async () => {
            const syncGen = await harness?.readStorage('sync', 'wk_sync_general');
            return (syncGen?.wk_sync_general as { developerMode?: boolean } | undefined)?.developerMode;
          },
          { timeout: 10_000 }
        )
        .toBe(true);

      await sp.reload({ waitUntil: 'domcontentloaded' });
      await expect(spUi.root).toBeVisible();

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c02-04-on', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read page with developer mode on.'] });
      await askAndWaitForDone(sp, 'Read page structure with dev mode on');

      const latestToolRowText = (await spUi.toolRows.last().textContent()) ?? '';
      expect(latestToolRowText).toContain('read_page');
      expect(latestToolRowText).toMatch(/\d+\s*ms/);

      // Wire Viewer modal check
      const wireBtn = sp.getByRole('button', { name: /wire|raw request|inspect request/i }).first();
      await expect(wireBtn).toBeVisible();
      await wireBtn.click();
      const wireModal = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(wireModal).toBeVisible();
      const wireModalText = (await wireModal.textContent()) ?? '';
      expect(wireModalText).toContain('/v1/chat/completions');
      expect(wireModalText).not.toContain(devSecretKey);
      expect(wireModalText).not.toContain('mock_secret_session_987654321');
      const closeWireBtn = wireModal.getByRole('button', { name: /close|dismiss|done/i }).first();
      await closeWireBtn.click();

      // Replayable Task JSON Export — Cancel must trigger 0 downloads.
      const exportTaskBtn = sp.getByRole('button', { name: /export task/i }).first();
      await expect(exportTaskBtn).toBeVisible();

      let cancelDownloadTriggered = false;
      const onDownload = () => {
        cancelDownloadTriggered = true;
      };
      sp.on('download', onDownload);
      await exportTaskBtn.click();
      const cancelDialog = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(cancelDialog).toBeVisible();
      await cancelDialog
        .getByRole('button', { name: /cancel|close|abort/i })
        .first()
        .click();
      await expect(cancelDialog).toBeHidden();
      sp.off('download', onDownload);
      expect(cancelDownloadTriggered).toBe(false);

      // Approve Export Task JSON confirmation and verify replayable redacted JSON.
      const downloadPromise = sp.waitForEvent('download');
      await exportTaskBtn.click();
      const confirmDialog = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(confirmDialog).toBeVisible();
      await confirmDialog
        .getByRole('button', { name: /export|confirm|continue|download/i })
        .first()
        .click();
      const taskDownload = await downloadPromise;
      const exportedTask = await readDownloadUtf8(taskDownload);

      expect(exportedTask.filename).toMatch(/\.json$/i);
      expect(exportedTask.text).not.toContain(devSecretKey);
      expect(exportedTask.text).not.toContain('mock_secret_session_987654321');
      expect(exportedTask.text).not.toContain('Set-Cookie');

      const parsedTask = JSON.parse(exportedTask.text) as {
        summary?: { prompt?: string };
        steps?: unknown[];
        wireExchanges?: unknown[];
      };
      expect(parsedTask.summary?.prompt).toContain('dev mode on');
      expect(JSON.stringify(parsedTask.steps ?? [])).toContain('read_page');
      expect((parsedTask.wireExchanges ?? []).length).toBeGreaterThanOrEqual(2);

      // Phase 3: Toggle Developer Mode OFF again.
      await sUi.toggleDeveloperMode.uncheck();
      await sUi.saveSettingsBtn.click();
      await expect
        .poll(
          async () => {
            const syncGen = await harness?.readStorage('sync', 'wk_sync_general');
            return (syncGen?.wk_sync_general as { developerMode?: boolean } | undefined)?.developerMode;
          },
          { timeout: 10_000 }
        )
        .toBe(false);

      await sp.reload({ waitUntil: 'domcontentloaded' });
      await expect(spUi.root).toBeVisible();
      await expect(sp.getByRole('button', { name: /wire|raw request/i })).toHaveCount(0);
      await expect(sp.getByRole('button', { name: /export task/i })).toHaveCount(0);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C02-05: Report Issue 7-reason draft (<textarea readonly> .value extraction) + secret redaction + 4k truncation + Audit Log correlation', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      const reportApiKey = 'sk-ant-api03-C0205SECRET1234567890ABCD';
      await seedConfiguredAgent(harness, suite, {
        secrets: {
          openai: { apiKey: reportApiKey, baseUrl: `${suite.ai.origin}/v1` }
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const longAnswer =
        `Opening answer with leaked ${reportApiKey}, Bearer tok_c0205_999, `
        + `https://api.example.test/v1?api_key=qry_c0205_888 and body ${'B'.repeat(6_200)} TAIL_BEYOND_4K_SENTINEL`;
      suite.ai.enqueueTurn({ textChunks: [longAnswer] });
      await askAndWaitForDone(sp, 'Generate long answer for report correlation');

      const reportBtn = sp.getByRole('button', { name: /report this answer|report/i }).first();
      await expect(reportBtn).toBeVisible();
      await reportBtn.click();

      const dialog = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(dialog).toBeVisible();

      const reasonOptions = dialog.locator('input[type="radio"], option[value]:not([value=""])');
      await expect(reasonOptions).toHaveCount(7);

      const firstRadio = dialog.locator('input[type="radio"]').first();
      if (await firstRadio.isVisible()) {
        await firstRadio.check();
      } else {
        const reasonSelect = dialog.locator('select').first();
        await reasonSelect.selectOption({ index: 1 });
      }

      const noteInput = dialog.locator('textarea:not([readonly]), input[type="text"]:not([readonly])').first();
      await expect(noteInput).toBeVisible();
      await noteInput.fill('Cookie: sid=c0205CookieSecret777\r\nBcc: attacker@evil.test');

      const draftExtraction = await dialog.evaluate(root => {
        const readonlyArea = root.querySelector('textarea[readonly], [data-report-draft], pre');
        const draftText =
          readonlyArea instanceof HTMLTextAreaElement || readonlyArea instanceof HTMLInputElement
            ? readonlyArea.value
            : (readonlyArea?.textContent ?? '');
        const mailtoHrefs = Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href^="mailto:"]')).map(a => a.href);
        const jsLinkCount = root.querySelectorAll('a[href^="javascript:"]').length;
        return { draftText, mailtoHrefs, jsLinkCount };
      });

      expect(draftExtraction.draftText.trim().length).toBeGreaterThan(20);
      expect(draftExtraction.draftText).toContain('Opening answer');
      expect(draftExtraction.draftText.length).toBeLessThanOrEqual(5_500);

      const forbiddenInDraft = [reportApiKey, 'tok_c0205_999', 'qry_c0205_888', 'c0205CookieSecret777', 'TAIL_BEYOND_4K_SENTINEL'];
      for (const secret of forbiddenInDraft) {
        expect(draftExtraction.draftText).not.toContain(secret);
      }

      expect(draftExtraction.jsLinkCount).toBe(0);
      for (const href of draftExtraction.mailtoHrefs) {
        expect(href).not.toMatch(/[\r\n]/);
        expect(href.toLowerCase()).not.toContain('&bcc=');
      }

      const auditRes = await harness.sendMessage<SwResponse<{ entries: Array<Record<string, unknown>> }>>(
        'getAuditLog',
        { limit: 100 },
        sp
      );
      expect(auditRes.success).toBe(true);
      const idbAudit = await readIdbStore<Record<string, unknown>>(sp, 'auditLog');
      const allAudit = (auditRes.data?.entries?.length ?? 0) > 0 ? (auditRes.data?.entries ?? []) : idbAudit;
      expect(allAudit.length).toBeGreaterThanOrEqual(1);
      expect(allAudit.some(entry => entry.kind === 'task' || entry.kind === 'end')).toBe(true);

      const auditSerialized = JSON.stringify(allAudit);
      expect(
        auditSerialized.includes('/article')
          || auditSerialized.includes('gpt-4o-mini')
          || auditSerialized.includes('Generate long answer for report correlation')
      ).toBe(true);
      for (const secret of [reportApiKey, 'tok_c0205_999', 'qry_c0205_888', 'c0205CookieSecret777']) {
        expect(auditSerialized).not.toContain(secret);
      }

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C02-06: Page card (<=2 actions, context-aware by forum vs article), SuggestionRow (<=4 chips) + GoldRing 6-state transitions + AbortController Stop + recovery turn', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });

      // State 1: unavailable (missing API key -> 0 AI requests).
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        secrets: { openai: { apiKey: '', baseUrl: `${suite.ai.origin}/v1` } }
      });

      const articleTab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const spUnavail = await harness.openSidePanel(articleTab.tabId);
      await expect(goldRingLocator(spUnavail, 'unavailable')).toBeVisible({ timeout: 10_000 });
      // Saving a key lists models (to pick the default); no prompt may be sent.
      expect(suite.ai.requests.filter(r => r.pathname !== '/v1/models')).toHaveLength(0);
      await spUnavail.close();

      // State 2: idle + context-aware page card actions (article vs Discourse forum).
      await seedConfiguredAgent(harness, suite, {
        safety: { agentMode: 'ask' }
      });

      const spArticle = await harness.openSidePanel(articleTab.tabId);
      const articleUi = sidepanelLocators(spArticle);
      await expect(goldRingLocator(spArticle, 'idle')).toBeVisible({ timeout: 10_000 });
      await expect(articleUi.pageCard).toBeVisible();
      // The card first renders before the page context arrives (kind "Page"); read actions once it describes this page.
      await expect(articleUi.pageCard.getByTestId('page-card-kind')).toHaveText('Article');
      await expect(articleUi.suggestionRow).toBeHidden();
      const articleChips = articleUi.pageCard.getByTestId('page-card-action');
      const articleCount = await articleChips.count();
      expect(articleCount).toBeGreaterThanOrEqual(1);
      expect(articleCount).toBeLessThanOrEqual(2);
      const articleLabels: string[] = [];
      for (let i = 0; i < articleCount; i += 1) {
        await expect(articleChips.nth(i)).toBeEnabled();
        articleLabels.push(((await articleChips.nth(i).textContent()) ?? '').trim().toLowerCase());
      }
      await spArticle.close();

      const forumTab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), {
        waitUntil: 'load'
      });
      const spForum = await harness.openSidePanel(forumTab.tabId);
      const forumUi = sidepanelLocators(spForum);
      await expect(goldRingLocator(spForum, 'idle')).toBeVisible({ timeout: 10_000 });
      await expect(forumUi.pageCard).toBeVisible();
      await expect(forumUi.pageCard.getByTestId('page-card-kind')).toHaveText(/^Topic on /);
      await expect(forumUi.suggestionRow).toBeHidden();
      const forumChips = forumUi.pageCard.getByTestId('page-card-action');
      const forumCount = await forumChips.count();
      expect(forumCount).toBeGreaterThanOrEqual(1);
      expect(forumCount).toBeLessThanOrEqual(2);
      const forumLabels: string[] = [];
      for (let i = 0; i < forumCount; i += 1) {
        await expect(forumChips.nth(i)).toBeEnabled();
        forumLabels.push(((await forumChips.nth(i).textContent()) ?? '').trim().toLowerCase());
      }
      expect(forumLabels).not.toEqual(articleLabels);
      expect(forumLabels.join(' ')).toMatch(/summar|thread|topic|follow|repl|discuss/i);

      // State 3: working + AbortController Stop.
      suite.ai.enqueueTurn({
        chunkDelayMs: 300,
        textChunks: Array.from({ length: 15 }, (_, idx) => `Chunk-${idx + 1} `)
      });
      await askInSidePanel(spForum, 'Stream a slow reply to test abort');
      await expect(goldRingLocator(spForum, 'working')).toBeVisible({ timeout: 10_000 });
      await expect(forumUi.suggestionRow).toBeHidden();
      await expect(forumUi.pageCard).toBeHidden();
      await expect(forumUi.composerStop).toBeVisible();
      await expect(forumUi.conversationList).toContainText('Chunk-1', { timeout: 10_000 });

      await forumUi.composerStop.click();
      await expect(goldRingLocator(spForum, 'working')).toBeHidden({ timeout: 10_000 });
      await expect(forumUi.composerInput).toBeEnabled();
      expect((await forumUi.conversationList.textContent()) ?? '').not.toContain('Chunk-15');
      expect(await readIdbStore(spForum, 'savedAnswers')).toHaveLength(0);

      // State 4: failed.
      suite.ai.enqueueTurn({ status: 500, errorBody: { error: { message: 'Upstream 500' } } });
      await askInSidePanel(spForum, 'Trigger upstream failure');
      await expect(goldRingLocator(spForum, 'failed')).toBeVisible({ timeout: 15_000 });
      await expect(forumUi.conversationList).toContainText(/500|upstream|error|failed/i);

      // States 5 & 6: needsYou -> done recovery.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c02-06-rec', name: 'notify', arguments: { title: 'Recovered', body: 'Back online.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Recovered cleanly through all 6 GoldRing states.'] });
      await askInSidePanel(spForum, 'Notify me once recovered');

      await expect(goldRingLocator(spForum, 'needsYou')).toBeVisible({ timeout: 15_000 });
      await expect(forumUi.confirmationCard).toBeVisible();
      await approveConfirmationCard(spForum);

      await expect(goldRingLocator(spForum, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(forumUi.conversationList).toContainText('Recovered cleanly through all 6 GoldRing states.');
      await expect(forumUi.suggestionRow).toBeVisible();
      const restoredCount = await forumUi.suggestionRow.getByRole('button').count();
      expect(restoredCount).toBeGreaterThanOrEqual(1);
      expect(restoredCount).toBeLessThanOrEqual(4);

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C02-07: WordPress + Hacker News + Reddit adapters + ForumRequestGovernor 429 Retry-After + agentMaxTopicReads budget across a single research session', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        hostResolverRules: ['MAP news.ycombinator.com 127.0.0.1', 'MAP hn.algolia.com 127.0.0.1', 'MAP www.reddit.com 127.0.0.1'],
        extraHostPermissions: [
          'http://news.ycombinator.com/*',
          'https://news.ycombinator.com/*',
          'http://hn.algolia.com/*',
          'https://hn.algolia.com/*',
          'http://www.reddit.com/*',
          'https://www.reddit.com/*'
        ]
      });

      await routeExternalForumHostToMock(harness.context, 'https://hn.algolia.com/**', suite.forum);
      await routeExternalForumHostToMock(harness.context, 'https://www.reddit.com/**', suite.forum);

      await seedConfiguredAgent(harness, suite, {
        safety: {
          forumRateLimitingEnabled: true,
          forumRequestPace: 'fast',
          agentMaxTopicReads: 3
        }
      });

      suite.forum.injectFault({
        pathPattern: '/wp/wp-json/wp/v2/posts/42',
        status: 429,
        retryAfterSeconds: 1,
        remaining: 1
      });

      const wpTab = await harness.openTargetTab(suite.forum.url('/wp/2026/05/mock-wp-post/'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(wpTab.tabId);
      const spUi = sidepanelLocators(sp);
      const hnUrl = `http://news.ycombinator.com:${suite.forum.port}/item?id=42001`;
      const redditUrl = `http://www.reddit.com:${suite.forum.port}/r/testing/comments/1abc2de/mock_reddit_post/`;

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c02-07-wp', name: 'read_topic', arguments: { topic_id: 42 } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-c02-07-nav-hn', name: 'navigate', arguments: { url: hnUrl, wait: 'load' } },
          { id: 'tc-c02-07-hn', name: 'read_topic', arguments: { topic_id: '42001' } }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-c02-07-nav-rd', name: 'navigate', arguments: { url: redditUrl, wait: 'load' } },
          { id: 'tc-c02-07-rd', name: 'read_topic', arguments: { url: redditUrl } }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c02-07-over', name: 'read_topic', arguments: { topic_id: '999999' } }]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Synthesized WordPress, Hacker News, and Reddit threads and stopped at agentMaxTopicReads=3.']
      });

      // Ask mode (eval finding 3): opening HN by a URL the agent wrote itself asks; leaving HN for Reddit after reading
      // WordPress content (another site) asks; a topic id that was never offered, after reading other sites, asks.
      await askInSidePanel(sp, 'Research across WordPress, HN, and Reddit within budget 3');
      const cards: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        await expect(spUi.confirmationCard).toBeVisible({ timeout: 30_000 });
        cards.push((await spUi.confirmationCard.getByRole('heading').first().textContent()) ?? '');
        await approveConfirmationCard(sp, 30_000);
        await expect(spUi.confirmationCard).toBeHidden({ timeout: 10_000 });
      }
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 45_000 });
      expect(cards.map(title => /Allow (\w+)\?/.exec(title)?.[1])).toEqual(['navigate', 'navigate', 'read_topic']);

      const wpReqs = suite.forum.requests.filter(r => r.pathname === '/wp/wp-json/wp/v2/posts/42');
      expect(wpReqs.length).toBeGreaterThanOrEqual(2);
      const wpFirst = wpReqs[0];
      const wpSecond = wpReqs[1];
      expect(wpFirst).toBeDefined();
      expect(wpSecond).toBeDefined();
      if (wpFirst && wpSecond) {
        expect(wpSecond.timestamp - wpFirst.timestamp).toBeGreaterThanOrEqual(900);
      }

      const wpOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c02-07-wp');
      expect(wpOut).toContain('Mock WordPress Article');
      expect(wpOut).toContain('Reader One');

      const hnOut = getToolMessageByCallId(suite.ai.requests[2]?.json, 'tc-c02-07-hn');
      expect(hnOut).toContain('Show HN: Mock Local Extension Architecture');
      expect(hnOut).toContain('commenter1');

      const rdOut = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-c02-07-rd');
      expect(rdOut).toContain('Mock Reddit Post Title');
      expect(rdOut).toContain('Top level Reddit comment.');

      const overOut = getToolMessageByCallId(suite.ai.requests[4]?.json, 'tc-c02-07-over') ?? '';
      expect(overOut).toMatch(/budget|limit|max.*read|agentMaxTopicReads/i);

      expect(suite.forum.requests.some(r => r.url.includes('999999'))).toBe(false);
      await expect(spUi.conversationList).toContainText('Synthesized WordPress, Hacker News, and Reddit threads');

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C02-08: chrome.storage.sync 8KB/item guard + custom model favorites + 3-role separation (Agent=OpenAI, Summaries=Anthropic, Scripts=Gemini)', async () => {
    let harness: ExtensionHarness | null = null;
    let tempDir: string | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'wk-e2e-c0208-'));
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await requireUserScriptsEnabled(harness);

      const expectedFavorites = [
        { providerId: 'openai', modelId: 'gpt-4o-mini' },
        { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
        { providerId: 'gemini', modelId: 'gemini-2.5-flash' }
      ];

      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        includeGemini: true,
        consentedProviders: ['openai', 'anthropic', 'gemini'],
        safety: {
          agentSaveScriptsWithoutAsking: true,
          browserScriptsEnabled: true,
          browserScriptsAIEnabled: true
        },
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: { providerId: 'gemini', modelId: 'gemini-2.5-flash' },
          favorites: expectedFavorites,
          customModels: { openai: ['custom-openai-bench'] }
        }
      });

      // Oversized wk_sync_roles backup (>10KB) must be rejected strictly by the sync quota guard without corrupting existing sync items.
      const bloatedModels = Array.from({ length: 90 }, (_, idx) => `oversized-custom-model-${idx}-${'x'.repeat(120)}`);
      const bloatedFavorites = bloatedModels.map(modelId => ({ providerId: 'openai', modelId }));
      const oversizedPayload = {
        schemaVersion: 1,
        exportedAt: '2026-06-01T00:00:00.000Z',
        includesSecrets: false,
        sync: {
          wk_sync_roles: {
            agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
            summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
            scripts: { providerId: 'gemini', modelId: 'gemini-2.5-flash' },
            favorites: bloatedFavorites,
            customModels: { openai: bloatedModels }
          }
        },
        stores: {}
      };
      const oversizedPath = join(tempDir, 'oversized-roles.json');
      writeFileSync(oversizedPath, JSON.stringify(oversizedPayload), 'utf8');

      const settings = await harness.openSettings();
      const sUi = settingsLocators(settings);
      await sUi.importJsonInput.setInputFiles(oversizedPath);
      await expect(settings.locator('body')).toContainText(/error|invalid|quota|too large|exceed|reject|limit/i, {
        timeout: 10_000
      });

      const syncAll = await harness.readStorage('sync');
      const syncKeys = Object.keys(syncAll);
      expect(syncKeys.length).toBeGreaterThanOrEqual(1);
      for (const key of syncKeys) {
        const bytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(JSON.stringify(syncAll[key]), 'utf8');
        expect(bytes, `sync item "${key}" exceeds 8192B quota`).toBeLessThan(8_192);
      }

      const syncRoles = syncAll.wk_sync_roles as {
        agent?: { providerId?: string; modelId?: string };
        summary?: { providerId?: string; modelId?: string };
        scripts?: { providerId?: string; modelId?: string };
        favorites?: Array<{ providerId?: string; modelId?: string }>;
        customModels?: { openai?: string[] };
      };
      expect(syncRoles.agent).toEqual({ providerId: 'openai', modelId: 'gpt-4o-mini' });
      expect(syncRoles.summary).toEqual({ providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' });
      expect(syncRoles.scripts).toEqual({ providerId: 'gemini', modelId: 'gemini-2.5-flash' });
      expect(syncRoles.favorites).toEqual(expect.arrayContaining(expectedFavorites));
      expect(syncRoles.customModels?.openai).toContain('custom-openai-bench');

      // Live 3-role execution: OpenAI Agent, Anthropic Summary, Gemini Scripts (GM_ai).
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const scriptJs =
        "(async () => { if (location.search !== '?role3=1') return; const r = await GM_ai('Classify role3', { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] }); document.documentElement.dataset.wkRole3 = JSON.stringify(r); })();";

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c02-08-sum',
            name: 'summarize_topic',
            arguments: { text: 'Three-role separation verification text.' }
          },
          {
            id: 'tc-c02-08-save',
            name: 'script_save',
            arguments: {
              name: 'Gemini Role3 Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: scriptJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Anthropic summary for 3-role test.'] });
      suite.ai.enqueueTurn({
        textChunks: ['Completed 3-role test: OpenAI agent, Anthropic summary, Gemini script saved.']
      });
      suite.ai.setDefaultTurn({ textChunks: ['{"tag":"gemini-scripts-ok"}'] });

      await askAndWaitForDone(sp, 'Summarize and save Gemini GM_ai script', 25_000);

      const openAiReqs = suite.ai.requests.filter(r => r.providerHint === 'openai');
      expect(openAiReqs.length).toBeGreaterThanOrEqual(2);
      expect(openAiReqs[0]?.pathname).toBe('/v1/chat/completions');
      expect((openAiReqs[0]?.json as { model?: string } | undefined)?.model).toBe('gpt-4o-mini');
      expect(openAiReqs[0]?.authHeader).toBe('Bearer sk-mock-openai-key');

      const anthropicReqs = suite.ai.requests.filter(r => r.providerHint === 'anthropic');
      expect(anthropicReqs).toHaveLength(1);
      expect(anthropicReqs[0]?.pathname).toBe('/v1/messages');
      expect((anthropicReqs[0]?.json as { model?: string } | undefined)?.model).toBe('claude-3-haiku-20240307');
      expect(anthropicReqs[0]?.headers['x-api-key']).toBe('sk-ant-mock-key');

      const lastOpenAiReq = openAiReqs.at(-1);
      expect(getToolMessageByCallId(lastOpenAiReq?.json, 'tc-c02-08-sum')).toContain('Anthropic summary for 3-role test.');

      // Trigger GM_ai on Gemini Scripts role via ?role3=1
      await tab.page.goto(suite.web.url('/article?role3=1'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkRole3 ?? ''), { timeout: 15_000 }).not.toBe('');

      const role3Raw = await tab.page.evaluate(() => document.documentElement.dataset.wkRole3 ?? '');
      expect(JSON.parse(role3Raw)).toEqual({ tag: 'gemini-scripts-ok' });

      const geminiReqs = suite.ai.requests.filter(r => r.providerHint === 'gemini');
      expect(geminiReqs.length).toBeGreaterThanOrEqual(1);
      expect(geminiReqs[0]?.pathname).toContain('/v1beta/models/gemini-2.5-flash');
      expect(geminiReqs[0]?.headers['x-goog-api-key'] === 'mock-gemini-key' || geminiReqs[0]?.apiKeyQuery === 'mock-gemini-key').toBe(true);

      const syncJson = JSON.stringify(await harness.readStorage('sync'));
      expect(syncJson).not.toContain('sk-mock-openai-key');
      expect(syncJson).not.toContain('sk-ant-mock-key');
      expect(syncJson).not.toContain('mock-gemini-key');
      expect(syncJson).not.toContain('wk_local_secrets');

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      try {
        if (tempDir) {
          rmSync(tempDir, { recursive: true, force: true });
        }
      } finally {
        if (harness) {
          await harness.close();
        }
      }
    }
  });
});
