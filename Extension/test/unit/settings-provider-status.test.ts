import { describe, expect, it } from 'vitest';
import { checkFromCatalog, isProviderAdded, providerStatus } from '@/settings/provider-status';
import type { PublicConfigSnapshot } from '@/shared/types';
import { DEFAULT_LOCAL_CONSENT_STATE } from '@/shared/types';

// Only providers and consent matter to the status; the rest of the snapshot is never read.
function config(overrides: Partial<Pick<PublicConfigSnapshot, 'providers' | 'consent'>> = {}): PublicConfigSnapshot {
  return { providers: {}, consent: DEFAULT_LOCAL_CONSENT_STATE, ...overrides } as PublicConfigSnapshot;
}

const allowed = (pid: string) => ({
  providers: { [pid]: { status: 'allowed' as const, timestamp: '2026-12-01T00:00:00.000Z' } },
  voice: {}
});

describe('provider status for the Settings provider list', () => {
  it('a cloud provider without a key is Not added', () => {
    expect(isProviderAdded('groq', config())).toBe(false);
    expect(providerStatus('groq', config(), undefined, null)).toEqual({ kind: 'notAdded' });
  });

  it('a saved key that nobody checked yet is Key not checked', () => {
    const cfg = config({ providers: { openai: { hasApiKey: true } }, consent: allowed('openai') });
    expect(isProviderAdded('openai', cfg)).toBe(true);
    expect(providerStatus('openai', cfg, undefined, null)).toEqual({ kind: 'unchecked' });
  });

  it('a key that listed models is Connected', () => {
    const cfg = config({ providers: { openai: { hasApiKey: true } }, consent: allowed('openai') });
    expect(providerStatus('openai', cfg, { ok: true }, null)).toEqual({ kind: 'connected' });
  });

  it('a failed check is Error with its reason, ahead of consent', () => {
    const cfg = config({ providers: { groq: { hasApiKey: true } } });
    expect(providerStatus('groq', cfg, { ok: false, reason: '401 Unauthorized' }, null)).toEqual({
      kind: 'error',
      reason: '401 Unauthorized'
    });
  });

  it('a saved key without AI data consent asks for consent', () => {
    const cfg = config({ providers: { groq: { hasApiKey: true } } });
    expect(providerStatus('groq', cfg, undefined, null)).toEqual({ kind: 'consent' });
  });

  it('a local server counts as added once it has a base URL, without a key', () => {
    expect(isProviderAdded('ollama', config())).toBe(false);
    const cfg = config({ providers: { ollama: { hasApiKey: false, baseUrl: 'http://127.0.0.1:11434' } } });
    expect(isProviderAdded('ollama', cfg)).toBe(true);
  });

  it('Chrome built-in AI is Connected only when its language model is available', () => {
    expect(providerStatus('chromeBuiltin', config(), undefined, 'available')).toEqual({ kind: 'connected' });
    expect(providerStatus('chromeBuiltin', config(), undefined, 'downloadable')).toEqual({ kind: 'notAdded' });
    expect(providerStatus('chromeBuiltin', config(), undefined, null)).toEqual({ kind: 'notAdded' });
  });

  it('reads a check from a listModels reply', () => {
    expect(checkFromCatalog({ success: false, error: 'offline' })).toEqual({ ok: false, reason: 'offline' });
    expect(
      checkFromCatalog({ success: true, data: { providerId: 'openai', models: [], source: 'curated', fromCache: false, error: '401' } })
    ).toEqual({ ok: false, reason: '401' });
    expect(checkFromCatalog({ success: true, data: { providerId: 'openai', models: [], source: 'live', fromCache: false } })).toEqual({
      ok: true
    });
    expect(checkFromCatalog({ success: true, data: { providerId: 'openai', models: [], source: 'cache', fromCache: true } })).toEqual({
      ok: true
    });
    // A hand-kept list proves nothing about the key.
    expect(
      checkFromCatalog({ success: true, data: { providerId: 'vertexai', models: [], source: 'curated', fromCache: false } })
    ).toBeUndefined();
  });
});
