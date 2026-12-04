// Settings › Providers › Refresh models with Google Gemini: the owner added a Gemini key, pressed Refresh, and nothing happened.
// Root cause: Refresh listed with the saved secrets only, and with no saved key the catalog returned an empty list and no error,
// which Settings hid. Refresh now checks the key in the field and always says what happened.

import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { ModelCatalogService } from '@/services/ai/model-catalog';
import { ConfigStore } from '@/services/storage/config-store';
import { createProvidersSection } from '@/settings/sections/providers-section';
import type { SettingsContext } from '@/settings/types';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  type ModelInfo,
  PROVIDER_IDS,
  type PublicConfigSnapshot,
  type ResponseEnvelope
} from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

// Recorded shape of GET https://generativelanguage.googleapis.com/v1beta/models (trimmed): chat models plus the TTS, live,
// embedding, image and AQA models the list must leave out.
const RECORDED_GEMINI_MODELS = {
  models: [
    {
      name: 'models/gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      inputTokenLimit: 1048576,
      outputTokenLimit: 65536,
      supportedGenerationMethods: ['generateContent', 'countTokens', 'createCachedContent', 'batchGenerateContent']
    },
    {
      name: 'models/gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      inputTokenLimit: 1048576,
      outputTokenLimit: 65536,
      supportedGenerationMethods: ['generateContent', 'countTokens', 'createCachedContent', 'batchGenerateContent']
    },
    {
      name: 'models/gemini-2.5-flash-lite',
      displayName: 'Gemini 2.5 Flash-Lite',
      supportedGenerationMethods: ['generateContent', 'countTokens']
    },
    {
      name: 'models/gemini-2.5-flash-preview-tts',
      displayName: 'Gemini 2.5 Flash Preview TTS',
      supportedGenerationMethods: ['countTokens', 'generateContent']
    },
    {
      name: 'models/gemini-2.0-flash-live-001',
      displayName: 'Gemini 2.0 Flash 001 Live',
      supportedGenerationMethods: ['bidiGenerateContent', 'countTokens']
    },
    {
      name: 'models/gemini-embedding-001',
      displayName: 'Gemini Embedding 001',
      supportedGenerationMethods: ['embedContent', 'countTextTokens', 'countTokens']
    },
    { name: 'models/imagen-4.0-generate-001', displayName: 'Imagen 4', supportedGenerationMethods: ['predict'] },
    {
      name: 'models/aqa',
      displayName: 'Model that performs Attributed Question Answering.',
      supportedGenerationMethods: ['generateAnswer']
    },
    { name: 'models/gemma-3-27b-it', displayName: 'Gemma 3 27B', supportedGenerationMethods: ['generateContent', 'countTokens'] }
  ],
  nextPageToken: ''
};

function makeService(fetchImpl: typeof fetch) {
  const h = createFakeStorageHarness();
  const configStore = new ConfigStore({ sync: h.sync, local: h.local, session: h.session, onChanged: h.onChanged });
  return new ModelCatalogService({ configStore, fetchImpl });
}

describe('Gemini model list (recorded response)', () => {
  it('sends the key in x-goog-api-key to /v1beta/models and keeps only chat models', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(RECORDED_GEMINI_MODELS), { status: 200 }));
    const result = await makeService(fetchImpl as unknown as typeof fetch).listModels(
      'gemini',
      { apiKey: 'AIza-test-key' },
      { forceRefresh: true }
    );
    expect(result.error).toBeUndefined();
    expect(result.source).toBe('live');
    expect(result.models.map(m => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite', 'gemma-3-27b-it']);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('AIza-test-key');
    expect(url).not.toContain('AIza-test-key');
  });

  it('without a key it says the key is missing instead of returning an empty list silently', async () => {
    const fetchImpl = vi.fn();
    const result = await makeService(fetchImpl as unknown as typeof fetch).listModels('gemini', {}, { forceRefresh: true });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.models).toEqual([]);
    expect(result.error).toBe('Google Gemini API key is missing.');
  });
});

