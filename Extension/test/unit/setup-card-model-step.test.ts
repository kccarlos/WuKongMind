// First-run setup card: the key is checked first, then the user confirms or changes a pre-selected model before anything is saved.

import { Window } from 'happy-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  type PublicConfigSnapshot
} from '@/shared/types';

const send = vi.fn();
vi.mock('@/sidepanel/rpc', () => ({ sendSidePanelMessage: (...args: unknown[]) => send(...args) }));

const { mountSetupCard } = await import('@/sidepanel/components/SetupCard');

const ANTHROPIC_LIST = [
  { id: 'claude-fable-5-2', createdAt: '2026-11-20T00:00:00.000Z' },
  { id: 'claude-opus-5-5', createdAt: '2026-11-01T00:00:00.000Z' },
  { id: 'claude-haiku-5-5', createdAt: '2026-10-15T00:00:00.000Z' },
  { id: 'claude-sonnet-5-5', createdAt: '2026-10-01T00:00:00.000Z' }
];

function freshConfig(): PublicConfigSnapshot {
  return {
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1 },
    roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: null },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
    consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE, onboardingCompleted: true },
    providers: {}
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function mount() {
  const win = new Window();
  const doc = win.document as unknown as Document;
  const container = doc.createElement('div');
  const seal = doc.createElement('button');
  doc.body.append(seal, container);
  const onSaved = vi.fn();
  const view = mountSetupCard(container, seal, { onSaved, onMoreProviders: vi.fn() });
  view.update(freshConfig());
  const q = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const node = container.querySelector<T>(`[data-testid="${id}"]`);
    if (!node) throw new Error(`no ${id}`);
    return node;
  };
  const pickProvider = (id: string) => {
    const radio = container.querySelector<HTMLInputElement>(`[data-testid="setup-provider"][value="${id}"]`);
    if (!radio) throw new Error(`no provider ${id}`);
    radio.checked = true;
    radio.dispatchEvent(new win.Event('change') as unknown as Event);
  };
  const options = () => [...container.querySelectorAll<HTMLInputElement>('[data-testid="setup-model-option"]')];
  return { container, q, pickProvider, options, onSaved, doc };
}

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async (action: string, payload: { roles?: unknown }) => {
    if (action === 'listModels')
      return { success: true, data: { providerId: 'anthropic', models: ANTHROPIC_LIST, source: 'live', fromCache: false } };
    if (action === 'updateLocalSecrets') return { success: true, data: {} };
    if (action === 'updateSyncConfig')
      return { success: true, data: { ...freshConfig(), roles: { ...DEFAULT_SYNC_ROLES_CONFIG, ...(payload.roles as object) } } };
    return { success: false, error: 'unexpected' };
  });
});

describe('first-run setup card model step', () => {
  it('checks the key without saving, then shows the models as a radio group with the newest Sonnet pre-selected', async () => {
    const { q, pickProvider, options } = mount();
    expect(q('setup-model-step').hidden).toBe(true);
    pickProvider('anthropic');
    q<HTMLInputElement>('setup-key').value = 'sk-ant-right';
    q('setup-test-save').click();
    await flush();

    expect(send.mock.calls.map(c => c[0])).toEqual(['listModels']);
    const step = q('setup-model-step');
    expect(step.hidden).toBe(false);
    expect(step.querySelector('[role="radiogroup"]')).not.toBeNull();
    const checked = options().find(o => o.checked);
    expect(checked?.value).toBe('claude-sonnet-5-5');
    expect(options()[0]?.value).toBe('claude-sonnet-5-5');
    // The recommendation is said in text, not only by position or colour.
    expect(checked?.closest('label')?.textContent).toContain('Recommended');
    expect(options().map(o => o.value)).toContain('claude-fable-5-2');
  });

  it('saves the key and the model the user chose only when they confirm', async () => {
    const { q, pickProvider, options, onSaved } = mount();
    pickProvider('anthropic');
    q<HTMLInputElement>('setup-key').value = 'sk-ant-right';
    q('setup-test-save').click();
    await flush();
    const haiku = options().find(o => o.value === 'claude-haiku-5-5');
    if (haiku) haiku.checked = true;
    q('setup-finish').click();
    await flush();

    expect(send).toHaveBeenCalledWith('updateLocalSecrets', { providerId: 'anthropic', secret: { apiKey: 'sk-ant-right' } });
    const selection = { providerId: 'anthropic', modelId: 'claude-haiku-5-5' };
    expect(send).toHaveBeenCalledWith('updateSyncConfig', { roles: { agent: selection, summary: selection } });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('a typed model ID wins over the radio choice', async () => {
    const { q, pickProvider } = mount();
    pickProvider('anthropic');
    q<HTMLInputElement>('setup-key').value = 'sk-ant-right';
    q('setup-test-save').click();
    await flush();
    q<HTMLInputElement>('setup-model').value = 'claude-custom';
    q('setup-finish').click();
    await flush();
    const selection = { providerId: 'anthropic', modelId: 'claude-custom' };
    expect(send).toHaveBeenCalledWith('updateSyncConfig', { roles: { agent: selection, summary: selection } });
  });

  it('Back returns to the provider step and saves nothing', async () => {
    const { q, pickProvider } = mount();
    pickProvider('anthropic');
    q<HTMLInputElement>('setup-key').value = 'sk-ant-right';
    q('setup-test-save').click();
    await flush();
    q('setup-back').click();
    expect(q('setup-model-step').hidden).toBe(true);
    expect(q('setup-provider-step').hidden).toBe(false);
    expect(send).not.toHaveBeenCalledWith('updateLocalSecrets', expect.anything());
  });
});
