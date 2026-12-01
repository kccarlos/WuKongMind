import { describe, expect, it, vi } from 'vitest';
import { ConsentGate } from '@/services/ai';
import { ConfigStore } from '@/services/storage/config-store';
import type { AuditLogEntry, ConsentRequest } from '@/shared/types';
import { AIProviderError } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function makeStore(): ConfigStore {
  const harness = createFakeStorageHarness();
  return new ConfigStore({
    sync: harness.sync,
    local: harness.local,
    session: harness.session,
    onChanged: harness.onChanged
  });
}

describe('ConsentGate', () => {
  it('exempts chromeBuiltin and strict loopback local servers without prompting', async () => {
    const store = makeStore();
    const onConsentRequired = vi.fn();
    const gate = new ConsentGate({ configStore: store, onConsentRequired });

    expect(await gate.ensureConsent({ providerId: 'chromeBuiltin' })).toEqual({ status: 'not_needed', prompted: false });
    expect(await gate.ensureConsent({ providerId: 'ollama' })).toEqual({ status: 'not_needed', prompted: false });
    expect(await gate.ensureConsent({ providerId: 'ollama', baseUrl: 'http://localhost:11434' })).toEqual({
      status: 'not_needed',
      prompted: false
    });
    expect(await gate.ensureConsent({ providerId: 'ollama', baseUrl: 'http://127.0.0.1:11434' })).toEqual({
      status: 'not_needed',
      prompted: false
    });
    expect(await gate.ensureConsent({ providerId: 'lmstudio', baseUrl: 'http://[::1]:1234/v1' })).toEqual({
      status: 'not_needed',
      prompted: false
    });
    expect(onConsentRequired).not.toHaveBeenCalled();
  });

  it('requires consent for LAN or remote Ollama / LM Studio endpoints', async () => {
    const store = makeStore();
    const gate = new ConsentGate({ configStore: store });

    await expect(gate.ensureConsent({ providerId: 'ollama', baseUrl: 'http://192.168.1.50:11434' })).rejects.toMatchObject({
      name: 'AIProviderError',
      code: 'CONSENT_REQUIRED',
      retryable: false
    });

    await expect(gate.ensureConsent({ providerId: 'lmstudio', baseUrl: 'http://mac-studio.local:1234/v1' })).rejects.toMatchObject({
      code: 'CONSENT_REQUIRED'
    });
  });

  it('throws CONSENT_REQUIRED when undecided and no interactive handler exists, and CONSENT_DECLINED when declined tombstone exists', async () => {
    const store = makeStore();
    const onConsentRequired = vi.fn();
    const gate = new ConsentGate({ configStore: store });

    await expect(gate.ensureConsent({ providerId: 'openai' })).rejects.toMatchObject({
      code: 'CONSENT_REQUIRED',
      providerId: 'openai',
      retryable: false
    });

    await store.setProviderConsent('openai', 'declined');
    const interactiveGate = new ConsentGate({ configStore: store, onConsentRequired });
    await expect(interactiveGate.ensureConsent({ providerId: 'openai' })).rejects.toMatchObject({
      code: 'CONSENT_DECLINED',
      providerId: 'openai',
      retryable: false
    });
    // Must NEVER re-prompt once declined.
    expect(onConsentRequired).not.toHaveBeenCalled();
  });

  it('persists allowed/declined decisions with audit entries, and leaves undecided on dismiss', async () => {
    const store = makeStore();
    const audits: AuditLogEntry[] = [];
    const seenRequests: ConsentRequest[] = [];

    // 1. Dismiss -> leaves undecided (not persisted).
    const dismissGate = new ConsentGate({
      configStore: store,
      recordAudit: entry => {
        audits.push(entry);
      },
      onConsentRequired: async req => {
        seenRequests.push(req);
        return 'dismissed';
      }
    });

    await expect(
      dismissGate.ensureConsent({
        providerId: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1?api_key=sk-ant-leaked-secret',
        role: 'agent'
      })
    ).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });

    expect(seenRequests[0]?.baseUrl).toBe('https://api.anthropic.com/v1?api_key=[REDACTED]');
    expect((await store.getConsent()).providers.anthropic).toBeUndefined();
    expect(audits).toHaveLength(0);

    // 2. Allow -> persists 'allowed' and records audit entry; subsequent call does not re-prompt.
    const allowHandler = vi.fn(async () => 'allowed' as const);
    const allowGate = new ConsentGate({
      configStore: store,
      onConsentRequired: allowHandler,
      recordAudit: entry => {
        audits.push(entry);
      }
    });

    const first = await allowGate.ensureConsent({ providerId: 'anthropic', taskId: 'task-1' });
    expect(first).toEqual({ status: 'allowed', prompted: true });
    expect(allowHandler).toHaveBeenCalledTimes(1);
    expect((await store.getConsent()).providers.anthropic?.status).toBe('allowed');
    expect(audits).toHaveLength(1);
    expect(audits[0]?.kind).toBe('confirm');
    expect(audits[0]?.answer).toBe('allowed');

    const second = await allowGate.ensureConsent({ providerId: 'anthropic' });
    expect(second).toEqual({ status: 'allowed', prompted: false });
    expect(allowHandler).toHaveBeenCalledTimes(1);

    // 3. Decline -> writes 'declined' tombstone.
    const declineGate = new ConsentGate({
      configStore: store,
      onConsentRequired: async () => 'declined',
      recordAudit: entry => {
        audits.push(entry);
      }
    });

    await expect(declineGate.ensureConsent({ providerId: 'gemini' })).rejects.toMatchObject({
      code: 'CONSENT_DECLINED'
    });
    expect((await store.getConsent()).providers.gemini?.status).toBe('declined');
    expect(audits).toHaveLength(2);
    expect(audits[1]?.answer).toBe('declined');
  });

  it('coalesces concurrent prompts per provider and isolates per-caller AbortSignal', async () => {
    const store = makeStore();
    let resolvePrompt!: (decision: 'allowed' | 'declined' | 'dismissed') => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const handler = vi.fn(
      () =>
        new Promise<'allowed' | 'declined' | 'dismissed'>(resolve => {
          resolvePrompt = resolve;
          markStarted();
        })
    );

    const gate = new ConsentGate({ configStore: store, onConsentRequired: handler });
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = gate.ensureConsent({ providerId: 'openrouter', signal: ac1.signal });
    const p2 = gate.ensureConsent({ providerId: 'openrouter', signal: ac2.signal });

    await started;
    expect(handler).toHaveBeenCalledTimes(1);

    // Aborting caller #1 rejects caller #1 with ABORTED without cancelling caller #2.
    ac1.abort();
    await expect(p1).rejects.toBeInstanceOf(AIProviderError);
    await expect(p1).rejects.toMatchObject({ code: 'ABORTED' });

    resolvePrompt('allowed');
    expect(await p2).toEqual({ status: 'allowed', prompted: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
