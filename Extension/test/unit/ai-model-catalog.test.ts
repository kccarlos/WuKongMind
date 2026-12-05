import { describe, expect, it, vi } from 'vitest';
import {
  agentMaxOutputTokens,
  CURATED_MODELS,
  inferModelSupportsImageInput,
  isFavoriteModel,
  MAX_FAVORITE_MODELS,
  ModelCatalogService,
  resolveEffectiveBaseUrl,
  resolveRoleModel,
  toggleFavoriteModel
} from '@/services/ai';
import type { StorageAreaLike } from '@/services/storage/config-store';
import { ConfigStore, MODEL_CATALOG_TTL_MS } from '@/services/storage/config-store';
import type { FavoriteModel, SyncRolesConfig } from '@/shared/types';
import { DEFAULT_SYNC_ROLES_CONFIG, PROVIDER_IDS } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createSlowSessionStorage(base: StorageAreaLike): {
  area: StorageAreaLike;
  getCallCount: () => number;
  armNextGet: () => { started: Promise<void>; release: () => void };
} {
  let getCalls = 0;
  let pendingGate: { started: Deferred<void>; release: Deferred<void> } | null = null;

  const area: StorageAreaLike = {
    async get(keys) {
      getCalls += 1;
      const gate = pendingGate;
      if (gate) {
        pendingGate = null;
        gate.started.resolve();
        await gate.release.promise;
      }
      return base.get(keys);
    },
    set(items) {
      return base.set(items);
    },
    remove(keys) {
      return base.remove(keys);
    },
    clear() {
      return base.clear ? base.clear() : Promise.resolve();
    }
  };

  return {
    area,
    getCallCount: () => getCalls,
    armNextGet: () => {
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      pendingGate = { started, release };
      return {
        started: started.promise,
        release: () => release.resolve()
      };
    }
  };
}

