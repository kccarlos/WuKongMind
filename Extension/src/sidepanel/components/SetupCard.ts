// First-run provider setup card (`data-testid="setup-card"`): shown while no agent model is configured.
// Reuses Settings' storage routes (updateLocalSecrets, updateSyncConfig) and its connection check (listModels);
// Chrome built-in AI reuses checkBuiltInAvailability. The key lives only in the input value and the secret store.
// Layer: sidepanel.

import { checkBuiltInAvailability } from '@/services/ai/builtin-ai';
import { getCuratedModels, type ModelCatalogResult, pickDefaultModel, rankModelsForSetup } from '@/services/ai/model-catalog';
import { localizeDocument, t } from '@/shared/locales/i18n';
import type { ModelInfo, ProviderId, PublicConfigSnapshot } from '@/shared/types';
import { PROVIDER_DEFAULTS } from '@/shared/types';
import { sendSidePanelMessage } from '../rpc';
import { isAgentConfigAvailable } from './GoldRing';

// shortcut: five fixed providers; every other provider lives in Settings via "More providers".
const SETUP_PROVIDERS: readonly ProviderId[] = ['chromeBuiltin', 'openrouter', 'openai', 'anthropic', 'ollama'];

export interface SetupCardCallbacks {
  readonly onSaved: (config: PublicConfigSnapshot) => void;
  readonly onMoreProviders: () => void;
}

export interface SetupCardView {
  /** Shows or hides the card and the header seal from the current config. */
  update(config: PublicConfigSnapshot | null): void;
  focus(): void;
  updateLabels(): void;
}

