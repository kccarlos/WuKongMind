import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  actOnScriptReviewSheet,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getExtensionOnlyErrors,
  readDownloadUtf8,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

interface ScriptRecordSnapshot {
  readonly id: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly version?: number;
  readonly authorVersion?: string;
  readonly updateAvailable?: boolean;
  readonly latestVersion?: string;
  readonly consecutiveLoadErrors?: number;
  readonly disabledReason?: string;
  readonly errors?: Array<{ kind?: string; message?: string }>;
  readonly js?: string;
  readonly metadata?: {
    readonly requirePins?: Record<string, string>;
    readonly preservedHeaders?: string[];
  };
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

test.describe('F15 — Userscript Engine & .user.js Lifecycle (Chrome 138+ chrome.userScripts)', () => {
  test('T1-F15-01: script_save with verify-before-save, approval sheet, chrome.userScripts registration, and auto-run on reload', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: false, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-ssave1',
            name: 'script_save',
            arguments: {
              name: 'Article Badge Script',
              match_rules: [`${suite.web.origin}/article*`],
              injection_time: 'document-end',
              environment: 'isolated',
              js: "const b = document.createElement('div'); b.id = 'wk-saved-badge'; b.textContent = 'Saved Script Active'; document.body.prepend(b);",
              css: '#wk-saved-badge { border: 2px solid rgb(176, 127, 12); padding: 6px; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved and verified Article Badge Script.'] });

      await askInSidePanel(sp, 'Save a script that adds a gold badge to this article');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 20_000 });

      const ui = sidepanelLocators(sp);
      if (await ui.scriptReviewSheet.isVisible().catch(() => false)) {
        await actOnScriptReviewSheet(sp, 'enable');
      } else {
        const approveBtn = ui.confirmationCard.getByRole('button', { name: /save|approve|allow|add/i }).first();
        await expect(approveBtn).toBeVisible();
        await approveBtn.click();
      }
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      expect(suite.web.requests.filter(r => r.pathname === '/article').length).toBeGreaterThanOrEqual(2);

      const savedScripts = await readIdbStore<ScriptRecordSnapshot>(sp, 'scripts');
      expect(savedScripts.some(s => s.name === 'Article Badge Script' && s.enabled === true)).toBe(true);

      const sw = await harness.getServiceWorker();
      const registered = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registered.length).toBeGreaterThanOrEqual(1);
      for (const reg of registered) {
        expect(reg.id.startsWith('_')).toBe(false);
        if (reg.worldId) {
          expect(reg.worldId.startsWith('_')).toBe(false);
        }
      }

      await tab.page.reload({ waitUntil: 'load' });
      const badge = tab.page.locator('#wk-saved-badge');
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText('Saved Script Active');
      expect(await badge.evaluate(el => getComputedStyle(el).borderTopColor)).toBe('rgb(176, 127, 12)');

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toContainText('Article Badge Script');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F15-02: Full Agent userscript CRUD lifecycle (script_list, script_read, script_update, script_delete)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // 1. script_save
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-crud-save',
            name: 'script_save',
            arguments: {
              name: 'CRUD Banner',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "const el = document.createElement('div'); el.id = 'wk-crud'; el.textContent = 'CRUD v1'; document.body.prepend(el);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved CRUD Banner v1.'] });
      await askAndWaitForDone(sp, 'Save CRUD Banner v1');

      const scripts = await readIdbStore<ScriptRecordSnapshot>(sp, 'scripts');
      const savedId = scripts[0]?.id;
      expect(savedId).toBeTruthy();
      if (!savedId) {
        throw new Error('Expected saved script ID');
      }

      // 2. script_list + script_read + script_update
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-crud-list', name: 'script_list', arguments: { domain: '127.0.0.1' } },
          { id: 'tc-crud-read', name: 'script_read', arguments: { script_id: savedId } },
          {
            id: 'tc-crud-upd',
            name: 'script_update',
            arguments: {
              script_id: savedId,
              js: "const el = document.createElement('div'); el.id = 'wk-crud'; el.textContent = 'CRUD v2'; document.body.prepend(el);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Listed, read, and updated CRUD Banner to v2.'] });
      await askAndWaitForDone(sp, 'List, read, and update CRUD Banner');

      const updateTurnBody = suite.ai.requests.at(-1)?.body ?? '';
      expect(updateTurnBody).toContain(savedId);
      expect(updateTurnBody).toContain('CRUD Banner');
      expect(updateTurnBody).toContain('// ==UserScript==');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-crud')).toHaveText('CRUD v2');

      // 3. script_delete
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-crud-del', name: 'script_delete', arguments: { script_id: savedId } }] });
      suite.ai.enqueueTurn({ textChunks: ['Deleted CRUD Banner.'] });
      await askInSidePanel(sp, 'Delete CRUD Banner');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);
      const sw = await harness.getServiceWorker();
      const registeredAfterDelete = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registeredAfterDelete.some(s => s.id.includes(savedId))).toBe(false);

      await tab.page.reload({ waitUntil: 'load' });
      expect(await tab.page.locator('#wk-crud').count()).toBe(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F15-03: Per-script isolated worldId via chrome.userScripts prevents cross-script and MAIN-world leakage', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-iso-a',
            name: 'script_save',
            arguments: {
              name: 'Isolated A',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "globalThis.__wkSecretA = 'alpha-only'; document.documentElement.dataset.aSawB = String(typeof globalThis.__wkSecretB); setTimeout(() => { document.documentElement.dataset.aSawBLate = String(typeof globalThis.__wkSecretB); }, 50);"
            }
          },
          {
            id: 'tc-iso-b',
            name: 'script_save',
            arguments: {
              name: 'Isolated B',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "globalThis.__wkSecretB = 'beta-only'; document.documentElement.dataset.bSawA = String(typeof globalThis.__wkSecretA); setTimeout(() => { document.documentElement.dataset.bSawALate = String(typeof globalThis.__wkSecretA); }, 50);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved both isolated scripts.'] });

      await askAndWaitForDone(sp, 'Save two isolated scripts');

      const sw = await harness.getServiceWorker();
      const registered = await sw.evaluate(() => chrome.userScripts.getScripts());
      const worldIds = registered.map(s => s.worldId).filter((w): w is string => typeof w === 'string' && w.length > 0);
      expect(new Set(worldIds).size).toBeGreaterThanOrEqual(2);
      for (const wid of worldIds) {
        expect(wid.startsWith('_')).toBe(false);
      }

      await tab.page.reload({ waitUntil: 'load' });
      await expect
        .poll(() =>
          tab.page.evaluate(() => ({
            aSawB: document.documentElement.dataset.aSawB,
            aSawBLate: document.documentElement.dataset.aSawBLate,
            bSawA: document.documentElement.dataset.bSawA,
            bSawALate: document.documentElement.dataset.bSawALate,
            mainA: typeof (window as unknown as Record<string, unknown>).__wkSecretA,
            mainB: typeof (window as unknown as Record<string, unknown>).__wkSecretB
          }))
        )
        .toEqual({
          aSawB: 'undefined',
          aSawBLate: 'undefined',
          bSawA: 'undefined',
          bSawALate: 'undefined',
          mainA: 'undefined',
          mainB: 'undefined'
        });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F15-04: SPA pushState, replaceState, and popstate route-change re-execution on /spa', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-spa-us',
            name: 'script_save',
            arguments: {
              name: 'SPA Route Tracker',
              match_rules: [`${suite.web.origin}/spa*`],
              environment: 'isolated',
              js: "const log = document.getElementById('wk-spa-log') || (() => { const d = document.createElement('div'); d.id = 'wk-spa-log'; document.body.appendChild(d); return d; })(); const entry = document.createElement('span'); entry.className = 'wk-spa-hit'; entry.textContent = location.pathname; log.appendChild(entry);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved SPA Route Tracker script.'] });
      await askAndWaitForDone(sp, 'Save SPA Route Tracker script');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-spa-log .wk-spa-hit').first()).toHaveText('/spa');

      const spaHttpCountAfterReload = suite.web.requests.filter(r => r.pathname.startsWith('/spa')).length;
      // The re-run goes through the service worker, so each route only gets its run while it stays current: wait for it
      // before navigating on (a run that lands after the tab moved on is skipped; the newer route runs on its own).
      const hits = tab.page.locator('#wk-spa-log .wk-spa-hit');
      await tab.page.click('#nav-thread-1');
      await expect(hits).toHaveText(['/spa', '/spa/thread-1']);
      await tab.page.click('#nav-thread-2');
      await expect(hits).toHaveText(['/spa', '/spa/thread-1', '/spa/thread-2']);
      await tab.page.click('#nav-replace');
      await expect(hits).toHaveText(['/spa', '/spa/thread-1', '/spa/thread-2', '/spa/replaced']);
      await tab.page.goBack();
      await expect(hits).toHaveText(['/spa', '/spa/thread-1', '/spa/thread-2', '/spa/replaced', '/spa/thread-1']);
      expect(suite.web.requests.filter(r => r.pathname.startsWith('/spa')).length).toBe(spaHttpCountAfterReload);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F15-05: Script version history archival and rollback restores prior v1 behavior', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // v1
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-ver-1',
            name: 'script_save',
            arguments: {
              name: 'Versioned Banner',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "const b = document.createElement('div'); b.id = 'wk-ver-banner'; b.textContent = 'Version One'; document.body.prepend(b);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved v1.'] });
      await askAndWaitForDone(sp, 'Save version 1');
      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-ver-banner')).toHaveText('Version One');

      const scripts = await readIdbStore<ScriptRecordSnapshot>(sp, 'scripts');
      const scriptId = scripts[0]?.id;
      expect(scriptId).toBeTruthy();
      if (!scriptId) {
        throw new Error('Expected script ID');
      }

      // v2
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-ver-2',
            name: 'script_update',
            arguments: {
              script_id: scriptId,
              js: "const b = document.createElement('div'); b.id = 'wk-ver-banner'; b.textContent = 'Version Two'; document.body.prepend(b);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Updated to v2.'] });
      await askAndWaitForDone(sp, 'Update to version 2');
      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-ver-banner')).toHaveText('Version Two');

      const versions = await readIdbStore<{ js?: string }>(sp, 'scriptVersions');
      expect(versions.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(versions)).toContain('Version One');

      const settings = await harness.openSettings({ section: 'scripts' });
      const historyBtn = settings.getByRole('button', { name: /history|versions|rollback|restore/i }).first();
      await expect(historyBtn).toBeVisible();
      await historyBtn.click();
      const restoreBtn = settings.getByRole('button', { name: /restore|rollback/i }).first();
      await expect(restoreBtn).toBeVisible();
      await restoreBtn.click();
      // The Restore click handler is fire-and-forget: wait until rollbackScript has resolved (it persists the
      // restored revision and re-registers it with chrome.userScripts before replying) before reloading.
      await expect(settings.locator('#section-scripts').getByRole('status')).toHaveText('Done');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-ver-banner')).toHaveText('Version One');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F15-06: .user.js serialization & export preserves standard, @wukong-*, and unknown headers verbatim', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/demo.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');

      const settings = await harness.openSettings({ section: 'scripts' });
      const downloadPromise = settings.waitForEvent('download');
      const exportScriptBtn = settings.getByRole('button', { name: /export.*\.user\.js|export script|download/i }).first();
      await expect(exportScriptBtn).toBeVisible();
      await exportScriptBtn.click();

      const download = await downloadPromise;
      const { filename, text } = await readDownloadUtf8(download);
      expect(filename.endsWith('.user.js')).toBe(true);
      expect(text).toContain('// ==UserScript==');
      expect(text).toContain('// ==/UserScript==');
      expect(text).toContain('@name');
      expect(text).toContain('Mock Demo Script');
      expect(text).toContain('@version');
      expect(text).toContain('1.0.0');
      expect(text).toContain('http://127.0.0.1:*/*');
      expect(text).toContain('http://127.0.0.1:*/status/*');
      expect(text).toContain('GM_addStyle');
      expect(text).toContain('GM_xmlhttpRequest');
      expect(text).toContain('@connect');
      expect(text).toContain(`${suite.web.origin}/scripts/lib-helper.js`);
      expect(text).toContain('@antifeature');
      expect(text).toContain('mock-preserved-header');
      expect(text).toContain('@wukong-');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F16 — Tampermonkey GM_* / GM.* Subset & GM_ai / GM_ai.map', () => {
  test('T1-F16-01: GM_addStyle applies CSP-safe adoptedStyleSheets, cleans up on disable, and GM_info/GM_log work without @grant', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/strict-csp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-1',
            name: 'script_save',
            arguments: {
              name: 'CSP Style & Info Probe',
              match_rules: [`${suite.web.origin}/strict-csp*`],
              environment: 'isolated',
              injection_time: 'document-end',
              grants: [],
              js: "GM_addStyle('#csp-main { background-color: rgb(239, 233, 220) !important; }'); GM_log('gm-log-ok'); document.documentElement.dataset.wkHandler = GM_info.scriptHandler; document.documentElement.dataset.wkScriptName = GM_info.script.name;"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved CSP Style & Info Probe.'] });

      await askAndWaitForDone(sp, 'Style this strict CSP page and inspect GM_info');
      await tab.page.reload({ waitUntil: 'load' });

      await expect
        .poll(() =>
          tab.page.evaluate(() => ({
            bg: getComputedStyle(document.querySelector('#csp-main') as HTMLElement).backgroundColor,
            handler: document.documentElement.dataset.wkHandler,
            name: document.documentElement.dataset.wkScriptName
          }))
        )
        .toEqual({
          bg: 'rgb(239, 233, 220)',
          handler: 'WukongMind',
          name: 'CSP Style & Info Probe'
        });

      await sidepanelLocators(sp).thisPageBtn.click();
      const popover = sidepanelLocators(sp).thisPagePopover;
      await expect(popover).toBeVisible();
      const toggle = popover.getByRole('switch', { name: /CSP Style & Info Probe/i }).first();
      await toggle.uncheck();

      await expect
        .poll(() => tab.page.evaluate(() => getComputedStyle(document.querySelector('#csp-main') as HTMLElement).backgroundColor))
        .not.toBe('rgb(239, 233, 220)');

      const scriptsRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      expect(scriptsRes.data?.scripts.find(s => s.name === 'CSP Style & Info Probe')?.enabled).toBe(false);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F16-02: GM_getValue/setValue/deleteValue/listValues sync map and GM.* Promise equivalents persist across reloads', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-2',
            name: 'script_save',
            arguments: {
              name: 'GM Storage Counter',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: [
                'GM_getValue',
                'GM_setValue',
                'GM_deleteValue',
                'GM_listValues',
                'GM.getValue',
                'GM.setValue',
                'GM.deleteValue',
                'GM.listValues'
              ],
              js: "(async () => { const prev = GM_getValue('counter', 0); const next = prev + 1; GM_setValue('counter', next); GM_setValue('tempKey', 'ephemeral'); const keysBefore = GM_listValues(); GM_deleteValue('tempKey'); await GM.setValue('asyncTag', 'run-' + next); const asyncRead = await GM.getValue('asyncTag', ''); const keysAfter = await GM.listValues(); document.documentElement.dataset.wkStorageResult = JSON.stringify({ prev, next, keysBefore, asyncRead, keysAfter }); })();"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved GM Storage Counter.'] });
      await askAndWaitForDone(sp, 'Save a counter userscript');

      const readSnapshot = async () => {
        await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkStorageResult ?? '')).not.toBe('');
        const raw = await tab.page.evaluate(() => document.documentElement.dataset.wkStorageResult ?? '{}');
        return JSON.parse(raw) as {
          prev: number;
          next: number;
          keysBefore: string[];
          asyncRead: string;
          keysAfter: string[];
        };
      };

      await tab.page.reload({ waitUntil: 'load' });
      const snapA = await readSnapshot();

      await tab.page.reload({ waitUntil: 'load' });
      const snapB = await readSnapshot();

      expect(snapB.prev).toBe(snapA.next);
      expect(snapB.next).toBe(snapA.next + 1);
      expect(snapB.keysBefore).toEqual(expect.arrayContaining(['counter', 'tempKey']));
      expect(snapB.keysAfter).not.toContain('tempKey');
      expect(snapB.keysAfter).toEqual(expect.arrayContaining(['counter', 'asyncTag']));
      expect(snapB.asyncRead).toBe(`run-${snapB.next}`);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F16-03: GM_xmlhttpRequest and GM.xmlHttpRequest fetch @connect-allowed host and record scriptRequest in Audit Log', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, agentConfirmBeforeWrites: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const apiUrl = suite.web.url('/api/spa-data');

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-3',
            name: 'script_save',
            arguments: {
              name: 'GM XHR Reader',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_xmlhttpRequest', 'GM.xmlHttpRequest'],
              connect: ['127.0.0.1'],
              js: `GM_xmlhttpRequest({ method: 'GET', url: '${apiUrl}', onload: async (res) => { const parsed = JSON.parse(res.responseText); const res2 = await GM.xmlHttpRequest({ method: 'GET', url: '${apiUrl}?via=promise' }); document.documentElement.dataset.wkXhr = JSON.stringify({ status1: res.status, items: parsed.items, status2: res2.status }); } });`
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved GM XHR Reader.'] });
      await askAndWaitForDone(sp, 'Save a script that fetches /api/spa-data');

      await tab.page.reload({ waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkXhr ?? '')).not.toBe('');

      const xhrResult = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkXhr ?? '{}')) as {
        status1: number;
        items: string[];
        status2: number;
      };
      expect(xhrResult).toEqual({ status1: 200, items: ['alpha', 'beta'], status2: 200 });
      expect(suite.web.requests.some(r => r.pathname === '/api/spa-data' && Object.keys(r.query).length === 0)).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/api/spa-data' && (r.query.via ?? []).includes('promise'))).toBe(true);

      const audit = await harness.sendMessage<
        SwResponse<{ entries: Array<{ kind?: string; method?: string; status?: number; url?: string }> }>
      >('getAuditLog', { limit: 50 }, sp);
      const scriptReqs = (audit.data?.entries ?? []).filter(
        e => e.kind === 'scriptRequest' && e.method === 'GET' && e.status === 200 && String(e.url ?? '').includes('/api/spa-data')
      );
      expect(scriptReqs.length).toBeGreaterThanOrEqual(2);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F16-04: GM_registerMenuCommand renders actionable menu item in This page popover and GM_unregisterMenuCommand removes it', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-4',
            name: 'script_save',
            arguments: {
              name: 'Menu Command Demo',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_registerMenuCommand', 'GM_unregisterMenuCommand'],
              js: "const cmdId = GM_registerMenuCommand('Toggle Reading Highlight', () => { document.documentElement.dataset.wkMenuRan = 'yes'; GM_unregisterMenuCommand(cmdId); });"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Menu Command Demo.'] });
      await askAndWaitForDone(sp, 'Add a menu command to highlight this page');

      await tab.page.reload({ waitUntil: 'load' });
      await sidepanelLocators(sp).thisPageBtn.click();
      const popover = sidepanelLocators(sp).thisPagePopover;
      await expect(popover).toBeVisible();
      await expect(popover).toContainText('Menu Command Demo');

      const cmdBtn = popover.getByRole('button', { name: 'Toggle Reading Highlight' }).first();
      await expect(cmdBtn).toBeVisible();
      await cmdBtn.click();

      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkMenuRan)).toBe('yes');
      await expect(popover.getByRole('button', { name: 'Toggle Reading Highlight' })).toHaveCount(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F16-05: GM_ai calls Scripts model role with JSON Schema output and records scriptAI entry in Audit Log', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true },
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-5',
            name: 'script_save',
            arguments: {
              name: 'AI Article Tagger',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: "(async () => { if (!location.search) return; const res = await GM_ai('Classify heading: ' + document.querySelector('h1').textContent, { type: 'object', properties: { topic: { type: 'string' }, score: { type: 'number' } }, required: ['topic', 'score'] }); document.documentElement.dataset.wkAiTag = JSON.stringify(res); })();"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved AI Article Tagger.'] });
      suite.ai.setDefaultTurn({
        textChunks: ['{"topic":"extensions","score":9}'],
        usage: { inputTokens: 60, outputTokens: 12 }
      });

      await askAndWaitForDone(sp, 'Create a script that tags this article using GM_ai');
      await tab.page.goto(suite.web.url('/article?gm_ai=run'), { waitUntil: 'load' });

      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkAiTag ?? '')).not.toBe('');

      const rawTag = await tab.page.evaluate(() => document.documentElement.dataset.wkAiTag ?? '{}');
      expect(rawTag).not.toContain('sk-mock-openai-key');
      expect(JSON.parse(rawTag)).toEqual({ topic: 'extensions', score: 9 });
      expect(suite.ai.requests.some(r => r.authHeader === 'Bearer sk-mock-openai-key')).toBe(true);

      const audit = await harness.sendMessage<
        SwResponse<{ entries: Array<{ kind?: string; scriptName?: string; tokensIn?: number; tokensOut?: number }> }>
      >('getAuditLog', { limit: 50 }, sp);
      const aiEntry = (audit.data?.entries ?? []).find(e => e.kind === 'scriptAI' && e.scriptName === 'AI Article Tagger');
      expect(aiEntry).toBeDefined();
      expect(aiEntry?.tokensIn ?? 0).toBeGreaterThan(0);
      expect(aiEntry?.tokensOut ?? 0).toBeGreaterThan(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F16-06: GM_ai.map batches items and hits SHA-256 disk cache with zero AI requests on reload', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-6',
            name: 'script_save',
            arguments: {
              name: 'AI Section Mapper',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: "(async () => { if (!location.search) return; const items = [{ id: 's1', text: 'Deterministic Verification Against Real Browsers' }, { id: 's2', text: 'Prompt Caching and Safe Tool Boundaries' }]; const mapped = await GM_ai.map(items, 'Return one lowercase tag per section', 'text'); document.documentElement.dataset.wkAiMap = JSON.stringify(mapped); })();"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved AI Section Mapper.'] });
      suite.ai.setDefaultTurn({
        textChunks: ['{"s1":"testing","s2":"security"}'],
        usage: { inputTokens: 80, outputTokens: 15 }
      });

      await askAndWaitForDone(sp, 'Save a GM_ai.map script for sections');

      const aiCallsBeforeFirstLoad = suite.ai.requests.length;
      await tab.page.goto(suite.web.url('/article?gm_ai=map'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? '')).not.toBe('');
      expect(JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? '{}'))).toEqual({
        s1: 'testing',
        s2: 'security'
      });

      const aiCallsAfterFirstLoad = suite.ai.requests.length;
      expect(aiCallsAfterFirstLoad).toBeGreaterThan(aiCallsBeforeFirstLoad);

      await tab.page.reload({ waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? '')).not.toBe('');
      expect(JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkAiMap ?? '{}'))).toEqual({
        s1: 'testing',
        s2: 'security'
      });
      expect(suite.ai.requests.length).toBe(aiCallsAfterFirstLoad);

      const audit = await harness.sendMessage<
        SwResponse<{ entries: Array<{ kind?: string; timestamp?: number; itemsFromCache?: number; itemsAsked?: number }> }>
      >('getAuditLog', { limit: 50 }, sp);
      const latestAi = (audit.data?.entries ?? [])
        .filter(e => e.kind === 'scriptAI')
        .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
        .at(-1);
      expect(latestAi).toBeDefined();
      expect((latestAi?.itemsFromCache ?? 0) >= 2 || latestAi?.itemsAsked === 0).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F17 — Script Error Capture, Auto-Disable, Repair & URL Import/Updates', () => {
  test('T1-F17-01: Script runtime errors (sync throw and async timer) are captured and shown in This page popover', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/broken.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');

      await tab.page.reload({ waitUntil: 'load' });

      await expect
        .poll(async () => {
          const list = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          const broken = list.data?.scripts.find(s => s.name === 'Broken Mock Script');
          return broken?.errors?.length ?? 0;
        })
        .toBeGreaterThanOrEqual(1);

      const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const broken = listRes.data?.scripts.find(s => s.name === 'Broken Mock Script');
      expect(broken?.enabled).toBe(true);
      expect(broken?.consecutiveLoadErrors).toBe(1);
      expect(broken?.errors?.some(e => e.kind === 'script')).toBe(true);

      await sidepanelLocators(sp).thisPageBtn.click();
      await expect(sidepanelLocators(sp).thisPagePopover).toContainText('Broken Mock Script');
      await expect(sidepanelLocators(sp).thisPagePopover).toContainText(/Mock script failure on missing selector/i);

      await expect(sidepanelLocators(sp).pageCard.getByTestId('page-card-action').first()).toContainText(/looks broken/i);
      const extErrors = getExtensionOnlyErrors(harness);
      expect(extErrors.consoleErrors).toEqual([]);
      expect(extErrors.pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T1-F17-02: Three consecutive failing page loads auto-disable a broken script with disabledReason', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/broken.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');

      for (let i = 1; i <= 3; i += 1) {
        await tab.page.reload({ waitUntil: 'load' });
        await expect
          .poll(async () => {
            const list = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
            return list.data?.scripts.find(s => s.name === 'Broken Mock Script')?.consecutiveLoadErrors ?? 0;
          })
          .toBeGreaterThanOrEqual(i);
      }

      const listAfter3 = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const broken = listAfter3.data?.scripts.find(s => s.name === 'Broken Mock Script');
      expect(broken?.enabled).toBe(false);
      expect(broken?.consecutiveLoadErrors ?? 0).toBeGreaterThanOrEqual(3);
      expect(Boolean(broken?.disabledReason)).toBe(true);
      const errCountAt3 = broken?.errors?.length ?? 0;

      await sidepanelLocators(sp).thisPageBtn.click();
      const popover = sidepanelLocators(sp).thisPagePopover;
      await expect(popover).toContainText('Broken Mock Script');
      await expect(popover.getByRole('button', { name: /let the agent fix it|fix it/i }).first()).toBeVisible();

      // 4th reload must not run the disabled script
      await tab.page.reload({ waitUntil: 'load' });
      const listAfter4 = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const brokenAfter4 = listAfter4.data?.scripts.find(s => s.name === 'Broken Mock Script');
      expect(brokenAfter4?.errors?.length ?? 0).toBe(errCountAt3);

      const extErrors = getExtensionOnlyErrors(harness);
      expect(extErrors.pageErrors).toEqual([]);
      expect(extErrors.consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T1-F17-03: One-tap "Let the Agent fix it" repairs a broken script, shows Fixed ScriptCard, and supports Undo', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/broken.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');

      await tab.page.reload({ waitUntil: 'load' });
      await expect
        .poll(async () => {
          const list = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          return list.data?.scripts.find(s => s.name === 'Broken Mock Script')?.errors?.length ?? 0;
        })
        .toBeGreaterThanOrEqual(1);

      const listBefore = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const brokenId = listBefore.data?.scripts.find(s => s.name === 'Broken Mock Script')?.id;
      expect(brokenId).toBeTruthy();
      if (!brokenId) {
        throw new Error('Expected broken script ID');
      }

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f17-fix',
            name: 'script_update',
            arguments: {
              script_id: brokenId,
              enabled: true,
              js: "const el = document.querySelector('#theme-target'); if (el) { el.dataset.wkFixed = 'true'; }"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Fixed Broken Mock Script by guarding the selector lookup.'] });

      await sidepanelLocators(sp).thisPageBtn.click();
      const fixBtn = sidepanelLocators(sp)
        .thisPagePopover.getByRole('button', { name: /let the agent fix it|fix it/i })
        .first();
      await expect(fixBtn).toBeVisible();
      await fixBtn.click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      expect(suite.ai.requests[0]?.body).toContain('Mock script failure on missing selector');
      expect(suite.ai.requests[0]?.body).toContain('<untrusted_web_content');

      await tab.page.reload({ waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.querySelector('#theme-target')?.getAttribute('data-wk-fixed'))).toBe('true');

      const undoBtn = sidepanelLocators(sp).conversationList.getByRole('button', { name: /undo/i }).first();
      await expect(undoBtn).toBeVisible();
      await undoBtn.click();

      await expect
        .poll(async () => {
          const list = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          return list.data?.scripts.find(s => s.id === brokenId)?.js ?? '';
        })
        .toContain('Mock script failure on missing selector');

      const extErrors = getExtensionOnlyErrors(harness);
      expect(extErrors.pageErrors).toEqual([]);
      expect(extErrors.consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T1-F17-04: .user.js URL import opens Review Sheet showing host, @match, plain-language grants, @require pin & code', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f17-nav', name: 'navigate', arguments: { url: suite.web.url('/scripts/demo.user.js') } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Opened the script review sheet for Mock Demo Script.'] });

      await askInSidePanel(sp, 'Open the demo userscript link');

      const sheet = sidepanelLocators(sp).scriptReviewSheet;
      await expect(sheet).toBeVisible({ timeout: 15_000 });
      await expect(sheet).toContainText('Mock Demo Script');
      await expect(sheet).toContainText('127.0.0.1');
      await expect(sheet).toContainText('http://127.0.0.1:*/*');
      await expect(sheet).toContainText('lib-helper.js');
      await expect(sheet.getByRole('button', { name: /add and turn on/i }).first()).toBeVisible();
      await expect(sheet.getByRole('button', { name: /keep off/i }).first()).toBeVisible();
      await expect(sheet.getByRole('button', { name: /cancel/i }).first()).toBeVisible();

      expect(suite.web.requests.some(r => r.pathname === '/scripts/demo.user.js' && !r.headers.cookie)).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/scripts/lib-helper.js' && !r.headers.cookie)).toBe(true);

      const listBefore = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      expect(listBefore.data?.scripts ?? []).toHaveLength(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F17-05: URL import "Add and turn on" injects with pinned @require while "Add, keep off" stores script disabled', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/demo.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toBeVisible();
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v1]');

      await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/demo-v2.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'disabled');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).not.toContainText('Mock Demo v2');

      const scripts = await readIdbStore<ScriptRecordSnapshot>(sp, 'scripts');
      const v1 = scripts.find(s => s.enabled === true);
      const v2 = scripts.find(s => s.enabled === false);
      expect(v1).toBeDefined();
      expect(v2).toBeDefined();

      const rawPins = v1?.metadata?.requirePins as unknown;
      const pinDigests: string[] = Array.isArray(rawPins)
        ? rawPins.map(entry =>
            typeof entry === 'string'
              ? entry
              : typeof (entry as { sha256?: unknown } | null)?.sha256 === 'string'
                ? String((entry as { sha256: string }).sha256)
                : ''
          )
        : Object.values((rawPins ?? {}) as Record<string, unknown>).map(entry => (typeof entry === 'string' ? entry : ''));
      expect(pinDigests.some(digest => /^[a-f0-9]{64}$/i.test(digest))).toBe(true);
      expect(JSON.stringify(v1)).toContain('mock-preserved-header');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F17-06: Script update check surfaces "Update available" badge without auto-applying and updates via diff review', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);
      suite.web.setUpdateScriptVersion('1.0.0');

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/demo-update.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');

      suite.web.setUpdateScriptVersion('2.0.0');
      const settings = await harness.openSettings({ section: 'scripts' });
      const checkUpdatesBtn = settings.getByRole('button', { name: /check for updates|check updates/i }).first();
      await expect(checkUpdatesBtn).toBeVisible();
      await checkUpdatesBtn.click();

      await expect(settings.locator('body')).toContainText(/Update available/i);
      const listBefore = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, settings);
      const pendingScript = listBefore.data?.scripts[0];
      expect(pendingScript?.updateAvailable).toBe(true);
      expect(pendingScript?.latestVersion).toBe('2.0.0');

      // Verify v1 still runs before approval (never auto-applied)
      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('Mock Demo v1');

      const reviewBtn = settings.getByRole('button', { name: /review update|update/i }).first();
      await expect(reviewBtn).toBeVisible();
      await reviewBtn.click();

      const reviewSheet = sidepanelLocators(settings).scriptReviewSheet;
      await expect(reviewSheet).toBeVisible();
      await expect(reviewSheet).toContainText('GM_ai');
      await actOnScriptReviewSheet(settings, 'update');

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('[wk:Mock Demo v2]');

      const listAfter = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, settings);
      expect(listAfter.data?.scripts[0]?.authorVersion).toBe('2.0.0');
      expect(listAfter.data?.scripts[0]?.updateAvailable).toBe(false);
      expect((await readIdbStore(settings, 'scriptVersions')).length).toBeGreaterThanOrEqual(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