describe('ModelCatalogService & 3-role resolution', () => {
  it('keeps a hand list only for providers with no model list endpoint (built-in AI, Vertex AI), with mirrored image flags', () => {
    for (const providerId of PROVIDER_IDS) {
      const curated = CURATED_MODELS[providerId];
      if (providerId === 'chromeBuiltin' || providerId === 'vertexai') {
        expect(curated.length).toBeGreaterThan(0);
      } else {
        expect(curated).toEqual([]);
      }
      for (const model of curated) {
        expect(typeof model.supportsImages).toBe('boolean');
        expect(model.supportsImageInput).toBe(model.supportsImages);
      }
    }
  });

  it('caches live models for 10 min using SHA-256 keys (never storing raw API keys), expires cleanly, and supports forceRefresh & invalidate', async () => {
    let nowMs = 1_700_000_000_000;
    const harness = createFakeStorageHarness();
    const store = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: harness.session,
      onChanged: harness.onChanged,
      now: () => nowMs
    });

    const apiKey = 'sk-proj-super-secret-catalog-key-123456';
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini', created: 100 }] }), { status: 200 }));

    const service = new ModelCatalogService({ configStore: store, fetchImpl });

    // 1. Cold fetch -> live
    const first = await service.listModels('openai', { apiKey });
    expect(first.source).toBe('live');
    expect(first.fromCache).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Verify raw API key never appears anywhere in session storage.
    const serializedSession = JSON.stringify(harness.session.snapshot());
    expect(serializedSession).not.toContain(apiKey);

    // 2. Warm hit within 10 min -> cache (0 extra fetches)
    nowMs += MODEL_CATALOG_TTL_MS - 1_000;
    const second = await service.listModels('openai', { apiKey });
    expect(second.source).toBe('cache');
    expect(second.fromCache).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // 3. forceRefresh bypasses cache
    const forced = await service.listModels('openai', { apiKey }, { forceRefresh: true });
    expect(forced.source).toBe('live');
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // 4. Different API key misses cache
    await service.listModels('openai', { apiKey: 'sk-proj-different-key-999999' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    // 5. After >= 10 min TTL expiry -> refetches
    nowMs += MODEL_CATALOG_TTL_MS + 1;
    const expired = await service.listModels('openai', { apiKey });
    expect(expired.source).toBe('live');
    expect(fetchImpl).toHaveBeenCalledTimes(4);

    // 6. invalidate('openai') clears cache
    await service.invalidate('openai');
    const afterInvalidate = await service.listModels('openai', { apiKey });
    expect(afterInvalidate.source).toBe('live');
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('deduplicates concurrent in-flight fetches and isolates per-caller AbortSignal', async () => {
    const harness = createFakeStorageHarness();
    const store = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: harness.session,
      onChanged: harness.onChanged
    });

    let resolveFetch!: (res: Response) => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
          markStarted();
        })
    );

    const service = new ModelCatalogService({ configStore: store, fetchImpl });
    const ac1 = new AbortController();

    const p1 = service.listModels('openrouter', {}, { signal: ac1.signal });
    const p2 = service.listModels('openrouter', {});

    await started;
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'ABORTED' });

    resolveFetch(
      new Response(
        JSON.stringify({
          data: [{ id: 'moonshotai/kimi-k2', architecture: { input_modalities: ['text'], output_modalities: ['text'] } }]
        }),
        { status: 200 }
      )
    );

    const res2 = await p2;
    expect(res2.source).toBe('live');
    expect(res2.models[0]?.id).toBe('moonshotai/kimi-k2');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('falls back to curated catalog on error WITHOUT poisoning session cache, and merges customModels', async () => {
    const harness = createFakeStorageHarness();
    const store = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: harness.session,
      onChanged: harness.onChanged
    });

    const fetchImpl = vi.fn(async () => new Response('Server error', { status: 503 }));
    const service = new ModelCatalogService({ configStore: store, fetchImpl });

    const fallback = await service.listModels('openai', { apiKey: 'sk-test' }, { customModels: ['my-custom-gpt'] });
    expect(fallback.source).toBe('curated');
    expect(fallback.error).toBeDefined();
    expect(fallback.models.map(m => m.id)).toEqual(['my-custom-gpt']);

    // Session cache MUST remain empty so next call retries live.
    expect(harness.session.snapshot()).toEqual({});

    await expect(service.listModels('openai', { apiKey: 'sk-test' }, { fallbackToCurated: false })).rejects.toMatchObject({
      code: 'SERVER_ERROR',
      retryable: true
    });

    // Authless OpenAI returns curated with 0 fetches, while chromeBuiltin returns builtin list.
    fetchImpl.mockClear();
    const noKeyOpenAI = await service.listModels('openai', {});
    expect(noKeyOpenAI.source).toBe('curated');
    expect(noKeyOpenAI.models).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();

    const builtin = await service.listModels('chromeBuiltin');
    expect(builtin.source).toBe('builtin');
    expect(builtin.models.map(m => m.id)).toEqual(['automatic', 'summarizer', 'language-model']);
  });

  it('canonicalizes effective base URLs including Vertex project/region and LM Studio /v1', () => {
    expect(resolveEffectiveBaseUrl('ollama', { baseUrl: 'HTTP://LOCALHOST:11434/' })).toBe('http://localhost:11434');
    expect(resolveEffectiveBaseUrl('lmstudio', { baseUrl: 'http://localhost:1234' })).toBe('http://localhost:1234/v1');
    expect(resolveEffectiveBaseUrl('vertexai', { vertexProject: 'proj-a', vertexRegion: 'us-central1' })).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/proj-a/locations/us-central1'
    );
    expect(resolveEffectiveBaseUrl('vertexai', { vertexProject: 'proj-b', vertexRegion: 'global' })).toBe(
      'https://aiplatform.googleapis.com/v1/projects/proj-b/locations/global'
    );
  });

  it('resolves 3 model roles, vision heuristics, and favorites with 30-item cap', () => {
    const roles: SyncRolesConfig = {
      ...DEFAULT_SYNC_ROLES_CONFIG,
      agent: null,
      summary: { providerId: 'openrouter', modelId: 'moonshotai/kimi-k2' },
      scripts: null
    };

    expect(resolveRoleModel(roles, {}, 'agent')).toMatchObject({ ready: false, unreadyReason: 'unset' });
    expect(resolveRoleModel({ ...roles, agent: { providerId: 'chromeBuiltin', modelId: 'automatic' } }, {}, 'agent')).toMatchObject({
      ready: false,
      unreadyReason: 'unsupported_for_role'
    });
    expect(resolveRoleModel(roles, {}, 'scripts')).toMatchObject({
      fallbackFromSummary: true,
      selection: { providerId: 'openrouter', modelId: 'moonshotai/kimi-k2' },
      ready: false,
      unreadyReason: 'missing_api_key'
    });
    expect(resolveRoleModel(roles, { openrouter: { apiKey: 'sk-or-test' } }, 'scripts')).toMatchObject({
      fallbackFromSummary: true,
      ready: true
    });
    expect(
      resolveRoleModel({ ...roles, summary: { providerId: 'chromeBuiltin', modelId: 'automatic' } }, {}, 'summary', {
        builtInStatus: { summarizer: 'unavailable', languageModel: 'unavailable' }
      })
    ).toMatchObject({ ready: false, unreadyReason: 'builtin_unavailable' });

    // Vision heuristics
    expect(inferModelSupportsImageInput('chromeBuiltin', 'automatic')).toBe(false);
    expect(inferModelSupportsImageInput('openai', 'gpt-4o-mini')).toBe(true);
    expect(inferModelSupportsImageInput('openai', 'o3-mini')).toBe(false);
    expect(inferModelSupportsImageInput('groq', 'llama-3.1-8b-instant')).toBe(false);
    expect(inferModelSupportsImageInput('groq', 'meta-llama/llama-4-scout-17b-16e-instruct')).toBe(true);
    expect(inferModelSupportsImageInput('deepseek', 'deepseek-chat')).toBe(false);
    expect(inferModelSupportsImageInput('deepseek', 'deepseek-vl2')).toBe(true);

    // Favorites toggle + 30 cap
    let favs: FavoriteModel[] = [];
    for (let i = 0; i < MAX_FAVORITE_MODELS + 5; i += 1) {
      favs = toggleFavoriteModel(favs, { providerId: 'openai', modelId: `model-${i}` });
    }
    expect(favs).toHaveLength(MAX_FAVORITE_MODELS);
    expect(isFavoriteModel(favs, { providerId: 'openai', modelId: 'model-34' })).toBe(true);
    favs = toggleFavoriteModel(favs, { providerId: 'openai', modelId: 'model-34' });
    expect(isFavoriteModel(favs, { providerId: 'openai', modelId: 'model-34' })).toBe(false);
  });

  it('coalesces concurrent calls synchronously even with a slow async session.get (zero TOCTOU race), isolating AbortSignal and customModels', async () => {
    const harness = createFakeStorageHarness();
    const slowSession = createSlowSessionStorage(harness.session);
    const store = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: slowSession.area,
      onChanged: harness.onChanged
    });

    const fetchStarted = createDeferred<void>();
    const fetchResponse = createDeferred<Response>();
    const fetchImpl = vi.fn(() => {
      fetchStarted.resolve();
      return fetchResponse.promise;
    });

    const service = new ModelCatalogService({ configStore: store, fetchImpl });
    const apiKey = 'sk-slow-session-toctou-secret-987654';
    const ac1 = new AbortController();

    // Arm a slow session.get gate BEFORE launching 3 concurrent callers on the same tick.
    const coldGetGate = slowSession.armNextGet();

    const p1 = service.listModels('openai', { apiKey }, { signal: ac1.signal });
    const p2 = service.listModels('openai', { apiKey }, { customModels: ['custom/model-a'] });
    const p3 = service.listModels('openai', { apiKey }, { customModels: ['custom/model-b'] });

    // Wait until caller 1 enters session.get. Callers 2 & 3 must ALREADY have coalesced
    // synchronously without triggering extra session.get or fetch calls.
    await coldGetGate.started;
    expect(slowSession.getCallCount()).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(0);

    // Aborting caller 1 while session.get is still pending rejects ONLY caller 1.
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'ABORTED' });

    // Release the slow session.get (cold cache miss) and confirm exactly 1 live fetch starts.
    coldGetGate.release();
    await fetchStarted.promise;
    expect(slowSession.getCallCount()).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    fetchResponse.resolve(new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini', created: 100 }] }), { status: 200 }));

    const [res2, res3] = await Promise.all([p2, p3]);
    expect(res2.source).toBe('live');
    expect(res2.fromCache).toBe(false);
    expect(res2.models[0]?.id).toBe('custom/model-a');
    expect(res2.models.some(m => m.id === 'custom/model-b')).toBe(false);

    expect(res3.source).toBe('live');
    expect(res3.fromCache).toBe(false);
    expect(res3.models[0]?.id).toBe('custom/model-b');
    expect(res3.models.some(m => m.id === 'custom/model-a')).toBe(false);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Session storage must still use SHA-256 keys (never persisting raw API keys).
    expect(JSON.stringify(harness.session.snapshot())).not.toContain(apiKey);

    // Concurrent warm-cache callers with slow session.get also coalesce into 1 session.get and 0 fetches.
    const countBeforeWarm = slowSession.getCallCount();
    const warmGetGate = slowSession.armNextGet();
    const p4 = service.listModels('openai', { apiKey });
    const p5 = service.listModels('openai', { apiKey });

    await warmGetGate.started;
    expect(slowSession.getCallCount()).toBe(countBeforeWarm + 1);
    warmGetGate.release();

    const [res4, res5] = await Promise.all([p4, p5]);
    expect(res4.source).toBe('cache');
    expect(res4.fromCache).toBe(true);
    expect(res5.source).toBe('cache');
    expect(res5.fromCache).toBe(true);
    expect(slowSession.getCallCount()).toBe(countBeforeWarm + 1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('isolates concurrent fallbackToCurated handling, preserves forceRefresh in-flight entries, and prevents stale post-invalidate cache writes', async () => {
    const harness = createFakeStorageHarness();
    const slowSession = createSlowSessionStorage(harness.session);
    const store = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: slowSession.area,
      onChanged: harness.onChanged
    });

    // Part A: Concurrent fallbackToCurated: false vs fallbackToCurated: true on HTTP 503 with slow session.get.
    const errorFetchStarted = createDeferred<void>();
    const errorFetchResponse = createDeferred<Response>();
    const errorFetchImpl = vi.fn(() => {
      errorFetchStarted.resolve();
      return errorFetchResponse.promise;
    });
    const errorService = new ModelCatalogService({ configStore: store, fetchImpl: errorFetchImpl });

    const errGate = slowSession.armNextGet();
    const pThrow = errorService.listModels('openai', { apiKey: 'sk-err-key' }, { fallbackToCurated: false });
    const pFallback = errorService.listModels(
      'openai',
      { apiKey: 'sk-err-key' },
      { fallbackToCurated: true, customModels: ['custom-fallback-model'] }
    );

    await errGate.started;
    expect(slowSession.getCallCount()).toBe(1);
    errGate.release();

    await errorFetchStarted.promise;
    expect(errorFetchImpl).toHaveBeenCalledTimes(1);
    errorFetchResponse.resolve(new Response('Service Unavailable', { status: 503 }));

    await expect(pThrow).rejects.toMatchObject({ code: 'SERVER_ERROR', retryable: true });
    const fallbackRes = await pFallback;
    expect(fallbackRes.source).toBe('curated');
    expect(fallbackRes.fromCache).toBe(false);
    expect(fallbackRes.error).toBeDefined();
    expect(fallbackRes.models[0]?.id).toBe('custom-fallback-model');
    expect(harness.session.snapshot()).toEqual({});

    // Part B: forceRefresh creates a fresh entry that is NOT deleted when an older in-flight entry settles first.
    const fetchDeferreds: Array<Deferred<Response>> = [];
    const stagedFetch = vi.fn(() => {
      const response = createDeferred<Response>();
      fetchDeferreds.push(response);
      return response.promise;
    });
    const refreshService = new ModelCatalogService({ configStore: store, fetchImpl: stagedFetch });

    const pOld = refreshService.listModels('openrouter', {});
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(1));

    const pForce = refreshService.listModels('openrouter', {}, { forceRefresh: true });
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(2));

    const pJoinBeforeOldSettles = refreshService.listModels('openrouter', {});
    expect(stagedFetch).toHaveBeenCalledTimes(2);

    // Resolve fetch #1 FIRST so pOld's finally cleanup runs while pForce is STILL in flight.
    fetchDeferreds[0]?.resolve(new Response(JSON.stringify({ data: [{ id: 'stale/model-v1' }] }), { status: 200 }));
    const oldRes = await pOld;
    expect(oldRes.models[0]?.id).toBe('stale/model-v1');

    // A new caller arriving now MUST still coalesce onto pForce (proving pOld did NOT evict pForce).
    const pJoinAfterOldSettles = refreshService.listModels('openrouter', {});
    expect(stagedFetch).toHaveBeenCalledTimes(2);

    fetchDeferreds[1]?.resolve(new Response(JSON.stringify({ data: [{ id: 'fresh/model-v2' }] }), { status: 200 }));
    const [forceRes, join1Res, join2Res] = await Promise.all([pForce, pJoinBeforeOldSettles, pJoinAfterOldSettles]);
    expect(forceRes.models[0]?.id).toBe('fresh/model-v2');
    expect(join1Res.models[0]?.id).toBe('fresh/model-v2');
    expect(join2Res.models[0]?.id).toBe('fresh/model-v2');
    expect(stagedFetch).toHaveBeenCalledTimes(2);

    // Part C: invalidate('openrouter') while a fetch is in flight prevents stale response from repopulating cache.
    await refreshService.invalidate('openrouter');
    const pStale = refreshService.listModels('openrouter', {});
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(3));

    await refreshService.invalidate('openrouter');
    fetchDeferreds[2]?.resolve(new Response(JSON.stringify({ data: [{ id: 'pre-invalidate/model' }] }), { status: 200 }));
    const staleRes = await pStale;
    expect(staleRes.models[0]?.id).toBe('pre-invalidate/model');

    // Subsequent call must miss cache and trigger live fetch #4 (stale response did NOT poison cache).
    const pAfterInvalidate = refreshService.listModels('openrouter', {});
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(4));
    fetchDeferreds[3]?.resolve(new Response(JSON.stringify({ data: [{ id: 'post-invalidate/model' }] }), { status: 200 }));
    const postRes = await pAfterInvalidate;
    expect(postRes.source).toBe('live');
    expect(postRes.models[0]?.id).toBe('post-invalidate/model');
  });

  it('prevents superseded pre-refresh or earlier forceRefresh fetches from clobbering fresher session cache out of order and awaits concurrent un-awaited invalidate', async () => {
    const harness = createFakeStorageHarness();
    const slowSession = createSlowSessionStorage(harness.session);
    const setGateRef: { current: { started: Deferred<void>; release: Deferred<void> } | null } = { current: null };
    const gatedSession: StorageAreaLike = {
      get: keys => slowSession.area.get(keys),
      async set(items) {
        const gate = setGateRef.current;
        if (gate) {
          setGateRef.current = null;
          gate.started.resolve();
          await gate.release.promise;
        }
        return slowSession.area.set(items);
      },
      remove: keys => slowSession.area.remove(keys),
      clear: () => (slowSession.area.clear ? slowSession.area.clear() : Promise.resolve())
    };
    const store = new ConfigStore({
      sync: harness.sync,
      local: harness.local,
      session: gatedSession,
      onChanged: harness.onChanged
    });

    const fetchDeferreds: Array<Deferred<Response>> = [];
    const stagedFetch = vi.fn(() => {
      const response = createDeferred<Response>();
      fetchDeferreds.push(response);
      return response.promise;
    });
    const service = new ModelCatalogService({ configStore: store, fetchImpl: stagedFetch });

    // 1. C15-M1 exact interleaving: pOld starts -> pForce starts -> pForce resolves FIRST -> pOld resolves SECOND.
    const pOld = service.listModels('openrouter', {});
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(1));

    const pForce = service.listModels('openrouter', {}, { forceRefresh: true });
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(2));

    // Resolve forceRefresh (#2) FIRST so fresh/v2 is cached before stale/v1 finishes.
    fetchDeferreds[1]?.resolve(new Response(JSON.stringify({ data: [{ id: 'fresh/v2' }] }), { status: 200 }));
    const forceRes = await pForce;
    expect(forceRes.source).toBe('live');
    expect(forceRes.models[0]?.id).toBe('fresh/v2');

    // Resolve older pre-refresh fetch (#1) SECOND; it MUST NOT overwrite fresh/v2 in session cache.
    fetchDeferreds[0]?.resolve(new Response(JSON.stringify({ data: [{ id: 'stale/v1' }] }), { status: 200 }));
    const oldRes = await pOld;
    expect(oldRes.source).toBe('live');
    expect(oldRes.models[0]?.id).toBe('stale/v1');

    // Subsequent cache hit MUST serve fresh/v2 with 0 extra fetches.
    const cachedAfter = await service.listModels('openrouter', {});
    expect(cachedAfter.source).toBe('cache');
    expect(cachedAfter.fromCache).toBe(true);
    expect(cachedAfter.models[0]?.id).toBe('fresh/v2');
    expect(stagedFetch).toHaveBeenCalledTimes(2);

    // 2. Two consecutive forceRefresh requests completing out of order preserve the newest (v4) in cache.
    const pForceA = service.listModels('openrouter', {}, { forceRefresh: true });
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(3));
    const pForceB = service.listModels('openrouter', {}, { forceRefresh: true });
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(4));

    fetchDeferreds[3]?.resolve(new Response(JSON.stringify({ data: [{ id: 'fresh/v4' }] }), { status: 200 }));
    await pForceB;
    fetchDeferreds[2]?.resolve(new Response(JSON.stringify({ data: [{ id: 'stale/v3' }] }), { status: 200 }));
    await pForceA;

    const cachedAfterDoubleForce = await service.listModels('openrouter', {});
    expect(cachedAfterDoubleForce.source).toBe('cache');
    expect(cachedAfterDoubleForce.fromCache).toBe(true);
    expect(cachedAfterDoubleForce.models[0]?.id).toBe('fresh/v4');
    expect(stagedFetch).toHaveBeenCalledTimes(4);

    // 3. pOld still suspended in resolveCachedOrLiveModels (slow session.get) when pForce supersedes and finishes first.
    await service.invalidate('openrouter');
    const getGate = slowSession.armNextGet();
    const pSlowOld = service.listModels('openrouter', {});
    await getGate.started;

    const pFastForce = service.listModels('openrouter', {}, { forceRefresh: true });
    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(5));
    fetchDeferreds[4]?.resolve(new Response(JSON.stringify({ data: [{ id: 'fresh/v5' }] }), { status: 200 }));
    await pFastForce;

    // Release slow session.get after pFastForce wrote cache; even if slow caller falls through or finishes late, cache stays fresh/v5.
    getGate.release();
    await pSlowOld;
    const cachedAfterSlowGet = await service.listModels('openrouter', {});
    expect(cachedAfterSlowGet.source).toBe('cache');
    expect(cachedAfterSlowGet.models[0]?.id).toBe('fresh/v5');

    // 4. Un-awaited invalidate('openrouter') paused inside session.set blocks concurrent openrouter read until cleared.
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    setGateRef.current = { started, release };

    const pInvalidate = service.invalidate('openrouter');
    await started.promise;

    let readSettled = false;
    const pAfterUnawaitedInvalidate = (async () => {
      const result = await service.listModels('openrouter', {});
      readSettled = true;
      return result;
    })();
    // Yield microtasks and confirm concurrent listModels did NOT read pre-invalidate stale cache.
    await Promise.resolve();
    await Promise.resolve();
    expect(readSettled).toBe(false);

    release.resolve();
    await pInvalidate;

    await vi.waitFor(() => expect(stagedFetch).toHaveBeenCalledTimes(6));
    fetchDeferreds[5]?.resolve(new Response(JSON.stringify({ data: [{ id: 'fresh/v6' }] }), { status: 200 }));
    const resAfterInvalidate = await pAfterUnawaitedInvalidate;
    expect(resAfterInvalidate.source).toBe('live');
    expect(resAfterInvalidate.fromCache).toBe(false);
    expect(resAfterInvalidate.models[0]?.id).toBe('fresh/v6');
  });
});