export function mountSetupCard(container: HTMLElement, seal: HTMLElement, callbacks: SetupCardCallbacks): SetupCardView {
  const doc = container.ownerDocument ?? document;
  let config: PublicConfigSnapshot | null = null;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', testId?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    node.className = className;
    if (testId) node.dataset.testid = testId;
    return node;
  };
  const i18n = <T extends HTMLElement>(node: T, key: string): T => {
    node.dataset.i18n = key;
    node.textContent = t(key);
    return node;
  };
  const field = (labelKey: string, input: HTMLInputElement): HTMLLabelElement => {
    const label = el('label', 'wk-setup-field');
    const caption = i18n(el('span', 'wk-type-caption wk-muted'), labelKey);
    label.append(caption, input);
    return label;
  };
  const textInput = (testId: string, type = 'text'): HTMLInputElement => {
    const input = el('input', 'wk-setup-input', testId);
    input.type = type;
    input.autocomplete = 'off';
    input.spellcheck = false;
    return input;
  };

  const title = el('h2', 'wk-type-subheadline');
  title.id = 'setup-card-title';
  i18n(title, 'sidepanel.setup.title');
  const list = el('div', 'wk-setup-providers');
  list.setAttribute('role', 'radiogroup');
  list.setAttribute('aria-labelledby', title.id);
  const radios = SETUP_PROVIDERS.map(id => {
    const label = el('label', 'wk-setup-provider');
    const radio = el('input', '', 'setup-provider');
    radio.type = 'radio';
    radio.name = 'setup-provider';
    radio.value = id;
    const name = el('span');
    if (id === 'ollama') i18n(name, 'sidepanel.setup.local');
    else name.textContent = PROVIDER_DEFAULTS[id].displayName;
    label.append(radio, name);
    list.appendChild(label);
    return radio;
  });
  const keyInput = textInput('setup-key', 'password');
  const keyShow = el('button', 'wk-btn wk-btn-quiet wk-btn-compact', 'setup-key-show');
  keyShow.type = 'button';
  const keyShowLabel = (): void => {
    i18n(keyShow, keyInput.type === 'password' ? 'settings.providers.showKey' : 'settings.providers.hideKey');
  };
  const keyRow = el('div', 'wk-setup-key-row');
  keyRow.append(field('settings.providers.apiKey', keyInput), keyShow);
  const baseInput = textInput('setup-base-url');
  const baseField = field('settings.providers.baseUrl', baseInput);
  const error = el('p', 'wk-type-footnote wk-setup-error', 'setup-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const save = el('button', 'wk-btn wk-btn-primary', 'setup-test-save');
  save.type = 'button';
  i18n(save, 'sidepanel.setup.check');
  const more = el('button', 'wk-btn wk-btn-quiet wk-btn-compact');
  more.type = 'button';
  i18n(more, 'sidepanel.setup.more');
  more.addEventListener('click', callbacks.onMoreProviders);
  const actions = el('div', 'wk-setup-actions');
  actions.append(save, more);
  keyShowLabel();
  const providerStep = el('div', 'wk-setup-step', 'setup-provider-step');
  providerStep.append(list, keyRow, baseField, actions);

  // Step 2, after the key is checked: the provider's models as a radio group, the recommended one pre-selected.
  const modelStep = el('div', 'wk-setup-step', 'setup-model-step');
  const modelTitle = i18n(el('h3', 'wk-type-footnote wk-setup-step-title'), 'sidepanel.setup.chooseModel');
  modelTitle.id = 'setup-model-title';
  const modelHint = i18n(el('p', 'wk-type-caption wk-muted'), 'sidepanel.setup.modelHint');
  const models = el('div', 'wk-setup-models', 'setup-models');
  models.setAttribute('role', 'radiogroup');
  models.setAttribute('aria-labelledby', modelTitle.id);
  const modelInput = textInput('setup-model');
  modelInput.dataset.i18nAttr = 'placeholder:sidepanel.setup.otherModelPlaceholder';
  modelInput.placeholder = t('sidepanel.setup.otherModelPlaceholder');
  const finish = i18n(el('button', 'wk-btn wk-btn-primary', 'setup-finish'), 'sidepanel.setup.useModel');
  finish.type = 'button';
  const back = i18n(el('button', 'wk-btn wk-btn-quiet wk-btn-compact', 'setup-back'), 'common.back');
  back.type = 'button';
  const modelActions = el('div', 'wk-setup-actions');
  modelActions.append(finish, back);
  modelStep.append(modelTitle, modelHint, models, field('sidepanel.setup.otherModel', modelInput), modelActions);
  modelStep.hidden = true;
  container.append(title, providerStep, modelStep, error);

  const selected = (): ProviderId => (radios.find(r => r.checked)?.value as ProviderId | undefined) ?? 'openrouter';
  const showError = (message: string): void => {
    error.textContent = message;
    error.hidden = false;
  };
  const showStep = (step: 'provider' | 'model'): void => {
    providerStep.hidden = step !== 'provider';
    modelStep.hidden = step !== 'model';
    modelInput.value = '';
    error.hidden = true;
  };
  const sync = (): void => {
    const id = selected();
    const meta = PROVIDER_DEFAULTS[id];
    keyRow.hidden = !meta.requiresApiKey;
    baseField.hidden = id !== 'ollama';
    baseInput.value = config?.providers[id]?.baseUrl ?? meta.defaultBaseUrl;
    showStep('provider');
    keyInput.value = '';
    keyInput.type = 'password';
    keyShowLabel();
    error.hidden = true;
  };
  for (const radio of radios) radio.addEventListener('change', sync);
  keyShow.addEventListener('click', () => {
    const reveal = keyInput.type === 'password';
    keyInput.type = reveal ? 'text' : 'password';
    keyShowLabel();
  });

  // The same check Settings runs: the provider's model list, fetched with these credentials before anything is saved.
  // The list it fetched is kept so a model left blank can be picked from it.
  let listed: readonly ModelInfo[] = [];
  const testConnection = async (id: ProviderId, apiKey: string, baseUrl: string): Promise<string | null> => {
    if (id === 'chromeBuiltin') {
      return (await checkBuiltInAvailability()).languageModel === 'unavailable' ? t('sidepanel.setup.builtinUnavailable') : null;
    }
    if (PROVIDER_DEFAULTS[id].requiresApiKey && !apiKey) return t('sidepanel.setup.missingKey');
    if (id === 'openrouter') {
      // OpenRouter's /models is public, so the key is checked against its authenticated /key endpoint (host access already granted).
      try {
        const base = baseUrl || PROVIDER_DEFAULTS.openrouter.defaultBaseUrl;
        const keyRes = await fetch(`${base.replace(/\/+$/, '')}/key`, { headers: { Authorization: `Bearer ${apiKey}` } });
        if (!keyRes.ok) return `${t('sidepanel.setup.failed')} HTTP ${keyRes.status}`;
      } catch {
        return t('sidepanel.setup.failed');
      }
    }
    const res = await sendSidePanelMessage<ModelCatalogResult>('listModels', {
      providerId: id,
      forceRefresh: true,
      credentials: { ...(apiKey ? { apiKey } : {}), ...(baseUrl ? { baseUrl } : {}) }
    });
    const detail = res.success ? res.data?.error : res.error;
    listed = res.success ? (res.data?.models ?? []) : [];
    return detail ? `${t('sidepanel.setup.failed')} ${detail}` : null;
  };

  // What step 1 checked; saved only when the user confirms a model in step 2.
  let checked: { id: ProviderId; apiKey: string; baseUrl: string } | null = null;
  const renderModels = (id: ProviderId): void => {
    const ranked = rankModelsForSetup(id, listed);
    const recommended = pickDefaultModel(id, ranked);
    models.replaceChildren(
      ...ranked.map(model => {
        const label = el('label', 'wk-setup-model');
        const radio = el('input', '', 'setup-model-option');
        radio.type = 'radio';
        radio.name = 'setup-model-choice';
        radio.value = model.id;
        radio.checked = model.id === recommended;
        const name = el('span', 'wk-type-code');
        name.textContent = model.id;
        label.append(radio, name);
        if (model.id === recommended) label.append(i18n(el('span', 'wk-seal wk-seal-gold'), 'sidepanel.setup.recommended'));
        return label;
      })
    );
    models.hidden = ranked.length === 0;
  };

  save.addEventListener('click', () => {
    void (async () => {
      const id = selected();
      const apiKey = keyInput.value.trim();
      const baseUrl = id === 'ollama' ? baseInput.value.trim() : (config?.providers[id]?.baseUrl ?? '');
      save.disabled = true;
      error.hidden = true;
      listed = [];
      try {
        const failure = await testConnection(id, apiKey, baseUrl);
        if (failure) return showError(failure);
        if (listed.length === 0) listed = getCuratedModels(id);
        checked = { id, apiKey, baseUrl };
        renderModels(id);
        showStep('model');
        (models.querySelector<HTMLInputElement>('input:checked') ?? modelInput).focus();
      } finally {
        save.disabled = false;
      }
    })();
  });
  back.addEventListener('click', () => {
    checked = null;
    showStep('provider');
    keyInput.focus();
  });
  finish.addEventListener('click', () => {
    void (async () => {
      if (!checked) return;
      const { id, apiKey, baseUrl } = checked;
      const modelId = modelInput.value.trim() || models.querySelector<HTMLInputElement>('input:checked')?.value;
      if (!modelId) return showError(t('sidepanel.setup.noModel'));
      finish.disabled = true;
      error.hidden = true;
      try {
        const selection = { providerId: id, modelId };
        if (!PROVIDER_DEFAULTS[id].isBuiltIn) {
          const secret = { ...(apiKey ? { apiKey } : {}), ...(id === 'ollama' ? { baseUrl } : {}) };
          const stored = await sendSidePanelMessage('updateLocalSecrets', { providerId: id, secret });
          if (!stored.success) return showError(stored.error);
        }
        const saved = await sendSidePanelMessage<PublicConfigSnapshot>('updateSyncConfig', {
          roles: { agent: selection, summary: selection }
        });
        if (!saved.success || !saved.data) return showError(saved.success ? t('settings.providers.saveError') : saved.error);
        keyInput.value = '';
        checked = null;
        showStep('provider');
        callbacks.onSaved(saved.data);
      } finally {
        finish.disabled = false;
      }
    })();
  });

  for (const radio of radios) radio.checked = radio.value === 'openrouter';
  sync();
  container.hidden = true;
  seal.hidden = true;
  seal.addEventListener('click', () => container.focus());
  return {
    update(next) {
      config = next;
      const needed = next !== null && !isAgentConfigAvailable(next);
      container.hidden = !needed;
      seal.hidden = !needed;
    },
    focus: () => container.focus(),
    updateLabels() {
      localizeDocument(container);
      localizeDocument(seal);
    }
  };
}