function makeConfig(): PublicConfigSnapshot {
  return {
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1 },
    roles: { ...DEFAULT_SYNC_ROLES_CONFIG },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
    consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE, onboardingCompleted: true },
    providers: {}
  };
}

function mountProviders(reply: (payload: unknown) => Promise<ResponseEnvelope<unknown>>) {
  const win = new Window({ url: 'chrome-extension://test/settings.html' });
  const doc = win.document as unknown as Document;
  const cfg = makeConfig();
  const discovered = new Map<string, readonly ModelInfo[]>();
  const calls: unknown[] = [];
  const ctx: SettingsContext = {
    doc,
    chromeApi: undefined,
    getConfig: () => cfg,
    setConfig: () => {},
    sendMessage: async <T>(action: string, payload?: unknown) => {
      if (action !== 'listModels') return { success: true, data: cfg as T };
      calls.push(payload);
      return (await reply(payload)) as ResponseEnvelope<T>;
    },
    reloadAll: async () => {},
    saveAllSettings: async () => true,
    openScriptReview: () => {},
    showUndoToast: () => {},
    announceStatus: () => {},
    announceAlert: () => {},
    notifyModelsDiscovered: (pid, models) => discovered.set(pid, models),
    getDiscoveredModels: pid => discovered.get(pid) ?? [],
    notifyFavoritesChanged: () => {},
    onLocaleUpdatedLocally: () => {},
    getUsableProviders: () => PROVIDER_IDS,
    notifyProvidersChanged: () => {},
    openProvider: () => {}
  };
  const section = createProvidersSection(ctx);
  doc.body.append(section.element);
  section.hydrate(cfg);
  const select = doc.getElementById('wk-provider-select') as HTMLSelectElement;
  select.value = 'gemini';
  select.dispatchEvent(new win.Event('change') as unknown as Event);
  const refresh = [...doc.querySelectorAll('button')].find(b => b.textContent === 'Refresh models') as HTMLButtonElement;
  const status = () => doc.querySelector<HTMLElement>('[data-testid="models-refresh-status"]');
  const keyInput = doc.getElementById('wk-api-key-input') as HTMLInputElement;
  return { doc, refresh, status, keyInput, calls };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('Refresh models feedback', () => {
  it('checks the key typed in the field (not yet saved), shows Loading, then how many models it found', async () => {
    let resolve!: (v: ResponseEnvelope<unknown>) => void;
    const { refresh, status, keyInput, calls } = mountProviders(() => new Promise(r => (resolve = r)));
    keyInput.value = ' AIza-typed ';
    refresh.click();
    await flush();
    expect(status()?.hidden).toBe(false);
    expect(status()?.textContent).toBe('Loading models…');
    expect(calls[0]).toEqual({ providerId: 'gemini', forceRefresh: true, credentials: { apiKey: 'AIza-typed' } });
    resolve({
      success: true,
      data: { providerId: 'gemini', models: [{ id: 'gemini-2.5-flash' }, { id: 'gemma-3-27b-it' }], source: 'live', fromCache: false }
    });
    await flush();
    expect(status()?.textContent).toBe('2 models found.');
  });

  it('with no key anywhere says the key is missing', async () => {
    const { refresh, status, doc } = mountProviders(async () => ({
      success: true,
      data: { providerId: 'gemini', models: [], source: 'curated', fromCache: false, error: 'Google Gemini API key is missing.' }
    }));
    refresh.click();
    await flush();
    const alert = doc.querySelector<HTMLElement>('.wk-field-error[role="alert"]:not([hidden])');
    expect(alert?.textContent).toContain('Google Gemini API key is missing.');
    expect(status()?.hidden).toBe(true);
  });

  it('a list with no usable models says so instead of showing nothing', async () => {
    const { refresh, status } = mountProviders(async () => ({
      success: true,
      data: { providerId: 'gemini', models: [], source: 'live', fromCache: false }
    }));
    refresh.click();
    await flush();
    expect(status()?.textContent).toBe('No models found.');
  });
});
