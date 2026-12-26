import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale, t } from '@/shared/locales/i18n';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  type PublicConfigSnapshot
} from '@/shared/types/config';
import { describeVoiceApiError, hasVoiceKey, missingVoiceConsent, resolveMicMode } from '@/shared/voice/voice-requirements';
import { createComposer } from '@/sidepanel/components/Composer';
import type { SidePanelChromeApiLike } from '@/sidepanel/rpc';
import { initSidePanel } from '@/sidepanel/sidepanel';

const ROOT = resolve(import.meta.dirname, '..', '..');
const HTML = readFileSync(resolve(ROOT, 'src', 'sidepanel', 'sidepanel.html'), 'utf8');

afterEach(() => setLocale('en'));

describe('voice requirements (pure)', () => {
  it('a Gemini or Vertex key means live voice; otherwise dictation when Chrome speech exists; otherwise unavailable', () => {
    expect(hasVoiceKey({ gemini: { hasApiKey: true } })).toBe(true);
    expect(hasVoiceKey({ vertexai: { hasApiKey: true } })).toBe(true);
    expect(hasVoiceKey({ openai: { hasApiKey: true } })).toBe(false);
    expect(resolveMicMode({ hasKey: true, dictationAvailable: false })).toBe('live');
    expect(resolveMicMode({ hasKey: false, dictationAvailable: true })).toBe('dictation');
    expect(resolveMicMode({ hasKey: false, dictationAvailable: false })).toBe('unavailable');
  });

  it('names the provider for a bad key, a quota error and anything else', () => {
    expect(describeVoiceApiError('API key not valid. Please pass a valid API key.', 'aistudio')).toBe(
      'Google Gemini rejected the API key. Check it in Settings.'
    );
    expect(describeVoiceApiError('429 RESOURCE_EXHAUSTED quota exceeded', 'vertex')).toBe(
      'Google Vertex AI voice quota or rate limit reached. Try again later.'
    );
    expect(describeVoiceApiError('socket hung up', 'aistudio')).toBe('Google Gemini voice error: socket hung up');
    expect(describeVoiceApiError(undefined, 'aistudio')).toBe('Google Gemini voice error: Voice session disconnected. Try again.');
  });

  it('has the new strings in zh-CN and zh-TW', () => {
    for (const locale of ['zh-CN', 'zh-TW'] as const) {
      setLocale(locale);
      expect(t('voice.needsKey')).not.toBe('Voice needs a Google Gemini API key.');
      expect(t('voice.addKey')).not.toBe('Add Gemini key');
      expect(t('settings.voice.keyHintMissing')).not.toBe(t('settings.voice.keyHintReady'));
    }
  });
});

describe('missingVoiceConsent', () => {
  const at = '2026-12-01T00:00:00.000Z';
  const allowed = { status: 'allowed', timestamp: at } as const;
  const declined = { status: 'declined', timestamp: at } as const;
  const both = { gemini: { hasApiKey: true }, vertexai: { hasApiKey: true } };

  it('names what to ask for the provider a session would use, and nothing once it is allowed', () => {
    const missing = (
      consent: PublicConfigSnapshot['consent'],
      providers: PublicConfigSnapshot['providers'] = { gemini: { hasApiKey: true } },
      provider: 'aistudio' | 'vertex' = 'aistudio'
    ) => missingVoiceConsent({ voice: { ...DEFAULT_SYNC_VOICE_CONFIG, provider }, providers, consent });
    const gemini = { endpoint: 'aistudio', providerId: 'gemini' };
    const vertex = { endpoint: 'vertex', providerId: 'vertexai' };

    expect(missing({ providers: {}, voice: {} })).toEqual({ ...gemini, alsoPageContent: true });
    expect(missing({ providers: { gemini: allowed }, voice: {} })).toEqual({ ...gemini, alsoPageContent: false });
    expect(missing({ providers: { gemini: allowed }, voice: { aistudio: at } })).toBeNull();
    // Withdrawn in Settings: that declines the provider and leaves the old voice record.
    expect(missing({ providers: { gemini: declined }, voice: { aistudio: at } })).toEqual({ ...gemini, alsoPageContent: true });
    expect(missing({ providers: { gemini: allowed }, voice: { aistudio: 'declined' } })).toEqual({ ...gemini, alsoPageContent: false });
    // A yes for one provider is not a yes for the other.
    const geminiOnly = { providers: { gemini: allowed, vertexai: allowed }, voice: { aistudio: at } };
    expect(missing(geminiOnly, both, 'vertex')).toEqual({ ...vertex, alsoPageContent: false });
    expect(missing(geminiOnly, { gemini: { hasApiKey: true } }, 'vertex')).toBeNull();
  });
});