describe('agentMaxOutputTokens', () => {
  it('gives current Claude models 32k, long-output Gemini and big cloud APIs 16k, and the rest 8k', () => {
    expect(agentMaxOutputTokens('anthropic', 'claude-opus-5-5')).toBe(32_000);
    expect(agentMaxOutputTokens('anthropic', 'claude-sonnet-4-5')).toBe(32_000);
    expect(agentMaxOutputTokens('anthropic', 'claude-haiku-5-5')).toBe(32_000);
    expect(agentMaxOutputTokens('openrouter', 'anthropic/claude-sonnet-5-5')).toBe(32_000);
    expect(agentMaxOutputTokens('anthropic', 'claude-3-5-haiku-latest')).toBe(8192);
    expect(agentMaxOutputTokens('gemini', 'gemini-2.5-flash')).toBe(16_384);
    expect(agentMaxOutputTokens('vertexai', 'gemini-4-argon')).toBe(16_384);
    expect(agentMaxOutputTokens('gemini', 'gemini-2.0-flash')).toBe(8192);
    expect(agentMaxOutputTokens('openai', 'gpt-5')).toBe(16_384);
    expect(agentMaxOutputTokens('openrouter', 'openai/gpt-5')).toBe(16_384);
    expect(agentMaxOutputTokens('xai', 'grok-4')).toBe(16_384);
    for (const id of ['deepseek', 'groq', 'nvidia', 'ollama', 'lmstudio', 'chromeBuiltin'] as const) {
      expect(agentMaxOutputTokens(id, 'any-model')).toBe(8192);
    }
  });
});
