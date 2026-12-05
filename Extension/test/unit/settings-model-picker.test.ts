import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildModelOptions, createModelPicker, filterModelOptions, moveActiveIndex } from '@/settings/components/ModelPicker';
import { createModelsSection } from '@/settings/sections/models-section';
import type { SettingsContext } from '@/settings/types';
import { setLocale } from '@/shared/locales/i18n';
import type { ModelInfo, ProviderId, PublicConfigSnapshot } from '@/shared/types';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG
} from '@/shared/types';

let win: Window;
let doc: Document;

beforeEach(() => {
  setLocale('en');
  win = new Window({ url: 'chrome-extension://wktestid123456/src/settings/settings.html' });
  doc = win.document as unknown as Document;
});

afterEach(async () => {
  await win.happyDOM.close();
});

const key = (el: HTMLElement, k: string): void => {
  el.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }) as unknown as Event);
};
const type = (input: HTMLInputElement, value: string): void => {
  input.value = value;
  input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
};
const visibleOptions = (root: HTMLElement): string[] =>
  Array.from(root.querySelectorAll<HTMLElement>('[role="option"]')).map(o => o.dataset.value ?? '');

describe('model picker logic', () => {
  it('puts saved models first, the recommended model first among listed ones, without duplicates', () => {
    const options = buildModelOptions({ saved: ['my-custom', 'b'], listed: ['a', 'b', 'c'], recommended: 'c' });
    expect(options.map(o => `${o.group}:${o.id}${o.recommended ? '*' : ''}`)).toEqual([
      'saved:my-custom',
      'saved:b',
      'listed:c*',
      'listed:a'
    ]);
  });

  it('keeps the current choice visible even when no list has it', () => {
    const options = buildModelOptions({ saved: [], listed: ['a'], recommended: null, current: 'typed-by-hand' });
    expect(options.map(o => o.id)).toEqual(['typed-by-hand', 'a']);
  });

  it('filters case-insensitively, every word must match, order kept', () => {
    const options = buildModelOptions({
      saved: [],
      listed: ['openai/gpt-4o', 'openai/gpt-4o-mini', 'anthropic/claude', 'GPT-legacy'],
      recommended: null
    });
    expect(filterModelOptions(options, 'gpt').map(o => o.id)).toEqual(['openai/gpt-4o', 'openai/gpt-4o-mini', 'GPT-legacy']);
    expect(filterModelOptions(options, ' OPENAI  mini ').map(o => o.id)).toEqual(['openai/gpt-4o-mini']);
    expect(filterModelOptions(options, '').length).toBe(4);
    expect(filterModelOptions(options, 'nothing-like-this')).toEqual([]);
  });

  it('moves the active option with arrows (wrapping), Home and End', () => {
    expect(moveActiveIndex(-1, 'ArrowDown', 3)).toBe(0);
    expect(moveActiveIndex(0, 'ArrowDown', 3)).toBe(1);
    expect(moveActiveIndex(2, 'ArrowDown', 3)).toBe(0);
    expect(moveActiveIndex(-1, 'ArrowUp', 3)).toBe(2);
    expect(moveActiveIndex(0, 'ArrowUp', 3)).toBe(2);
    expect(moveActiveIndex(1, 'Home', 3)).toBe(0);
    expect(moveActiveIndex(0, 'End', 3)).toBe(2);
    expect(moveActiveIndex(0, 'ArrowDown', 0)).toBe(-1);
    expect(moveActiveIndex(1, 'x', 3)).toBe(1);
  });
});

