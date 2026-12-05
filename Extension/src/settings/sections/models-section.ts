// Section 1: Models (`id="section-models"`, `data-section="models"`).
// Placed BEFORE Providers in DOM so first provider/model labels resolve to Agent role controls.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { getCuratedModels, pickDefaultModel } from '@/services/ai/model-catalog';
import { t } from '@/shared/locales/i18n';
import type { FavoriteModel, ModelRole, ModelSelection, ProviderId, PublicConfigSnapshot, SyncRolesConfig } from '@/shared/types';
import { PROVIDER_DEFAULTS, PROVIDER_IDS } from '@/shared/types';
import type { SettingsContext, SettingsSectionHandle } from '../types';
import { mountRoleInstructionsField, type RoleInstructionsField } from './role-instructions-field';

export interface ModelsSectionHandle extends SettingsSectionHandle {
  readRolesPatch(): SyncRolesConfig;
  refreshModelLists(): void;
  syncFavoritesFromConfig(): void;
  refreshProviders(): void;
}

function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

export function createModelsSection(ctx: SettingsContext): ModelsSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-models';
  section.dataset.section = 'models';
  section.className = 'wk-settings-section';

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-models';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  // No connected provider: say so, with one way to add one.
  const emptyState = doc.createElement('div');
  emptyState.className = 'wk-banner wk-banner-info';
  emptyState.setAttribute('data-testid', 'models-empty');
  emptyState.hidden = true;
  const emptyText = doc.createElement('p');
  const addProviderBtn = doc.createElement('button');
  addProviderBtn.type = 'button';
  addProviderBtn.className = 'wk-btn wk-btn-primary wk-btn-sm';
  addProviderBtn.addEventListener('click', () => ctx.openProvider(null));
  emptyState.append(emptyText, addProviderBtn);
  section.appendChild(emptyState);

  const rolesGrid = doc.createElement('div');
  rolesGrid.className = 'wk-field-grid';

  const instructionFields: RoleInstructionsField[] = [];
  // Helper to create a labeled provider select + labeled model text input with datalist
  const buildRoleRow = (opts: { role: string; providerIdAttr: string; modelIdAttr: string; datalistId: string; allowEmpty: boolean }) => {
    const providerField = doc.createElement('div');
    providerField.className = 'wk-field';
    const providerLabel = doc.createElement('label');
    providerLabel.className = 'wk-field-label';
    providerLabel.htmlFor = opts.providerIdAttr;
    const providerSelect = doc.createElement('select');
    providerSelect.id = opts.providerIdAttr;
    providerSelect.name = opts.providerIdAttr;
    providerSelect.className = 'wk-select';

    let emptyOption: HTMLOptionElement | null = null;
    if (opts.allowEmpty) {
      emptyOption = doc.createElement('option');
      emptyOption.value = '';
      providerSelect.appendChild(emptyOption);
    }
    // Shown when the role's provider is not connected: what is wrong, and a button that fixes it.
    const notice = doc.createElement('div');
    notice.className = 'wk-field-error wk-model-unavailable';
    notice.setAttribute('data-testid', 'model-role-unavailable');
    notice.setAttribute('role', 'status');
    notice.dataset.role = opts.role;
    notice.hidden = true;
    providerField.append(providerLabel, providerSelect, notice);

    const modelField = doc.createElement('div');
    modelField.className = 'wk-field';
    const modelLabel = doc.createElement('label');
    modelLabel.className = 'wk-field-label';
    modelLabel.htmlFor = opts.modelIdAttr;
    const modelInput = doc.createElement('input');
    modelInput.type = 'text';
    modelInput.id = opts.modelIdAttr;
    modelInput.name = opts.modelIdAttr;
    modelInput.className = 'wk-input';
    modelInput.setAttribute('list', opts.datalistId);
    modelInput.setAttribute('autocorrect', 'off');
    modelInput.setAttribute('autocapitalize', 'none');
    modelInput.spellcheck = false;

    const datalist = doc.createElement('datalist');
    datalist.id = opts.datalistId;

    modelField.append(modelLabel, modelInput, datalist);
    rolesGrid.append(providerField, modelField);
    instructionFields.push(mountRoleInstructionsField(ctx, rolesGrid, opts.role as ModelRole));

    return { providerLabel, providerSelect, emptyOption, modelLabel, modelInput, datalist, notice };
  };

  const agentRow = buildRoleRow({
    role: 'agent',
    providerIdAttr: 'wk-agent-provider',
    modelIdAttr: 'wk-agent-model',
    datalistId: 'wk-agent-models',
    allowEmpty: true
  });

  const summaryRow = buildRoleRow({
    role: 'summary',
    providerIdAttr: 'wk-summary-provider',
    modelIdAttr: 'wk-summary-model',
    datalistId: 'wk-summary-models',
    allowEmpty: false
  });

  const scriptsRow = buildRoleRow({
    role: 'scripts',
    providerIdAttr: 'wk-scripts-provider',
    modelIdAttr: 'wk-scripts-model',
    datalistId: 'wk-scripts-models',
    allowEmpty: true
  });

  section.appendChild(rolesGrid);

  // Favorites subsection
  const favFieldset = doc.createElement('fieldset');
  favFieldset.className = 'wk-settings-fieldset';
  const favLegend = doc.createElement('legend');
  favLegend.className = 'wk-settings-legend';
  const favList = doc.createElement('ul');
  favList.className = 'wk-list';
  favFieldset.append(favLegend, favList);
  section.appendChild(favFieldset);

  // Custom models subsection
  const customFieldset = doc.createElement('fieldset');
  customFieldset.className = 'wk-settings-fieldset';
  const customLegend = doc.createElement('legend');
  customLegend.className = 'wk-settings-legend';

  const addCustomRow = doc.createElement('div');
  addCustomRow.className = 'wk-input-row';

  const customProviderSelect = doc.createElement('select');
  customProviderSelect.id = 'wk-custom-model-provider';
  customProviderSelect.name = 'customModelProvider';
  customProviderSelect.className = 'wk-select';

  const customModelInput = doc.createElement('input');
  customModelInput.type = 'text';
  customModelInput.id = 'wk-custom-model-id';
  customModelInput.name = 'customModelId';
  customModelInput.className = 'wk-input';
  customModelInput.setAttribute('autocorrect', 'off');
  customModelInput.setAttribute('autocapitalize', 'none');
  customModelInput.spellcheck = false;

  const addCustomBtn = doc.createElement('button');
  addCustomBtn.type = 'button';
  addCustomBtn.className = 'wk-btn wk-btn-secondary';

  addCustomRow.append(customProviderSelect, customModelInput, addCustomBtn);

  const customList = doc.createElement('ul');
  customList.className = 'wk-list';
  customFieldset.append(customLegend, addCustomRow, customList);
  section.appendChild(customFieldset);

  type RoleRow = ReturnType<typeof buildRoleRow>;
  const roleRows: readonly RoleRow[] = [agentRow, summaryRow, scriptsRow];

  const providerOption = (pid: ProviderId, usable: readonly ProviderId[]): HTMLOptionElement => {
    const opt = doc.createElement('option');
    opt.value = pid;
    const provider = PROVIDER_DEFAULTS[pid].displayName;
    opt.textContent = usable.includes(pid) ? provider : t('settings.models.unavailableOption', { provider });
    return opt;
  };

  // Only connected providers; a saved choice on another provider stays selectable, marked, so it is never lost silently.
  const fillProviderOptions = (select: HTMLSelectElement, emptyOption: HTMLOptionElement | null, wanted: string): void => {
    const usable = ctx.getUsableProviders();
    const opts = usable.map(pid => providerOption(pid, usable));
    if (isProviderId(wanted) && !usable.includes(wanted)) {
      opts.push(providerOption(wanted, usable));
    }
    select.replaceChildren(...(emptyOption ? [emptyOption] : []), ...opts);
    select.value = wanted;
  };

  const renderNotice = (row: RoleRow): void => {
    const pid = row.providerSelect.value;
    const unavailable = isProviderId(pid) && !ctx.getUsableProviders().includes(pid);
    row.notice.hidden = !unavailable;
    if (!unavailable) {
      row.notice.replaceChildren();
      return;
    }
    const provider = PROVIDER_DEFAULTS[pid].displayName;
    const text = doc.createElement('span');
    text.textContent = t('settings.models.unavailable', { provider });
    const fix = doc.createElement('button');
    fix.type = 'button';
    fix.className = 'wk-btn wk-btn-secondary wk-btn-sm';
    // Built-in AI has no key to add: the fix is choosing another provider.
    const builtIn = PROVIDER_DEFAULTS[pid].isBuiltIn;
    fix.textContent = builtIn ? t('settings.models.chooseAnother') : t('settings.models.fixProvider', { provider });
    fix.addEventListener('click', () => (builtIn ? row.providerSelect.focus() : ctx.openProvider(pid)));
    row.notice.replaceChildren(text, fix);
  };

  const refreshProviders = (): void => {
    for (const row of roleRows) {
      fillProviderOptions(row.providerSelect, row.emptyOption, row.providerSelect.value);
      renderNotice(row);
    }
    // Custom models are added for a connected provider only; with none, there is nothing to add to.
    const usable = ctx.getUsableProviders();
    const custom = customProviderSelect.value;
    fillProviderOptions(customProviderSelect, null, isProviderId(custom) && usable.includes(custom) ? custom : (usable[0] ?? ''));
    customProviderSelect.disabled = addCustomBtn.disabled = usable.length === 0;
    emptyState.hidden = usable.length > 0;
  };

  let currentFavorites: FavoriteModel[] = [];
  let currentCustomModels: Partial<Record<ProviderId, string[]>> = {};

  const collectDatalistIds = (providerId: string): string[] => {
    if (!isProviderId(providerId)) {
      return [];
    }
    const seen = new Set<string>();
    const ordered: string[] = [];
    const add = (id: string): void => {
      const trimmed = id.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        ordered.push(trimmed);
      }
    };

    for (const fav of currentFavorites) {
      if (fav.providerId === providerId) {
        add(fav.modelId);
      }
    }
    const customForProvider = currentCustomModels[providerId];
    if (Array.isArray(customForProvider)) {
      for (const id of customForProvider) {
        add(id);
      }
    }
    for (const discovered of ctx.getDiscoveredModels(providerId)) {
      add(discovered.id);
    }
    for (const curated of getCuratedModels(providerId)) {
      add(curated.id);
    }
    return ordered;
  };

  const populateDatalist = (datalist: HTMLDataListElement, providerId: string): void => {
    const frag = doc.createDocumentFragment();
    for (const modelId of collectDatalistIds(providerId)) {
      const opt = doc.createElement('option');
      opt.value = modelId;
      frag.appendChild(opt);
    }
    datalist.replaceChildren(frag);
  };

  const refreshDatalists = (): void => {
    populateDatalist(agentRow.datalist, agentRow.providerSelect.value);
    populateDatalist(summaryRow.datalist, summaryRow.providerSelect.value);
    populateDatalist(scriptsRow.datalist, scriptsRow.providerSelect.value);
  };

  const readSelection = (providerSelect: HTMLSelectElement, modelInput: HTMLInputElement): ModelSelection | null => {
    const pid = providerSelect.value;
    if (!isProviderId(pid)) {
      return null;
    }
    const modelId = modelInput.value.trim() || pickDefaultModel(pid, ctx.getDiscoveredModels(pid));
    return modelId ? { providerId: pid, modelId } : null;
  };

  const readRolesPatch = (): SyncRolesConfig => {
    const summarySel = readSelection(summaryRow.providerSelect, summaryRow.modelInput) ?? ctx.getConfig().roles.summary;
    const agentSel = readSelection(agentRow.providerSelect, agentRow.modelInput);
    const scriptsSel = scriptsRow.providerSelect.value ? readSelection(scriptsRow.providerSelect, scriptsRow.modelInput) : null;

    const customCopy: Partial<Record<ProviderId, string[]>> = {};
    for (const pid of PROVIDER_IDS) {
      const list = currentCustomModels[pid];
      if (Array.isArray(list) && list.length > 0) {
        customCopy[pid] = [...list];
      }
    }

    return {
      agent: agentSel,
      summary: summarySel,
      scripts: scriptsSel,
      favorites: currentFavorites.map(f => ({ ...f })),
      customModels: customCopy
    };
  };

  const persistRolesImmediate = async (): Promise<void> => {
    const roles = readRolesPatch();
    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', { roles });
    if (res.success && res.data) {
      ctx.setConfig(res.data);
      currentFavorites = res.data.roles.favorites.map(f => ({ ...f }));
      currentCustomModels = { ...res.data.roles.customModels };
      renderFavorites();
      renderCustomModels();
      refreshDatalists();
      ctx.notifyFavoritesChanged();
    }
  };

  const renderFavorites = (): void => {
    const frag = doc.createDocumentFragment();
    if (currentFavorites.length === 0) {
      const li = doc.createElement('li');
      li.className = 'wk-field-hint';
      li.textContent = t('settings.models.noFavorites');
      frag.appendChild(li);
    } else {
      for (const fav of currentFavorites) {
        const li = doc.createElement('li');
        li.className = 'wk-list-row';
        const top = doc.createElement('div');
        top.className = 'wk-list-row-top';

        const title = doc.createElement('span');
        title.className = 'wk-list-row-title wk-type-code';
        title.textContent = `${PROVIDER_DEFAULTS[fav.providerId].displayName} · ${fav.modelId}`;

        const removeBtn = doc.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
        const removeLabel = t('settings.models.unfavoriteModel', { model: fav.modelId });
        removeBtn.setAttribute('aria-label', removeLabel);
        removeBtn.textContent = t('common.remove');
        removeBtn.addEventListener('click', () => {
          currentFavorites = currentFavorites.filter(item => !(item.providerId === fav.providerId && item.modelId === fav.modelId));
          void persistRolesImmediate();
        });

        top.append(title, removeBtn);
        li.appendChild(top);
        frag.appendChild(li);
      }
    }
    favList.replaceChildren(frag);
  };

  const renderCustomModels = (): void => {
    const frag = doc.createDocumentFragment();
    const entries: Array<{ providerId: ProviderId; modelId: string }> = [];
    for (const pid of PROVIDER_IDS) {
      const ids = currentCustomModels[pid];
      if (!Array.isArray(ids)) {
        continue;
      }
      for (const id of ids) {
        if (id.trim()) {
          entries.push({ providerId: pid, modelId: id.trim() });
        }
      }
    }

    if (entries.length === 0) {
      const li = doc.createElement('li');
      li.className = 'wk-field-hint';
      li.textContent = t('settings.models.noCustomModels');
      frag.appendChild(li);
    } else {
      for (const entry of entries) {
        const li = doc.createElement('li');
        li.className = 'wk-list-row';
        const top = doc.createElement('div');
        top.className = 'wk-list-row-top';

        const title = doc.createElement('span');
        title.className = 'wk-list-row-title wk-type-code';
        title.textContent = `${PROVIDER_DEFAULTS[entry.providerId].displayName} · ${entry.modelId}`;

        const removeBtn = doc.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
        removeBtn.setAttribute('aria-label', `${t('common.remove')} ${entry.modelId}`);
        removeBtn.textContent = t('common.remove');
        removeBtn.addEventListener('click', () => {
          const existing = currentCustomModels[entry.providerId] ?? [];
          const next = existing.filter(id => id !== entry.modelId);
          if (next.length > 0) {
            currentCustomModels = { ...currentCustomModels, [entry.providerId]: next };
          } else {
            const copy = { ...currentCustomModels };
            delete copy[entry.providerId];
            currentCustomModels = copy;
          }
          void persistRolesImmediate();
        });

        top.append(title, removeBtn);
        li.appendChild(top);
        frag.appendChild(li);
      }
    }
    customList.replaceChildren(frag);
  };

  agentRow.providerSelect.addEventListener('change', () => {
    const pid = agentRow.providerSelect.value;
    renderNotice(agentRow);
    populateDatalist(agentRow.datalist, pid);
    if (!pid) {
      agentRow.modelInput.value = '';
    } else if (isProviderId(pid) && !agentRow.modelInput.value.trim()) {
      agentRow.modelInput.value = pickDefaultModel(pid, ctx.getDiscoveredModels(pid)) ?? '';
    }
  });

  summaryRow.providerSelect.addEventListener('change', () => {
    const pid = summaryRow.providerSelect.value;
    renderNotice(summaryRow);
    populateDatalist(summaryRow.datalist, pid);
    if (isProviderId(pid) && !summaryRow.modelInput.value.trim()) {
      summaryRow.modelInput.value = pickDefaultModel(pid, ctx.getDiscoveredModels(pid)) ?? '';
    }
  });

  scriptsRow.providerSelect.addEventListener('change', () => {
    const pid = scriptsRow.providerSelect.value;
    renderNotice(scriptsRow);
    populateDatalist(scriptsRow.datalist, pid);
    if (!pid) {
      scriptsRow.modelInput.value = '';
    } else if (isProviderId(pid) && !scriptsRow.modelInput.value.trim()) {
      scriptsRow.modelInput.value = pickDefaultModel(pid, ctx.getDiscoveredModels(pid)) ?? '';
    }
  });

  addCustomBtn.addEventListener('click', () => {
    const pid = customProviderSelect.value;
    const modelId = customModelInput.value.trim();
    if (!isProviderId(pid) || !modelId) {
      return;
    }
    const existing = currentCustomModels[pid] ?? [];
    if (!existing.includes(modelId)) {
      currentCustomModels = { ...currentCustomModels, [pid]: [...existing, modelId] };
    }
    customModelInput.value = '';
    void persistRolesImmediate();
  });

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.models');
    agentRow.providerLabel.textContent = t('settings.models.agentProvider');
    agentRow.modelLabel.textContent = t('settings.models.agentModel');
    if (agentRow.emptyOption) {
      agentRow.emptyOption.textContent = t('settings.models.noneSelected');
    }

    summaryRow.providerLabel.textContent = t('settings.models.summaryProvider');
    summaryRow.modelLabel.textContent = t('settings.models.summaryModel');

    scriptsRow.providerLabel.textContent = t('settings.models.scriptsProvider');
    scriptsRow.modelLabel.textContent = t('settings.models.scriptsModel');
    if (scriptsRow.emptyOption) {
      scriptsRow.emptyOption.textContent = t('settings.models.sameAsSummaries');
    }

    emptyText.textContent = t('settings.models.noProvider');
    addProviderBtn.textContent = t('settings.models.addProvider');
    favLegend.textContent = t('settings.models.favorites');
    customLegend.textContent = t('settings.models.customModels');
    customProviderSelect.setAttribute('aria-label', t('settings.providers.select'));
    customModelInput.setAttribute('aria-label', t('settings.models.customModelPlaceholder'));
    customModelInput.placeholder = t('settings.models.customModelPlaceholder');
    addCustomBtn.textContent = t('settings.models.addCustomModel');

    renderFavorites();
    renderCustomModels();
    for (const field of instructionFields) field.updateLabels();
  };

  const hydrate = (config: PublicConfigSnapshot): void => {
    currentFavorites = config.roles.favorites.map(f => ({ ...f }));
    currentCustomModels = {};
    for (const pid of PROVIDER_IDS) {
      const list = config.roles.customModels[pid];
      if (Array.isArray(list) && list.length > 0) {
        currentCustomModels[pid] = [...list];
      }
    }

    fillProviderOptions(agentRow.providerSelect, agentRow.emptyOption, config.roles.agent?.providerId ?? '');
    agentRow.modelInput.value = config.roles.agent?.modelId ?? '';

    fillProviderOptions(summaryRow.providerSelect, summaryRow.emptyOption, config.roles.summary.providerId);
    summaryRow.modelInput.value = config.roles.summary.modelId;

    fillProviderOptions(scriptsRow.providerSelect, scriptsRow.emptyOption, config.roles.scripts?.providerId ?? '');
    scriptsRow.modelInput.value = config.roles.scripts?.modelId ?? '';
    refreshProviders();

    refreshDatalists();
    renderFavorites();
    renderCustomModels();
    for (const field of instructionFields) field.hydrate(config);
  };

  updateLabels();

  return {
    id: 'models',
    element: section,
    hydrate,
    updateLabels,
    readRolesPatch,
    refreshModelLists() {
      refreshDatalists();
    },
    refreshProviders,
    syncFavoritesFromConfig() {
      const latest = ctx.getConfig();
      currentFavorites = latest.roles.favorites.map(f => ({ ...f }));
      currentCustomModels = {};
      for (const pid of PROVIDER_IDS) {
        const list = latest.roles.customModels[pid];
        if (Array.isArray(list) && list.length > 0) {
          currentCustomModels[pid] = [...list];
        }
      }
      refreshDatalists();
      renderFavorites();
      renderCustomModels();
    }
  };
}
