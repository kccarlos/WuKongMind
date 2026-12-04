// Section 2: Providers (`id="section-providers"`, `data-section="providers"`).
// Covers all 12 provider IDs, password API key + Show/Hide + Clear key (local-only), strict Base URL validation,
// Vertex AI fields, Chrome Built-in AI availability probe, live catalog refresh + Favorite pin, consent reset, and Save settings.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { checkBuiltInAvailability } from '@/services/ai/builtin-ai';
import type { ModelCatalogResult } from '@/services/ai/model-catalog';
import { createSkeleton } from '@/shared/design/skeleton';
import { t, tn } from '@/shared/locales/i18n';
import { evaluateProviderConsent, permitsProviderRequests } from '@/shared/safety/ai-consent';
import type { BuiltInAIAvailability, BuiltInAIStatus, ModelInfo, ProviderId, ProviderSecrets, PublicConfigSnapshot } from '@/shared/types';
import { PROVIDER_DEFAULTS, PROVIDER_IDS } from '@/shared/types';
import { checkFromCatalog, isProviderAdded, type ProviderCheck, providerStatus } from '../provider-status';
import { type SettingsContext, type SettingsSectionHandle, validateHttpBaseUrl } from '../types';

export interface ProviderSecretEditPlan {
  readonly valid: boolean;
  readonly providerId: ProviderId;
  readonly secretPatch: ProviderSecrets | null;
}

export interface SavedProviderSecretReceipt {
  readonly providerId: ProviderId;
  readonly apiKey?: string;
  readonly baseUrl?: string;
}

export interface ProvidersSectionHandle extends SettingsSectionHandle {
  validateAndReadSecretEdit(): ProviderSecretEditPlan;
  markSavedFeedback(ok: boolean, detail?: string, receipt?: SavedProviderSecretReceipt): void;
  refreshDiscoveredFavorites(): void;
  usableProviders(): ProviderId[];
  edit(providerId: ProviderId | null): void;
}

function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

function builtinAvailabilityLabel(status: BuiltInAIAvailability): string {
  switch (status) {
    case 'available':
      return t('settings.builtin.available');
    case 'downloadable':
      return t('settings.builtin.downloadable');
    case 'downloading':
      return t('settings.builtin.downloading');
    case 'unavailable':
      return t('settings.builtin.unavailable');
  }
}

