// WukongMind Settings surface orchestrator (standalone options_ui + ?embedded=1 Side Panel drawer).
// Single scrollable 10-section layout with sticky scroll-spy nav, Models BEFORE Providers,
// live theme & trilingual hydration, and full SW integration.
// Layer: settings (imports ONLY settings, services, shared; zero background/sidepanel imports; zero .then() chains).

import '../shared/design/tokens.css';
import '../shared/design/base.css';
import './settings.css';

import { type ModelCatalogResult, pickDefaultModel } from '@/services/ai/model-catalog';
import { applyThemeToDocument, hydrateSurfaceThemeAndLocale, parseThemeParam } from '@/shared/design/theme';
import { getLocale, localizeDocument, setLocale, t } from '@/shared/locales/i18n';
import type { ModelInfo, ProviderId, PublicConfigSnapshot, SyncRolesConfig } from '@/shared/types';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  PROVIDER_DEFAULTS
} from '@/shared/types';
import { mountSettingsScriptReviewSheet } from './components/ScriptReviewSheet';
import { mountSettingsUndoToast } from './components/UndoToast';
import { createAppearanceSection } from './sections/appearance-section';
import { createAuditSection } from './sections/audit-section';
import { createDeveloperSection } from './sections/developer-section';
import { createModelsSection } from './sections/models-section';
import { createProvidersSection } from './sections/providers-section';
import { createSafetySection } from './sections/safety-section';
import { createScriptsSection } from './sections/scripts-section';
import { createSitesSection } from './sections/sites-section';
import { createSyncExportSection } from './sections/sync-export-section';
import { createVoiceSection } from './sections/voice-section';
import {
  getSettingsChrome,
  SETTINGS_SECTIONS,
  type SettingsChromeApi,
  type SettingsContext,
  type SettingsSectionHandle,
  type SettingsSectionId,
  sendSettingsMessage
} from './types';

export interface SettingsInitOptions {
  readonly doc?: Document;
  readonly search?: string;
  readonly chrome?: SettingsChromeApi;
}

export interface SettingsAppHandle {
  readonly ready: Promise<void>;
  readonly reload: () => Promise<void>;
  readonly scrollToSection: (sectionId: string) => void;
  readonly dispose: () => void;
}

function createDefaultConfig(): PublicConfigSnapshot {
  return {
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG },
    roles: {
      ...DEFAULT_SYNC_ROLES_CONFIG,
      summary: { ...DEFAULT_SYNC_ROLES_CONFIG.summary },
      favorites: [],
      customModels: {}
    },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
    consent: {
      providers: { ...DEFAULT_LOCAL_CONSENT_STATE.providers },
      voice: { ...DEFAULT_LOCAL_CONSENT_STATE.voice }
    },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE },
    providers: {}
  };
}

function normalizeSectionId(raw: string | null): SettingsSectionId | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'language') {
    return 'appearance';
  }
  for (const spec of SETTINGS_SECTIONS) {
    if (spec.id === trimmed) {
      return spec.id;
    }
  }
  return null;
}

