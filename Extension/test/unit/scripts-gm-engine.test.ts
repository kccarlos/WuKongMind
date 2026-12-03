// Unit tests for Chrome 138+ userScripts lifecycle, GM_* RPC engine, storage quotas,
// GM_xmlhttpRequest redirects/SSRF/cookies/rate-limits/audit, menu commands, and GM_ai / GM_ai.map.

import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ChromeUserScriptsManagerApiLike,
  SCRIPT_UPDATE_CHECK_ALARM,
  SCRIPT_UPDATE_INTERVAL_MINUTES,
  ScriptManager,
  type ScriptManagerChromeApi
} from '@/background/script-manager';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { ConfigStore, sha256Hex, utf8ByteLength } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import {
  buildRegisteredScriptId,
  buildUserScriptBundle,
  GM_LIFECYCLE_MESSAGE_TYPE,
  GM_RPC_MESSAGE_TYPE,
  GM_STORE_MAX_BYTES,
  measureSchemaDepth,
  validateGMAiSchema
} from '@/shared/scripts';
import type { AIRequest, AIStreamEvent, AuditLogEntry, BroadcastEvent } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

interface FakeUserScriptsHarness {
  readonly api: ChromeUserScriptsManagerApiLike;
  readonly registered: Map<string, chrome.userScripts.RegisteredUserScript>;
  readonly worlds: Map<string, chrome.userScripts.WorldProperties>;
  readonly executions: chrome.userScripts.UserScriptInjection[];
  simulateExtensionUpdate(): void;
}

function createFakeUserScriptsApi(): FakeUserScriptsHarness {
  const registered = new Map<string, chrome.userScripts.RegisteredUserScript>();
  const worlds = new Map<string, chrome.userScripts.WorldProperties>();
  const executions: chrome.userScripts.UserScriptInjection[] = [];

  const validateScript = (s: chrome.userScripts.RegisteredUserScript): void => {
    if (!s.id || s.id.startsWith('_')) {
      throw new Error(`Invalid script id "${s.id}": cannot start with "_"`);
    }
    if (s.worldId?.startsWith('_')) {
      throw new Error(`Invalid worldId "${s.worldId}": cannot start with "_"`);
    }
    if (s.world === 'MAIN' && s.worldId !== undefined) {
      throw new Error('worldId cannot be specified when world is MAIN');
    }
    if (!s.js || s.js.length === 0) {
      throw new Error('js must be non-empty');
    }
    for (const src of s.js) {
      const hasCode = src.code !== undefined;
      const hasFile = src.file !== undefined;
      if (hasCode === hasFile) {
        throw new Error('ScriptSource must specify exactly one of code or file');
      }
    }
  };

  const api: ChromeUserScriptsManagerApiLike = {
    async getScripts(filter) {
      const all = Array.from(registered.values());
      if (!filter?.ids) {
        return all;
      }
      const set = new Set(filter.ids);
      return all.filter(s => set.has(s.id));
    },
    async register(scripts) {
      for (const s of scripts) {
        validateScript(s);
        if (registered.has(s.id)) {
          throw new Error(`Duplicate script id "${s.id}"`);
        }
        registered.set(s.id, { ...s });
      }
    },
    async update(scripts) {
      for (const s of scripts) {
        validateScript(s);
        if (!registered.has(s.id)) {
          throw new Error(`Missing script id "${s.id}"`);
        }
        registered.set(s.id, { ...s });
      }
    },
    async unregister(filter) {
      if (!filter?.ids) {
        registered.clear();
        return;
      }
      for (const id of filter.ids) {
        registered.delete(id);
      }
    },
    async configureWorld(props) {
      if (props.worldId?.startsWith('_')) {
        throw new Error(`Invalid worldId "${props.worldId}"`);
      }
      worlds.set(props.worldId ?? 'default', { ...props });
    },
    async getWorldConfigurations() {
      return Array.from(worlds.values());
    },
    async resetWorldConfiguration(worldId) {
      worlds.delete(worldId ?? 'default');
    },
    async execute<T = unknown>(injection: chrome.userScripts.UserScriptInjection) {
      if (injection.world === 'MAIN' && injection.worldId !== undefined) {
        throw new Error('worldId cannot be specified when world is MAIN');
      }
      if (injection.worldId?.startsWith('_')) {
        throw new Error('worldId cannot start with "_"');
      }
      executions.push(injection);
      return [{ documentId: 'doc-1', frameId: 0, result: true as T }] as chrome.userScripts.InjectionResult<T>[];
    }
  };

  return {
    api,
    registered,
    worlds,
    executions,
    simulateExtensionUpdate() {
      registered.clear();
    }
  };
}

async function sendRpc(
  manager: ScriptManager,
  message: unknown,
  sender: chrome.runtime.MessageSender = { frameId: 0, url: 'https://example.com/page', tab: { id: 1 } as chrome.tabs.Tab }
): Promise<{ handled: boolean; response: unknown }> {
  const deferred = Promise.withResolvers<unknown>();
  const handled = manager.handleUserScriptMessage(message, sender, res => deferred.resolve(res));
  if (!handled) {
    return { handled: false, response: undefined };
  }
  const response = await deferred.promise;
  return { handled: true, response };
}