export function createProvidersSection(ctx: SettingsContext): ProvidersSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-providers';
  section.dataset.section = 'providers';
  section.className = 'wk-settings-section';

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-providers';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  // Provider select (all 12 IDs)
  const providerField = doc.createElement('div');
  providerField.className = 'wk-field';
  const providerLabel = doc.createElement('label');
  providerLabel.className = 'wk-field-label';
  providerLabel.id = 'wk-provider-label';
  providerLabel.htmlFor = 'wk-provider-select';
  const providerSelect = doc.createElement('select');
  providerSelect.id = 'wk-provider-select';
  providerSelect.name = 'providerId';
  providerSelect.className = 'wk-select';
  providerSelect.setAttribute('data-testid', 'provider-select');
  for (const pid of PROVIDER_IDS) {
    const opt = doc.createElement('option');
    opt.value = pid;
    opt.textContent = PROVIDER_DEFAULTS[pid].displayName;
    providerSelect.appendChild(opt);
  }
  providerSelect.value = 'openai';
  // Every provider is a radio row with its status in text and Add key / Edit / Remove. The select stays hidden as the
  // form's value (unit tests and the save path read it); both drive `selectedProvider`.
  const radioList = doc.createElement('div');
  radioList.className = 'wk-provider-radios';
  radioList.setAttribute('role', 'radiogroup');
  radioList.setAttribute('aria-labelledby', 'wk-provider-label');
  type RadioRow = { row: HTMLButtonElement; seal: HTMLSpanElement; reason: HTMLSpanElement; actions: HTMLDivElement };
  const radioRows = new Map<ProviderId, RadioRow>();
  for (const pid of PROVIDER_IDS) {
    const wrap = doc.createElement('div');
    wrap.className = 'wk-provider-row';
    wrap.setAttribute('data-testid', 'provider-row');
    wrap.dataset.providerId = pid;
    const row = doc.createElement('button');
    row.type = 'button';
    row.className = 'wk-provider-radio';
    row.setAttribute('role', 'radio');
    row.setAttribute('data-testid', 'provider-radio');
    row.dataset.providerId = pid;
    const name = doc.createElement('span');
    name.className = 'wk-provider-name';
    name.textContent = PROVIDER_DEFAULTS[pid].displayName;
    const reason = doc.createElement('span');
    reason.className = 'wk-provider-reason';
    reason.setAttribute('data-testid', 'provider-status-reason');
    name.appendChild(reason);
    const seal = doc.createElement('span');
    seal.setAttribute('data-testid', 'provider-status');
    row.append(name, seal);
    const actions = doc.createElement('div');
    actions.className = 'wk-provider-actions';
    wrap.append(row, actions);
    radioList.appendChild(wrap);
    radioRows.set(pid, { row, seal, reason, actions });
  }
  providerField.append(providerLabel, providerSelect, radioList);
  section.appendChild(providerField);

  // API key input (type="password", Show/Hide toggle, Clear key button, status hint)
  const apiKeyField = doc.createElement('div');
  apiKeyField.className = 'wk-field';
  const apiKeyLabel = doc.createElement('label');
  apiKeyLabel.className = 'wk-field-label';
  apiKeyLabel.htmlFor = 'wk-api-key-input';

  const apiKeyRow = doc.createElement('div');
  apiKeyRow.className = 'wk-input-row';

  const apiKeyInput = doc.createElement('input');
  apiKeyInput.id = 'wk-api-key-input';
  apiKeyInput.name = 'apiKey';
  apiKeyInput.type = 'password';
  apiKeyInput.className = 'wk-input';
  apiKeyInput.setAttribute('data-testid', 'api-key-input');
  apiKeyInput.setAttribute('autocorrect', 'off');
  apiKeyInput.setAttribute('autocapitalize', 'none');
  apiKeyInput.setAttribute('autocomplete', 'off');
  apiKeyInput.spellcheck = false;

  const toggleKeyBtn = doc.createElement('button');
  toggleKeyBtn.type = 'button';
  toggleKeyBtn.className = 'wk-btn wk-btn-secondary';
  toggleKeyBtn.setAttribute('aria-pressed', 'false');

  const clearKeyBtn = doc.createElement('button');
  clearKeyBtn.type = 'button';
  clearKeyBtn.className = 'wk-btn wk-btn-danger';
  clearKeyBtn.hidden = true;

  apiKeyRow.append(apiKeyInput, toggleKeyBtn, clearKeyBtn);

  const apiKeyStatusHint = doc.createElement('p');
  apiKeyStatusHint.className = 'wk-field-hint';

  apiKeyField.append(apiKeyLabel, apiKeyRow, apiKeyStatusHint);
  section.appendChild(apiKeyField);

  // Base URL input + inline validation alert
  const baseUrlField = doc.createElement('div');
  baseUrlField.className = 'wk-field';
  const baseUrlLabel = doc.createElement('label');
  baseUrlLabel.className = 'wk-field-label';
  baseUrlLabel.htmlFor = 'wk-base-url-input';

  const baseUrlInput = doc.createElement('input');
  baseUrlInput.id = 'wk-base-url-input';
  baseUrlInput.name = 'baseUrl';
  baseUrlInput.type = 'text';
  baseUrlInput.className = 'wk-input';
  baseUrlInput.setAttribute('inputmode', 'url');
  baseUrlInput.setAttribute('autocorrect', 'off');
  baseUrlInput.setAttribute('autocapitalize', 'none');
  baseUrlInput.setAttribute('aria-describedby', 'wk-base-url-error');
  baseUrlInput.spellcheck = false;

  const baseUrlError = doc.createElement('p');
  baseUrlError.id = 'wk-base-url-error';
  baseUrlError.className = 'wk-field-error';
  baseUrlError.setAttribute('role', 'alert');
  baseUrlError.dataset.tone = 'error';
  baseUrlError.hidden = true;

  baseUrlField.append(baseUrlLabel, baseUrlInput, baseUrlError);
  section.appendChild(baseUrlField);

  // Vertex AI extra fields (shown when vertexai is selected)
  const vertexPanel = doc.createElement('div');
  vertexPanel.className = 'wk-field-grid';
  vertexPanel.hidden = true;

  const vertexProjectField = doc.createElement('div');
  vertexProjectField.className = 'wk-field';
  const vertexProjectLabel = doc.createElement('label');
  vertexProjectLabel.className = 'wk-field-label';
  vertexProjectLabel.htmlFor = 'wk-vertex-project';
  const vertexProjectInput = doc.createElement('input');
  vertexProjectInput.id = 'wk-vertex-project';
  vertexProjectInput.name = 'vertexProject';
  vertexProjectInput.type = 'text';
  vertexProjectInput.className = 'wk-input';
  vertexProjectInput.setAttribute('autocorrect', 'off');
  vertexProjectInput.setAttribute('autocapitalize', 'none');
  vertexProjectInput.spellcheck = false;
  vertexProjectField.append(vertexProjectLabel, vertexProjectInput);

  const vertexRegionField = doc.createElement('div');
  vertexRegionField.className = 'wk-field';
  const vertexRegionLabel = doc.createElement('label');
  vertexRegionLabel.className = 'wk-field-label';
  vertexRegionLabel.htmlFor = 'wk-vertex-region';
  const vertexRegionInput = doc.createElement('input');
  vertexRegionInput.id = 'wk-vertex-region';
  vertexRegionInput.name = 'vertexRegion';
  vertexRegionInput.type = 'text';
  vertexRegionInput.className = 'wk-input';
  vertexRegionInput.setAttribute('autocorrect', 'off');
  vertexRegionInput.setAttribute('autocapitalize', 'none');
  vertexRegionInput.spellcheck = false;
  vertexRegionField.append(vertexRegionLabel, vertexRegionInput);

  vertexPanel.append(vertexProjectField, vertexRegionField);
  section.appendChild(vertexPanel);

  // Chrome Built-in AI availability panel (shown when chromeBuiltin is selected)
  const builtinPanel = doc.createElement('div');
  builtinPanel.className = 'wk-banner wk-banner-info';
  builtinPanel.hidden = true;
  const builtinTitle = doc.createElement('p');
  builtinTitle.className = 'wk-field-label';
  const builtinDetails = doc.createElement('p');
  builtinDetails.className = 'wk-type-footnote';
  builtinPanel.append(builtinTitle, builtinDetails);
  section.appendChild(builtinPanel);

  // Consent status row
  const consentRow = doc.createElement('div');
  consentRow.className = 'wk-list-row';
  const consentTop = doc.createElement('div');
  consentTop.className = 'wk-list-row-top';
  const consentLabelEl = doc.createElement('span');
  consentLabelEl.className = 'wk-field-label';
  const consentBadge = doc.createElement('span');
  consentBadge.className = 'wk-seal';
  const resetConsentBtn = doc.createElement('button');
  resetConsentBtn.type = 'button';
  resetConsentBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
  resetConsentBtn.hidden = true;
  consentTop.append(consentLabelEl, consentBadge, resetConsentBtn);
  consentRow.appendChild(consentTop);
  section.appendChild(consentRow);

  // Actions row: Refresh models + Save settings + status message
  const actionsRow = doc.createElement('div');
  actionsRow.className = 'wk-actions-row';

  const refreshModelsBtn = doc.createElement('button');
  refreshModelsBtn.type = 'button';
  refreshModelsBtn.className = 'wk-btn wk-btn-secondary';

  const saveBtn = doc.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'wk-btn wk-btn-primary';
  saveBtn.setAttribute('data-testid', 'save-settings-btn');

  const saveStatus = doc.createElement('span');
  saveStatus.className = 'wk-inline-status';
  saveStatus.setAttribute('role', 'status');
  saveStatus.setAttribute('aria-live', 'polite');

  actionsRow.append(refreshModelsBtn, saveBtn, saveStatus);
  section.appendChild(actionsRow);

  // Models fetch alert + discovered models list
  // What Refresh is doing or found: "Loading models…", then the count or "No models found." (failures go to the alert below).
  const modelsStatusEl = doc.createElement('p');
  modelsStatusEl.className = 'wk-field-hint';
  modelsStatusEl.setAttribute('role', 'status');
  modelsStatusEl.setAttribute('data-testid', 'models-refresh-status');
  modelsStatusEl.hidden = true;
  section.appendChild(modelsStatusEl);

  const modelsErrorEl = doc.createElement('p');
  modelsErrorEl.className = 'wk-field-error';
  modelsErrorEl.setAttribute('role', 'alert');
  modelsErrorEl.dataset.tone = 'error';
  modelsErrorEl.hidden = true;
  section.appendChild(modelsErrorEl);

  const discoveredContainer = doc.createElement('div');
  discoveredContainer.className = 'wk-field';
  discoveredContainer.hidden = true;
  const discoveredHeading = doc.createElement('p');
  discoveredHeading.className = 'wk-settings-legend';
  const discoveredList = doc.createElement('ul');
  discoveredList.className = 'wk-list';
  discoveredContainer.append(discoveredHeading, discoveredList);
  section.appendChild(discoveredContainer);

  let selectedProvider: ProviderId = 'openai';
  let keyVisible = false;
  let baseUrlDirty = false;
  let vertexDirty = false;
  let builtinStatus: BuiltInAIStatus | null = null;
  let builtinProbeSeq = 0;
  let favoriteOpSeq = 0;
  // Model-list checks made in this Settings session; nothing is fetched just because Settings opened.
  const checks = new Map<ProviderId, ProviderCheck>();

  const setBaseUrlErrorVisible = (invalid: boolean): void => {
    if (invalid) {
      const message = t('settings.providers.baseUrlInvalid');
      baseUrlInput.setAttribute('aria-invalid', 'true');
      baseUrlInput.setCustomValidity(message);
      baseUrlError.textContent = message;
      baseUrlError.hidden = false;
    } else {
      baseUrlInput.removeAttribute('aria-invalid');
      baseUrlInput.setCustomValidity('');
      baseUrlError.textContent = '';
      baseUrlError.hidden = true;
    }
  };

  const SEALS = {
    connected: ['wk-seal-jade', 'settings.providers.statusConnected'],
    unchecked: ['', 'settings.providers.statusUnchecked'],
    consent: ['wk-seal-gold', 'settings.providers.statusConsent'],
    error: ['wk-seal-danger', 'settings.providers.statusError'],
    notAdded: ['wk-seal-muted', 'settings.providers.statusNotAdded']
  } as const;

  const actionButton = (action: string, label: string, aria: string, danger = false): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = `wk-btn ${danger ? 'wk-btn-danger' : 'wk-btn-secondary'} wk-btn-sm`;
    btn.dataset.action = action;
    btn.setAttribute('data-testid', `provider-${action}`);
    btn.textContent = label;
    btn.setAttribute('aria-label', aria);
    return btn;
  };

  const renderRadios = (): void => {
    const cfg = ctx.getConfig();
    for (const [pid, { row, seal, reason, actions }] of radioRows) {
      const meta = PROVIDER_DEFAULTS[pid];
      const status = providerStatus(pid, cfg, checks.get(pid), builtinStatus?.languageModel ?? null);
      const [tone, key] = SEALS[status.kind];
      seal.className = `wk-seal ${tone}`.trim();
      seal.textContent = t(meta.isBuiltIn && status.kind === 'notAdded' ? 'settings.providers.statusUnavailable' : key);
      reason.textContent = status.kind === 'error' ? status.reason : '';
      reason.hidden = status.kind !== 'error';
      row.setAttribute('aria-checked', pid === selectedProvider ? 'true' : 'false');
      row.tabIndex = pid === selectedProvider ? 0 : -1;
      const provider = meta.displayName;
      if (meta.isBuiltIn) {
        actions.replaceChildren();
      } else if (isProviderAdded(pid, cfg)) {
        // Remove says what goes (a removed key can't be restored); each name starts with its visible text.
        const server = meta.isLocalServer;
        actions.replaceChildren(
          actionButton('edit', t('common.edit'), t('settings.providers.editProvider', { provider })),
          actionButton(
            'remove',
            t(server ? 'settings.providers.removeServer' : 'settings.providers.removeKey'),
            t(server ? 'settings.providers.removeServerFor' : 'settings.providers.removeKeyFor', { provider }),
            true
          )
        );
      } else {
        const server = meta.isLocalServer;
        actions.replaceChildren(
          actionButton(
            'add-key',
            t(server ? 'settings.providers.addServer' : 'settings.providers.addKey'),
            t(server ? 'settings.providers.addServerFor' : 'settings.providers.addKeyFor', { provider })
          )
        );
      }
    }
    ctx.notifyProvidersChanged();
  };

  const usableProviders = (): ProviderId[] =>
    PROVIDER_IDS.filter(pid => {
      const kind = providerStatus(pid, ctx.getConfig(), checks.get(pid), builtinStatus?.languageModel ?? null).kind;
      return kind !== 'notAdded' && kind !== 'error';
    });

  const runCheck = async (pid: ProviderId): Promise<void> => {
    const res = await ctx.sendMessage<ModelCatalogResult>('listModels', { providerId: pid });
    const check = checkFromCatalog(res);
    if (check) {
      checks.set(pid, check);
    }
    if (check?.ok && res.success) {
      ctx.notifyModelsDiscovered(pid, res.data.models);
    }
    renderRadios();
  };

  const removeProvider = async (pid: ProviderId): Promise<void> => {
    const secret = PROVIDER_DEFAULTS[pid].isLocalServer ? { baseUrl: '' } : { apiKey: '' };
    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateLocalSecrets', { providerId: pid, secret });
    if (!res.success || !res.data) {
      ctx.announceAlert(!res.success && res.error ? res.error : t('settings.providers.saveError'));
      return;
    }
    checks.delete(pid);
    ctx.setConfig(res.data);
    if (pid === selectedProvider) {
      syncSelectedProviderFields(res.data);
    }
    renderRadios();
    ctx.announceStatus(t('settings.providers.removed', { provider: PROVIDER_DEFAULTS[pid].displayName }));
  };

  const renderBuiltinStatus = (): void => {
    renderRadios();
    builtinTitle.textContent = t('settings.models.builtinStatus');
    if (!builtinStatus) {
      builtinDetails.textContent = t('common.loading');
      return;
    }
    const sumText = `${t('settings.models.builtinSummarizer')}: ${builtinAvailabilityLabel(builtinStatus.summarizer)}`;
    const lmText = `${t('settings.models.builtinLanguageModel')}: ${builtinAvailabilityLabel(builtinStatus.languageModel)}`;
    builtinDetails.textContent = `${sumText} · ${lmText}`;
  };

  const probeBuiltinInDocument = async (): Promise<void> => {
    const seq = ++builtinProbeSeq;
    builtinStatus = null;
    renderBuiltinStatus();
    try {
      const status = await checkBuiltInAvailability();
      if (seq !== builtinProbeSeq) {
        return;
      }
      builtinStatus = status;
    } catch {
      if (seq !== builtinProbeSeq) {
        return;
      }
      builtinStatus = { summarizer: 'unavailable', languageModel: 'unavailable' };
    }
    renderBuiltinStatus();
  };

  const renderConsentStatus = (): void => {
    const cfg = ctx.getConfig();
    const savedBaseUrl = cfg.providers[selectedProvider]?.baseUrl;
    const status = evaluateProviderConsent(selectedProvider, cfg.consent, savedBaseUrl);
    consentLabelEl.textContent = t('settings.providers.consentStatus');
    if (status === 'not_needed') {
      consentBadge.className = 'wk-seal';
      consentBadge.textContent = t('settings.providers.consentNotNeeded');
      resetConsentBtn.hidden = true;
    } else if (status === 'allowed') {
      consentBadge.className = 'wk-seal wk-seal-gold';
      consentBadge.textContent = t('settings.providers.consentAllowed');
      resetConsentBtn.hidden = false;
    } else if (status === 'declined') {
      consentBadge.className = 'wk-seal wk-seal-danger';
      consentBadge.textContent = t('settings.providers.consentDeclined');
      resetConsentBtn.hidden = true;
    } else {
      consentBadge.className = 'wk-seal';
      consentBadge.textContent = t('settings.providers.consentNotAsked');
      resetConsentBtn.hidden = true;
    }
  };

  const renderDiscoveredModels = (): void => {
    const models = ctx.getDiscoveredModels(selectedProvider);
    if (models.length === 0) {
      discoveredContainer.hidden = true;
      discoveredList.replaceChildren();
      return;
    }

    const favorites = ctx.getConfig().roles.favorites;
    const frag = doc.createDocumentFragment();
    for (const model of models) {
      const li = doc.createElement('li');
      li.className = 'wk-list-row';
      const top = doc.createElement('div');
      top.className = 'wk-list-row-top';

      const nameEl = doc.createElement('span');
      nameEl.className = 'wk-list-row-title wk-type-code';
      nameEl.textContent = model.id;

      const isFav = favorites.some(f => f.providerId === selectedProvider && f.modelId === model.id);
      const favBtn = doc.createElement('button');
      favBtn.type = 'button';
      favBtn.className = isFav ? 'wk-btn wk-btn-primary wk-btn-sm' : 'wk-btn wk-btn-secondary wk-btn-sm';
      favBtn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
      const favLabel = isFav
        ? t('settings.models.unfavoriteModel', { model: model.id })
        : t('settings.models.favoriteModel', { model: model.id });
      favBtn.setAttribute('aria-label', favLabel);
      favBtn.textContent = favLabel;
      favBtn.addEventListener('click', () => {
        void toggleFavorite(selectedProvider, model.id);
      });

      top.append(nameEl, favBtn);
      li.appendChild(top);
      frag.appendChild(li);
    }

    discoveredList.replaceChildren(frag);
    discoveredContainer.hidden = false;
  };

  const toggleFavorite = async (providerId: ProviderId, modelId: string): Promise<void> => {
    const opSeq = ++favoriteOpSeq;
    const prevConfig = ctx.getConfig();
    const exists = prevConfig.roles.favorites.some(f => f.providerId === providerId && f.modelId === modelId);
    const nextFavorites = exists
      ? prevConfig.roles.favorites.filter(f => !(f.providerId === providerId && f.modelId === modelId))
      : [...prevConfig.roles.favorites, { providerId, modelId }];

    const optimisticConfig: PublicConfigSnapshot = {
      ...prevConfig,
      roles: { ...prevConfig.roles, favorites: nextFavorites }
    };
    ctx.setConfig(optimisticConfig);
    renderDiscoveredModels();
    ctx.notifyFavoritesChanged();

    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', {
      roles: optimisticConfig.roles
    });
    if (opSeq !== favoriteOpSeq) {
      return;
    }
    if (res.success && res.data) {
      ctx.setConfig(res.data);
      renderDiscoveredModels();
      ctx.notifyFavoritesChanged();
    } else {
      ctx.setConfig(prevConfig);
      renderDiscoveredModels();
      ctx.notifyFavoritesChanged();
      ctx.announceAlert(!res.success && res.error ? res.error : t('settings.providers.saveError'));
    }
  };

  const syncSelectedProviderFields = (config: PublicConfigSnapshot): void => {
    const meta = PROVIDER_DEFAULTS[selectedProvider];
    const saved = config.providers[selectedProvider];

    // Reset password visibility & key input so switching providers never leaks keys across providers.
    keyVisible = false;
    apiKeyInput.type = 'password';
    apiKeyInput.value = '';
    toggleKeyBtn.setAttribute('aria-pressed', 'false');
    toggleKeyBtn.textContent = t('settings.providers.showKey');

    const isBuiltIn = meta.isBuiltIn;
    apiKeyField.hidden = isBuiltIn;
    baseUrlField.hidden = isBuiltIn;
    vertexPanel.hidden = selectedProvider !== 'vertexai';
    builtinPanel.hidden = !isBuiltIn;

    const hasSavedKey = Boolean(saved?.hasApiKey);
    clearKeyBtn.hidden = !hasSavedKey;
    apiKeyStatusHint.textContent = hasSavedKey ? t('settings.providers.keySaved') : t('settings.providers.keyNotSet');

    baseUrlInput.value = saved?.baseUrl ?? '';
    baseUrlInput.placeholder = meta.defaultBaseUrl;
    baseUrlDirty = false;
    setBaseUrlErrorVisible(false);

    vertexProjectInput.value = saved?.vertexProject ?? '';
    vertexRegionInput.value = saved?.vertexRegion ?? '';
    vertexDirty = false;

    modelsErrorEl.hidden = true;
    modelsErrorEl.textContent = '';
    modelsStatusEl.hidden = true;

    renderConsentStatus();
    renderDiscoveredModels();
    renderRadios();

    if (isBuiltIn) {
      void probeBuiltinInDocument();
    }
  };

  const selectProvider = (next: string): void => {
    if (!isProviderId(next)) {
      return;
    }
    providerSelect.value = next;
    selectedProvider = next;
    syncSelectedProviderFields(ctx.getConfig());
  };
  providerSelect.addEventListener('change', () => selectProvider(providerSelect.value));

  const chooseProvider = (pid: ProviderId): void => {
    selectProvider(pid);
    radioRows.get(pid)?.row.focus();
  };
  radioList.addEventListener('click', event => {
    const target = event.target as Element;
    const pid = target.closest<HTMLElement>('[data-provider-id]')?.dataset.providerId;
    if (!pid || !isProviderId(pid)) {
      return;
    }
    const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
    if (action === 'remove') {
      void removeProvider(pid);
      return;
    }
    chooseProvider(pid);
    if (action) {
      (PROVIDER_DEFAULTS[pid].isLocalServer ? baseUrlInput : apiKeyInput).focus();
    }
  });
  radioList.addEventListener('keydown', event => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (step === undefined || (event.target as Element).getAttribute('role') !== 'radio') {
      return;
    }
    event.preventDefault();
    const i = PROVIDER_IDS.indexOf(selectedProvider);
    chooseProvider(PROVIDER_IDS[(i + step + PROVIDER_IDS.length) % PROVIDER_IDS.length] as ProviderId);
  });

  toggleKeyBtn.addEventListener('click', () => {
    keyVisible = !keyVisible;
    apiKeyInput.type = keyVisible ? 'text' : 'password';
    toggleKeyBtn.setAttribute('aria-pressed', keyVisible ? 'true' : 'false');
    toggleKeyBtn.textContent = keyVisible ? t('settings.providers.hideKey') : t('settings.providers.showKey');
  });

  clearKeyBtn.addEventListener('click', () => {
    void (async () => {
      const res = await ctx.sendMessage<PublicConfigSnapshot>('updateLocalSecrets', {
        providerId: selectedProvider,
        secret: { apiKey: '' }
      });
      if (res.success && res.data) {
        checks.delete(selectedProvider);
        ctx.setConfig(res.data);
        syncSelectedProviderFields(res.data);
        ctx.announceStatus(t('settings.providers.keyNotSet'));
      }
    })();
  });

  baseUrlInput.addEventListener('input', () => {
    baseUrlDirty = true;
    if (validateHttpBaseUrl(baseUrlInput.value).valid) {
      setBaseUrlErrorVisible(false);
    } else {
      baseUrlInput.setCustomValidity(t('settings.providers.baseUrlInvalid'));
    }
  });

  baseUrlInput.addEventListener('blur', () => {
    const check = validateHttpBaseUrl(baseUrlInput.value);
    setBaseUrlErrorVisible(!check.valid);
  });

  vertexProjectInput.addEventListener('input', () => {
    vertexDirty = true;
  });

  vertexRegionInput.addEventListener('input', () => {
    vertexDirty = true;
  });

  resetConsentBtn.addEventListener('click', () => {
    void (async () => {
      const res = await ctx.sendMessage<{ consent: PublicConfigSnapshot['consent'] }>('updateConsent', {
        providerId: selectedProvider,
        status: 'declined'
      });
      if (res.success && res.data?.consent) {
        const cfg = ctx.getConfig();
        ctx.setConfig({ ...cfg, consent: res.data.consent });
        renderConsentStatus();
      }
    })();
  });

  refreshModelsBtn.addEventListener('click', () => {
    void (async () => {
      const providerId = selectedProvider;
      modelsErrorEl.hidden = true;
      modelsErrorEl.textContent = '';
      modelsStatusEl.hidden = true;

      if (providerId === 'chromeBuiltin') {
        await probeBuiltinInDocument();
      }

      const baseCheck = validateHttpBaseUrl(baseUrlInput.value);
      if (!baseCheck.valid) {
        setBaseUrlErrorVisible(true);
        baseUrlInput.focus();
        return;
      }

      // A key typed but not saved yet is the one to check; otherwise the background uses the saved key.
      const typedKey = apiKeyInput.value.trim();
      const typedBase = baseCheck.normalized ? { baseUrl: baseCheck.normalized } : {};
      const credentials = typedKey
        ? { apiKey: typedKey, ...typedBase }
        : PROVIDER_DEFAULTS[providerId].isLocalServer && baseUrlDirty
          ? typedBase
          : undefined;

      refreshModelsBtn.disabled = true;
      discoveredList.replaceChildren(createSkeleton(doc, 'li'));
      discoveredList.setAttribute('aria-busy', 'true');
      discoveredContainer.hidden = false;
      modelsStatusEl.textContent = t('settings.providers.modelsLoading');
      modelsStatusEl.hidden = false;
      try {
        const res = await ctx.sendMessage<ModelCatalogResult>('listModels', {
          providerId,
          forceRefresh: true,
          ...(credentials ? { credentials } : {})
        });
        modelsStatusEl.hidden = true;
        // Only a check of the saved key or server says anything about the row's status.
        const checksSaved = !credentials;
        if (!res.success) {
          if (checksSaved) {
            checks.set(providerId, { ok: false, reason: res.error });
          }
          modelsErrorEl.textContent = `${t('settings.providers.modelsFetchError')} ${res.error}`;
          modelsErrorEl.hidden = false;
          ctx.announceAlert(modelsErrorEl.textContent);
          return;
        }
        const data = res.data;
        const check = checkFromCatalog(res);
        if (check && checksSaved) {
          checks.set(providerId, check);
        }
        const models: readonly ModelInfo[] = Array.isArray(data?.models) ? data.models : [];
        if (data?.error) {
          modelsErrorEl.textContent = `${t('settings.providers.modelsFetchError')} ${data.error}`;
          modelsErrorEl.hidden = false;
          ctx.announceAlert(modelsErrorEl.textContent);
        } else {
          modelsStatusEl.textContent =
            models.length > 0 ? tn('settings.providers.modelsFound', models.length) : t('settings.providers.modelsNone');
          modelsStatusEl.hidden = false;
        }
        ctx.notifyModelsDiscovered(providerId, models);
      } finally {
        refreshModelsBtn.disabled = false;
        discoveredList.removeAttribute('aria-busy');
        renderDiscoveredModels();
        renderRadios();
      }
    })();
  });

  saveBtn.addEventListener('click', () => {
    void ctx.saveAllSettings();
  });

  const validateAndReadSecretEdit = (): ProviderSecretEditPlan => {
    const pid = selectedProvider;
    const meta = PROVIDER_DEFAULTS[pid];
    if (meta.isBuiltIn) {
      return { valid: true, providerId: pid, secretPatch: null };
    }

    const baseCheck = validateHttpBaseUrl(baseUrlInput.value);
    if (!baseCheck.valid) {
      setBaseUrlErrorVisible(true);
      baseUrlInput.focus();
      ctx.announceAlert(t('settings.providers.baseUrlInvalid'));
      return { valid: false, providerId: pid, secretPatch: null };
    }
    setBaseUrlErrorVisible(false);

    const saved = ctx.getConfig().providers[pid];
    const patch: ProviderSecrets = {};
    let hasEdit = false;

    const trimmedKey = apiKeyInput.value.trim();
    if (trimmedKey.length > 0) {
      patch.apiKey = trimmedKey;
      hasEdit = true;
    }

    const savedBase = saved?.baseUrl ?? '';
    if (baseUrlDirty || baseCheck.normalized !== savedBase) {
      patch.baseUrl = baseCheck.normalized;
      hasEdit = true;
    }

    if (pid === 'vertexai') {
      const nextProject = vertexProjectInput.value.trim();
      const nextRegion = vertexRegionInput.value.trim();
      if (vertexDirty || nextProject !== (saved?.vertexProject ?? '') || nextRegion !== (saved?.vertexRegion ?? '')) {
        patch.vertexProject = nextProject;
        patch.vertexRegion = nextRegion;
        hasEdit = true;
      }
    }

    return { valid: true, providerId: pid, secretPatch: hasEdit ? patch : null };
  };

  const markSavedFeedback = (ok: boolean, detail?: string, receipt?: SavedProviderSecretReceipt): void => {
    if (ok) {
      const sameProvider = !receipt || selectedProvider === receipt.providerId;
      if (sameProvider) {
        if (!receipt || receipt.baseUrl === undefined || baseUrlInput.value.trim() === receipt.baseUrl) {
          baseUrlDirty = false;
        }
        vertexDirty = false;
        // Never wipe an API key typed for a different provider or edited after Save was clicked.
        if (!receipt || (receipt.apiKey !== undefined && apiKeyInput.value.trim() === receipt.apiKey)) {
          apiKeyInput.value = '';
        }
      }
      const hasSavedKey = Boolean(ctx.getConfig().providers[selectedProvider]?.hasApiKey);
      clearKeyBtn.hidden = !hasSavedKey;
      apiKeyStatusHint.textContent = hasSavedKey ? t('settings.providers.keySaved') : t('settings.providers.keyNotSet');
      // A new key or server is checked once by listing its models, only where requests are allowed.
      const savedPid = receipt?.providerId;
      if (savedPid && (receipt.apiKey !== undefined || receipt.baseUrl !== undefined)) {
        checks.delete(savedPid);
        const cfg = ctx.getConfig();
        const consent = evaluateProviderConsent(savedPid, cfg.consent, cfg.providers[savedPid]?.baseUrl);
        if (isProviderAdded(savedPid, cfg) && permitsProviderRequests(consent)) {
          void runCheck(savedPid);
        }
      }
      renderRadios();
      saveStatus.dataset.state = 'success';
      saveStatus.textContent = t('settings.providers.saved');
      ctx.announceStatus(t('settings.providers.saved'));
    } else {
      saveStatus.dataset.state = 'error';
      saveStatus.textContent = detail || t('settings.providers.saveError');
      ctx.announceAlert(saveStatus.textContent);
    }
  };

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.providers');
    providerLabel.textContent = t('settings.providers.select');
    apiKeyLabel.textContent = t('settings.providers.apiKey');
    apiKeyInput.placeholder = t('settings.providers.apiKeyPlaceholder');
    toggleKeyBtn.textContent = keyVisible ? t('settings.providers.hideKey') : t('settings.providers.showKey');
    clearKeyBtn.textContent = t('settings.providers.clearKey');
    baseUrlLabel.textContent = t('settings.providers.baseUrl');
    if (!baseUrlError.hidden) {
      const message = t('settings.providers.baseUrlInvalid');
      baseUrlError.textContent = message;
      baseUrlInput.setCustomValidity(message);
    }
    vertexProjectLabel.textContent = t('settings.providers.vertexProject');
    vertexRegionLabel.textContent = t('settings.providers.vertexRegion');
    refreshModelsBtn.textContent = t('settings.providers.refreshModels');
    resetConsentBtn.textContent = t('settings.providers.resetConsent');
    saveBtn.textContent = t('settings.providers.save');
    discoveredHeading.textContent = t('settings.providers.modelsHeading');

    const hasSavedKey = Boolean(ctx.getConfig().providers[selectedProvider]?.hasApiKey);
    apiKeyStatusHint.textContent = hasSavedKey ? t('settings.providers.keySaved') : t('settings.providers.keyNotSet');
    renderConsentStatus();
    renderBuiltinStatus();
    renderDiscoveredModels();
  };

  const hydrate = (config: PublicConfigSnapshot): void => {
    syncSelectedProviderFields(config);
    // The built-in AI row needs its availability even when another provider is selected.
    if (!PROVIDER_DEFAULTS[selectedProvider].isBuiltIn) {
      void probeBuiltinInDocument();
    }
  };

  updateLabels();

  return {
    id: 'providers',
    element: section,
    hydrate,
    updateLabels,
    validateAndReadSecretEdit,
    markSavedFeedback,
    refreshDiscoveredFavorites() {
      renderDiscoveredModels();
    },
    usableProviders,
    edit(pid) {
      if (!pid) {
        radioRows.get(selectedProvider)?.row.focus();
        return;
      }
      chooseProvider(pid);
      (PROVIDER_DEFAULTS[pid].isLocalServer ? baseUrlInput : apiKeyInput).focus();
    }
  };
}