describe('model picker element', () => {
  const mount = () => {
    const picker = createModelPicker(doc, { id: 'wk-test-model' });
    doc.body.appendChild(picker.root);
    const many = Array.from({ length: 60 }, (_, i) => `model-${i + 1}`);
    picker.setOptions(buildModelOptions({ saved: [], listed: many, recommended: 'model-7' }));
    return picker;
  };

  it('is a labelled ARIA combobox that is disabled with a hint until it is enabled', () => {
    const picker = mount();
    const { input } = picker;
    const listbox = doc.getElementById(input.getAttribute('aria-controls') ?? '');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(listbox?.getAttribute('role')).toBe('listbox');

    picker.setState({ enabled: false, hint: 'Choose a connected provider first.', allowCustom: true });
    expect(input.disabled).toBe(true);
    const hint = doc.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe('Choose a connected provider first.');
    expect(hint?.hidden).toBe(false);
    key(input, 'ArrowDown');
    expect(input.getAttribute('aria-expanded')).toBe('false');

    picker.setState({ enabled: true, hint: '', allowCustom: true });
    expect(input.disabled).toBe(false);
    expect(hint?.hidden).toBe(true);
  });

  it('typing filters a 60-model list; arrows set aria-activedescendant; Enter chooses; the choice is marked', () => {
    const picker = mount();
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    const { input, root } = picker;
    type(input, 'model-1');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    // model-1, model-10..model-19 = 11 matches
    expect(visibleOptions(root)).toHaveLength(11);
    key(input, 'ArrowDown');
    key(input, 'ArrowDown');
    const active = doc.getElementById(input.getAttribute('aria-activedescendant') ?? '');
    expect(active?.dataset.value).toBe('model-10');
    key(input, 'Enter');
    expect(input.value).toBe('model-10');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);

    // Reopening shows the whole list with the current choice selected.
    key(input, 'ArrowDown');
    expect(visibleOptions(root)).toHaveLength(60);
    const selected = root.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    expect(selected?.dataset.value).toBe('model-10');
    expect(doc.getElementById(input.getAttribute('aria-activedescendant') ?? '')?.dataset.value).toBe('model-10');
  });

  it('marks the recommended model and lists it first', () => {
    const picker = mount();
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    key(picker.input, 'ArrowDown');
    const first = picker.root.querySelector<HTMLElement>('[role="option"]');
    expect(first?.dataset.value).toBe('model-7');
    expect(first?.textContent).toContain('Recommended');
  });

  it('Esc puts back the value the list opened with; Enter keeps a typed custom id when the provider allows it', () => {
    const picker = mount();
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    const { input, root } = picker;
    input.value = 'model-3';
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    type(input, 'my-own-model');
    expect(visibleOptions(root)).toEqual([]);
    expect(root.textContent).toContain('Press Enter to use “my-own-model”');
    key(input, 'Escape');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('model-3');
    type(input, 'another-own');
    key(input, 'Enter');
    expect(input.value).toBe('another-own');
  });

  it('built-in provider: type then Esc keeps the old model; a list that arrives mid-typing does not make the filter the fallback', () => {
    const picker = mount();
    picker.input.value = 'model-5';
    picker.setState({ enabled: true, hint: '', allowCustom: false });
    type(picker.input, 'gpt');
    key(picker.input, 'Escape');
    expect(picker.input.value).toBe('model-5');
    type(picker.input, 'gpt');
    picker.setOptions(buildModelOptions({ saved: [], listed: ['model-5', 'model-6'], recommended: null }));
    picker.setState({ enabled: true, hint: '', allowCustom: false });
    // Tab away (blur) with the filter text still in the field.
    picker.input.dispatchEvent(new win.FocusEvent('blur') as unknown as Event);
    expect(picker.input.value).toBe('model-5');
  });

  it('while filtering, the selected mark stays on the value the list opened with', () => {
    const picker = mount();
    picker.input.value = 'model-12';
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    type(picker.input, 'model-1');
    expect(picker.root.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.dataset.value).toBe('model-12');
  });

  it('options sit in labelled groups', () => {
    const picker = createModelPicker(doc, { id: 'wk-group-model' });
    doc.body.appendChild(picker.root);
    picker.setOptions(buildModelOptions({ saved: ['mine'], listed: ['a', 'b'], recommended: null }));
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    key(picker.input, 'ArrowDown');
    const groups = Array.from(picker.root.querySelectorAll<HTMLElement>('[role="listbox"] > [role="group"]'));
    expect(groups.map(g => doc.getElementById(g.getAttribute('aria-labelledby') ?? '')?.textContent)).toEqual([
      'Your models',
      'Available models'
    ]);
    expect(groups.map(g => g.querySelectorAll('[role="option"]').length)).toEqual([1, 2]);
  });

  it('without custom ids, leaving the field with an unknown id puts the last choice back', () => {
    const picker = mount();
    picker.setState({ enabled: true, hint: '', allowCustom: false });
    const { input } = picker;
    type(input, 'model-5');
    key(input, 'Enter');
    type(input, 'not-a-model');
    key(input, 'Enter');
    expect(input.value).toBe('model-5');
  });

  it('while you type, the choice to keep is the one the picker opened with, not the filter text', () => {
    const picker = createModelPicker(doc, { id: 'wk-typing-model' });
    doc.body.appendChild(picker.root);
    picker.input.value = 'model-30';
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    expect(picker.currentValue()).toBe('model-30');
    picker.input.click();
    type(picker.input, 'vendor-a');
    expect(picker.currentValue()).toBe('model-30');
    key(picker.input, 'Escape');
    expect(picker.currentValue()).toBe('model-30');
    type(picker.input, 'vendor-a');
    key(picker.input, 'Enter');
    expect(picker.currentValue()).toBe('vendor-a');
  });

  it('a list that arrives while open keeps the current choice active', () => {
    const picker = createModelPicker(doc, { id: 'wk-late-model' });
    doc.body.appendChild(picker.root);
    picker.input.value = 'model-30';
    picker.setOptions(buildModelOptions({ saved: [], listed: [], recommended: null, current: 'model-30' }));
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    key(picker.input, 'ArrowDown');
    const many = Array.from({ length: 60 }, (_, i) => `model-${i + 1}`);
    picker.setOptions(buildModelOptions({ saved: [], listed: many, recommended: null, current: 'model-30' }));
    expect(doc.getElementById(picker.input.getAttribute('aria-activedescendant') ?? '')?.dataset.value).toBe('model-30');
  });

  it('clicking an option chooses it', () => {
    const picker = mount();
    picker.setState({ enabled: true, hint: '', allowCustom: true });
    key(picker.input, 'ArrowDown');
    const option = picker.root.querySelector<HTMLElement>('[role="option"][data-value="model-42"]');
    option?.dispatchEvent(new win.MouseEvent('click', { bubbles: true }) as unknown as Event);
    expect(picker.input.value).toBe('model-42');
    expect(picker.input.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('models section: provider first, summaries and scripts same as the agent', () => {
  const makeConfig = (roles: Partial<PublicConfigSnapshot['roles']>): PublicConfigSnapshot => ({
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG },
    roles: { ...DEFAULT_SYNC_ROLES_CONFIG, favorites: [], customModels: {}, ...roles },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
    consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE },
    providers: { openai: { hasApiKey: true }, anthropic: { hasApiKey: true } }
  });

  const mountSection = (config: PublicConfigSnapshot, usable: ProviderId[] = ['openai', 'anthropic']) => {
    const discovered = new Map<ProviderId, ModelInfo[]>([['openai', [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }, { id: 'o3' }]]]);
    let current = config;
    const ctx = {
      doc,
      chromeApi: undefined,
      getConfig: () => current,
      setConfig: (next: PublicConfigSnapshot) => {
        current = next;
      },
      sendMessage: async () => ({ success: false, error: 'not in this test' }),
      getDiscoveredModels: (pid: ProviderId) => discovered.get(pid) ?? [],
      notifyModelsDiscovered: () => {},
      notifyFavoritesChanged: () => {},
      getUsableProviders: () => usable,
      notifyProvidersChanged: () => {},
      openProvider: () => {}
    } as unknown as SettingsContext;
    const section = createModelsSection(ctx);
    doc.body.appendChild(section.element);
    section.hydrate(config);
    return section;
  };
  const byId = <T extends HTMLElement>(id: string): T => {
    const el = doc.getElementById(id);
    if (!el) throw new Error(`missing #${id}`);
    return el as T;
  };
  const gpt = { providerId: 'openai', modelId: 'gpt-4o-mini' } as const;

  it('the agent model is disabled with a hint until a connected provider is chosen', () => {
    mountSection(makeConfig({ agent: null }));
    const provider = byId<HTMLSelectElement>('wk-agent-provider');
    const model = byId<HTMLInputElement>('wk-agent-model');
    expect(provider.value).toBe('');
    expect(model.disabled).toBe(true);
    expect(doc.getElementById(model.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Choose a provider first.');

    provider.value = 'openai';
    provider.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
    expect(model.disabled).toBe(false);
    expect(model.value).not.toBe('');
  });

  it('a provider that is not connected keeps the model disabled and says why', () => {
    mountSection(makeConfig({ agent: gpt, summary: gpt }), ['anthropic']);
    const model = byId<HTMLInputElement>('wk-agent-model');
    expect(model.disabled).toBe(true);
    expect(model.value).toBe('gpt-4o-mini');
    expect(doc.getElementById(model.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Connect OpenAI to choose its model.');
  });

  it('summaries and scripts start collapsed as "Same as the agent model" and follow agent changes', () => {
    const section = mountSection(makeConfig({ agent: gpt, summary: gpt, scripts: null }));
    for (const role of ['summary', 'scripts']) {
      const toggle = doc.querySelector<HTMLButtonElement>(`[data-testid="role-same-toggle"][data-role="${role}"]`);
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      const fields = byId(toggle?.getAttribute('aria-controls') ?? '');
      expect(fields.hidden).toBe(true);
      expect(doc.querySelector(`[data-testid="role-same"][data-role="${role}"]`)?.textContent).toContain('Same as the agent model');
    }
    const agentModel = byId<HTMLInputElement>('wk-agent-model');
    type(agentModel, 'gpt-4o');
    key(agentModel, 'Enter');
    const patch = section.readRolesPatch();
    expect(patch.agent).toEqual({ providerId: 'openai', modelId: 'gpt-4o' });
    expect(patch.summary).toEqual({ providerId: 'openai', modelId: 'gpt-4o' });
    expect(patch.scripts).toBeNull();
    expect(doc.querySelector('[data-testid="role-same"][data-role="summary"]')?.textContent).toContain('gpt-4o');
  });

  it('expanding a role lets you choose its own model; collapsing goes back to the agent model', () => {
    const section = mountSection(makeConfig({ agent: gpt, summary: gpt, scripts: null }));
    const toggle = doc.querySelector<HTMLButtonElement>('[data-testid="role-same-toggle"][data-role="summary"]');
    toggle?.click();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(byId('wk-summary-model').closest('[hidden]')).toBeNull();
    // Prefilled from the agent, so changing one thing is enough.
    expect(byId<HTMLSelectElement>('wk-summary-provider').value).toBe('openai');
    const summaryModel = byId<HTMLInputElement>('wk-summary-model');
    type(summaryModel, 'o3');
    key(summaryModel, 'Enter');
    expect(section.readRolesPatch().summary).toEqual({ providerId: 'openai', modelId: 'o3' });
    // Scripts still follow the chain: it now says it follows Summaries.
    expect(doc.querySelector('[data-testid="role-same"][data-role="scripts"]')?.textContent).toContain('Same as the Summaries model');

    toggle?.click();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(section.readRolesPatch().summary).toEqual(gpt);
  });

  it('a summaries model of its own shows expanded; an explicit scripts model too', () => {
    const own = { providerId: 'anthropic', modelId: 'claude-3-haiku' } as const;
    const section = mountSection(makeConfig({ agent: gpt, summary: own, scripts: own }));
    expect(doc.querySelector('[data-testid="role-same-toggle"][data-role="summary"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(doc.querySelector('[data-testid="role-same-toggle"][data-role="scripts"]')?.getAttribute('aria-expanded')).toBe('true');
    const patch = section.readRolesPatch();
    expect(patch.summary).toEqual(own);
    expect(patch.scripts).toEqual(own);
  });

  it('saving while the agent picker is open keeps the model it opened with, not the filter text', () => {
    const section = mountSection(makeConfig({ agent: gpt, summary: gpt }));
    const agentModel = byId<HTMLInputElement>('wk-agent-model');
    type(agentModel, 'gp');
    expect(section.readRolesPatch().agent).toEqual(gpt);
  });

  it('mounts each role’s instructions in its slot, outside the fold, collapsed', () => {
    mountSection(makeConfig({ agent: gpt, summary: gpt, scripts: null }));
    for (const role of ['agent', 'summary', 'scripts']) {
      const slot = doc.querySelector<HTMLElement>(`[data-role-block="${role}"] > [data-slot="role-instructions"]`);
      const field = slot?.querySelector<HTMLElement>(`[data-testid="role-instructions"][data-role="${role}"]`);
      expect(field).not.toBeNull();
      expect(field?.closest('.wk-role-fields')).toBeNull();
      expect(field?.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
    }
    // Folded Summaries still show their instructions toggle.
    expect(byId('wk-summary-role-fields').hidden).toBe(true);
    expect(doc.querySelector('[data-testid="role-instructions"][data-role="summary"]')?.closest('[hidden]')).toBeNull();
  });
});
