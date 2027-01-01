import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigStore,
  computeModelCatalogCacheKey,
  LOCAL_KEYS,
  MAX_ROLES_SYNC_ITEM_BYTES,
  MAX_SYNC_ITEM_BYTES,
  MODEL_CATALOG_TTL_MS,
  SYNC_DEBOUNCE_MS,
  SYNC_KEYS,
  SyncQuotaExceededError
} from '@/services/storage/config-store';
import type { SyncGeneralConfig, SyncRolesConfig, SyncSafetyConfig, SyncVoiceConfig } from '@/shared/types';
import { createFakeStorageHarness, type FakeStorageHarness } from './_helpers/fake-storage';

describe('ConfigStore (sync / local / session)', () => {
  let harness: FakeStorageHarness;
  let store: ConfigStore;
  let nowMs: number;

  beforeEach(() => {
    harness = createFakeStorageHarness();
    nowMs = 1_700_000_000_000;
    store = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: harness.session,
      onChanged: harness.onChanged,
      now: () => nowMs
    });
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  it('returns exact 1.6.x safe defaults when storage is empty', async () => {
    const cfg = await store.loadConfig();

    expect(cfg.general).toEqual({
      locale: 'auto',
      theme: 'system',
      developerMode: false,
      termsVersionAccepted: 0,
      readingLanguage: '',
      agentGoldEdge: true,
      systemPrompt: ''
    });
    expect(cfg.roles).toEqual({
      agent: null,
      summary: { providerId: 'openrouter', modelId: 'moonshotai/kimi-k3.2-flash' },
      scripts: null,
      favorites: [],
      customModels: {}
    });
    expect(cfg.safety).toMatchObject({
      agentMode: 'ask',
      agentSaveScriptsWithoutAsking: false,
      agentShareCookieValues: false,
      agentPageToolsEnabled: true,
      browserScriptsEnabled: true,
      browserScriptsAIEnabled: true,
      checkScriptUpdatesEnabled: true,
      forumRateLimitingEnabled: true,
      forumRequestPace: 'balanced',
      watchAutoRefreshSummaries: true,
      saveFailedTasksForFeedback: false,
      browserAgentMaxSteps: 30,
      browserAgentTruncationLimit: 20_000,
      agentMaxTopicReads: 8,
      agentReadLimit: 30_000,
      forumContextLimit: 30_000,
      summaryBatchLimit: 55_000
    });
    expect(cfg.voice).toEqual({
      provider: 'aistudio',
      voiceName: 'Sulafat',
      answerLength: 'normal',
      eyesFree: 'auto',
      ttsEngine: 'automatic',
      ttsVoice: 'Kore',
      idleTimeoutSeconds: 20,
      sessionLimitMinutes: 15,
      dailyLimitMinutes: 30,
      groundsOnScreenReference: true,
      groundsOnDwell: true
    });
    expect(cfg.secrets).toEqual({});
    expect(cfg.consent).toEqual({ providers: {}, voice: {} });
    expect(cfg.flags.allSitesGranted).toBe(false);
    expect(cfg.flags.onboardingCompleted).toBe(false);
  });

  it('guarantees secrets, consent, cookies, and script bodies NEVER hit chrome.storage.sync', async () => {
    await store.setProviderSecret('openai', { apiKey: 'sk-top-secret-12345' });
    await store.setProviderConsent('openai', 'allowed');
    await store.updateFlags({ onboardingCompleted: true });

    expect(harness.sync.setCalls).toBe(0);
    expect(harness.sync.snapshot()).toEqual({});
    expect(harness.local.snapshot()).toHaveProperty(LOCAL_KEYS.SECRETS);
    expect(harness.local.snapshot()).toHaveProperty(LOCAL_KEYS.CONSENT);
    expect(harness.local.snapshot()).toHaveProperty(LOCAL_KEYS.FLAGS);

    // Inject disallowed fields into every sync section setter — allowlist serializers must strip all of them.
    const poison = {
      apiKey: 'sk-poison-leak',
      wk_local_secrets: { openai: { apiKey: 'sk-poison-leak-2' } },
      cookies: 'session=abc',
      scriptBody: 'console.error(1)'
    };

    await store.updateGeneral({ locale: 'zh-TW', ...poison } as unknown as Partial<SyncGeneralConfig>);
    await store.updateRoles({
      agent: { providerId: 'openai', modelId: 'gpt-4o', apiKey: 'sk-nested-leak' } as unknown as SyncRolesConfig['agent'],
      ...poison
    } as unknown as Partial<SyncRolesConfig>);
    await store.updateSafety({ agentMode: 'ask', ...poison } as unknown as Partial<SyncSafetyConfig>);
    await store.updateVoice({ voiceName: 'Kore', ...poison } as unknown as Partial<SyncVoiceConfig>);

    const flush = await store.flushSync();
    expect(flush.synced).toBe(true);

    const rawSyncJson = JSON.stringify(harness.sync.snapshot());
    expect(rawSyncJson).not.toContain('sk-top-secret-12345');
    expect(rawSyncJson).not.toContain('sk-poison-leak');
    expect(rawSyncJson).not.toContain('sk-nested-leak');
    expect(rawSyncJson).not.toContain('wk_local_secrets');
    expect(rawSyncJson).not.toContain('cookies');
    expect(rawSyncJson).not.toContain('scriptBody');
    expect(Object.keys(harness.sync.snapshot()).sort()).toEqual(Object.values(SYNC_KEYS).sort());

    // Public snapshot must also strip raw apiKey.
    const publicCfg = await store.loadPublicConfig();
    expect(JSON.stringify(publicCfg)).not.toContain('sk-top-secret-12345');
    expect(publicCfg.providers.openai).toEqual({ hasApiKey: true });
  });

  it('enforces MAX_SYNC_ITEM_BYTES (2048 B) in UTF-8 bytes before calling storage.sync.set', async () => {
    // 700 3-byte CJK chars = 2100 UTF-8 bytes (> 2048) even though length <= 1200 chars!
    const hugeCjkPrompt = '中'.repeat(700);
    await expect(store.updateGeneral({ systemPrompt: hugeCjkPrompt })).rejects.toSatisfy(err => {
      return (
        err instanceof SyncQuotaExceededError
        && err.code === 'SYNC_ITEM_TOO_LARGE'
        && err.key === SYNC_KEYS.GENERAL
        && err.byteLength > MAX_SYNC_ITEM_BYTES
      );
    });
    expect(harness.sync.setCalls).toBe(0);

    // Oversized roles item: 30 long favorite model IDs plus CJK role instructions > the 8192-byte roles quota.
    const bigFavorites = Array.from({ length: 30 }, (_, i) => ({
      providerId: 'openrouter' as const,
      modelId: `organization-name/very-long-model-identifier-number-${i}-${'x'.repeat(40)}`
    }));
    const cjkInstructions = { agent: '中'.repeat(1000), summary: '中'.repeat(1000) };
    await expect(store.updateRoles({ favorites: bigFavorites, instructions: cjkInstructions })).rejects.toSatisfy(
      err => err instanceof SyncQuotaExceededError && err.key === SYNC_KEYS.ROLES && err.byteLength > MAX_ROLES_SYNC_ITEM_BYTES
    );
    expect(harness.sync.setCalls).toBe(0);
  });

  it('debounces rapid sync updates by 500ms, coalesces writes, and supports flushSync()', async () => {
    vi.useFakeTimers();

    await store.updateGeneral({ locale: 'en' });
    await store.updateGeneral({ locale: 'zh-CN' });
    await store.updateGeneral({ locale: 'zh-TW', developerMode: true });
    await store.updateSafety({ browserAgentMaxSteps: 45 });

    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS - 100);
    expect(harness.sync.setCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(100);
    expect(harness.sync.setCalls).toBe(1);
    expect(harness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({
      locale: 'zh-TW',
      developerMode: true
    });
    expect(harness.sync.snapshot()[SYNC_KEYS.SAFETY]).toMatchObject({
      browserAgentMaxSteps: 45
    });

    // Explicit flushSync() cancels pending timer so advancing timers causes no duplicate write.
    await store.updateGeneral({ theme: 'dark' });
    const res = await store.flushSync();
    expect(res.synced).toBe(true);
    expect(res.flushedKeys).toEqual([SYNC_KEYS.GENERAL]);
    expect(harness.sync.setCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS * 2);
    expect(harness.sync.setCalls).toBe(2);
  });

  it('handles unavailable sync storage and quota errors gracefully via onSyncError', async () => {
    const errors: unknown[] = [];
    const noSyncStore = new ConfigStore({
      sync: null,
      local: harness.local,
      session: null,
      onSyncError: err => errors.push(err)
    });

    await noSyncStore.updateGeneral({ theme: 'dark' });
    const res = await noSyncStore.flushSync();
    expect(res.synced).toBe(false);
    expect(res.flushedKeys).toEqual([]);
    expect(errors.length).toBe(1);
    const loaded = await noSyncStore.loadConfig();
    expect(loaded.general.theme).toBe('system');
    noSyncStore.dispose();

    const errSpy = vi.fn();
    const failingStore = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      onSyncError: errSpy
    });
    harness.sync.setError = new Error('QUOTA_BYTES quota exceeded');
    await failingStore.updateGeneral({ theme: 'light' });
    const failRes = await failingStore.flushSync();
    expect(failRes.synced).toBe(false);
    expect(failRes.flushedKeys).toEqual([]);
    expect(failRes.error).toBeInstanceOf(Error);
    expect(errSpy).toHaveBeenCalledTimes(1);
    failingStore.dispose();
  });

  it('serializes concurrent local secret updates without losing writes', async () => {
    await Promise.all([
      store.setProviderSecret('openai', { apiKey: 'sk-openai-1' }),
      store.setProviderSecret('anthropic', { apiKey: 'sk-ant-2' }),
      store.setProviderSecret('gemini', { apiKey: 'AIza-gemini-3' })
    ]);

    const secrets = await store.getSecrets();
    expect(secrets.openai?.apiKey).toBe('sk-openai-1');
    expect(secrets.anthropic?.apiKey).toBe('sk-ant-2');
    expect(secrets.gemini?.apiKey).toBe('AIza-gemini-3');
  });

  it('hashes modelCatalogCache keys with SHA-256 (never exposing raw API key) and enforces 10-min TTL', async () => {
    const rawKey = 'sk-never-expose-this-key';
    const key1 = await computeModelCatalogCacheKey('openai', 'https://api.openai.com/v1/', rawKey);
    const key2 = await computeModelCatalogCacheKey('openai', 'https://api.openai.com/v1', rawKey);
    const key3 = await computeModelCatalogCacheKey('openai', 'https://api.openai.com/v1', 'sk-different-key');

    expect(key1).toMatch(/^[0-9a-f]{64}$/);
    expect(key1).toBe(key2);
    expect(key1).not.toBe(key3);
    expect(key1).not.toContain(rawKey);

    await store.setCachedModelCatalog('openai', 'https://api.openai.com/v1', rawKey, [{ id: 'gpt-4o' }]);
    const sessionDump = JSON.stringify(harness.session.snapshot());
    expect(sessionDump).not.toContain(rawKey);

    expect(await store.getCachedModelCatalog('openai', 'https://api.openai.com/v1/', rawKey)).toEqual([{ id: 'gpt-4o' }]);

    // Advance 10 minutes -> expired.
    nowMs += MODEL_CATALOG_TTL_MS;
    expect(await store.getCachedModelCatalog('openai', 'https://api.openai.com/v1', rawKey)).toBeNull();

    // Pending confirmations & active voice session.
    await store.upsertPendingConfirmation({
      requestId: 'req-1',
      taskId: 't-1',
      toolName: 'run_js',
      title: 'Confirm',
      detail: 'Run script',
      createdAt: new Date(nowMs).toISOString()
    });
    expect(Object.keys(await store.getPendingConfirmations())).toEqual(['req-1']);
    await store.removePendingConfirmation('req-1');
    expect(await store.getPendingConfirmations()).toEqual({});

    await store.setActiveVoiceSession({
      sessionId: 'v-1',
      provider: 'aistudio',
      startedAt: new Date(nowMs).toISOString(),
      state: 'listening'
    });
    expect((await store.getActiveVoiceSession())?.sessionId).toBe('v-1');
    await store.setActiveVoiceSession(null);
    expect(await store.getActiveVoiceSession()).toBeNull();
  });

  it('attaches and detaches chrome.storage.onChanged listener cleanly via subscribe()', async () => {
    expect(harness.onChanged.listenerCount()).toBe(0);
    const events: string[] = [];
    const unsub = store.subscribe(ev => {
      events.push(`${ev.areaName}:${ev.keys.join(',')}`);
    });
    expect(harness.onChanged.listenerCount()).toBe(1);

    await harness.sync.set({ [SYNC_KEYS.GENERAL]: { locale: 'zh-CN' } });
    await harness.local.set({ [LOCAL_KEYS.FLAGS]: { onboardingCompleted: true } });
    await harness.local.set({ unrelated_key: 123 });

    expect(events).toEqual([`sync:${SYNC_KEYS.GENERAL}`, `local:${LOCAL_KEYS.FLAGS}`]);

    unsub();
    expect(harness.onChanged.listenerCount()).toBe(0);
  });

  it('S1: serializes concurrent flushSync() calls so callers wait for in-flight writes and never clobber newer state', async () => {
    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const setOrder: string[] = [];

    const delayedSync = {
      ...harness.sync,
      get: harness.sync.get.bind(harness.sync),
      remove: harness.sync.remove.bind(harness.sync),
      async set(items: Record<string, unknown>): Promise<void> {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const theme = (items[SYNC_KEYS.GENERAL] as { theme?: string } | undefined)?.theme ?? 'unknown';
        setOrder.push(`start:${theme}`);
        const { promise, resolve } = Promise.withResolvers<void>();
        resolvers.push(resolve);
        await promise;
        await harness.sync.set(items);
        setOrder.push(`end:${theme}`);
        inFlight -= 1;
      }
    };

    const s1Store = new ConfigStore({
      sync: delayedSync,
      local: harness.local,
      session: harness.session,
      debounceMs: 60_000
    });

    await s1Store.updateGeneral({ theme: 'light' });
    const f1 = s1Store.flushSync();
    await Promise.resolve();
    await Promise.resolve();

    // S1A: Concurrent flushSync() with no new pending writes MUST NOT resolve early while f1 is in-flight.
    let f2Resolved = false;
    const f2 = (async () => {
      const res = await s1Store.flushSync();
      f2Resolved = true;
      return res;
    })();
    await new Promise(r => setTimeout(r, 10));
    expect(f2Resolved).toBe(false);

    // S1B: Updating and flushing while f1 is in-flight must wait for f1 rather than running concurrently.
    await s1Store.updateGeneral({ theme: 'dark' });
    const f3 = s1Store.flushSync();
    await new Promise(r => setTimeout(r, 10));
    expect(maxInFlight).toBe(1);
    expect(resolvers.length).toBe(1);

    // Complete first sync.set -> triggers sequential flush of 'dark'.
    resolvers[0]?.();
    await new Promise(r => setTimeout(r, 10));
    expect(maxInFlight).toBe(1);
    expect(resolvers.length).toBe(2);
    expect(f2Resolved).toBe(false);

    // Complete second sync.set -> now all flushes resolve and persisted state is 'dark'.
    resolvers[1]?.();
    const [r1, r2, r3] = await Promise.all([f1, f2, f3]);
    expect(r1.synced).toBe(true);
    expect(r2.synced).toBe(true);
    expect(r3.synced).toBe(true);
    expect(f2Resolved).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(setOrder).toEqual(['start:light', 'end:light', 'start:dark', 'end:dark']);
    expect((harness.sync.snapshot()[SYNC_KEYS.GENERAL] as { theme: string }).theme).toBe('dark');

    s1Store.dispose();
  });

  it('S2: serializes concurrent cold-start update*() and concurrent session cache/confirmation mutations without lost updates', async () => {
    const slowSync = {
      async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
        await new Promise(r => setTimeout(r, 10));
        return harness.sync.get(keys);
      },
      async set(items: Record<string, unknown>): Promise<void> {
        await new Promise(r => setTimeout(r, 5));
        return harness.sync.set(items);
      },
      async remove(keys: string | string[]): Promise<void> {
        return harness.sync.remove(keys);
      }
    };

    const slowSession = {
      async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
        await new Promise(r => setTimeout(r, 10));
        return harness.session.get(keys);
      },
      async set(items: Record<string, unknown>): Promise<void> {
        await new Promise(r => setTimeout(r, 5));
        return harness.session.set(items);
      },
      async remove(keys: string | string[]): Promise<void> {
        return harness.session.remove(keys);
      }
    };

    const coldStore = new ConfigStore({
      sync: slowSync,
      local: harness.local,
      session: slowSession,
      now: () => nowMs
    });

    await Promise.all([
      coldStore.updateGeneral({ theme: 'dark' }),
      coldStore.updateGeneral({ developerMode: true }),
      coldStore.updateGeneral({ locale: 'zh-TW' })
    ]);
    await coldStore.flushSync();

    expect(harness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({
      theme: 'dark',
      developerMode: true,
      locale: 'zh-TW'
    });

    await Promise.all([
      coldStore.setCachedModelCatalog('openai', 'https://api.openai.com/v1', 'keyA', [{ id: 'gpt-5' }]),
      coldStore.setCachedModelCatalog('anthropic', 'https://api.anthropic.com/v1', 'keyB', [{ id: 'claude-4' }])
    ]);

    expect(await coldStore.getCachedModelCatalog('openai', 'https://api.openai.com/v1', 'keyA')).toEqual([{ id: 'gpt-5' }]);
    expect(await coldStore.getCachedModelCatalog('anthropic', 'https://api.anthropic.com/v1', 'keyB')).toEqual([{ id: 'claude-4' }]);

    await Promise.all([
      coldStore.upsertPendingConfirmation({
        requestId: 'c-1',
        taskId: 't-1',
        toolName: 'run_js',
        title: 'One',
        detail: 'd1',
        createdAt: new Date(nowMs).toISOString()
      }),
      coldStore.upsertPendingConfirmation({
        requestId: 'c-2',
        taskId: 't-1',
        toolName: 'http_request',
        title: 'Two',
        detail: 'd2',
        createdAt: new Date(nowMs).toISOString()
      })
    ]);
    expect(Object.keys(await coldStore.getPendingConfirmations()).sort()).toEqual(['c-1', 'c-2']);

    coldStore.dispose();
  });

  it('S7 Case A: loadConfig() and loadPublicConfig() during an in-flight flushSync() see in-flight state and never poison syncCache (with and without subscribe)', async () => {
    for (const withSubscriber of [false, true]) {
      const localHarness = createFakeStorageHarness();
      const setResolvers: Array<() => void> = [];
      const getResolvers: Array<() => void> = [];
      let holdNextGet = false;

      const gatedSync = {
        async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
          const snapshotBefore = await localHarness.sync.get(keys);
          if (holdNextGet) {
            holdNextGet = false;
            const { promise, resolve } = Promise.withResolvers<void>();
            getResolvers.push(resolve);
            await promise;
          }
          return snapshotBefore;
        },
        async set(items: Record<string, unknown>): Promise<void> {
          const { promise, resolve } = Promise.withResolvers<void>();
          setResolvers.push(resolve);
          await promise;
          await localHarness.sync.set(items);
        },
        async remove(keys: string | string[]): Promise<void> {
          return localHarness.sync.remove(keys);
        }
      };

      const s7Store = new ConfigStore({
        sync: gatedSync,
        local: localHarness.local,
        session: localHarness.session,
        onChanged: localHarness.onChanged,
        debounceMs: 60_000
      });

      const unsub = withSubscriber ? s7Store.subscribe(() => {}) : null;

      // 1. Update theme and start flushSync(); sync.set is now suspended while storage still has 'system'.
      await s7Store.updateGeneral({ theme: 'dark' });
      const f1 = s7Store.flushSync();
      await Promise.resolve();
      await Promise.resolve();
      expect(setResolvers.length).toBe(1);
      expect(localHarness.sync.snapshot()).toEqual({});

      // 2. loadConfig() & loadPublicConfig() called mid-flight MUST return 'dark' (not stale 'system').
      const midLoad = await s7Store.loadConfig();
      const midPublic = await s7Store.loadPublicConfig();
      expect(midLoad.general.theme).toBe('dark');
      expect(midPublic.general.theme).toBe('dark');

      // 3. Also start a slow loadConfig() during the in-flight flush that will resolve AFTER f1 finishes.
      holdNextGet = true;
      const slowMidLoadPromise = s7Store.loadConfig();
      await Promise.resolve();
      await Promise.resolve();
      expect(getResolvers.length).toBe(1);

      // 4. Subsequent partial update during in-flight flush MUST preserve theme: 'dark'.
      await s7Store.updateGeneral({ developerMode: true });

      // Complete first sync.set (theme: 'dark'), then second drained sync.set (theme: 'dark' + developerMode: true).
      setResolvers[0]?.();
      await new Promise(r => setTimeout(r, 10));
      expect(setResolvers.length).toBe(2);
      setResolvers[1]?.();
      const flushRes = await f1;
      expect(flushRes.synced).toBe(true);

      // Release slowMidLoadPromise (which read stale empty storage while f1 was in-flight).
      getResolvers[0]?.();
      const slowMidLoad = await slowMidLoadPromise;
      expect(slowMidLoad.general.theme).toBe('dark');
      expect(slowMidLoad.general.developerMode).toBe(true);

      expect(localHarness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({
        theme: 'dark',
        developerMode: true
      });

      // Another partial update after slowMidLoad settles MUST still preserve both fields.
      await s7Store.updateGeneral({ locale: 'zh-TW' });
      const f2 = s7Store.flushSync();
      await Promise.resolve();
      await Promise.resolve();
      setResolvers[2]?.();
      await f2;

      expect(localHarness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({
        theme: 'dark',
        developerMode: true,
        locale: 'zh-TW'
      });

      unsub?.();
      s7Store.dispose();
    }
  });

  it('S7b: loadConfig() and loadPublicConfig() satisfy read-your-own-writes with subscribe() when sync.get is fast and local.get is slow (and on async onChanged)', async () => {
    // Sub-case 1: Fast sync.get() + slower local.get() with subscribe() active.
    const h1 = createFakeStorageHarness();
    const setResolvers: Array<() => void> = [];
    const localGetResolvers: Array<() => void> = [];
    let holdNextLocalGet = false;

    const gatedSync = {
      get: h1.sync.get.bind(h1.sync),
      remove: h1.sync.remove.bind(h1.sync),
      async set(items: Record<string, unknown>): Promise<void> {
        const { promise, resolve } = Promise.withResolvers<void>();
        setResolvers.push(resolve);
        await promise;
        await h1.sync.set(items);
      }
    };

    const gatedLocal = {
      set: h1.local.set.bind(h1.local),
      remove: h1.local.remove.bind(h1.local),
      async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
        const snapshot = await h1.local.get(keys);
        if (holdNextLocalGet) {
          holdNextLocalGet = false;
          const { promise, resolve } = Promise.withResolvers<void>();
          localGetResolvers.push(resolve);
          await promise;
        }
        return snapshot;
      }
    };

    const s7bStore = new ConfigStore({
      sync: gatedSync,
      local: gatedLocal,
      session: h1.session,
      onChanged: h1.onChanged,
      debounceMs: 60_000
    });
    const unsub1 = s7bStore.subscribe(() => {});

    await s7bStore.updateGeneral({ theme: 'dark', developerMode: true });
    const f1 = s7bStore.flushSync();
    await Promise.resolve();
    await Promise.resolve();
    expect(setResolvers.length).toBe(1);

    // Start loadPublicConfig(): sync.get() resolves immediately (empty), local.get() suspends.
    holdNextLocalGet = true;
    const pubPromise = s7bStore.loadPublicConfig();
    await Promise.resolve();
    await Promise.resolve();
    expect(localGetResolvers.length).toBe(1);

    // Commit flushSync() (fires onChanged -> deletes syncCache, clears inFlightSyncWrites).
    setResolvers[0]?.();
    const flushRes = await f1;
    expect(flushRes.synced).toBe(true);

    // Release slow local.get() -> loadPublicConfig() MUST bounded re-read and observe 'dark' + developerMode: true.
    localGetResolvers[0]?.();
    const pub = await pubPromise;
    expect(pub.general.theme).toBe('dark');
    expect(pub.general.developerMode).toBe(true);

    unsub1();
    s7bStore.dispose();

    // Sub-case 2: Async Chrome-style macrotask onChanged after sync.set resolves while slow loadConfig() is in flight.
    const h2 = createFakeStorageHarness();
    const asyncListeners = new Set<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void>();
    const asyncOnChanged = {
      addListener(cb: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void): void {
        asyncListeners.add(cb);
      },
      removeListener(cb: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void): void {
        asyncListeners.delete(cb);
      }
    };
    h2.onChanged.addListener((changes, areaName) => {
      setTimeout(() => {
        for (const cb of asyncListeners) {
          cb(changes, areaName);
        }
      }, 0);
    });

    const setResolvers2: Array<() => void> = [];
    const getResolvers2: Array<() => void> = [];
    let holdGet2 = false;
    const asyncSync = {
      async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
        const snap = await h2.sync.get(keys);
        if (holdGet2) {
          holdGet2 = false;
          const { promise, resolve } = Promise.withResolvers<void>();
          getResolvers2.push(resolve);
          await promise;
        }
        return snap;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        const { promise, resolve } = Promise.withResolvers<void>();
        setResolvers2.push(resolve);
        await promise;
        await h2.sync.set(items);
      },
      remove: h2.sync.remove.bind(h2.sync)
    };

    const asyncStore = new ConfigStore({
      sync: asyncSync,
      local: h2.local,
      session: h2.session,
      onChanged: asyncOnChanged,
      debounceMs: 60_000
    });
    const unsub2 = asyncStore.subscribe(() => {});

    await asyncStore.updateGeneral({ theme: 'dark' });
    const fAsync = asyncStore.flushSync();
    await Promise.resolve();
    await Promise.resolve();

    holdGet2 = true;
    const slowLoadP = asyncStore.loadConfig();
    await Promise.resolve();
    await Promise.resolve();

    setResolvers2[0]?.();
    await fAsync;
    // Allow macrotask async onChanged to fire and invalidate syncCache BEFORE slowLoad's sync.get resolves.
    await new Promise(r => setTimeout(r, 10));

    getResolvers2[0]?.();
    const slowLoaded = await slowLoadP;
    expect(slowLoaded.general.theme).toBe('dark');

    unsub2();
    asyncStore.dispose();
  });

  it('S7 Case B: slow loadConfig() started before updateGeneral() + flushSync() never poisons syncCache', async () => {
    for (const withSubscriber of [false, true]) {
      const localHarness = createFakeStorageHarness();
      const getResolvers: Array<() => void> = [];
      let holdFirstGet = true;

      const gatedSync = {
        async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
          const snapshotAtStart = await localHarness.sync.get(keys);
          if (holdFirstGet) {
            holdFirstGet = false;
            const { promise, resolve } = Promise.withResolvers<void>();
            getResolvers.push(resolve);
            await promise;
          }
          return snapshotAtStart;
        },
        async set(items: Record<string, unknown>): Promise<void> {
          return localHarness.sync.set(items);
        },
        async remove(keys: string | string[]): Promise<void> {
          return localHarness.sync.remove(keys);
        }
      };

      const s7Store = new ConfigStore({
        sync: gatedSync,
        local: localHarness.local,
        session: localHarness.session,
        onChanged: localHarness.onChanged,
        debounceMs: 60_000
      });

      const unsub = withSubscriber ? s7Store.subscribe(() => {}) : null;

      // 1. Start slow loadConfig() while storage is empty (theme: 'system').
      const slowLoadPromise = s7Store.loadConfig();
      await Promise.resolve();
      await Promise.resolve();
      expect(getResolvers.length).toBe(1);

      // 2. While slowLoad is suspended, updateGeneral({ theme: 'dark' }) and flushSync() commit 'dark'.
      await s7Store.updateGeneral({ theme: 'dark' });
      const flush1 = await s7Store.flushSync();
      expect(flush1.synced).toBe(true);
      expect((localHarness.sync.snapshot()[SYNC_KEYS.GENERAL] as SyncGeneralConfig).theme).toBe('dark');

      // 3. Now slowLoad resolves with its stale pre-update snapshot — MUST NOT poison syncCache.
      getResolvers[0]?.();
      await slowLoadPromise;

      // 4. Subsequent partial updateGeneral({ developerMode: true }) + flushSync() MUST preserve BOTH fields.
      await s7Store.updateGeneral({ developerMode: true });
      const flush2 = await s7Store.flushSync();
      expect(flush2.synced).toBe(true);

      expect(localHarness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({
        theme: 'dark',
        developerMode: true
      });

      unsub?.();
      s7Store.dispose();
    }
  });

  it('S7 edge: failed flushSync() clears inFlightSyncWrites/syncCache cleanly and transient sync.get error never poisons syncCache', async () => {
    await harness.sync.set({
      [SYNC_KEYS.GENERAL]: {
        locale: 'en',
        theme: 'dark',
        developerMode: false,
        termsVersionAccepted: 1,
        readingLanguage: '',
        agentGoldEdge: true,
        systemPrompt: ''
      }
    });

    const errors: unknown[] = [];
    const edgeStore = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: harness.session,
      onSyncError: err => errors.push(err),
      debounceMs: 60_000
    });

    // Transient sync.get error during loadConfig() must NOT cache default 'system' over real 'dark'.
    harness.sync.getError = new Error('transient read failure');
    const failedRead = await edgeStore.loadConfig();
    expect(failedRead.general.theme).toBe('system');
    expect(errors.length).toBe(1);

    harness.sync.getError = null;
    await edgeStore.updateGeneral({ developerMode: true });
    await edgeStore.flushSync();
    expect(harness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({
      theme: 'dark',
      developerMode: true
    });

    // Failed flushSync() must clear inFlightSyncWrites and invalidate stale syncCache so next read reloads truth.
    harness.sync.setError = new Error('transient write failure');
    await edgeStore.updateGeneral({ theme: 'light' });
    const failFlush = await edgeStore.flushSync();
    expect(failFlush.synced).toBe(false);

    harness.sync.setError = null;
    const afterFailure = await edgeStore.loadConfig();
    expect(afterFailure.general.theme).toBe('dark');
    expect(afterFailure.general.developerMode).toBe(true);

    edgeStore.dispose();
  });

  it('S8a: caller mutation of returned objects never mutates syncCache/pendingSyncWrites or leaks disallowed fields into chrome.storage.sync', async () => {
    // 1. Mutating updateGeneral() return value (including attaching apiKey) MUST NOT leak into chrome.storage.sync.
    const genReturned = await store.updateGeneral({ theme: 'dark' });
    (genReturned as unknown as Record<string, unknown>).apiKey = 'sk-aliased-leak';
    genReturned.theme = 'light';

    // 2. Mutating nested arrays/maps returned by updateRoles() MUST NOT corrupt pending/sync state or leak apiKey.
    const rolesReturned = await store.updateRoles({
      favorites: [{ providerId: 'openai', modelId: 'gpt-4o' }],
      customModels: { openai: ['custom-a'] }
    });
    rolesReturned.favorites.push({ providerId: 'anthropic', modelId: 'mutated-fav' });
    rolesReturned.customModels.openai?.push('mutated-custom');
    (rolesReturned as unknown as Record<string, unknown>).apiKey = 'sk-roles-leak';

    const flush1 = await store.flushSync();
    expect(flush1.synced).toBe(true);

    const syncDump = JSON.stringify(harness.sync.snapshot());
    expect(syncDump).not.toContain('sk-aliased-leak');
    expect(syncDump).not.toContain('sk-roles-leak');
    expect(syncDump).not.toContain('mutated-fav');
    expect(syncDump).not.toContain('mutated-custom');
    expect(harness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({ theme: 'dark' });
    expect(harness.sync.snapshot()[SYNC_KEYS.ROLES]).toMatchObject({
      favorites: [{ providerId: 'openai', modelId: 'gpt-4o' }],
      customModels: { openai: ['custom-a'] }
    });

    // 3. Mutating loadConfig() return value MUST NOT corrupt syncCache for subsequent partial updates.
    const loaded = await store.loadConfig();
    loaded.general.theme = 'light';
    loaded.roles.favorites.push({ providerId: 'gemini', modelId: 'mutated-after-load' });
    (loaded.general as unknown as Record<string, unknown>).apiKey = 'sk-load-leak';

    await store.updateGeneral({ developerMode: true });
    await store.flushSync();

    const afterDump = JSON.stringify(harness.sync.snapshot());
    expect(afterDump).not.toContain('sk-load-leak');
    expect(afterDump).not.toContain('mutated-after-load');
    expect(harness.sync.snapshot()[SYNC_KEYS.GENERAL]).toMatchObject({
      theme: 'dark',
      developerMode: true
    });
  });

  it('S8b: flushSync() reports flushedKeys ONLY for batches that actually persisted', async () => {
    // 1. Complete failure on first batch -> flushedKeys: [], synced: false.
    harness.sync.setError = new Error('QUOTA_BYTES_PER_ITEM exceeded');
    await store.updateGeneral({ theme: 'dark' });
    await store.updateSafety({ browserAgentMaxSteps: 42 });
    const failAll = await store.flushSync();
    expect(failAll.synced).toBe(false);
    expect(failAll.flushedKeys).toEqual([]);
    expect(failAll.error).toBeInstanceOf(Error);
    harness.sync.setError = null;

    // 2. Multi-batch flush: batch 1 succeeds (general), mid-flight batch 2 fails (safety) -> flushedKeys contains ONLY general.
    const setResolvers: Array<() => void> = [];
    let callCount = 0;
    const partialFailSync = {
      get: harness.sync.get.bind(harness.sync),
      remove: harness.sync.remove.bind(harness.sync),
      async set(items: Record<string, unknown>): Promise<void> {
        callCount += 1;
        if (callCount === 1) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setResolvers.push(resolve);
          await promise;
          await harness.sync.set(items);
          return;
        }
        throw new Error('batch-2-failed');
      }
    };

    const partialStore = new ConfigStore({
      sync: partialFailSync,
      local: harness.local,
      session: harness.session,
      debounceMs: 60_000
    });

    await partialStore.updateGeneral({ theme: 'dark' });
    const flushP = partialStore.flushSync();
    await Promise.resolve();
    await Promise.resolve();

    // Queue a second key while batch 1 is in flight.
    await partialStore.updateSafety({ browserAgentMaxSteps: 45 });
    setResolvers[0]?.();

    const partialRes = await flushP;
    expect(partialRes.synced).toBe(false);
    expect(partialRes.flushedKeys).toEqual([SYNC_KEYS.GENERAL]);
    expect(partialRes.error).toBeInstanceOf(Error);

    partialStore.dispose();
  });

  it('S8c (3H & mixed batches): concurrent flushSync() observes exact per-batch failure/success outcomes and idle flushSync() returns immediately', async () => {
    // 0. Truly idle flushSync() immediately returns { flushedKeys: [], synced: true }.
    const idleRes = await store.flushSync();
    expect(idleRes).toEqual({ flushedKeys: [], synced: true });

    // 1. 3H (same key overwritten + distinct key): explicit earlier flushSync() in flight on batch 1 (succeeds),
    //    second caller updates keys and calls flushSync(), batch 2 rejects -> second caller MUST receive synced: false + error.
    {
      const h = createFakeStorageHarness();
      const batch1Gate = Promise.withResolvers<void>();
      let setCall = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      const batch2Err = new Error('EXPLICIT_BATCH2_REJECTED');

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          setCall += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (setCall === 1) {
              await batch1Gate.promise;
              await h.sync.set(items);
              return;
            }
            throw batch2Err;
          } finally {
            inFlight -= 1;
          }
        }
      };

      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 60_000
      });

      await s.updateGeneral({ theme: 'light' });
      const firstFlush = s.flushSync();
      await Promise.resolve();
      await Promise.resolve();
      expect(setCall).toBe(1);

      // Second caller queues updates (overwriting general + adding safety) while batch 1 is in flight.
      await s.updateGeneral({ theme: 'dark' });
      await s.updateSafety({ browserAgentMaxSteps: 48 });
      const secondFlush = s.flushSync();

      batch1Gate.resolve();
      const [res1, res2] = await Promise.all([firstFlush, secondFlush]);

      expect(maxInFlight).toBe(1);
      expect(setCall).toBe(2);
      expect(res1.synced).toBe(false);
      expect(res1.error).toBe(batch2Err);
      expect(res1.flushedKeys).toEqual([]);
      expect(res2.synced).toBe(false);
      expect(res2.error).toBe(batch2Err);
      expect(res2.flushedKeys).toEqual([]);

      // Reloading must see batch 1's persisted 'light' (batch 2 failed).
      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('light');
      expect(reloaded.safety.browserAgentMaxSteps).toBe(30);
      s.dispose();
    }

    // 2. Mixed batch outcome across distinct keys: batch 1 (general) rejects while batch 2 (safety) succeeds.
    //    Caller 1 observes batch 1 failure (flushedKeys: [], synced: false);
    //    Caller 2 (entered while batch 1 was in flight) observes synced: false with error, and flushedKeys: [SAFETY] ONLY.
    {
      const h = createFakeStorageHarness();
      const batch1Gate = Promise.withResolvers<void>();
      let setCall = 0;
      const batch1Err = new Error('BATCH1_GENERAL_FAILED');

      const mixedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          setCall += 1;
          if (setCall === 1) {
            await batch1Gate.promise;
            throw batch1Err;
          }
          await h.sync.set(items);
        }
      };

      const s = new ConfigStore({
        sync: mixedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 60_000
      });

      await s.updateGeneral({ theme: 'dark' });
      const firstFlush = s.flushSync();
      await Promise.resolve();
      await Promise.resolve();
      expect(setCall).toBe(1);

      await s.updateSafety({ browserAgentMaxSteps: 44 });
      const secondFlush = s.flushSync();

      batch1Gate.resolve();
      const [res1, res2] = await Promise.all([firstFlush, secondFlush]);

      expect(setCall).toBe(2);
      expect(res1.synced).toBe(false);
      expect(res1.flushedKeys).toEqual([]);
      expect(res1.error).toBe(batch1Err);

      expect(res2.synced).toBe(false);
      expect(res2.flushedKeys).toEqual([SYNC_KEYS.SAFETY]);
      expect(res2.error).toBe(batch1Err);

      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('system');
      expect(reloaded.safety.browserAgentMaxSteps).toBe(44);
      s.dispose();
    }
  });

  it('S8d: setSyncSectionsAndFlush() validates all-or-nothing before staging and never leaks disallowed fields', async () => {
    await store.updateGeneral({ theme: 'light', locale: 'en' });
    await store.updateSafety({ browserAgentMaxSteps: 30 });
    expect((await store.flushSync()).synced).toBe(true);
    const setCallsBefore = harness.sync.setCalls;

    const hugeFavorites = Array.from({ length: 30 }, (_, i) => ({
      providerId: 'openrouter' as const,
      modelId: `provider/very-long-model-name-${i}-${'x'.repeat(45)}`
    }));

    // Quota failure on section #2 MUST leave section #1 & #3 completely unstaged and syncCache untouched.
    await expect(
      store.setSyncSectionsAndFlush({
        [SYNC_KEYS.GENERAL]: {
          locale: 'zh-TW',
          theme: 'dark',
          developerMode: true,
          termsVersionAccepted: 1,
          readingLanguage: '',
          agentGoldEdge: true,
          systemPrompt: ''
        },
        [SYNC_KEYS.ROLES]: {
          agent: null,
          summary: { providerId: 'openrouter', modelId: 'moonshotai/kimi-k2' },
          scripts: null,
          favorites: hugeFavorites,
          customModels: {},
          instructions: { agent: '中'.repeat(1000), summary: '中'.repeat(1000) }
        },
        [SYNC_KEYS.SAFETY]: {
          ...(await store.loadConfig()).safety,
          browserAgentMaxSteps: 55
        }
      })
    ).rejects.toSatisfy(err => err instanceof SyncQuotaExceededError && err.key === SYNC_KEYS.ROLES);

    expect(harness.sync.setCalls).toBe(setCallsBefore);
    const afterQuotaReject = await store.loadConfig();
    expect(afterQuotaReject.general.theme).toBe('light');
    expect(afterQuotaReject.general.locale).toBe('en');
    expect(afterQuotaReject.safety.browserAgentMaxSteps).toBe(30);
    expect(await store.flushSync()).toEqual({ flushedKeys: [], synced: true });

    // Disallowed key in sections MUST also reject all-or-nothing before mutating anything.
    await expect(
      store.setSyncSectionsAndFlush({
        [SYNC_KEYS.GENERAL]: {
          locale: 'zh-CN',
          theme: 'dark',
          developerMode: true,
          termsVersionAccepted: 1,
          readingLanguage: '',
          agentGoldEdge: true,
          systemPrompt: ''
        },
        [LOCAL_KEYS.SECRETS]: { openai: { apiKey: 'sk-must-reject' } }
      } as unknown as Parameters<ConfigStore['setSyncSectionsAndFlush']>[0])
    ).rejects.toThrow(/Disallowed sync storage key/);

    expect(harness.sync.setCalls).toBe(setCallsBefore);
    expect((await store.loadConfig()).general.theme).toBe('light');

    // Valid atomic multi-section write strips poisoned fields, isolates caller mutations, and persists in 1 sync.set call.
    const cfg = await store.loadConfig();
    const generalInput = {
      ...cfg.general,
      theme: 'dark' as const,
      apiKey: 'sk-poison-atomic'
    } as unknown as SyncGeneralConfig;
    const voiceInput = {
      ...cfg.voice,
      voiceName: 'Kore'
    };

    const res = await store.setSyncSectionsAndFlush({
      [SYNC_KEYS.GENERAL]: generalInput,
      [SYNC_KEYS.VOICE]: voiceInput
    });
    generalInput.theme = 'light';
    voiceInput.voiceName = 'Mutated';

    expect(res.synced).toBe(true);
    expect([...res.flushedKeys].sort()).toEqual([SYNC_KEYS.GENERAL, SYNC_KEYS.VOICE].sort());
    expect(harness.sync.setCalls).toBe(setCallsBefore + 1);
    const syncJson = JSON.stringify(harness.sync.snapshot());
    expect(syncJson).not.toContain('sk-poison-atomic');
    expect(syncJson).not.toContain('Mutated');
    expect((await store.loadConfig()).general.theme).toBe('dark');
    expect((await store.loadConfig()).voice.voiceName).toBe('Kore');
  });

  it('S8d: tracks unobserved stolen-batch failures across update* -> flushSync() (P4.2 sync===null storm & Repro 2 sync.set reject) with zero error bleed on recovery', async () => {
    // 1. P4.2 (sync === null): concurrent flushSync() storm + interleaved updateVoice -> flushSync MUST observe failure,
    //    and a subsequent idle flushSync() MUST return { flushedKeys: [], synced: true } (zero error bleed).
    {
      const h = createFakeStorageHarness();
      const s = new ConfigStore({
        sync: null,
        local: h.local,
        session: h.session,
        debounceMs: 60_000
      });

      await s.updateGeneral({ theme: 'dark' });
      await s.updateSafety({ browserAgentMaxSteps: 42 });

      const storm = [s.flushSync(), s.flushSync(), s.flushSync(), s.flushSync(), s.flushSync()];
      const interleaved = (async () => {
        await s.updateVoice({ voiceName: 'Kore' });
        return s.flushSync();
      })();

      const [stormResults, interleavedResult] = await Promise.all([Promise.all(storm), interleaved]);
      for (const r of stormResults) {
        expect(r.synced).toBe(false);
        expect(r.flushedKeys).toEqual([]);
        expect(r.error).toBeInstanceOf(Error);
      }
      expect(interleavedResult.synced).toBe(false);
      expect(interleavedResult.flushedKeys).toEqual([]);
      expect(interleavedResult.error).toBeInstanceOf(Error);
      expect((interleavedResult.error as Error).message).toContain('unavailable');

      // Subsequent truly idle flushSync() must NOT bleed the already-consumed error.
      expect(await s.flushSync()).toEqual({ flushedKeys: [], synced: true });
      s.dispose();
    }

    // 2. Repro 2 (real sync): B1 succeeds, steals B2 (updateVoice), and B2 rejects BEFORE Caller 2 enters flushSync().
    //    Caller 2's flushSync() MUST observe b2Err, and subsequent idle flushSync() MUST return synced: true.
    {
      const h = createFakeStorageHarness();
      const b1Started = Promise.withResolvers<void>();
      const b1Gate = Promise.withResolvers<void>();
      let callCount = 0;
      const b2Err = new Error('QUOTA_BYTES_EXCEEDED_ON_B2');

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          callCount += 1;
          if (callCount === 1) {
            b1Started.resolve();
            await b1Gate.promise;
            await h.sync.set(items);
            return;
          }
          throw b2Err;
        }
      };

      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 60_000
      });

      await s.updateGeneral({ theme: 'light' });
      const f1 = s.flushSync();
      await b1Started.promise;

      const caller2 = (async () => {
        const updateP = s.updateVoice({ voiceName: 'Kore' });
        b1Gate.resolve();
        await updateP;
        return s.flushSync();
      })();

      const [r1, r2] = await Promise.all([f1, caller2]);
      expect(callCount).toBe(2);
      expect(r1.synced).toBe(false);
      expect(r1.flushedKeys).toEqual([SYNC_KEYS.GENERAL]);
      expect(r1.error).toBe(b2Err);

      expect(r2.synced).toBe(false);
      expect(r2.flushedKeys).toEqual([]);
      expect(r2.error).toBe(b2Err);

      // Reloaded persisted truth has general='light' and default voiceName='Sulafat'.
      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('light');
      expect(reloaded.voice.voiceName).toBe('Sulafat');

      // Subsequent idle flushSync() after recovery returns { flushedKeys: [], synced: true } (zero error bleed).
      expect(await s.flushSync()).toEqual({ flushedKeys: [], synced: true });
      s.dispose();
    }

    // 3. Explicit flush failure never bleeds into a later idle flush, and a later succeeding write clears any prior unobserved debounce failure.
    {
      vi.useFakeTimers();
      const h = createFakeStorageHarness();
      const s = new ConfigStore({
        sync: h.sync,
        local: h.local,
        session: h.session,
        debounceMs: 50
      });

      // Explicit flush1 fails -> already observed -> subsequent idle flush2 returns synced: true.
      h.sync.setError = new Error('EXPLICIT_FAIL_ONCE');
      await s.updateGeneral({ theme: 'dark' });
      const explicitFail = await s.flushSync();
      expect(explicitFail.synced).toBe(false);
      h.sync.setError = null;
      expect(await s.flushSync()).toEqual({ flushedKeys: [], synced: true });

      // Background debounce flush fails (unobserved) -> next explicit flushSync() surfaces it once -> following idle flush is clean.
      h.sync.setError = new Error('DEBOUNCE_FAIL_UNOBSERVED');
      await s.updateVoice({ voiceName: 'Kore' });
      await vi.advanceTimersByTimeAsync(50);
      h.sync.setError = null;

      const observedLate = await s.flushSync();
      expect(observedLate.synced).toBe(false);
      expect(observedLate.flushedKeys).toEqual([]);
      expect((observedLate.error as Error).message).toBe('DEBOUNCE_FAIL_UNOBSERVED');
      expect(await s.flushSync()).toEqual({ flushedKeys: [], synced: true });

      // Background debounce flush fails on VOICE, then a later VOICE write succeeds via debounce -> unobserved failure is cleared!
      h.sync.setError = new Error('DEBOUNCE_FAIL_THEN_RECOVER');
      await s.updateVoice({ voiceName: 'Kore' });
      await vi.advanceTimersByTimeAsync(50);

      h.sync.setError = null;
      await s.updateVoice({ voiceName: 'Puck' });
      await vi.advanceTimersByTimeAsync(50);

      expect(await s.flushSync()).toEqual({ flushedKeys: [], synced: true });
      expect((await s.loadConfig()).voice.voiceName).toBe('Puck');

      s.dispose();
      vi.useRealTimers();
    }
  });
});
