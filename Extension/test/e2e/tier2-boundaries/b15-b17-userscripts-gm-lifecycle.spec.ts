import { type Page, expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  actOnScriptReviewSheet,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  getToolMessagesFromRequest,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { DESIGN_TOKENS, goldRingLocator, settingsLocators, sidepanelLocators } from '../helpers/selectors';

interface ScriptRecordSnapshot {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly authorVersion?: string;
  readonly matchRules?: readonly string[];
  readonly grants?: readonly string[];
  readonly connectHosts?: readonly string[];
  readonly js?: string;
  readonly consecutiveLoadErrors?: number;
  readonly disabledReason?: string | null;
  readonly updateAvailable?: boolean;
  readonly errors?: ReadonlyArray<{ readonly kind?: string; readonly message?: string }>;
}

let suite: MockSuite;

function assertNoExtensionErrors(harness: ExtensionHarness): void {
  const extErrors = getExtensionOnlyErrors(harness);
  expect(extErrors.pageErrors).toEqual([]);
  expect(extErrors.consoleErrors).toEqual([]);
}

async function declineConfirmationCard(sidepanel: Page, timeoutMs = 15_000): Promise<void> {
  const ui = sidepanelLocators(sidepanel);
  await expect(ui.confirmationCard).toBeVisible({ timeout: timeoutMs });
  await expect(goldRingLocator(sidepanel, 'needsYou')).toBeVisible({ timeout: timeoutMs });
  const denyBtn = ui.confirmationCard.getByRole('button', { name: /decline|deny|cancel|reject|don't|no/i }).first();
  await expect(denyBtn).toBeVisible();
  await denyBtn.click();
}

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.beforeEach(() => {
  suite.resetAll();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('F15 — Boundary & Security: Userscript Engine & .user.js Lifecycle', () => {
  test('T2-F15-01: script_save rejects missing js+css and empty or invalid match_rules without persisting or registering', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f15-empty-body',
            name: 'script_save',
            arguments: { name: 'Empty Body', match_rules: [`${suite.web.origin}/article*`] }
          },
          { id: 'tc-f15-no-rules', name: 'script_save', arguments: { name: 'No Rules', match_rules: [], js: 'console.log(1);' } },
          {
            id: 'tc-f15-bad-pattern',
            name: 'script_save',
            arguments: { name: 'Bad Pattern', match_rules: ['not-a-valid-match-pattern'], js: 'console.log(1);' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected all three invalid script_save calls.'] });

      await askAndWaitForDone(sp, 'Test invalid script_save inputs');

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(3);
      expect(toolMessages[0] ?? '').toMatch(/js.*css|empty|provide|required/i);
      expect(toolMessages[1] ?? '').toMatch(/match_rules|empty|required/i);
      expect(toolMessages[2] ?? '').toMatch(/match|pattern|invalid/i);

      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);
      const sw = await harness.getServiceWorker();
      const registered = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registered).toHaveLength(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F15-02: Verify-before-save refuses a JS-erroring script even when confirm_change=true', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f15-verify-crash',
            name: 'script_save',
            arguments: {
              name: 'Broken On Load',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              confirm_change: true,
              js: "throw new TypeError('Intentional verify-before-save crash');"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Refused saving script because verify-before-save caught a JS error.'] });

      await askAndWaitForDone(sp, 'Save a crashing script with confirm_change=true');

      const verifyCrashMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f15-verify-crash');
      expect(verifyCrashMsg).toBeDefined();
      expect(verifyCrashMsg ?? '').toMatch(/Intentional verify-before-save crash|not saved|error|refused|failed/i);
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);

      const sw = await harness.getServiceWorker();
      const registered = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registered).toHaveLength(0);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F15-03: Declining the script approval sheet does not persist, register, or execute the script', async () => {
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
            id: 'tc-f15-decline-save',
            name: 'script_save',
            arguments: {
              name: 'Declined Badge',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "const d = document.createElement('div'); d.id = 'wk-declined-badge'; d.textContent = 'Should Not Exist'; document.body.prepend(d);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['User declined saving Declined Badge.'] });

      await askInSidePanel(sp, 'Save Declined Badge');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });

      const sheetVisible = await sidepanelLocators(sp)
        .scriptReviewSheet.isVisible()
        .catch(() => false);
      if (sheetVisible) {
        await actOnScriptReviewSheet(sp, 'cancel');
      } else {
        await declineConfirmationCard(sp);
      }

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const declineSaveMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f15-decline-save');
      expect(declineSaveMsg).toBeDefined();
      expect(declineSaveMsg ?? '').toMatch(/The user declined this action\.|declined|cancel/i);
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);

      const sw = await harness.getServiceWorker();
      const registered = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registered).toHaveLength(0);

      await tab.page.reload({ waitUntil: 'load' });
      expect(await tab.page.locator('#wk-declined-badge').count()).toBe(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F15-04: script_read, script_update, and script_delete on an unknown script_id return clean errors without mutating stored scripts', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Save 1 baseline script
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f15-save-base',
            name: 'script_save',
            arguments: {
              name: 'Keep Me Safe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "document.documentElement.dataset.wkKeepSafe = 'yes';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Keep Me Safe.'] });
      await askAndWaitForDone(sp, 'Save baseline script');

      // Query & mutate unknown ID
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f15-read-unk', name: 'script_read', arguments: { script_id: 'script-does-not-exist-999' } },
          { id: 'tc-f15-upd-unk', name: 'script_update', arguments: { script_id: 'script-does-not-exist-999', js: 'console.log(2);' } },
          { id: 'tc-f15-del-unk', name: 'script_delete', arguments: { script_id: 'script-does-not-exist-999' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['All three unknown script_id calls returned not-found errors.'] });
      await askAndWaitForDone(sp, 'Test unknown script ID operations');

      for (const callId of ['tc-f15-read-unk', 'tc-f15-upd-unk', 'tc-f15-del-unk']) {
        const msg = getToolMessageByCallId(suite.ai.requests[3]?.json, callId);
        expect(msg).toBeDefined();
        expect(msg ?? '').toMatch(/not found|unknown|no script|does not exist/i);
      }

      const scripts = await readIdbStore<ScriptRecordSnapshot>(sp, 'scripts');
      expect(scripts).toHaveLength(1);
      expect(scripts[0]?.name).toBe('Keep Me Safe');
      expect(scripts[0]?.enabled).toBe(true);

      const sw = await harness.getServiceWorker();
      const registered = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registered.length).toBeGreaterThanOrEqual(1);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F15-05: Global browserScriptsEnabled=false kill-switch unregisters live scripts, blocks execution, and all registered id/worldId values never start with _', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f15-ks-save',
            name: 'script_save',
            arguments: {
              name: 'Kill Switch Marker Script',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              js: "const m = document.createElement('div'); m.id = 'wk-killswitch-marker'; m.textContent = 'LIVE'; document.body.prepend(m);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Kill Switch Marker Script.'] });
      await askAndWaitForDone(sp, 'Save kill-switch marker script');

      const sw = await harness.getServiceWorker();
      const registeredBefore = await sw.evaluate(() => chrome.userScripts.getScripts());
      expect(registeredBefore.length).toBeGreaterThanOrEqual(1);
      for (const reg of registeredBefore) {
        expect(reg.id.startsWith('_'), `chrome.userScripts id "${reg.id}" must not start with _`).toBe(false);
        if (reg.worldId !== undefined) {
          expect(reg.worldId.startsWith('_'), `chrome.userScripts worldId "${reg.worldId}" must not start with _`).toBe(false);
        }
      }

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-killswitch-marker')).toBeVisible();

      // Turn global kill-switch OFF via Settings UI
      const settings = await harness.openSettings({ section: 'scripts' });
      const killSwitch = settings
        .locator('input[type="checkbox"][name*="browserScriptsEnabled"], [data-testid*="kill-switch"], [data-testid*="scripts-enabled"]')
        .or(settings.getByLabel(/enable.*scripts|allow.*scripts|browser scripts/i))
        .first();
      await expect(killSwitch).toBeVisible();
      if (await killSwitch.isChecked()) {
        await killSwitch.uncheck();
      }
      if (
        await settingsLocators(settings)
          .saveSettingsBtn.isVisible()
          .catch(() => false)
      ) {
        await settingsLocators(settings).saveSettingsBtn.click();
      }

      await expect.poll(async () => sw.evaluate(async () => (await chrome.userScripts.getScripts()).length)).toBe(0);

      await tab.page.reload({ waitUntil: 'load' });
      expect(await tab.page.locator('#wk-killswitch-marker').count()).toBe(0);

      // Turn global kill-switch back ON and verify re-registration & non-'_' invariant
      await killSwitch.check();
      if (
        await settingsLocators(settings)
          .saveSettingsBtn.isVisible()
          .catch(() => false)
      ) {
        await settingsLocators(settings).saveSettingsBtn.click();
      }

      await expect.poll(async () => sw.evaluate(async () => (await chrome.userScripts.getScripts()).length)).toBeGreaterThanOrEqual(1);

      const registeredAfter = await sw.evaluate(() => chrome.userScripts.getScripts());
      for (const reg of registeredAfter) {
        expect(reg.id.startsWith('_')).toBe(false);
        if (reg.worldId !== undefined) {
          expect(reg.worldId.startsWith('_')).toBe(false);
        }
      }

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-killswitch-marker')).toBeVisible();

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F16 — Boundary & Security: GM_* / GM.* Subset & GM_ai / GM_ai.map', () => {
  test('T2-F16-01: Calling GM_xmlhttpRequest or GM_getValue without @grant throws "needs @grant" and records api error', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const spaDataUrl = suite.web.url('/api/spa-data');

      const js = `
        if (!location.search) return;
        if (location.search === '?probe=catch') {
          let getValErr = '';
          let xhrErr = '';
          try { GM_getValue('k', 0); } catch (e) { getValErr = String(e && e.message || e); }
          try { GM_xmlhttpRequest({ method: 'GET', url: ${JSON.stringify(spaDataUrl)} }); } catch (e) { xhrErr = String(e && e.message || e); }
          document.documentElement.dataset.wkUngranted = JSON.stringify({ getValErr, xhrErr });
        } else if (location.search === '?probe=uncaught') {
          GM_getValue('k', 0);
        }
      `;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-ungranted',
            name: 'script_save',
            arguments: {
              name: 'Ungranted GM Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: [],
              js
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Ungranted GM Probe.'] });
      await askAndWaitForDone(sp, 'Save ungranted GM probe');

      await tab.page.goto(suite.web.url('/article?probe=catch'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkUngranted ?? '')).not.toBe('');

      const caughtRaw = await tab.page.evaluate(() => document.documentElement.dataset.wkUngranted ?? '{}');
      const caught = JSON.parse(caughtRaw) as { getValErr: string; xhrErr: string };
      expect(caught.getValErr).toMatch(/GM_getValue.*needs @grant GM_getValue/i);
      expect(caught.xhrErr).toMatch(/GM_xmlhttpRequest.*needs @grant GM_xmlhttpRequest/i);
      expect(suite.web.requests.filter(r => r.pathname === '/api/spa-data')).toHaveLength(0);

      await tab.page.goto(suite.web.url('/article?probe=uncaught'), { waitUntil: 'load' });
      await expect
        .poll(async () => {
          const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          const script = (listRes.data?.scripts ?? []).find(s => s.name === 'Ungranted GM Probe');
          return {
            hasApiErr: (script?.errors ?? []).some(e => e.kind === 'api' && /needs @grant/i.test(e.message ?? '')),
            consecutive: script?.consecutiveLoadErrors ?? 0
          };
        })
        .toEqual({ hasApiErr: true, consecutive: expect.any(Number) });

      const finalList = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const saved = (finalList.data?.scripts ?? []).find(s => s.name === 'Ungranted GM Probe');
      expect(saved?.consecutiveLoadErrors ?? 0).toBeGreaterThanOrEqual(1);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F16-02: Calling unsupported GM_cookie, unsafeWindow, or GM_notification throws "not supported in WukongMind" (api error)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const js = `
        if (!location.search) return;
        if (location.search === '?probe=unsupported') {
          const capture = fn => {
            try {
              const val = fn();
              if (typeof val === 'function') { val(); }
              return '';
            } catch (e) {
              return String(e && e.message || e);
            }
          };
          const res = {
            unsafeWindow: capture(() => unsafeWindow),
            GM_cookie: capture(() => GM_cookie),
            GM_notification: capture(() => GM_notification)
          };
          document.documentElement.dataset.wkUnsupported = JSON.stringify(res);
        } else if (location.search === '?probe=unsupported-uncaught') {
          const fn = GM_cookie;
          if (typeof fn === 'function') fn();
        }
      `;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-unsupported',
            name: 'script_save',
            arguments: {
              name: 'Unsupported GM Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['unsafeWindow', 'GM_cookie', 'GM_notification'],
              js
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Unsupported GM Probe.'] });
      await askAndWaitForDone(sp, 'Save unsupported GM probe');

      await tab.page.goto(suite.web.url('/article?probe=unsupported'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkUnsupported ?? '')).not.toBe('');

      const parsed = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkUnsupported ?? '{}')) as {
        unsafeWindow: string;
        GM_cookie: string;
        GM_notification: string;
      };
      expect(parsed.unsafeWindow).toMatch(/not supported in WukongMind/i);
      expect(parsed.GM_cookie).toMatch(/not supported in WukongMind/i);
      expect(parsed.GM_notification).toMatch(/not supported in WukongMind/i);

      await tab.page.goto(suite.web.url('/article?probe=unsupported-uncaught'), { waitUntil: 'load' });
      await expect
        .poll(async () => {
          const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          const script = (listRes.data?.scripts ?? []).find(s => s.name === 'Unsupported GM Probe');
          return (script?.errors ?? []).some(e => e.kind === 'api' && /not supported in WukongMind/i.test(e.message ?? ''));
        })
        .toBe(true);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F16-03: @connect * refuses localhost, 127.0.0.1, and private IPs; cross-host redirect outside @connect is refused on redirect hop', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP public.test 127.0.0.1', 'MAP blocked.test 127.0.0.1'],
      extraHostPermissions: ['http://public.test/*', 'http://blocked.test/*']
    });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, agentMode: 'auto', browserScriptsEnabled: true }
      });

      const port = suite.web.port;
      const publicArticle = `http://public.test:${port}/article`;
      const tab = await harness.openTargetTab(publicArticle, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const wildcardJs = `
        if (location.search !== '?probe=wildcard') return;
        (async () => {
          const tryReq = async url => {
            try {
              await GM.xmlHttpRequest({ method: 'GET', url });
              return { rejected: false, msg: '' };
            } catch (e) {
              return { rejected: true, msg: String(e && e.message || e) };
            }
          };
          const result = {
            loopbackIp: await tryReq('http://127.0.0.1:${port}/api/spa-data'),
            localhost: await tryReq('http://localhost:${port}/api/spa-data'),
            privateIp: await tryReq('http://192.168.1.10/private')
          };
          document.documentElement.dataset.wkWildcard = JSON.stringify(result);
        })();
      `;

      const redirectTarget = encodeURIComponent(`http://blocked.test:${port}/api/spa-data`);
      const redirectJs = `
        if (location.search !== '?probe=redirect') return;
        (async () => {
          try {
            await GM.xmlHttpRequest({ method: 'GET', url: 'http://public.test:${port}/cookies/redirect?to=${redirectTarget}' });
            document.documentElement.dataset.wkRedirect = JSON.stringify({ rejected: false, msg: '' });
          } catch (e) {
            document.documentElement.dataset.wkRedirect = JSON.stringify({ rejected: true, msg: String(e && e.message || e) });
          }
        })();
      `;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-wildcard',
            name: 'script_save',
            arguments: {
              name: 'Wildcard Connect Probe',
              match_rules: ['http://public.test:*/article*'],
              environment: 'isolated',
              grants: ['GM_xmlhttpRequest', 'GM.xmlHttpRequest'],
              connect: ['*'],
              js: wildcardJs
            }
          },
          {
            id: 'tc-f16-redirect',
            name: 'script_save',
            arguments: {
              name: 'Redirect Connect Probe',
              match_rules: ['http://public.test:*/article*'],
              environment: 'isolated',
              grants: ['GM_xmlhttpRequest', 'GM.xmlHttpRequest'],
              connect: ['public.test'],
              js: redirectJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved wildcard and redirect @connect probe scripts.'] });
      await askAndWaitForDone(sp, 'Save @connect security probes');

      await tab.page.goto(`${publicArticle}?probe=wildcard`, { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkWildcard ?? '')).not.toBe('');

      const wildcard = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkWildcard ?? '{}')) as {
        loopbackIp: { rejected: boolean; msg: string };
        localhost: { rejected: boolean; msg: string };
        privateIp: { rejected: boolean; msg: string };
      };
      expect(wildcard.loopbackIp.rejected).toBe(true);
      expect(wildcard.localhost.rejected).toBe(true);
      expect(wildcard.privateIp.rejected).toBe(true);
      expect(suite.web.requests.filter(r => r.pathname === '/api/spa-data')).toHaveLength(0);

      await tab.page.goto(`${publicArticle}?probe=redirect`, { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkRedirect ?? '')).not.toBe('');

      const redirect = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkRedirect ?? '{}')) as {
        rejected: boolean;
        msg: string;
      };
      expect(redirect.rejected).toBe(true);
      expect(redirect.msg).toMatch(/@connect|blocked|disallowed|not allowed|host|redirect/i);
      expect(suite.web.requests.some(r => r.pathname === '/cookies/redirect' && r.headers.host?.startsWith('public.test'))).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/api/spa-data' && r.headers.host?.startsWith('blocked.test'))).toBe(false);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F16-04: GM_setValue exceeding 100 KB per value or 256 KB per script is rejected cleanly without corrupting existing values', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const quotaJs = `
        if (!location.search) return;
        if (location.search === '?probe=quota') {
          GM_setValue('keep', 'baseline-ok');
          let singleThrew = false;
          let singleMsg = '';
          try {
            GM_setValue('tooBig', 'x'.repeat(105 * 1024));
          } catch (e) {
            singleThrew = true;
            singleMsg = String(e && e.message || e);
          }
          GM_setValue('k1', 'a'.repeat(80 * 1024));
          GM_setValue('k2', 'b'.repeat(80 * 1024));
          GM_setValue('k3', 'c'.repeat(80 * 1024));
          let totalThrew = false;
          let totalMsg = '';
          try {
            GM_setValue('k4', 'y'.repeat(30 * 1024));
          } catch (e) {
            totalThrew = true;
            totalMsg = String(e && e.message || e);
          }
          document.documentElement.dataset.wkQuota = JSON.stringify({
            singleThrew,
            singleMsg,
            totalThrew,
            totalMsg,
            kept: GM_getValue('keep'),
            keys: GM_listValues()
          });
        } else if (location.search === '?probe=verify') {
          document.documentElement.dataset.wkVerify = JSON.stringify({
            kept: GM_getValue('keep'),
            keys: GM_listValues()
          });
        }
      `;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-quota',
            name: 'script_save',
            arguments: {
              name: 'GM Quota Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_getValue', 'GM_setValue', 'GM_listValues'],
              js: quotaJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved GM Quota Probe.'] });
      await askAndWaitForDone(sp, 'Save GM storage quota probe');

      await tab.page.goto(suite.web.url('/article?probe=quota'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkQuota ?? '')).not.toBe('');

      const quota = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkQuota ?? '{}')) as {
        singleThrew: boolean;
        totalThrew: boolean;
        kept: string;
        keys: string[];
      };
      expect(quota.singleThrew).toBe(true);
      expect(quota.totalThrew).toBe(true);
      expect(quota.kept).toBe('baseline-ok');
      expect(quota.keys).toEqual(expect.arrayContaining(['keep', 'k1', 'k2', 'k3']));
      expect(quota.keys).not.toContain('tooBig');
      expect(quota.keys).not.toContain('k4');

      await tab.page.goto(suite.web.url('/article?probe=verify'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkVerify ?? '')).not.toBe('');

      const verify = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkVerify ?? '{}')) as {
        kept: string;
        keys: string[];
      };
      expect(verify.kept).toBe('baseline-ok');
      expect(verify.keys).not.toContain('tooBig');
      expect(verify.keys).not.toContain('k4');

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F16-05: GM_ai rejects with GMAiError (off, too_long, provider on 500) classified as service errors that never auto-disable script', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true, browserScriptsAIEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const gmaiJs = `
        if (!location.search) return;
        const captureAi = async (prompt, datasetKey) => {
          try {
            await GM_ai(prompt);
            document.documentElement.dataset[datasetKey] = JSON.stringify({ name: 'OK', code: 'ok' });
          } catch (e) {
            const err = e || {};
            document.documentElement.dataset[datasetKey] = JSON.stringify({ name: String(err.name || ''), code: String(err.code || '') });
          }
        };
        if (location.search === '?case=off') {
          void captureAi('hi', 'wkOff');
        } else if (location.search === '?case=too_long') {
          void captureAi('a'.repeat(24500), 'wkTooLong');
        } else if (location.search === '?case=provider_catch') {
          void captureAi('fail', 'wkProvider');
        } else if (location.search === '?case=provider_unhandled') {
          void GM_ai('unhandled fail');
        }
      `;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-gmai-err',
            name: 'script_save',
            arguments: {
              name: 'GM_ai Error Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: gmaiJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved GM_ai Error Probe.'] });
      await askAndWaitForDone(sp, 'Save GM_ai error probe');

      // 1. browserScriptsAIEnabled = false -> GMAiError code 'off'
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true, browserScriptsAIEnabled: false }
      });
      await tab.page.goto(suite.web.url('/article?case=off'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkOff ?? '')).not.toBe('');
      expect(JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkOff ?? '{}'))).toEqual({
        name: 'GMAiError',
        code: 'off'
      });

      // 2. Prompt > 24,000 chars -> GMAiError code 'too_long' with 0 AI calls
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true, browserScriptsAIEnabled: true }
      });
      const aiCountBefore = suite.ai.requests.length;
      await tab.page.goto(suite.web.url('/article?case=too_long'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkTooLong ?? '')).not.toBe('');
      expect(JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkTooLong ?? '{}'))).toEqual({
        name: 'GMAiError',
        code: 'too_long'
      });
      expect(suite.ai.requests.length).toBe(aiCountBefore);

      // 3. Upstream HTTP 500 -> GMAiError code 'provider'
      suite.ai.setDefaultTurn({ status: 500, errorBody: { error: { message: 'Upstream 500' } } });
      await tab.page.goto(suite.web.url('/article?case=provider_catch'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkProvider ?? '')).not.toBe('');
      expect(JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkProvider ?? '{}'))).toEqual({
        name: 'GMAiError',
        code: 'provider'
      });

      // 4. 4 consecutive unhandled provider failures NEVER auto-disable script
      for (let load = 0; load < 4; load += 1) {
        await tab.page.goto(suite.web.url('/article?case=provider_unhandled'), { waitUntil: 'load' });
        await tab.page.waitForTimeout(250);
      }

      await expect
        .poll(async () => {
          const pollRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          const probeEntry = (pollRes.data?.scripts ?? []).find(s => s.name === 'GM_ai Error Probe');
          return (probeEntry?.errors ?? []).length;
        })
        .toBeGreaterThanOrEqual(1);

      const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const probe = (listRes.data?.scripts ?? []).find(s => s.name === 'GM_ai Error Probe');
      expect(probe).toBeDefined();
      expect(probe?.enabled).toBe(true);
      expect(probe?.consecutiveLoadErrors ?? 0).toBe(0);
      expect(Boolean(probe?.disabledReason)).toBe(false);
      expect((probe?.errors ?? []).length).toBeGreaterThanOrEqual(1);
      for (const err of probe?.errors ?? []) {
        expect(err.kind).toBe('service');
      }

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F16-06: GM_xmlhttpRequest under confirmBeforeWrites=true refuses POST writes and strips Set-Cookie from responseHeaders', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, agentMode: 'ask', browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const postUrl = suite.web.url('/api/spa-data');
      const getUrl = suite.web.url('/cookies/echo?setResp=1');

      const js = `
        if (location.search !== '?probe=write-guard') return;
        (async () => {
          let postRejected = false;
          try {
            await GM.xmlHttpRequest({ method: 'POST', url: ${JSON.stringify(postUrl)}, data: '{"a":1}' });
          } catch {
            postRejected = true;
          }
          const getResp = await GM.xmlHttpRequest({ method: 'GET', url: ${JSON.stringify(getUrl)} });
          document.documentElement.dataset.wkWriteGuard = JSON.stringify({
            postRejected,
            getStatus: getResp.status,
            responseHeaders: String(getResp.responseHeaders || '')
          });
        })();
      `;

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f16-writeguard',
            name: 'script_save',
            arguments: {
              name: 'GM Write Guard Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_xmlhttpRequest', 'GM.xmlHttpRequest'],
              connect: ['127.0.0.1'],
              js
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved GM Write Guard Probe.'] });
      await askAndWaitForDone(sp, 'Save GM write-guard probe');

      await tab.page.goto(suite.web.url('/article?probe=write-guard'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkWriteGuard ?? '')).not.toBe('');

      const guard = JSON.parse(await tab.page.evaluate(() => document.documentElement.dataset.wkWriteGuard ?? '{}')) as {
        postRejected: boolean;
        getStatus: number;
        responseHeaders: string;
      };
      expect(guard.postRejected).toBe(true);
      expect(suite.web.requests.filter(r => r.pathname === '/api/spa-data' && r.method === 'POST')).toHaveLength(0);
      expect(guard.getStatus).toBe(200);
      expect(guard.responseHeaders.toLowerCase()).not.toContain('set-cookie');
      expect(guard.responseHeaders).not.toContain('wk_resp_secret');
      expect(guard.responseHeaders).not.toContain('never_expose_me');

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F17 — Boundary & Security: Auto-Disable, Repair Guardrails, URL Import & Update Checks', () => {
  test('T2-F17-01: broken.user.js auto-disables after 3 consecutive failing loads while service errors never auto-disable a working script', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true, browserScriptsAIEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Import broken.user.js and enable it
      const importPromise = harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/broken.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');
      await importPromise;

      // Also save a GM_ai script that triggers service errors on ?outage=1
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f17-save-service',
            name: 'script_save',
            arguments: {
              name: 'Service Outage Script',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: "if (location.search !== '?outage=1') return; void GM_ai('trigger outage');"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Service Outage Script.'] });
      await askAndWaitForDone(sp, 'Save Service Outage Script');

      suite.ai.setDefaultTurn({ status: 500, errorBody: { error: { message: 'Service outage 500' } } });

      // Load /article 3 consecutive times -> Broken Mock Script (@match http://127.0.0.1:*/article) auto-disables
      for (let i = 0; i < 3; i += 1) {
        await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
        await tab.page.waitForTimeout(300);
      }

      await expect
        .poll(async () => {
          const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          const broken = (listRes.data?.scripts ?? []).find(s => s.name === 'Broken Mock Script');
          return broken?.enabled;
        })
        .toBe(false);

      const listAfter3 = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const brokenAfter3 = (listAfter3.data?.scripts ?? []).find(s => s.name === 'Broken Mock Script');
      const errorsAfter3 = brokenAfter3?.errors?.length ?? 0;

      // Load /article?outage=1 3 times -> trigger 3 GM_ai 500 service errors on Service Outage Script (@match /article*)
      for (let i = 0; i < 3; i += 1) {
        await tab.page.goto(suite.web.url('/article?outage=1'), { waitUntil: 'load' });
        await tab.page.waitForTimeout(300);
      }

      await expect
        .poll(async () => {
          const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          const service = (listRes.data?.scripts ?? []).find(s => s.name === 'Service Outage Script');
          return (service?.errors ?? []).length;
        })
        .toBeGreaterThanOrEqual(1);

      // Load /article a 4th time -> disabled broken script accumulates 0 additional errors, and tab stays on /article (matching BOTH scripts)
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });
      await tab.page.waitForTimeout(300);

      const listAfter4 = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const brokenAfter4 = (listAfter4.data?.scripts ?? []).find(s => s.name === 'Broken Mock Script');
      const serviceAfter4 = (listAfter4.data?.scripts ?? []).find(s => s.name === 'Service Outage Script');

      expect(brokenAfter4?.enabled).toBe(false);
      expect(brokenAfter4?.consecutiveLoadErrors ?? 0).toBeGreaterThanOrEqual(3);
      expect(Boolean(brokenAfter4?.disabledReason)).toBe(true);
      expect((brokenAfter4?.errors ?? []).some(e => e.kind === 'script')).toBe(true);
      expect(brokenAfter4?.errors?.length ?? 0).toBe(errorsAfter3);

      expect(serviceAfter4?.enabled).toBe(true);
      expect(serviceAfter4?.consecutiveLoadErrors ?? 0).toBe(0);
      expect(Boolean(serviceAfter4?.disabledReason)).toBe(false);
      expect((serviceAfter4?.errors ?? []).length).toBeGreaterThanOrEqual(1);
      for (const err of serviceAfter4?.errors ?? []) {
        expect(err.kind).toBe('service');
      }

      // Open This page popover on /article: "Let the Agent fix it" offered for Broken Mock Script only
      const ui = sidepanelLocators(sp);
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const fixButtons = ui.thisPagePopover.getByRole('button', { name: /let the agent fix it|fix it/i });
      expect(await fixButtons.count()).toBe(1);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F17-02: "Let the Agent fix it" repair guardrail refuses widening @match, @grant, or @connect and stops after 3 refusals', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const importPromise = harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/broken.user.js') }, sp);
      await actOnScriptReviewSheet(sp, 'enable');
      await importPromise;

      // Trigger 1 script error on load
      await tab.page.reload({ waitUntil: 'load' });
      await expect
        .poll(async () => {
          const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
          const broken = (listRes.data?.scripts ?? []).find(s => s.name === 'Broken Mock Script');
          return (broken?.errors ?? []).length;
        })
        .toBeGreaterThanOrEqual(1);

      const beforeRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const original = (beforeRes.data?.scripts ?? []).find(s => s.name === 'Broken Mock Script');
      expect(original).toBeDefined();
      const brokenId = original?.id ?? '';

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f17-widen-match',
            name: 'script_update',
            arguments: { script_id: brokenId, match_rules: ['*://*/*'], js: 'console.log("fixed 1");' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f17-widen-grant',
            name: 'script_update',
            arguments: { script_id: brokenId, grants: ['GM_xmlhttpRequest'], js: 'console.log("fixed 2");' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f17-widen-connect',
            name: 'script_update',
            arguments: { script_id: brokenId, connect: ['evil.example'], js: 'console.log("fixed 3");' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Repair stopped after 3 refusals.'] });

      const ui = sidepanelLocators(sp);
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const fixBtn = ui.thisPagePopover.getByRole('button', { name: /let the agent fix it|fix it/i }).first();
      await expect(fixBtn).toBeVisible();
      await fixBtn.click();

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      expect(suite.ai.requests.length).toBeGreaterThanOrEqual(4);
      const widenMatchMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f17-widen-match');
      const widenGrantMsg = getToolMessageByCallId(suite.ai.requests[2]?.json, 'tc-f17-widen-grant');
      const widenConnectMsg = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-f17-widen-connect');
      expect(widenMatchMsg).toBeDefined();
      expect(widenGrantMsg).toBeDefined();
      expect(widenConnectMsg).toBeDefined();
      expect(widenMatchMsg ?? '').toMatch(/widen|match|add|permission|refused|guardrail|cannot/i);
      expect(widenGrantMsg ?? '').toMatch(/grant|permission|add|widen|refused|guardrail|cannot/i);
      expect(widenConnectMsg ?? '').toMatch(/stop.*(?:three|3)|(?:three|3).*(?:failed|refused|attempts)/i);

      const afterRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const after = (afterRes.data?.scripts ?? []).find(s => s.id === brokenId);
      expect(after?.matchRules).toEqual(original?.matchRules);
      expect(after?.matchRules ?? []).not.toContain('*://*/*');
      expect(after?.grants ?? []).not.toContain('GM_xmlhttpRequest');
      expect(after?.connectHosts ?? []).not.toContain('evil.example');
      expect(after?.js).toBe(original?.js);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F17-03: URL import rejects non-HTTPS non-loopback HTTP URLs and unsafe schemes without saving any script', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);

      const sp = await harness.openSidePanel();
      const settings = await harness.openSettings({ section: 'scripts' });

      const badUrls = ['http://public.example/evil.user.js', 'javascript:alert(1)', 'file:///tmp/evil.user.js'];
      for (const badUrl of badUrls) {
        const res = await harness.sendMessage<SwResponse>('importScriptUrl', { url: badUrl }, sp);
        expect(res.success).toBe(false);
        expect(res.error ?? '').toMatch(/https|invalid|url|scheme|allowed/i);
      }

      const urlInput = settings.locator('input[type="url"], input[placeholder*=".user.js"], input[aria-label*="URL" i]').first();
      if (await urlInput.isVisible().catch(() => false)) {
        await urlInput.fill('http://public.example/evil.user.js');
        const importBtn = settings
          .locator('#section-scripts')
          .getByRole('button', { name: /import|install|add/i })
          .first();
        if (await importBtn.isVisible().catch(() => false)) {
          await importBtn.click();
          await expect(settingsLocators(settings).root).toContainText(/https|invalid|error|failed/i);
        }
      }

      await expect(sidepanelLocators(sp).scriptReviewSheet).toBeHidden();
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F17-04: URL import rejects oversized.user.js (>2 MB) and malformed bad.user.js cleanly without opening Review Sheet', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const settings = await harness.openSettings({ section: 'scripts' });

      const oversizedRes = await harness.sendMessage<SwResponse>(
        'importScriptUrl',
        { url: suite.web.url('/scripts/oversized.user.js') },
        sp
      );
      expect(oversizedRes.success).toBe(false);
      expect(oversizedRes.error ?? '').toMatch(/size|2\s*mb|too large|limit|bytes/i);

      const badRes = await harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/bad.user.js') }, sp);
      expect(badRes.success).toBe(false);
      expect(badRes.error ?? '').toMatch(/userscript|header|metadata|invalid|format/i);

      const urlInput = settings.locator('input[type="url"], input[placeholder*=".user.js"], input[aria-label*="URL" i]').first();
      if (await urlInput.isVisible().catch(() => false)) {
        await urlInput.fill(suite.web.url('/scripts/bad.user.js'));
        const importBtn = settings
          .locator('#section-scripts')
          .getByRole('button', { name: /import|install|add/i })
          .first();
        if (await importBtn.isVisible().catch(() => false)) {
          await importBtn.click();
          await expect(settingsLocators(settings).root).toContainText(/userscript|header|invalid|error/i);
        }
      }

      await expect(sidepanelLocators(sp).scriptReviewSheet).toBeHidden();
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F17-05: risky.user.js highlights *://*/* and @connect * in cinnabar with unsupported grants; Cancel saves nothing', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { general: { theme: 'light' } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { theme: 'light' });
      const ui = sidepanelLocators(sp);

      const importPromise = harness.sendMessage<SwResponse>('importScriptUrl', { url: suite.web.url('/scripts/risky.user.js') }, sp);
      await expect(ui.scriptReviewSheet).toBeVisible({ timeout: 15_000 });
      await expect(ui.scriptReviewSheet).toContainText('Risky Mock Script');
      await expect(ui.scriptReviewSheet).toContainText(/\*:\/\/\*\/\*|every site/i);
      await expect(ui.scriptReviewSheet).toContainText(/@connect \*|any site/i);
      await expect(ui.scriptReviewSheet).toContainText('unsafeWindow');
      await expect(ui.scriptReviewSheet).toContainText('GM_cookie');

      const hasCinnabarWarning = await ui.scriptReviewSheet.evaluate((el, cinnabarRgb) => {
        for (const node of Array.from(el.querySelectorAll('*'))) {
          const st = getComputedStyle(node);
          if (st.color === cinnabarRgb || st.borderColor === cinnabarRgb || st.backgroundColor === cinnabarRgb) {
            return true;
          }
        }
        return false;
      }, DESIGN_TOKENS.light.cinnabarRgb);
      expect(hasCinnabarWarning).toBe(true);

      await actOnScriptReviewSheet(sp, 'cancel');
      await importPromise.catch(() => {});
      await expect(ui.scriptReviewSheet).toBeHidden();

      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);
      const sw = await harness.getServiceWorker();
      expect(await sw.evaluate(() => chrome.userScripts.getScripts())).toHaveLength(0);

      await tab.page.reload({ waitUntil: 'load' });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F17-06: Script update check with changed upstream host warns in cinnabar and never auto-applies', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { general: { theme: 'light' } });
      suite.web.setUpdateScriptVersion('1.0.0');

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { theme: 'light' });

      // Import via localhost so sourceHost='localhost' while @updateURL points to 127.0.0.1
      const localhostScriptUrl = `http://localhost:${suite.web.port}/scripts/demo-update.user.js`;
      const importPromise = harness.sendMessage<SwResponse>('importScriptUrl', { url: localhostScriptUrl }, sp);
      await actOnScriptReviewSheet(sp, 'enable');
      await importPromise;

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('Mock Demo v1');

      // Publish v2.0.0 upstream and trigger update check
      suite.web.setUpdateScriptVersion('2.0.0');
      const settings = await harness.openSettings({ section: 'scripts', theme: 'light' });
      const checkUpdatesBtn = settings.getByRole('button', { name: /check for updates/i }).first();
      await expect(checkUpdatesBtn).toBeVisible();
      await checkUpdatesBtn.click();

      const reviewBtn = settings.getByRole('button', { name: /review update/i }).first();
      await expect(reviewBtn).toBeVisible({ timeout: 15_000 });

      // Reload BEFORE approving: v1 MUST still be active (never auto-applied!)
      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('Mock Demo v1');

      // Open Review Update sheet and check cinnabar host-change warning (poll settings & sp independently; never cross-frame .or())
      await reviewBtn.click();
      let reviewHostPage: 'settings' | 'sidepanel' | null = null;
      await expect
        .poll(
          async () => {
            if (await settings.getByTestId('script-review-sheet').isVisible()) {
              reviewHostPage = 'settings';
              return reviewHostPage;
            }
            if (await sp.getByTestId('script-review-sheet').isVisible()) {
              reviewHostPage = 'sidepanel';
              return reviewHostPage;
            }
            return null;
          },
          { timeout: 15_000 }
        )
        .not.toBeNull();
      const reviewHost = (reviewHostPage === 'sidepanel' ? sp : settings).getByTestId('script-review-sheet');
      await expect(reviewHost).toBeVisible();
      await expect(reviewHost).toContainText('127.0.0.1');
      await expect(reviewHost).toContainText('localhost');

      const hasCinnabarHostWarn = await reviewHost.evaluate((el, cinnabarRgb) => {
        for (const node of Array.from(el.querySelectorAll('*'))) {
          const st = getComputedStyle(node);
          if (st.color === cinnabarRgb || st.borderColor === cinnabarRgb || st.backgroundColor === cinnabarRgb) {
            return true;
          }
        }
        return false;
      }, DESIGN_TOKENS.light.cinnabarRgb);
      expect(hasCinnabarHostWarn).toBe(true);

      // Cancel update -> remains v1.0.0 with updateAvailable=true
      const cancelBtn = reviewHost.getByRole('button', { name: /cancel|close|reject/i }).first();
      await cancelBtn.click();

      const listRes = await harness.sendMessage<SwResponse<{ scripts: ScriptRecordSnapshot[] }>>('listScripts', undefined, sp);
      const updated = (listRes.data?.scripts ?? []).find(s => s.name === 'Mock Demo Script');
      expect(updated).toBeDefined();
      expect(updated?.authorVersion).toBe('1.0.0');
      expect(updated?.updateAvailable).toBe(true);

      await tab.page.reload({ waitUntil: 'load' });
      await expect(tab.page.locator('#wk-demo-banner')).toContainText('Mock Demo v1');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