describe('ScriptManager: Chrome 138+ userScripts lifecycle, RPC auth, GM storage, XHR & GM_ai', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  function createHarness(
    options: {
      fetchImpl?: typeof fetch;
      providers?: ProviderRegistry;
      userScriptsDisabled?: boolean;
      now?: () => number;
      aiLimits?: Partial<import('@/shared/scripts').GmAiLimits>;
    } = {}
  ) {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: null
    });
    const fakeUserScripts = createFakeUserScriptsApi();
    const audits: AuditLogEntry[] = [];
    const broadcasts: BroadcastEvent[] = [];
    const alarmsCreated: string[] = [];

    const chromeApi: ScriptManagerChromeApi = {
      runtime: { id: 'test-ext-id', getManifest: () => ({ version: '1.2.3' }) },
      alarms: {
        create: async name => {
          alarmsCreated.push(name);
        },
        clear: async () => true
      }
    };

    if (options.userScriptsDisabled) {
      Object.defineProperty(chromeApi, 'userScripts', {
        configurable: true,
        get() {
          throw new Error('Allow User Scripts is disabled');
        }
      });
    } else {
      chromeApi.userScripts = fakeUserScripts.api;
    }

    const manager = new ScriptManager({
      db,
      configStore,
      providers: options.providers,
      chrome: chromeApi,
      fetchImpl: options.fetchImpl,
      recordAudit: entry => {
        audits.push(entry);
      },
      broadcast: event => {
        broadcasts.push(event);
      },
      now: options.now,
      aiLimits: options.aiLimits
    });

    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });

    return { db, configStore, fakeUserScripts, chromeApi, manager, audits, broadcasts, alarmsCreated };
  }

  it('registers isolated & MAIN-world scripts with non-_ IDs, omits worldId on MAIN, handles Allow User Scripts off, and restores after update', async () => {
    const h = createHarness();

    const isolated = await h.manager.saveScript({
      name: 'Isolated Helper',
      matchRules: ['https://example.com/*'],
      js: 'console.log("hi"); // trailing comment without newline',
      css: 'body { color: red; }',
      grants: ['GM_getValue', 'GM_setValue']
    });
    expect(isolated.worldId.startsWith('wk-world-')).toBe(true);
    expect(isolated.worldId.startsWith('_')).toBe(false);

    const regIso = h.fakeUserScripts.registered.get(buildRegisteredScriptId(isolated.id));
    expect(regIso).toBeDefined();
    expect(regIso?.id.startsWith('wk-script-')).toBe(true);
    expect(regIso?.world).toBe('USER_SCRIPT');
    expect(regIso?.worldId).toBe(isolated.worldId);
    expect(h.fakeUserScripts.worlds.get(isolated.worldId)?.messaging).toBe(true);
    // Ensure trailing comment inside JS didn't eat wrapper closing brace (newline appended)
    const bundledCode = regIso?.js?.[0]?.code ?? '';
    expect(bundledCode).toContain('console.log("hi"); // trailing comment without newline\n');

    const pageScript = await h.manager.saveScript({
      name: 'Page World Tweaker',
      matchRules: ['https://example.com/*'],
      js: 'window.__tweaked = true;',
      environment: 'page'
    });
    const regPage = h.fakeUserScripts.registered.get(buildRegisteredScriptId(pageScript.id));
    expect(regPage?.world).toBe('MAIN');
    expect(regPage?.worldId).toBeUndefined();

    // Simulate extension update wiping Chrome's registered user scripts
    h.fakeUserScripts.simulateExtensionUpdate();
    expect(h.fakeUserScripts.registered.size).toBe(0);

    const restored = await h.manager.restoreRegisteredScripts();
    expect(restored).toEqual({ restored: 2, available: true });
    expect(h.fakeUserScripts.registered.size).toBe(2);
    expect(h.alarmsCreated).toContain('wukongmind-script-update-check');

    // Kill-switch OFF unregisters all scripts
    await h.configStore.updateSafety({ browserScriptsEnabled: false });
    await h.manager.syncKillSwitch(false);
    expect(h.fakeUserScripts.registered.size).toBe(0);

    // Graceful handling when Allow User Scripts toggle is disabled
    const disabledHarness = createHarness({ userScriptsDisabled: true });
    const avail = await disabledHarness.manager.checkUserScriptsAvailable();
    expect(avail.available).toBe(false);
    expect(avail.settingsUrl).toBe('chrome://extensions/?id=test-ext-id');
    const restoreRes = await disabledHarness.manager.restoreRegisteredScripts();
    expect(restoreRes).toEqual({ restored: 0, available: false });
  });

  it('creates the daily update-check alarm only when missing or mis-scheduled, so restores never reset its countdown', async () => {
    const h = createHarness();
    const alarmStore = new Map<string, { name: string; periodInMinutes?: number; scheduledTime: number }>();
    const create = vi.fn(async (name: string, info: { delayInMinutes?: number; periodInMinutes?: number }) => {
      alarmStore.set(name, {
        name,
        periodInMinutes: info.periodInMinutes,
        scheduledTime: Date.now() + (info.delayInMinutes ?? 0) * 60_000
      });
    });
    const clear = vi.fn(async (name: string) => alarmStore.delete(name));
    h.chromeApi.alarms = { create, clear, get: async (name: string) => alarmStore.get(name) };

    // First restore (alarm missing) creates it with a 24-hour period.
    await h.manager.restoreRegisteredScripts();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(SCRIPT_UPDATE_CHECK_ALARM, {
      delayInMinutes: SCRIPT_UPDATE_INTERVAL_MINUTES,
      periodInMinutes: SCRIPT_UPDATE_INTERVAL_MINUTES
    });
    const firstScheduled = alarmStore.get(SCRIPT_UPDATE_CHECK_ALARM)?.scheduledTime;

    // Repeated restores and syncs (service-worker wakes, startup) leave the existing alarm untouched.
    await h.manager.restoreRegisteredScripts();
    await h.manager.syncUpdateCheckAlarm();
    expect(create).toHaveBeenCalledTimes(1);
    expect(alarmStore.get(SCRIPT_UPDATE_CHECK_ALARM)?.scheduledTime).toBe(firstScheduled);

    // A stale alarm with a different period is re-created.
    alarmStore.set(SCRIPT_UPDATE_CHECK_ALARM, { name: SCRIPT_UPDATE_CHECK_ALARM, periodInMinutes: 60, scheduledTime: 0 });
    await h.manager.syncUpdateCheckAlarm();
    expect(create).toHaveBeenCalledTimes(2);
    expect(alarmStore.get(SCRIPT_UPDATE_CHECK_ALARM)?.periodInMinutes).toBe(SCRIPT_UPDATE_INTERVAL_MINUTES);

    // Turning update checks off clears it.
    await h.configStore.updateSafety({ checkScriptUpdatesEnabled: false });
    await h.manager.syncUpdateCheckAlarm();
    expect(clear).toHaveBeenCalledWith(SCRIPT_UPDATE_CHECK_ALARM);
    expect(alarmStore.has(SCRIPT_UPDATE_CHECK_ALARM)).toBe(false);
  });

  it('authenticates gm_rpc nonces across Service Worker restarts via IDB, rejects forged/ungranted calls, and enforces 100KB/256KB GM value quotas', async () => {
    const h = createHarness();
    const script = await h.manager.saveScript({
      name: 'Vault Script',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_getValue', 'GM_setValue', 'GM_deleteValue', 'GM_listValues']
    });

    // Non-GM messages return false synchronously (preserving RunJsBridge passthrough)
    const runJsCheck = await sendRpc(h.manager, { type: 'wukong_runjs_rpc', token: 'abc' });
    expect(runJsCheck.handled).toBe(false);

    // Extract stored rpcNonce from IDB row (verify getScript() never exposes rpcNonce)
    expect('rpcNonce' in ((await h.manager.getScript(script.id)) ?? {})).toBe(false);
    const rawRow = await h.db.getRecord('scripts', script.id);
    const persistedNonce = String((rawRow as Record<string, unknown>).rpcNonce);
    expect(persistedNonce.length).toBeGreaterThan(8);

    // Simulate a Service Worker restart: construct a brand-new ScriptManager backed by the SAME IDB!
    const restartedManager = new ScriptManager({
      db: h.db,
      configStore: h.configStore,
      chrome: h.chromeApi
    });

    // Forged nonce must fail
    const badNonce = await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: 'wrong-nonce',
      method: 'GM_listValues',
      args: []
    });
    expect(badNonce.handled).toBe(true);
    expect((badNonce.response as { ok: boolean }).ok).toBe(false);

    // Subframe (frameId !== 0) must fail
    const subframe = await sendRpc(
      restartedManager,
      {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: script.id,
        worldId: script.worldId,
        nonce: persistedNonce,
        method: 'GM_listValues',
        args: []
      },
      { frameId: 2, url: 'https://example.com/iframe', tab: { id: 1 } as chrome.tabs.Tab }
    );
    expect((subframe.response as { ok: boolean }).ok).toBe(false);

    // Ungranted method (GM_xmlhttpRequest) must fail server-side
    const ungranted = await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_xmlhttpRequest',
      args: [{ url: 'https://example.com/api' }]
    });
    expect((ungranted.response as { ok: boolean; error: string }).ok).toBe(false);
    expect((ungranted.response as { error: string }).error).toContain('needs @grant');

    // Valid GM_setValue / GM_getValue / GM_listValues / GM_deleteValue succeed after SW restart!
    const setRes = await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_setValue',
      args: ['theme', { dark: true }]
    });
    expect((setRes.response as { ok: boolean }).ok).toBe(true);

    const getRes = await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_getValue',
      args: ['theme', null]
    });
    expect(getRes.response).toEqual({ ok: true, value: { dark: true } });

    const listRes = await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_listValues',
      args: []
    });
    expect(listRes.response).toEqual({ ok: true, value: ['theme'] });

    // Enforce 100 KB per-value quota
    const over100Kb = await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_setValue',
      args: ['huge', 'x'.repeat(101 * 1024)]
    });
    expect((over100Kb.response as { ok: boolean; error: string }).ok).toBe(false);
    expect((over100Kb.response as { error: string }).error).toContain('100 KB');

    // Enforce 256 KB per-script quota (3 x 90 KB = 270 KB > 256 KB)
    await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_setValue',
      args: ['k1', 'a'.repeat(90 * 1024)]
    });
    await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_setValue',
      args: ['k2', 'b'.repeat(90 * 1024)]
    });
    const over256Kb = await sendRpc(restartedManager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: persistedNonce,
      method: 'GM_setValue',
      args: ['k3', 'c'.repeat(90 * 1024)]
    });
    expect((over256Kb.response as { ok: boolean; error: string }).ok).toBe(false);
    expect((over256Kb.response as { error: string }).error).toContain('256 KB');
  });

  it('enforces @connect on every GM_xmlhttpRequest redirect hop, strips Set-Cookie & cross-site cookies, enforces confirmBeforeWrites, and audits requests', async () => {
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push({ url, init });
      if (url === 'https://api.example.com/redir-ssrf') {
        return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
      }
      if (url === 'https://api.example.com/redir-public') {
        return new Response(null, { status: 302, headers: { Location: 'https://cdn.other.org/data.json' } });
      }
      if (url === 'https://cdn.other.org/data.json') {
        return new Response(JSON.stringify({ ok: 42 }), {
          status: 200,
          statusText: 'OK',
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'session=secret123; HttpOnly',
            'X-Test': 'yes'
          }
        });
      }
      return new Response('ok', { status: 200 });
    };

    const h = createHarness({ fetchImpl: fakeFetch });
    await h.configStore.updateSafety({ agentConfirmBeforeWrites: false });

    const script = await h.manager.saveScript({
      name: 'Fetcher',
      matchRules: ['https://www.example.com/*'],
      js: 'void 0;',
      grants: ['GM_xmlhttpRequest'],
      connectHosts: ['*']
    });

    // Redirect to cloud metadata SSRF target MUST be blocked on hop 1!
    await expect(
      h.manager.executeGmXmlHttpRequest(script, { url: 'https://api.example.com/redir-ssrf', method: 'GET' }, 'https://www.example.com/p')
    ).rejects.toThrow(/local or private/i);

    // Public redirect strips cookies on cross-site hop and strips Set-Cookie from responseHeaders!
    const res = await h.manager.executeGmXmlHttpRequest(
      script,
      { url: 'https://api.example.com/redir-public', method: 'GET', responseType: 'json', headers: { Cookie: 'forged=1' } },
      'https://www.example.com/p'
    );
    expect(res.status).toBe(200);
    expect(res.statusText).toBe('OK');
    expect(res.response).toEqual({ ok: 42 });
    expect(res.responseHeaders.toLowerCase()).not.toContain('set-cookie');
    expect(res.responseHeaders.toLowerCase()).toContain('x-test: yes');
    // Hop 0 was same-site (credentials: include), hop 1 was cross-site (credentials: omit), script Cookie header stripped
    expect(fetchCalls[1]?.init?.credentials).toBe('include');
    expect(fetchCalls[2]?.init?.credentials).toBe('omit');
    expect(h.audits.some(a => a.kind === 'scriptRequest')).toBe(true);

    // When confirmBeforeWrites is ON, POST is blocked immediately
    await h.configStore.updateSafety({ agentConfirmBeforeWrites: true });
    await expect(
      h.manager.executeGmXmlHttpRequest(
        script,
        { url: 'https://api.example.com/post', method: 'POST', data: '{}' },
        'https://www.example.com/p'
      )
    ).rejects.toThrow(/Confirm before writes/i);
  });

  it('tracks GM_registerMenuCommand, invokes commands, and retires commands on SPA navigation', async () => {
    const h = createHarness();
    const script = await h.manager.saveScript({
      name: 'Menu Script',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_registerMenuCommand', 'GM_unregisterMenuCommand']
    });
    const rawRow = await h.db.getRecord('scripts', script.id);
    const nonce = String((rawRow as Record<string, unknown>).rpcNonce);

    await sendRpc(
      h.manager,
      {
        type: GM_LIFECYCLE_MESSAGE_TYPE,
        scriptId: script.id,
        worldId: script.worldId,
        nonce,
        event: 'menu_register',
        payload: { commandId: 'cmd-1-docA', title: 'Toggle Highlights', docToken: 'docA' }
      },
      { frameId: 0, url: 'https://example.com/a', tab: { id: 7 } as chrome.tabs.Tab }
    );

    expect(h.manager.listMenuCommands(7)).toHaveLength(1);
    const invoked = await h.manager.invokeMenuCommand(7, script.id, 'cmd-1-docA');
    expect(invoked).toBe(true);
    expect(h.fakeUserScripts.executions.length).toBe(1);

    // SPA navigation retires docA menu commands and re-executes matching scripts
    const spaRes = await h.manager.handleSpaNavigation(7, {
      fromUrl: 'https://example.com/a',
      toUrl: 'https://example.com/b',
      title: 'Page B',
      source: 'pushState',
      timestamp: Date.now()
    });
    expect(spaRes.executedScriptIds).toEqual([script.id]);
    expect(h.manager.listMenuCommands(7)).toHaveLength(0);
  });

  it('skips an SPA re-run that lands after the page has already moved to another route', async () => {
    const h = createHarness();
    const script = await h.manager.saveScript({ name: 'Route Script', matchRules: ['https://example.com/*'], js: 'void 0;' });
    await h.manager.handleSpaNavigation(7, {
      fromUrl: 'https://example.com/a',
      toUrl: 'https://example.com/b',
      title: 'Page B',
      source: 'replaceState',
      timestamp: Date.now()
    });
    const code = String(h.fakeUserScripts.executions.at(-1)?.js[0]?.code);

    const runInTabAt = (href: string): number => {
      let reruns = 0;
      const context: Record<string, unknown> = { location: { href } };
      context[`__wukongScriptRuntime_${script.id}`] = { reexecuteForSpa: () => (reruns += 1) };
      vm.runInNewContext(code, context);
      return reruns;
    };

    expect(runInTabAt('https://example.com/b')).toBe(1);
    // The tab moved on (e.g. history.back()) before the injection landed: the newer route's own event re-runs the script.
    expect(runInTabAt('https://example.com/a')).toBe(0);
  });

  it('enforces GM_ai & GM_ai.map non-asking consent backstop, SHA-256 disk cache, full-text key before 2000-char clip, retry-once, and all error codes', async () => {
    const consentPromptSpy = vi.fn(async () => 'allowed' as const);
    const streamCalls: AIRequest[] = [];
    let scriptedReplies: string[] = [];

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: null
    });
    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });

    await configStore.setProviderSecret('openai', { apiKey: 'sk-test-secret-key-1234567890' });
    await configStore.updateRoles({ scripts: { providerId: 'openai', modelId: 'gpt-4o-mini' } });

    const providers = new ProviderRegistry({ configStore, onConsentRequired: consentPromptSpy });
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req: AIRequest): AsyncGenerator<AIStreamEvent> {
      streamCalls.push(req);
      const reply = scriptedReplies.shift() ?? 'ok';
      yield { type: 'text_delta', text: reply };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
      yield { type: 'done', stopReason: 'stop' };
    });

    const audits: AuditLogEntry[] = [];
    const manager = new ScriptManager({
      db,
      configStore,
      providers,
      chrome: { userScripts: createFakeUserScriptsApi().api, runtime: { id: 'ext', getManifest: () => ({ version: '1.0.0' }) } },
      recordAudit: entry => {
        audits.push(entry);
      },
      aiLimits: { callsPerScriptPerMinute: 4 }
    });

    const script = await manager.saveScript({
      name: 'AI Classifier',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_ai']
    });

    // 1. NON-ASKING CONSENT BACKSTOP: consent is undecided -> throws GMAiError('provider') WITHOUT calling onConsentRequired!
    await expect(manager.executeGmAi(script, 'Summarize', 'text', 'https://example.com/1', 1)).rejects.toMatchObject({
      name: 'GMAiError',
      code: 'provider',
      __wukongErrorKind: 'service'
    });
    expect(consentPromptSpy).not.toHaveBeenCalled();
    expect(streamCalls).toHaveLength(0);

    // Grant consent for openai
    await configStore.setProviderConsent('openai', 'allowed');

    // 2. Kill-switch off -> GMAiError('off')
    await configStore.updateSafety({ browserScriptsAIEnabled: false });
    await expect(manager.executeGmAi(script, 'Summarize', 'text', 'https://example.com/1', 1)).rejects.toMatchObject({
      code: 'off'
    });
    await configStore.updateSafety({ browserScriptsAIEnabled: true });

    // 3. Prompt > 24,000 chars -> GMAiError('too_long')
    await expect(manager.executeGmAi(script, 'x'.repeat(24_001), 'text', 'https://example.com/1', 1)).rejects.toMatchObject({
      code: 'too_long'
    });

    // 4. Schema depth > 4 -> GMAiError('invalid_output')
    const deepSchema = {
      type: 'object',
      properties: {
        a: {
          type: 'object',
          properties: {
            b: {
              type: 'object',
              properties: { c: { type: 'object', properties: { d: { type: 'object', properties: { e: { type: 'string' } } } } } }
            }
          }
        }
      }
    };
    await expect(manager.executeGmAi(script, 'hi', deepSchema, 'https://example.com/1', 1)).rejects.toMatchObject({
      code: 'invalid_output'
    });

    // 5. Retry-once on bad JSON -> succeeds on second attempt & caches answer!
    scriptedReplies = ['not valid json', '```json\n{"label":"spam"}\n```'];
    const schema = { type: 'object', required: ['label'], properties: { label: { type: 'string' } } };
    const firstAns = await manager.executeGmAi(script, 'Classify post 1', schema, 'https://example.com/1', 1);
    expect(firstAns).toEqual({ label: 'spam' });
    expect(streamCalls).toHaveLength(2);

    // 6. Cache hit costs 0 model calls AND survives script revision bump!
    const updatedScript = await manager.updateScript(script.id, { js: '// repaired v2' });
    expect(updatedScript.version).toBe(2);
    const cachedAns = await manager.executeGmAi(updatedScript, 'Classify post 1', schema, 'https://example.com/1', 1);
    expect(cachedAns).toEqual({ label: 'spam' });
    expect(streamCalls).toHaveLength(2);

    // Verify raw page text is NEVER stored in gmAiCache
    const cacheRows = await db.getAllByIndex('gmAiCache', 'scriptId', script.id);
    expect(cacheRows).toHaveLength(1);
    expect(JSON.stringify(cacheRows[0])).not.toContain('Classify post 1');

    // 7. GM_ai.map: computes SHA-256 key from FULL unclipped text BEFORE 2000-char clipping!
    const prefix2000 = 'A'.repeat(2_000);
    scriptedReplies = [JSON.stringify({ i1: 'cat1', i2: 'cat2' })];
    const mapRes = await manager.executeGmAiMap(
      updatedScript,
      [
        { id: 'i1', text: `${prefix2000}TAIL_ONE` },
        { id: 'i2', text: `${prefix2000}TAIL_TWO` }
      ],
      'Tag items',
      'text',
      'https://example.com/1',
      1
    );
    expect(mapRes).toEqual({ i1: 'cat1', i2: 'cat2' });
    // Two distinct cache keys stored because full text differed after char 2000!
    const afterMapCache = await db.getAllByIndex('gmAiCache', 'scriptId', script.id);
    expect(afterMapCache).toHaveLength(3);
    // And prompt sent to model clipped items at 2,000 chars
    const lastPrompt = streamCalls[streamCalls.length - 1]?.messages[0]?.content ?? '';
    expect(lastPrompt).not.toContain('TAIL_ONE');
    expect(lastPrompt).not.toContain('TAIL_TWO');

    // 8. Clearing cache & audit log check
    expect(await manager.clearScriptAiCache(script.id)).toBe(3);
    expect(audits.some(a => a.kind === 'scriptAI' && a.tool === 'GM_ai.map')).toBe(true);

    // 9. Wrapper bundle sanity: page world blocks power grants with exact message
    const bundle = buildUserScriptBundle({
      script: updatedScript,
      rpcNonce: 'nonce-1',
      extensionVersion: '1.0.0',
      seededValues: {},
      isPageWorld: true
    });
    expect(bundle).toContain('needs @grant ');
    expect(bundle).toContain('is not supported in WukongMind');
  });

  it('preserves this-binding on detached handleUserScriptMessage and fails closed on missing frameId/url', async () => {
    const { manager, db } = createHarness();
    const script = await manager.saveScript({
      name: 'Auth Guard',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_getValue', 'GM_setValue']
    });
    const storedRow = await db.getRecord('scripts', script.id);
    const rpcNonce = String((storedRow as Record<string, unknown>).rpcNonce);

    // Detached listener invocation must preserve `this` binding
    const detachedListener = manager.handleUserScriptMessage;
    const callDetached = async (sender: chrome.runtime.MessageSender): Promise<unknown> => {
      const deferred = Promise.withResolvers<unknown>();
      const handled = detachedListener(
        {
          type: GM_RPC_MESSAGE_TYPE,
          scriptId: script.id,
          worldId: script.worldId,
          nonce: rpcNonce,
          method: 'GM_getValue',
          args: ['k', 'def']
        },
        sender,
        res => deferred.resolve(res)
      );
      expect(handled).toBe(true);
      return deferred.promise;
    };

    const okRes = (await callDetached({ frameId: 0, url: 'https://example.com/page', tab: { id: 1 } as chrome.tabs.Tab })) as {
      ok: boolean;
      value: unknown;
    };
    expect(okRes.ok).toBe(true);
    expect(okRes.value).toBe('def');

    // Fail-closed: empty sender {}, missing frameId, non-zero frameId, or missing url must ALL be rejected
    const emptySenderRes = (await callDetached({} as chrome.runtime.MessageSender)) as { ok: boolean; error: string };
    expect(emptySenderRes.ok).toBe(false);

    const missingFrameRes = (await callDetached({ url: 'https://example.com/page' } as chrome.runtime.MessageSender)) as {
      ok: boolean;
      error: string;
    };
    expect(missingFrameRes.ok).toBe(false);

    const missingUrlRes = (await callDetached({ frameId: 0 } as chrome.runtime.MessageSender)) as { ok: boolean; error: string };
    expect(missingUrlRes.ok).toBe(false);
  });

  it('serializes concurrent GM_setValue calls per script to enforce 256 KB quota without TOCTOU', async () => {
    const { manager, db } = createHarness();
    const script = await manager.saveScript({
      name: 'Quota Race',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_setValue', 'GM_getValue']
    });
    const storedRow = await db.getRecord('scripts', script.id);
    const rpcNonce = String((storedRow as Record<string, unknown>).rpcNonce);

    const chunk95kb = 'a'.repeat(95 * 1024);
    const results = await Promise.all(
      ['r1', 'r2', 'r3'].map(key =>
        sendRpc(manager, {
          type: GM_RPC_MESSAGE_TYPE,
          scriptId: script.id,
          worldId: script.worldId,
          nonce: rpcNonce,
          method: 'GM_setValue',
          args: [key, chunk95kb]
        })
      )
    );

    const okCount = results.filter(r => (r.response as { ok?: boolean }).ok === true).length;
    const failCount = results.filter(r => (r.response as { ok?: boolean }).ok === false).length;
    expect(okCount).toBe(2);
    expect(failCount).toBe(1);

    const rows = await db.getAllByIndex('gmStorage', 'scriptId', script.id);
    expect(rows).toHaveLength(2);
    const totalBytes = rows.reduce(
      (sum, row) => sum + utf8ByteLength(JSON.stringify(row.key)) + 1 + utf8ByteLength(JSON.stringify(row.value)),
      2 + Math.max(0, rows.length - 1)
    );
    expect(totalBytes).toBeLessThanOrEqual(GM_STORE_MAX_BYTES);
  });

  it('serializes concurrent recordRuntimeError calls for same loadId and 3 distinct loadIds', async () => {
    const { manager, fakeUserScripts } = createHarness();
    const sameLoadScript = await manager.saveScript({
      name: 'Same Load Race',
      matchRules: ['https://example.com/*'],
      js: 'void 0;'
    });

    await Promise.all([
      manager.recordRuntimeError({ scriptId: sameLoadScript.id, kind: 'script', message: 'err A', afterLoad: false, loadId: 'L1' }),
      manager.recordRuntimeError({ scriptId: sameLoadScript.id, kind: 'script', message: 'err B', afterLoad: false, loadId: 'L1' }),
      manager.recordRuntimeError({ scriptId: sameLoadScript.id, kind: 'script', message: 'err C', afterLoad: false, loadId: 'L1' })
    ]);
    const afterSame = await manager.getScript(sameLoadScript.id);
    expect(afterSame?.consecutiveLoadErrors).toBe(1);
    expect(afterSame?.errors).toHaveLength(3);
    expect(afterSame?.enabled).toBe(true);

    const threeLoadsScript = await manager.saveScript({
      name: 'Distinct Load Race',
      matchRules: ['https://example.com/*'],
      js: 'void 0;'
    });
    await Promise.all([
      manager.recordRuntimeError({ scriptId: threeLoadsScript.id, kind: 'script', message: 'crash 1', afterLoad: false, loadId: 'D1' }),
      manager.recordRuntimeError({ scriptId: threeLoadsScript.id, kind: 'script', message: 'crash 2', afterLoad: false, loadId: 'D2' }),
      manager.recordRuntimeError({ scriptId: threeLoadsScript.id, kind: 'script', message: 'crash 3', afterLoad: false, loadId: 'D3' })
    ]);
    const afterThree = await manager.getScript(threeLoadsScript.id);
    expect(afterThree?.enabled).toBe(false);
    expect(afterThree?.disabledReason).toContain('3 page loads in a row');
    expect(fakeUserScripts.registered.has(buildRegisteredScriptId(threeLoadsScript.id))).toBe(false);
  });

  it('aligns measureSchemaDepth and validateGMAiSchema: rejects 5-level schemas and strictly validates 4-level leaves', async () => {
    const fourLevelSchema = {
      type: 'object',
      properties: {
        a: {
          type: 'object',
          properties: {
            b: {
              type: 'object',
              properties: { c: { type: 'string' } }
            }
          }
        }
      }
    };
    const fiveLevelSchema = {
      type: 'object',
      properties: {
        a: {
          type: 'object',
          properties: {
            b: {
              type: 'object',
              properties: {
                c: {
                  type: 'object',
                  properties: { d: { type: 'string' } }
                }
              }
            }
          }
        }
      }
    };

    expect(measureSchemaDepth(fourLevelSchema)).toBe(4);
    expect(measureSchemaDepth(fiveLevelSchema)).toBe(5);
    expect(validateGMAiSchema({ a: { b: { c: 'ok' } } }, fourLevelSchema, 0, 4)).toBeNull();
    expect(validateGMAiSchema({ a: { b: { c: 12345 } } }, fourLevelSchema, 0, 4)).toContain("Expected type 'string'");
    expect(validateGMAiSchema({ a: { b: { c: { d: 12345 } } } }, fiveLevelSchema, 0, 4)).toContain('maximum depth of 4');

    const { manager, configStore } = createHarness();
    await configStore.setProviderSecret('openai', { apiKey: 'sk-test-key-1234567890' });
    await configStore.updateRoles({ scripts: { providerId: 'openai', modelId: 'gpt-4o-mini' } });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateSafety({ browserScriptsAIEnabled: true });

    let scriptedReplies: string[] = [];
    const providers = new ProviderRegistry({ configStore });
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (): AsyncGenerator<AIStreamEvent> {
      const reply = scriptedReplies.shift() ?? '{}';
      yield { type: 'text_delta', text: reply };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
      yield { type: 'done', stopReason: 'stop' };
    });

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    cleanups.push(async () => {
      await db.close();
    });
    const aiManager = new ScriptManager({
      db,
      configStore,
      providers,
      chrome: { userScripts: createFakeUserScriptsApi().api, runtime: { id: 'ext', getManifest: () => ({ version: '1.0.0' }) } }
    });
    void manager;
    const script = await aiManager.saveScript({
      name: 'Schema Depth AI',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_ai']
    });

    // 5-level schema MUST be rejected with GMAiError('invalid_output')
    await expect(aiManager.executeGmAi(script, 'test', fiveLevelSchema, 'https://example.com/1', 1)).rejects.toMatchObject({
      code: 'invalid_output'
    });

    // 4-level schema accepts valid leaf and rejects invalid leaf (retried once -> succeeds on valid reply)
    scriptedReplies = [JSON.stringify({ a: { b: { c: 999 } } }), JSON.stringify({ a: { b: { c: 'valid' } } })];
    const validRes = await aiManager.executeGmAi(script, 'test-4', fourLevelSchema, 'https://example.com/1', 1);
    expect(validRes).toEqual({ a: { b: { c: 'valid' } } });

    // __proto__ item id in GM_ai.map is preserved as own property without mutating prototype
    scriptedReplies = ['{"__proto__":{"tag":"safe"}}'];
    const protoMapRes = (await aiManager.executeGmAiMap(
      script,
      [{ id: '__proto__', text: 'proto item' }],
      'Classify',
      'json',
      'https://example.com/1',
      1
    )) as Record<string, unknown>;
    expect(Object.hasOwn(protoMapRes, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(protoMapRes, '__proto__')?.value).toEqual({ tag: 'safe' });
    expect(Object.getPrototypeOf(protoMapRes)).toBe(Object.prototype);
    expect((Object.prototype as Record<string, unknown>).tag).toBeUndefined();
  });

  it('suppresses cookies on initial https->http downgrade, fails closed on unpinned @require, and hydrates __proto__ GM values safely', async () => {
    const fetchCalls: Array<{ url: string; credentials?: RequestCredentials }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push({ url, credentials: init?.credentials });
      return new Response('ok', { status: 200 });
    };

    const { manager, db, fakeUserScripts } = createHarness({ fetchImpl });
    const script = await manager.saveScript({
      name: 'Hardening Suite',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_xmlhttpRequest', 'GM_getValue', 'GM_setValue', 'GM_listValues'],
      connectHosts: ['self']
    });
    const storedRow = await db.getRecord('scripts', script.id);
    const rpcNonce = String((storedRow as Record<string, unknown>).rpcNonce);

    // 1. Initial https://example.com -> http://example.com downgrade must omit cookies
    await sendRpc(
      manager,
      {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: script.id,
        worldId: script.worldId,
        nonce: rpcNonce,
        method: 'GM_xmlhttpRequest',
        args: [{ method: 'GET', url: 'http://example.com/downgrade' }]
      },
      { frameId: 0, url: 'https://example.com/secure', tab: { id: 1 } as chrome.tabs.Tab }
    );
    expect(fetchCalls[0]?.credentials).toBe('omit');

    // 2. __proto__ key saved via GM_setValue hydrates cleanly into bundle and runs in node:vm without polluting Object.prototype
    await sendRpc(manager, {
      type: GM_RPC_MESSAGE_TYPE,
      scriptId: script.id,
      worldId: script.worldId,
      nonce: rpcNonce,
      method: 'GM_setValue',
      args: ['__proto__', { safe: true }]
    });
    const registered = fakeUserScripts.registered.get(buildRegisteredScriptId(script.id));
    const firstJs = registered?.js?.[0];
    const bundleCode = firstJs && 'code' in firstJs && typeof firstJs.code === 'string' ? firstJs.code : '';
    expect(bundleCode).toContain('__proto__');

    // Execute hydrated bundle with user JS reading GM_getValue('__proto__')
    const hydratedBundle = buildUserScriptBundle({
      script: {
        ...script,
        js: 'globalThis.__protoRead = GM_getValue("__proto__", "MISSING"); globalThis.__keys = GM_listValues();'
      },
      rpcNonce,
      extensionVersion: '1.0.0',
      seededValues: [['__proto__', JSON.stringify({ safe: true })]],
      isPageWorld: false
    });
    const sandbox: Record<string, unknown> = {
      URL,
      TextEncoder,
      console,
      location: { href: 'https://example.com/page' },
      chrome: { runtime: { sendMessage: (_m: unknown, cb?: (r: unknown) => void) => cb?.({ ok: true }) } }
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(hydratedBundle, sandbox);
    expect(sandbox.__protoRead).toEqual({ safe: true });
    expect(sandbox.__keys).toEqual(['__proto__']);
    expect((Object.prototype as Record<string, unknown>).safe).toBeUndefined();

    // 3. Fail closed when script lists @require URL with NO matching SHA-256 pin
    await db.putRecord('requireCache', {
      url: 'https://cdn.example.com/unpinned.js',
      fetchedAt: Date.now(),
      sha256: '0'.repeat(64),
      content: 'window.unpinned = true;',
      sizeBytes: 23
    });
    const unpinnedScript = await manager.saveScript({
      name: 'Unpinned Require',
      matchRules: ['https://example.com/*'],
      js: 'console.log(1);',
      metadata: {
        requireUrls: ['https://cdn.example.com/unpinned.js'],
        requirePins: []
      }
    });
    const persisted = await manager.getScript(unpinnedScript.id);
    expect(persisted?.enabled).toBe(false);
    expect(persisted?.disabledReason).toContain('Missing SHA-256 pin');
    expect(fakeUserScripts.registered.has(buildRegisteredScriptId(unpinnedScript.id))).toBe(false);

    // 4. Cross-URL positional pin fallback MUST be rejected (strict URL matching in loadVerifiedRequireCodes)
    const crossUrlCode = 'window.crossUrlLib = true;';
    const crossUrlHash = await sha256Hex(crossUrlCode);
    await db.putRecord('requireCache', {
      url: 'https://cdn.example.com/actual-lib.js',
      fetchedAt: Date.now(),
      sha256: crossUrlHash,
      content: crossUrlCode,
      sizeBytes: crossUrlCode.length
    });
    const mismatchedPinScript = await manager.saveScript({
      name: 'Mismatched Pin URL',
      matchRules: ['https://example.com/*'],
      js: 'console.log(2);',
      metadata: {
        requireUrls: ['https://cdn.example.com/actual-lib.js'],
        requirePins: [{ url: 'https://other.example.com/different-lib.js', sha256: crossUrlHash, sizeBytes: crossUrlCode.length }]
      }
    });
    const persistedMismatch = await manager.getScript(mismatchedPinScript.id);
    expect(persistedMismatch?.enabled).toBe(false);
    expect(persistedMismatch?.disabledReason).toContain('Missing SHA-256 pin');
    expect(fakeUserScripts.registered.has(buildRegisteredScriptId(mismatchedPinScript.id))).toBe(false);
  });

  it('serializes concurrent GM_setValue with deleteScript and toggleScript without resurrecting zombie scripts or leaking gmStorage', async () => {
    const { manager, db, fakeUserScripts } = createHarness();
    const script = await manager.saveScript({
      name: 'Delete Race Script',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_setValue', 'GM_deleteValue', 'GM_getValue']
    });
    const storedRow = await db.getRecord('scripts', script.id);
    const rpcNonce = String((storedRow as Record<string, unknown>).rpcNonce);

    // Run multiple concurrent GM_setValue calls racing against deleteScript
    const [, , delRes] = await Promise.all([
      sendRpc(manager, {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: script.id,
        worldId: script.worldId,
        nonce: rpcNonce,
        method: 'GM_setValue',
        args: ['k1', 'v1']
      }),
      sendRpc(manager, {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: script.id,
        worldId: script.worldId,
        nonce: rpcNonce,
        method: 'GM_setValue',
        args: ['k2', 'v2']
      }),
      manager.deleteScript(script.id)
    ]);

    expect(delRes.deleted).toBe(true);
    expect(await manager.getScript(script.id)).toBeNull();
    expect(fakeUserScripts.registered.has(buildRegisteredScriptId(script.id))).toBe(false);
    const remainingGmRows = await db.getAllByIndex('gmStorage', 'scriptId', script.id);
    expect(remainingGmRows).toHaveLength(0);

    // Also test deleteScript starting first while GM_setValue / GM_deleteValue race behind it
    const script2 = await manager.saveScript({
      name: 'Delete First Race',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_setValue', 'GM_deleteValue']
    });
    const storedRow2 = await db.getRecord('scripts', script2.id);
    const rpcNonce2 = String((storedRow2 as Record<string, unknown>).rpcNonce);

    const [del2, lateSet, lateDel] = await Promise.all([
      manager.deleteScript(script2.id),
      sendRpc(manager, {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: script2.id,
        worldId: script2.worldId,
        nonce: rpcNonce2,
        method: 'GM_setValue',
        args: ['afterDel', 'nope']
      }),
      sendRpc(manager, {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: script2.id,
        worldId: script2.worldId,
        nonce: rpcNonce2,
        method: 'GM_deleteValue',
        args: ['afterDel']
      })
    ]);

    expect(del2.deleted).toBe(true);
    expect((lateSet.response as { ok: boolean }).ok).toBe(false);
    expect((lateDel.response as { ok: boolean }).ok).toBe(false);
    expect(fakeUserScripts.registered.has(buildRegisteredScriptId(script2.id))).toBe(false);
    expect(await db.getAllByIndex('gmStorage', 'scriptId', script2.id)).toHaveLength(0);

    // Also verify concurrent toggleScript(id, false) + GM_setValue never re-registers disabled script
    const script3 = await manager.saveScript({
      name: 'Disable Race Script',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_setValue']
    });
    const storedRow3 = await db.getRecord('scripts', script3.id);
    const rpcNonce3 = String((storedRow3 as Record<string, unknown>).rpcNonce);
    await Promise.all([
      manager.toggleScript(script3.id, false),
      sendRpc(manager, {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: script3.id,
        worldId: script3.worldId,
        nonce: rpcNonce3,
        method: 'GM_setValue',
        args: ['k', 'v']
      })
    ]);
    expect((await manager.getScript(script3.id))?.enabled).toBe(false);
    expect(fakeUserScripts.registered.has(buildRegisteredScriptId(script3.id))).toBe(false);
  });

  it('handles cyclic schema objects in measureSchemaDepth without RangeError and rejects them in executeGmAi as invalid_output', async () => {
    const cyclicPropSchema: Record<string, unknown> = { type: 'object', properties: {} };
    (cyclicPropSchema.properties as Record<string, unknown>).self = cyclicPropSchema;

    const cyclicItemSchema: Record<string, unknown> = { type: 'array' };
    cyclicItemSchema.items = cyclicItemSchema;

    // Non-cyclic shared sub-schema object must still measure its true depth (not falsely flagged as cyclic)
    const sharedLeaf = { type: 'string' };
    const sharedDagSchema = { type: 'object', properties: { first: sharedLeaf, second: sharedLeaf } };

    expect(() => measureSchemaDepth(cyclicPropSchema)).not.toThrow();
    expect(measureSchemaDepth(cyclicPropSchema)).toBeGreaterThan(4);
    expect(() => measureSchemaDepth(cyclicItemSchema)).not.toThrow();
    expect(measureSchemaDepth(cyclicItemSchema)).toBeGreaterThan(4);
    expect(measureSchemaDepth(sharedDagSchema)).toBe(2);

    // Verify executeGmAi rejects cyclic schemas cleanly with GMAiError('invalid_output') and zero model calls
    const { configStore } = createHarness();
    await configStore.setProviderSecret('openai', { apiKey: 'sk-test-cyclic-key-1234567890' });
    await configStore.updateRoles({ scripts: { providerId: 'openai', modelId: 'gpt-4o-mini' } });
    await configStore.setProviderConsent('openai', 'allowed');
    await configStore.updateSafety({ browserScriptsAIEnabled: true });

    const providers = new ProviderRegistry({ configStore });
    const streamSpy = vi.spyOn(providers, 'streamChat');
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    cleanups.push(async () => {
      await db.close();
    });
    const aiManager = new ScriptManager({
      db,
      configStore,
      providers,
      chrome: { userScripts: createFakeUserScriptsApi().api, runtime: { id: 'ext', getManifest: () => ({ version: '1.0.0' }) } }
    });
    const script = await aiManager.saveScript({
      name: 'Cyclic Schema AI',
      matchRules: ['https://example.com/*'],
      js: 'void 0;',
      grants: ['GM_ai']
    });

    await expect(aiManager.executeGmAi(script, 'classify', cyclicPropSchema, 'https://example.com/1', 1)).rejects.toMatchObject({
      name: 'GMAiError',
      code: 'invalid_output'
    });
    expect(streamSpy).not.toHaveBeenCalled();
  });
});