function prefersReducedMotion(doc: Document): boolean {
  try {
    return Boolean(doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

export function initSettings(optionsOrDoc?: SettingsInitOptions | Document, legacySearch?: string): SettingsAppHandle {
  const isDocArg = optionsOrDoc !== undefined && typeof (optionsOrDoc as Document).createElement === 'function';
  const opts: SettingsInitOptions = isDocArg
    ? { doc: optionsOrDoc as Document, search: legacySearch }
    : ((optionsOrDoc as SettingsInitOptions | undefined) ?? {});

  const doc = opts.doc ?? document;
  const search = opts.search ?? globalThis.location?.search ?? '';
  const chromeApi = getSettingsChrome(opts.chrome);
  const abortController = new AbortController();

  // 1. Apply surface, ?embedded=1, and valid ?theme=light|dark synchronously BEFORE first paint.
  const params = new URLSearchParams(search);
  doc.documentElement.dataset.surface = 'settings';
  if (params.get('embedded') === '1') {
    doc.documentElement.dataset.embedded = 'true';
  } else {
    delete doc.documentElement.dataset.embedded;
  }

  const queryTheme = parseThemeParam(search);
  if (queryTheme !== null) {
    applyThemeToDocument(queryTheme, doc);
  }

  localizeDocument(doc);

  const navEl = (doc.querySelector('[data-testid="settings-nav"]') as HTMLElement | null) ?? doc.getElementById('settings-nav');
  const sectionsHost =
    doc.getElementById('settings-sections')
    ?? (() => {
      const container = doc.createElement('div');
      container.id = 'settings-sections';
      container.className = 'wk-settings-sections';
      const root = doc.querySelector('[data-testid="settings-root"]') ?? doc.body;
      root.appendChild(container);
      return container;
    })();

  const reviewDialogEl =
    (doc.querySelector('dialog[data-testid="script-review-sheet"]') as HTMLDialogElement | null)
    ?? (() => {
      const dlg = doc.createElement('dialog');
      dlg.id = 'script-review-sheet';
      dlg.setAttribute('data-testid', 'script-review-sheet');
      doc.body.appendChild(dlg);
      return dlg;
    })();

  const undoToastHost =
    doc.getElementById('settings-undo-toast')
    ?? (() => {
      const div = doc.createElement('div');
      div.id = 'settings-undo-toast';
      div.className = 'wk-settings-toast-host';
      div.hidden = true;
      doc.body.appendChild(div);
      return div;
    })();

  const liveStatusEl = doc.getElementById('settings-live-status');
  const liveAlertEl = doc.getElementById('settings-live-alert');

  const reviewSheet = mountSettingsScriptReviewSheet(reviewDialogEl);
  const undoToast = mountSettingsUndoToast(undoToastHost);

  let currentConfig: PublicConfigSnapshot = createDefaultConfig();
  const discoveredModels = new Map<ProviderId, readonly ModelInfo[]>();
  let activeSectionId: SettingsSectionId = 'models';

  const announceStatus = (message: string): void => {
    if (liveStatusEl) {
      liveStatusEl.textContent = '';
      liveStatusEl.textContent = message;
    }
  };

  const announceAlert = (message: string): void => {
    if (liveAlertEl) {
      liveAlertEl.textContent = '';
      liveAlertEl.textContent = message;
    }
  };

  // Forward declarations wired once sections are mounted
  let sections: SettingsSectionHandle[] = [];
  const navButtons = new Map<SettingsSectionId, HTMLButtonElement>();
  let modelsSection!: ReturnType<typeof createModelsSection>;
  let providersSection!: ReturnType<typeof createProvidersSection>;
  let safetySection!: ReturnType<typeof createSafetySection>;
  let voiceSection!: ReturnType<typeof createVoiceSection>;
  let appearanceSection!: ReturnType<typeof createAppearanceSection>;
  let developerSection!: ReturnType<typeof createDeveloperSection>;

  let navTablistEl: HTMLElement | null = null;

  const updateNavLabels = (): void => {
    const navLabel = t('settings.navLabel');
    if (navEl) {
      navEl.setAttribute('aria-label', navLabel);
    }
    if (navTablistEl) {
      navTablistEl.setAttribute('aria-label', navLabel);
    }
    for (const spec of SETTINGS_SECTIONS) {
      const btn = navButtons.get(spec.id);
      if (btn) {
        btn.textContent = t(spec.navKey);
      }
    }
  };

  const updateAllLabels = (): void => {
    updateNavLabels();
    for (const sec of sections) {
      sec.updateLabels();
    }
    undoToast.updateLabels();
    reviewSheet.sweepIfClosed();
  };

  let hydratedSyncPatches: {
    general: string;
    roles: string;
    safety: string;
    voice: string;
  } | null = null;

  const readCurrentSyncPatches = () => {
    const devPatches = developerSection.readDeveloperPatches();
    const general = {
      ...appearanceSection.readGeneralPatch(),
      developerMode: devPatches.developerMode
    };
    const roles = modelsSection.readRolesPatch();
    const safety = {
      ...safetySection.readSafetyPatch(),
      saveFailedTasksForFeedback: devPatches.saveFailedTasksForFeedback
    };
    const voice = voiceSection.readVoicePatch();
    return { general, roles, safety, voice };
  };

  const snapshotHydratedSyncPatches = (): void => {
    const patches = readCurrentSyncPatches();
    hydratedSyncPatches = {
      general: JSON.stringify(patches.general),
      roles: JSON.stringify(patches.roles),
      safety: JSON.stringify(patches.safety),
      voice: JSON.stringify(patches.voice)
    };
  };

  const hydrateAllSections = async (cfg: PublicConfigSnapshot): Promise<void> => {
    await Promise.all(sections.map(sec => Promise.resolve(sec.hydrate(cfg))));
    snapshotHydratedSyncPatches();
  };

  const reloadAll = async (): Promise<void> => {
    const res = await sendSettingsMessage<PublicConfigSnapshot>('getConfig', undefined, chromeApi);
    if (res.success && res.data) {
      currentConfig = res.data;
    }
    if (queryTheme === null) {
      applyThemeToDocument(currentConfig.general.theme, doc);
    }
    setLocale(currentConfig.general.locale);
    localizeDocument(doc, getLocale());
    updateAllLabels();
    await hydrateAllSections(currentConfig);
  };

  const saveAllSettings = async (): Promise<boolean> => {
    // 1. Validate Provider Base URL FIRST before mutating any storage.
    const secretPlan = providersSection.validateAndReadSecretEdit();
    if (!secretPlan.valid) {
      providersSection.markSavedFeedback(false, t('settings.providers.baseUrlInvalid'));
      return false;
    }

    // 2. Persist local secrets (API key / Base URL / Vertex fields) strictly to chrome.storage.local via SW.
    if (secretPlan.secretPatch !== null) {
      const secRes = await sendSettingsMessage<PublicConfigSnapshot>(
        'updateLocalSecrets',
        { providerId: secretPlan.providerId, secret: secretPlan.secretPatch },
        chromeApi
      );
      if (!secRes.success) {
        providersSection.markSavedFeedback(false, secRes.error);
        return false;
      }
      if (secRes.data) {
        currentConfig = secRes.data;
      }
    }

    // 3. Persist ONLY modified sync sections so saving credentials never clobbers untouched wk_sync_roles/safety/voice/general.
    const patches = readCurrentSyncPatches();
    const rolesWasDirty = !hydratedSyncPatches || JSON.stringify(patches.roles) !== hydratedSyncPatches.roles;
    const providerMeta = PROVIDER_DEFAULTS[secretPlan.providerId];
    const savedUsableProvider =
      secretPlan.secretPatch !== null
      && (!providerMeta.requiresApiKey
        || Boolean(secretPlan.secretPatch.apiKey?.trim())
        || Boolean(currentConfig.providers[secretPlan.providerId]?.hasApiKey));
    // First usable provider and no agent yet: use the model the provider's live list names, or leave the agent unset.
    let autoAssignedRoles: SyncRolesConfig | null = null;
    if (savedUsableProvider && currentConfig.roles.agent === null && patches.roles.agent === null && !rolesWasDirty) {
      const listed = await sendSettingsMessage<ModelCatalogResult>('listModels', { providerId: secretPlan.providerId }, chromeApi);
      const modelId = pickDefaultModel(secretPlan.providerId, listed.success ? (listed.data?.models ?? []) : []);
      if (modelId) {
        autoAssignedRoles = { ...currentConfig.roles, agent: { providerId: secretPlan.providerId, modelId } };
      }
    }

    const syncPayload: Record<string, unknown> = {};
    if (!hydratedSyncPatches || JSON.stringify(patches.general) !== hydratedSyncPatches.general) {
      syncPayload.general = patches.general;
    }
    if (rolesWasDirty) {
      syncPayload.roles = patches.roles;
    } else if (autoAssignedRoles) {
      syncPayload.roles = autoAssignedRoles;
    }
    if (!hydratedSyncPatches || JSON.stringify(patches.safety) !== hydratedSyncPatches.safety) {
      syncPayload.safety = patches.safety;
    }
    if (!hydratedSyncPatches || JSON.stringify(patches.voice) !== hydratedSyncPatches.voice) {
      syncPayload.voice = patches.voice;
    }

    if (Object.keys(syncPayload).length > 0) {
      const syncRes = await sendSettingsMessage<PublicConfigSnapshot>('updateSyncConfig', syncPayload, chromeApi);
      if (!syncRes.success) {
        providersSection.markSavedFeedback(false, syncRes.error);
        return false;
      }
      if (syncRes.data) {
        currentConfig = syncRes.data;
      } else if (autoAssignedRoles) {
        currentConfig = { ...currentConfig, roles: autoAssignedRoles };
      }
      snapshotHydratedSyncPatches();
    }

    // 4. Trigger DNR rule sync for Ollama/LM Studio/custom hosts.
    await sendSettingsMessage('syncDnrRules', undefined, chromeApi);

    providersSection.markSavedFeedback(true, undefined, {
      providerId: secretPlan.providerId,
      ...(secretPlan.secretPatch?.apiKey !== undefined ? { apiKey: secretPlan.secretPatch.apiKey } : {}),
      ...(secretPlan.secretPatch?.baseUrl !== undefined ? { baseUrl: secretPlan.secretPatch.baseUrl } : {})
    });
    if (!rolesWasDirty) {
      modelsSection.hydrate(currentConfig);
      if (hydratedSyncPatches) {
        hydratedSyncPatches = {
          ...hydratedSyncPatches,
          roles: JSON.stringify(modelsSection.readRolesPatch())
        };
      }
    } else {
      modelsSection.refreshModelLists();
    }
    return true;
  };

  const ctx: SettingsContext = {
    doc,
    chromeApi,
    getConfig: () => currentConfig,
    setConfig: next => {
      currentConfig = next;
    },
    sendMessage: (action, payload) => sendSettingsMessage(action, payload, chromeApi),
    reloadAll,
    saveAllSettings,
    openScriptReview: (preview, onApproved) => {
      reviewSheet.showImportPreview(preview, async decision => {
        if (decision.confirmed) {
          await onApproved(decision.enable);
        }
      });
    },
    showUndoToast: (message, onUndo) => {
      undoToast.offer(message, onUndo);
    },
    announceStatus,
    announceAlert,
    notifyModelsDiscovered: (providerId, models) => {
      discoveredModels.set(providerId, [...models]);
      modelsSection.refreshModelLists();
    },
    getDiscoveredModels: providerId => discoveredModels.get(providerId) ?? [],
    notifyFavoritesChanged: () => {
      let roleSelectionsUnmodified = false;
      if (hydratedSyncPatches) {
        try {
          const prevRoles = JSON.parse(hydratedSyncPatches.roles) as {
            agent?: unknown;
            summary?: unknown;
            scripts?: unknown;
          };
          const currentRoles = modelsSection.readRolesPatch();
          roleSelectionsUnmodified =
            JSON.stringify({ agent: currentRoles.agent, summary: currentRoles.summary, scripts: currentRoles.scripts })
            === JSON.stringify({ agent: prevRoles.agent, summary: prevRoles.summary, scripts: prevRoles.scripts });
        } catch {
          roleSelectionsUnmodified = false;
        }
      }
      modelsSection.syncFavoritesFromConfig();
      if (roleSelectionsUnmodified && hydratedSyncPatches) {
        hydratedSyncPatches = {
          ...hydratedSyncPatches,
          roles: JSON.stringify(modelsSection.readRolesPatch())
        };
      }
      providersSection.refreshDiscoveredFavorites();
    },
    // Models is built before Providers, so the first calls arrive before Providers exists.
    getUsableProviders: () => providersSection?.usableProviders() ?? [],
    notifyProvidersChanged: () => modelsSection?.refreshProviders(),
    openProvider: providerId => {
      scrollToSection('providers');
      providersSection.edit(providerId);
    },
    onLocaleUpdatedLocally: () => {
      updateAllLabels();
    }
  };

  // 2. Mount ALL 10 sections stacked in a single scrollable container (Models BEFORE Providers, NONE hidden!).
  modelsSection = createModelsSection(ctx);
  providersSection = createProvidersSection(ctx);
  safetySection = createSafetySection(ctx);
  const scriptsSection = createScriptsSection(ctx);
  voiceSection = createVoiceSection(ctx);
  const sitesSection = createSitesSection(ctx);
  const auditSection = createAuditSection(ctx);
  const syncExportSection = createSyncExportSection(ctx);
  appearanceSection = createAppearanceSection(ctx);
  developerSection = createDeveloperSection(ctx);

  sections = [
    modelsSection,
    providersSection,
    safetySection,
    scriptsSection,
    voiceSection,
    sitesSection,
    auditSection,
    syncExportSection,
    appearanceSection,
    developerSection
  ];

  const sectionFrag = doc.createDocumentFragment();
  for (const sec of sections) {
    sectionFrag.appendChild(sec.element);
  }
  sectionsHost.replaceChildren(sectionFrag);

  // 3. Build sticky 10-tab section navigation with scroll-spy.
  const setActiveNav = (targetId: SettingsSectionId): void => {
    activeSectionId = targetId;
    for (const [id, btn] of navButtons.entries()) {
      const isActive = id === targetId;
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      btn.tabIndex = isActive ? 0 : -1;
      if (isActive) {
        btn.setAttribute('aria-current', 'true');
      } else {
        btn.removeAttribute('aria-current');
      }
    }
  };

  const scrollToSection = (rawId: string): void => {
    const normalized = normalizeSectionId(rawId);
    if (!normalized) {
      return;
    }
    setActiveNav(normalized);
    const targetEl = doc.getElementById(`section-${normalized}`);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      try {
        targetEl.scrollIntoView({
          behavior: prefersReducedMotion(doc) ? 'auto' : 'smooth',
          block: 'start'
        });
      } catch {
        targetEl.scrollIntoView();
      }
    }
  };

  if (navEl) {
    let tablist = navEl.querySelector<HTMLElement>('[role="tablist"]');
    if (!tablist) {
      tablist = doc.createElement('div');
      tablist.className = 'wk-settings-nav-list';
      tablist.setAttribute('role', 'tablist');
      navEl.replaceChildren(tablist);
    }
    navTablistEl = tablist;
    tablist.setAttribute('aria-label', t('settings.navLabel'));

    const navFrag = doc.createDocumentFragment();
    for (const spec of SETTINGS_SECTIONS) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'wk-settings-nav-btn';
      btn.dataset.testid = 'settings-nav-item';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', 'false');
      btn.tabIndex = -1;
      btn.dataset.sectionTarget = spec.id;
      btn.textContent = t(spec.navKey);
      btn.addEventListener('click', () => {
        scrollToSection(spec.id);
      });
      navButtons.set(spec.id, btn);
      navFrag.appendChild(btn);
    }
    tablist.replaceChildren(navFrag);

    tablist.addEventListener(
      'keydown',
      event => {
        const key = event.key;
        if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
          return;
        }
        const orderedTabs = SETTINGS_SECTIONS.map(spec => navButtons.get(spec.id)).filter((b): b is HTMLButtonElement => b !== undefined);
        if (orderedTabs.length === 0) {
          return;
        }
        const currentIndex = orderedTabs.indexOf(doc.activeElement as HTMLButtonElement);
        let nextIndex = Math.max(currentIndex, 0);
        if (key === 'ArrowRight' || key === 'ArrowDown') {
          nextIndex = (nextIndex + 1) % orderedTabs.length;
        } else if (key === 'ArrowLeft' || key === 'ArrowUp') {
          nextIndex = (nextIndex - 1 + orderedTabs.length) % orderedTabs.length;
        } else if (key === 'Home') {
          nextIndex = 0;
        } else if (key === 'End') {
          nextIndex = orderedTabs.length - 1;
        }
        const nextBtn = orderedTabs[nextIndex];
        const nextId = nextBtn?.dataset.sectionTarget;
        if (nextBtn && nextId) {
          event.preventDefault();
          scrollToSection(nextId);
          nextBtn.focus();
        }
      },
      { signal: abortController.signal }
    );
  }

  const initialSection = normalizeSectionId(params.get('section')) ?? 'models';
  setActiveNav(initialSection);

  // rAF-throttled scroll-spy
  let scrollRafId: number | null = null;
  let scrollTimerId: ReturnType<typeof setTimeout> | null = null;
  const view = doc.defaultView;
  const updateScrollSpy = (): void => {
    scrollRafId = null;
    scrollTimerId = null;
    if (abortController.signal.aborted) {
      return;
    }
    let bestId: SettingsSectionId = activeSectionId;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const sec of sections) {
      const rect = sec.element.getBoundingClientRect();
      const dist = Math.abs(rect.top - 72);
      if (rect.bottom > 72 && dist < bestDistance) {
        bestDistance = dist;
        bestId = sec.id;
      }
    }
    if (bestId !== activeSectionId) {
      setActiveNav(bestId);
    }
  };
  const onScroll = (): void => {
    if (scrollRafId !== null || scrollTimerId !== null || abortController.signal.aborted) {
      return;
    }
    if (view && typeof view.requestAnimationFrame === 'function') {
      scrollRafId = view.requestAnimationFrame(() => updateScrollSpy());
    } else {
      scrollTimerId = setTimeout(() => updateScrollSpy(), 16);
    }
  };
  view?.addEventListener?.('scroll', onScroll, { passive: true });

  // 4. Hydrate theme/locale reactively + load initial config & section data.
  let disposeThemeHydration: (() => void) | null = null;
  const ready = (async () => {
    disposeThemeHydration = await hydrateSurfaceThemeAndLocale({
      doc,
      search,
      signal: abortController.signal,
      onLocaleChange: () => {
        updateAllLabels();
      }
    });
    if (abortController.signal.aborted) {
      return;
    }
    await reloadAll();
    if (abortController.signal.aborted) {
      return;
    }
    if (params.get('section')) {
      scrollToSection(initialSection);
    }
  })();

  const dispose = (): void => {
    if (abortController.signal.aborted) {
      return;
    }
    abortController.abort();
    view?.removeEventListener?.('scroll', onScroll);
    if (scrollRafId !== null) {
      view?.cancelAnimationFrame?.(scrollRafId);
      scrollRafId = null;
    }
    if (scrollTimerId !== null) {
      clearTimeout(scrollTimerId);
      scrollTimerId = null;
    }
    disposeThemeHydration?.();
    disposeThemeHydration = null;
    reviewSheet.dispose();
    undoToast.dispose();
    for (const sec of sections) {
      sec.dispose?.();
    }
  };

  return {
    ready,
    reload: reloadAll,
    scrollToSection,
    dispose
  };
}

if (typeof document !== 'undefined' && document.querySelector('[data-testid="settings-root"]')) {
  initSettings();
}