describe('composer voice state', () => {
  it('marks the mic aria-disabled with a described reason and an add-key button, and ignores clicks', async () => {
    const win = new Window();
    win.document.write('<div id="host"></div>');
    const doc = win.document as unknown as Document;
    const onMicClick = vi.fn();
    const onAddKey = vi.fn();
    const composer = createComposer(doc.getElementById('host') as HTMLElement, {
      onSubmit: vi.fn(),
      onStop: vi.fn(),
      onMicClick,
      getLastQuestion: () => undefined
    });
    composer.setMicState({ unavailableReason: 'Voice needs a Google Gemini API key.', onAddKey });
    const mic = composer.micButton;
    expect(mic.getAttribute('aria-disabled')).toBe('true');
    const hint = doc.getElementById(mic.getAttribute('aria-describedby') ?? 'missing');
    expect(hint?.textContent).toContain('Voice needs a Google Gemini API key.');
    expect(mic.getAttribute('title')).toContain('Voice needs a Google Gemini API key.');
    mic.click();
    expect(onMicClick).not.toHaveBeenCalled();
    (doc.querySelector('[data-testid="composer-voice-add-key"]') as HTMLButtonElement).click();
    expect(onAddKey).toHaveBeenCalledTimes(1);

    composer.setMicState(null);
    expect(mic.hasAttribute('aria-disabled')).toBe(false);
    expect(mic.hasAttribute('aria-describedby')).toBe(false);
    expect(doc.querySelector('[data-testid="composer-voice-hint"]')?.hasAttribute('hidden')).toBe(true);
  });
});

function makeConfig(providers: PublicConfigSnapshot['providers']): PublicConfigSnapshot {
  return {
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1 },
    roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
    consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE, onboardingCompleted: true },
    providers
  };
}

describe('side panel mic without a key', () => {
  it('disables the mic when there is no key and no Chrome speech, opens the provider setup, and enables it once a key is saved', async () => {
    const win = new Window();
    win.document.write(HTML);
    const doc = win.document as unknown as Document;
    let cfg = makeConfig({ openai: { hasApiKey: true } });
    const storageListeners: Array<(c: Record<string, unknown>, area: string) => void> = [];
    (globalThis as unknown as { chrome?: unknown }).chrome = {
      storage: { onChanged: { addListener: (cb: (typeof storageListeners)[number]) => storageListeners.push(cb), removeListener: vi.fn() } }
    };
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-voice-hint',
        getURL: (p: string) => `chrome-extension://ext-voice-hint/${p}`,
        sendMessage: vi.fn(async (msg: unknown) => {
          const { action } = msg as { action: string };
          switch (action) {
            case 'getConfig':
              return { success: true, data: cfg };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };
    const handle = initSidePanel({
      doc,
      search: '',
      chrome: chromeMock,
      hasHostPermissionFn: async () => true,
      voiceDeps: { recognitionConstructor: null }
    });
    await handle.ready;

    const mic = doc.querySelector<HTMLButtonElement>('[data-testid="composer-mic"]') as HTMLButtonElement;
    expect(mic.getAttribute('aria-disabled')).toBe('true');
    expect(doc.getElementById(mic.getAttribute('aria-describedby') ?? 'x')?.textContent).toContain('Voice needs a Google Gemini API key.');

    (doc.querySelector('[data-testid="composer-voice-add-key"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(doc.querySelector<HTMLIFrameElement>('iframe.wk-settings-iframe')?.src).toContain('section=providers');
    });

    cfg = makeConfig({ openai: { hasApiKey: true }, gemini: { hasApiKey: true } });
    for (const listener of storageListeners) {
      listener({ wk_local_secrets: {} }, 'local');
    }
    await vi.waitFor(() => {
      expect(mic.hasAttribute('aria-disabled')).toBe(false);
    });
    handle.dispose();
    void win.close();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });
});
