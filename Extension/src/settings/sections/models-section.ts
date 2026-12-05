// Section 1: Models (`id="section-models"`, `data-section="models"`).
// Placed BEFORE Providers in DOM so first provider/model labels resolve to Agent role controls.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { getCuratedModels, type ModelCatalogResult, pickDefaultModel } from '@/services/ai/model-catalog';
import { t } from '@/shared/locales/i18n';
import { rolesFollowingAgent } from '@/shared/model-roles';
import type { FavoriteModel, ModelRole, ModelSelection, ProviderId, PublicConfigSnapshot, SyncRolesConfig } from '@/shared/types';
import { PROVIDER_DEFAULTS, PROVIDER_IDS } from '@/shared/types';
import { buildModelOptions, createModelPicker } from '../components/ModelPicker';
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

  const rolesWrap = doc.createElement('div');
  rolesWrap.className = 'wk-role-blocks';

  type RoleKey = ModelRole;
  const instructionFields: RoleInstructionsField[] = [];
  // One block per role: provider first, then its model. Summaries and Scripts fold to "Same as the agent model".
  const buildRoleRow = (role: RoleKey, opts: { providerIdAttr: string; modelIdAttr: string; allowEmpty: boolean }) => {
    const block = doc.createElement('div');
    block.className = 'wk-role-block';
    block.dataset.roleBlock = role;
    const fields = doc.createElement('div');
    fields.id = `wk-${role}-role-fields`;
    fields.className = 'wk-field-grid wk-role-fields';

    let fold: { title: HTMLElement; same: HTMLElement; toggle: HTMLButtonElement } | null = null;
    if (role !== 'agent') {
      const head = doc.createElement('div');
      head.className = 'wk-role-head';
      const copy = doc.createElement('div');
      copy.className = 'wk-switch-copy';
      const title = doc.createElement('h3');
      title.className = 'wk-role-title';
      const same = doc.createElement('p');
      same.className = 'wk-field-hint';
      same.setAttribute('data-testid', 'role-same');
      same.dataset.role = role;
      const toggle = doc.createElement('button');
      toggle.type = 'button';
      toggle.className = 'wk-btn wk-btn-secondary wk-btn-sm';
      toggle.setAttribute('data-testid', 'role-same-toggle');
      toggle.dataset.role = role;
      toggle.setAttribute('aria-controls', fields.id);
      copy.append(title, same);
      head.append(copy, toggle);
      block.appendChild(head);
      fold = { title, same, toggle };
    }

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
    notice.dataset.role = role;
    notice.hidden = true;
    providerField.append(providerLabel, providerSelect, notice);

    const modelField = doc.createElement('div');
    modelField.className = 'wk-field';
    const modelLabel = doc.createElement('label');
    modelLabel.className = 'wk-field-label';
    modelLabel.htmlFor = opts.modelIdAttr;
    const picker = createModelPicker(doc, {
      id: opts.modelIdAttr,
      onOpen: () => void loadModels(providerSelect.value),
      onChange: () => renderSame()
    });
    modelField.append(modelLabel, picker.root);
    fields.append(providerField, modelField);

    // Per-role instructions, outside the fold: they still apply when the role uses the agent's model.
    const instructionsSlot = doc.createElement('div');
    instructionsSlot.className = 'wk-role-instructions-slot';
    instructionsSlot.dataset.slot = 'role-instructions';
    block.append(fields, instructionsSlot);
    instructionFields.push(mountRoleInstructionsField(ctx, instructionsSlot, role));
    rolesWrap.appendChild(block);

    return {
      role,
      providerLabel,
      providerSelect,
      emptyOption,
      modelLabel,
      modelInput: picker.input,
      picker,
      notice,
      fields,
      fold,
      instructionsSlot,
      same: false
    };
  };

  const agentRow = buildRoleRow('agent', { providerIdAttr: 'wk-agent-provider', modelIdAttr: 'wk-agent-model', allowEmpty: true });
  const summaryRow = buildRoleRow('summary', { providerIdAttr: 'wk-summary-provider', modelIdAttr: 'wk-summary-model', allowEmpty: false });
  const scriptsRow = buildRoleRow('scripts', { providerIdAttr: 'wk-scripts-provider', modelIdAttr: 'wk-scripts-model', allowEmpty: false });

  section.appendChild(rolesWrap);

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
      renderPicker(row);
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

  const collectModelIds = (providerId: string, sources: 'saved' | 'listed'): string[] => {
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

    if (sources === 'saved') {
      for (const fav of currentFavorites) {
        if (fav.providerId === providerId) {
          add(fav.modelId);
        }
      }
      for (const id of currentCustomModels[providerId] ?? []) {
        add(id);
      }
      return ordered;
    }
    for (const discovered of ctx.getDiscoveredModels(providerId)) {
      add(discovered.id);
    }
    for (const curated of getCuratedModels(providerId)) {
      add(curated.id);
    }
    return ordered;
  };

  const isUsable = (pid: string): boolean => isProviderId(pid) && ctx.getUsableProviders().includes(pid);

  // The model field works only once a connected provider is chosen; otherwise it says what to do first.
  const renderPicker = (row: RoleRow): void => {
    const pid = row.providerSelect.value;
    const discovered = isProviderId(pid) ? ctx.getDiscoveredModels(pid) : [];
    row.picker.setOptions(
      buildModelOptions({
        saved: collectModelIds(pid, 'saved'),
        listed: collectModelIds(pid, 'listed'),
        recommended: isProviderId(pid) && discovered.length > 0 ? pickDefaultModel(pid, discovered) : null,
        current: row.picker.currentValue()
      })
    );
    const hint = !isProviderId(pid)
      ? t('settings.models.chooseProviderFirst')
      : isUsable(pid)
        ? ''
        : t('settings.models.connectToChoose', { provider: PROVIDER_DEFAULTS[pid].displayName });
    row.picker.setState({ enabled: isUsable(pid), hint, allowCustom: !(isProviderId(pid) && PROVIDER_DEFAULTS[pid].isBuiltIn) });
  };

  const refreshPickers = (): void => {
    for (const row of roleRows) {
      renderPicker(row);
    }
  };

  // Opening a picker fetches the provider's list once when Settings has none yet (it is cached by the service worker).
  const requestedLists = new Set<ProviderId>();
  const loadModels = async (pid: string): Promise<void> => {
    if (!isProviderId(pid) || !isUsable(pid) || requestedLists.has(pid) || ctx.getDiscoveredModels(pid).length > 0) {
      return;
    }
    requestedLists.add(pid);
    const rows = roleRows.filter(row => row.providerSelect.value === pid);
    for (const row of rows) row.picker.setLoading(true);
    const res = await ctx.sendMessage<ModelCatalogResult>('listModels', { providerId: pid });
    for (const row of rows) row.picker.setLoading(false);
    if (res.success && res.data?.models.length) {
      ctx.notifyModelsDiscovered(pid, res.data.models);
    }
  };

  const readSelection = (row: RoleRow): ModelSelection | null => {
    const pid = row.providerSelect.value;
    if (!isProviderId(pid)) {
      return null;
    }
    const modelId = row.picker.currentValue() || pickDefaultModel(pid, ctx.getDiscoveredModels(pid));
    return modelId ? { providerId: pid, modelId } : null;
  };

  const agentSelection = (): ModelSelection | null => readSelection(agentRow);
  // Folded Summaries copy the agent model (the stored shape keeps a summary); folded Scripts stay null and follow Summaries.
  const summarySelection = (): ModelSelection =>
    (summaryRow.same ? agentSelection() : readSelection(summaryRow)) ?? ctx.getConfig().roles.summary;
  const scriptsSelection = (): ModelSelection | null => (scriptsRow.same ? null : readSelection(scriptsRow));

  const describe = (sel: ModelSelection | null): string =>
    sel ? `${PROVIDER_DEFAULTS[sel.providerId].displayName} · ${sel.modelId}` : t('settings.models.notChosen');

  const renderSame = (): void => {
    const agent = agentSelection();
    const scriptsFollowAgent = summaryRow.same;
    for (const row of [summaryRow, scriptsRow]) {
      if (!row.fold) continue;
      const followsAgent = row === summaryRow || scriptsFollowAgent;
      const lead = followsAgent ? t('settings.models.sameAsAgent') : t('settings.models.sameAsSummaries');
      row.fold.same.textContent = row.same ? `${lead} · ${describe(followsAgent ? agent : summarySelection())}` : '';
      row.fold.same.hidden = !row.same;
      row.fold.toggle.textContent = row.same
        ? t('settings.models.chooseOwn')
        : followsAgent
          ? t('settings.models.useAgentModel')
          : t('settings.models.useSummariesModel');
    }
  };

  const setSame = (row: RoleRow, same: boolean): void => {
    if (!row.fold) return;
    if (!same && row.same) {
      // Start from the model it was following, so changing one thing is enough.
      const from = row === summaryRow ? (agentSelection() ?? ctx.getConfig().roles.summary) : summarySelection();
      fillProviderOptions(row.providerSelect, row.emptyOption, from.providerId);
      row.modelInput.value = from.modelId;
      renderNotice(row);
      renderPicker(row);
    }
    row.same = same;
    row.fields.hidden = same;
    row.fold.toggle.setAttribute('aria-expanded', String(!same));
    renderSame();
  };

  const readRolesPatch = (): SyncRolesConfig => {
    const summarySel = summarySelection();
    const agentSel = agentSelection();
    const scriptsSel = scriptsSelection();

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
      refreshPickers();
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

  for (const row of roleRows) {
    // A model id belongs to one provider: switching providers starts from the new provider's default.
    row.providerSelect.addEventListener('change', () => {
      const pid = row.providerSelect.value;
      const fillDefault = (): void => {
        row.modelInput.value = isProviderId(pid) ? (pickDefaultModel(pid, ctx.getDiscoveredModels(pid)) ?? '') : '';
        renderPicker(row);
        renderSame();
      };
      fillDefault();
      renderNotice(row);
      // No list yet (no hand-kept default either): fetch it, then fill in the recommended model.
      if (!row.modelInput.value) {
        void (async () => {
          await loadModels(pid);
          if (row.providerSelect.value === pid && !row.modelInput.value) fillDefault();
        })();
      }
    });
    row.fold?.toggle.addEventListener('click', () => {
      setSame(row, !row.same);
      (row.same ? row.fold?.toggle : row.providerSelect)?.focus();
    });
  }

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
    if (summaryRow.fold && scriptsRow.fold) {
      summaryRow.fold.title.textContent = t('settings.models.roleSummaries');
      scriptsRow.fold.title.textContent = t('settings.models.roleScripts');
    }
    renderSame();
    refreshPickers();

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

    // Folded ("Same as the agent model") when the stored choice already is the agent's.
    const follows = rolesFollowingAgent(config.roles);
    summaryRow.same = scriptsRow.same = false;
    setSame(summaryRow, follows.summary);
    setSame(scriptsRow, follows.scripts);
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
      refreshPickers();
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
      refreshPickers();
      renderFavorites();
      renderCustomModels();
    }
  };
}
