// Section 3: Safety & Privacy (`id="section-safety"`, `data-section="safety"`).
// Includes the agent mode (Ask before changes / Act on its own), synchronous MV3 cookies permission request, global scripts kill-switch,
// rate limiting, numeric limits, and Terms v1 status.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { AgentMode, ForumRequestPace, PublicConfigSnapshot, SyncSafetyConfig } from '@/shared/types';
import { CONFIG_LIMIT_RANGES, DEFAULT_SYNC_SAFETY_CONFIG } from '@/shared/types';
import { clampInteger, type SettingsContext, type SettingsSectionHandle } from '../types';

export interface SafetySectionHandle extends SettingsSectionHandle {
  readSafetyPatch(): Partial<SyncSafetyConfig>;
}

const VALID_PACES = new Set<ForumRequestPace>(['gentle', 'balanced', 'fast']);

export function createSafetySection(ctx: SettingsContext): SafetySectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-safety';
  section.dataset.section = 'safety';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-labelledby', 'wk-heading-safety');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-safety';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  const switchesContainer = doc.createElement('div');
  switchesContainer.className = 'wk-settings-fieldset';

  const makeSwitchRow = (opts: { id: string; name: string; testId?: string; defaultChecked: boolean }) => {
    const row = doc.createElement('div');
    row.className = 'wk-switch-row';

    const copy = doc.createElement('div');
    copy.className = 'wk-switch-copy';
    const label = doc.createElement('label');
    label.className = 'wk-field-label';
    label.htmlFor = opts.id;
    copy.appendChild(label);

    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.id = opts.id;
    input.name = opts.name;
    input.className = 'wk-switch';
    input.setAttribute('role', 'switch');
    input.checked = opts.defaultChecked;
    if (opts.testId) {
      input.setAttribute('data-testid', opts.testId);
    }

    row.append(copy, input);
    switchesContainer.appendChild(row);
    return { label, input };
  };

  const modeRow = doc.createElement('div');
  modeRow.className = 'wk-switch-row';
  const modeLabel = doc.createElement('label');
  modeLabel.className = 'wk-field-label';
  modeLabel.htmlFor = 'wk-safety-agent-mode';
  const modeSelect = doc.createElement('select');
  modeSelect.id = 'wk-safety-agent-mode';
  modeSelect.name = 'agentMode';
  modeSelect.className = 'wk-select';
  modeSelect.setAttribute('data-testid', 'select-agent-mode');
  const modeAskOpt = doc.createElement('option');
  modeAskOpt.value = 'ask';
  const modeAutoOpt = doc.createElement('option');
  modeAutoOpt.value = 'auto';
  modeSelect.append(modeAskOpt, modeAutoOpt);
  modeSelect.value = DEFAULT_SYNC_SAFETY_CONFIG.agentMode;
  modeRow.append(modeLabel, modeSelect);
  const modeHint = doc.createElement('p');
  modeHint.id = 'wk-safety-agent-mode-hint';
  modeHint.className = 'wk-field-hint';
  modeHint.setAttribute('data-testid', 'agent-mode-hint');
  modeSelect.setAttribute('aria-describedby', modeHint.id);
  switchesContainer.append(modeRow, modeHint);
  // The hint explains Auto, so it shows only while Auto is selected.
  const showModeHint = (): void => {
    modeHint.hidden = readMode() !== 'auto';
  };
  const readMode = (): AgentMode => (modeSelect.value === 'auto' ? 'auto' : 'ask');

  const saveScriptsNoAsk = makeSwitchRow({
    id: 'wk-safety-save-scripts',
    name: 'agentSaveScriptsWithoutAsking',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.agentSaveScriptsWithoutAsking
  });

  const shareCookies = makeSwitchRow({
    id: 'wk-safety-share-cookies',
    name: 'agentShareCookieValues',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.agentShareCookieValues
  });

  const pageTools = makeSwitchRow({
    id: 'wk-safety-page-tools',
    name: 'agentPageToolsEnabled',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.agentPageToolsEnabled
  });

  const browserScripts = makeSwitchRow({
    id: 'wk-safety-browser-scripts',
    name: 'browserScriptsEnabled',
    testId: 'toggle-scripts-enabled',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.browserScriptsEnabled
  });

  const browserScriptsAI = makeSwitchRow({
    id: 'wk-safety-scripts-ai',
    name: 'browserScriptsAIEnabled',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.browserScriptsAIEnabled
  });

  const checkScriptUpdates = makeSwitchRow({
    id: 'wk-safety-check-updates',
    name: 'checkScriptUpdatesEnabled',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.checkScriptUpdatesEnabled
  });

  const forumRateLimiting = makeSwitchRow({
    id: 'wk-safety-forum-rate',
    name: 'forumRateLimitingEnabled',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.forumRateLimitingEnabled
  });

  const watchAutoRefresh = makeSwitchRow({
    id: 'wk-safety-watch-refresh',
    name: 'watchAutoRefreshSummaries',
    defaultChecked: DEFAULT_SYNC_SAFETY_CONFIG.watchAutoRefreshSummaries
  });

  section.appendChild(switchesContainer);

  const cookieAlert = doc.createElement('p');
  cookieAlert.className = 'wk-field-error';
  cookieAlert.setAttribute('role', 'alert');
  cookieAlert.dataset.tone = 'error';
  cookieAlert.hidden = true;
  section.appendChild(cookieAlert);

  // Request pace + numeric safety limits
  const limitsGrid = doc.createElement('div');
  limitsGrid.className = 'wk-field-grid';

  const paceField = doc.createElement('div');
  paceField.className = 'wk-field';
  const paceLabel = doc.createElement('label');
  paceLabel.className = 'wk-field-label';
  paceLabel.htmlFor = 'wk-safety-pace';
  const paceSelect = doc.createElement('select');
  paceSelect.id = 'wk-safety-pace';
  paceSelect.name = 'forumRequestPace';
  paceSelect.className = 'wk-select';
  const paceGentleOpt = doc.createElement('option');
  paceGentleOpt.value = 'gentle';
  const paceBalancedOpt = doc.createElement('option');
  paceBalancedOpt.value = 'balanced';
  const paceFastOpt = doc.createElement('option');
  paceFastOpt.value = 'fast';
  paceSelect.append(paceGentleOpt, paceBalancedOpt, paceFastOpt);
  paceSelect.value = DEFAULT_SYNC_SAFETY_CONFIG.forumRequestPace;
  paceField.append(paceLabel, paceSelect);
  limitsGrid.appendChild(paceField);

  const makeNumberField = (opts: { id: string; name: string; min: number; max: number; fallback: number }) => {
    const field = doc.createElement('div');
    field.className = 'wk-field';
    const label = doc.createElement('label');
    label.className = 'wk-field-label';
    label.htmlFor = opts.id;
    const input = doc.createElement('input');
    input.type = 'number';
    input.id = opts.id;
    input.name = opts.name;
    input.className = 'wk-input';
    input.min = String(opts.min);
    input.max = String(opts.max);
    input.value = String(opts.fallback);

    const clampNow = (): number => {
      const clamped = clampInteger(input.value, opts.min, opts.max, opts.fallback);
      input.value = String(clamped);
      return clamped;
    };
    input.addEventListener('blur', clampNow);

    field.append(label, input);
    limitsGrid.appendChild(field);
    return { label, input, clampNow };
  };

  const maxSteps = makeNumberField({
    id: 'wk-safety-max-steps',
    name: 'browserAgentMaxSteps',
    min: CONFIG_LIMIT_RANGES.steps[0],
    max: CONFIG_LIMIT_RANGES.steps[1],
    fallback: DEFAULT_SYNC_SAFETY_CONFIG.browserAgentMaxSteps
  });

  const truncationLimit = makeNumberField({
    id: 'wk-safety-truncation',
    name: 'browserAgentTruncationLimit',
    min: CONFIG_LIMIT_RANGES.truncation[0],
    max: CONFIG_LIMIT_RANGES.truncation[1],
    fallback: DEFAULT_SYNC_SAFETY_CONFIG.browserAgentTruncationLimit
  });

  const maxTopicReads = makeNumberField({
    id: 'wk-safety-topic-reads',
    name: 'agentMaxTopicReads',
    min: CONFIG_LIMIT_RANGES.topicReads[0],
    max: CONFIG_LIMIT_RANGES.topicReads[1],
    fallback: DEFAULT_SYNC_SAFETY_CONFIG.agentMaxTopicReads
  });

  const agentReadLimit = makeNumberField({
    id: 'wk-safety-read-limit',
    name: 'agentReadLimit',
    min: CONFIG_LIMIT_RANGES.readLimit[0],
    max: CONFIG_LIMIT_RANGES.readLimit[1],
    fallback: DEFAULT_SYNC_SAFETY_CONFIG.agentReadLimit
  });

  const forumContextLimit = makeNumberField({
    id: 'wk-safety-forum-context',
    name: 'forumContextLimit',
    min: CONFIG_LIMIT_RANGES.forumContext[0],
    max: CONFIG_LIMIT_RANGES.forumContext[1],
    fallback: DEFAULT_SYNC_SAFETY_CONFIG.forumContextLimit
  });

  const summaryBatchLimit = makeNumberField({
    id: 'wk-safety-summary-batch',
    name: 'summaryBatchLimit',
    min: CONFIG_LIMIT_RANGES.summaryBatch[0],
    max: CONFIG_LIMIT_RANGES.summaryBatch[1],
    fallback: DEFAULT_SYNC_SAFETY_CONFIG.summaryBatchLimit
  });

  section.appendChild(limitsGrid);

  const termsStatusEl = doc.createElement('p');
  termsStatusEl.className = 'wk-field-hint';
  section.appendChild(termsStatusEl);

  const persistSafetyPatch = async (patch: Partial<SyncSafetyConfig>): Promise<void> => {
    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', { safety: patch });
    if (res.success && res.data) {
      ctx.setConfig(res.data);
    }
  };

  modeSelect.addEventListener('change', () => {
    showModeHint();
    void persistSafetyPatch({ agentMode: readMode() });
  });
  saveScriptsNoAsk.input.addEventListener('change', () => {
    void persistSafetyPatch({ agentSaveScriptsWithoutAsking: saveScriptsNoAsk.input.checked });
  });
  pageTools.input.addEventListener('change', () => {
    void persistSafetyPatch({ agentPageToolsEnabled: pageTools.input.checked });
  });
  browserScripts.input.addEventListener('change', () => {
    void persistSafetyPatch({ browserScriptsEnabled: browserScripts.input.checked });
  });
  browserScriptsAI.input.addEventListener('change', () => {
    void persistSafetyPatch({ browserScriptsAIEnabled: browserScriptsAI.input.checked });
  });
  checkScriptUpdates.input.addEventListener('change', () => {
    void persistSafetyPatch({ checkScriptUpdatesEnabled: checkScriptUpdates.input.checked });
  });
  forumRateLimiting.input.addEventListener('change', () => {
    void persistSafetyPatch({ forumRateLimitingEnabled: forumRateLimiting.input.checked });
  });
  watchAutoRefresh.input.addEventListener('change', () => {
    void persistSafetyPatch({ watchAutoRefreshSummaries: watchAutoRefresh.input.checked });
  });
  paceSelect.addEventListener('change', () => {
    const pace = VALID_PACES.has(paceSelect.value as ForumRequestPace)
      ? (paceSelect.value as ForumRequestPace)
      : DEFAULT_SYNC_SAFETY_CONFIG.forumRequestPace;
    void persistSafetyPatch({ forumRequestPace: pace });
  });

  // MV3 Rule 20: chrome.permissions.request({ permissions: ['cookies'] }) MUST run synchronously BEFORE any await!
  shareCookies.input.addEventListener('change', () => {
    cookieAlert.hidden = true;
    cookieAlert.textContent = '';
    const wantsOn = shareCookies.input.checked;
    if (!wantsOn) {
      void persistSafetyPatch({ agentShareCookieValues: false });
      return;
    }

    let requestPromise: Promise<boolean>;
    try {
      const perms = ctx.chromeApi?.permissions;
      requestPromise = typeof perms?.request === 'function' ? perms.request({ permissions: ['cookies'] }) : Promise.resolve(false);
    } catch {
      requestPromise = Promise.resolve(false);
    }

    void (async () => {
      let granted = false;
      try {
        granted = Boolean(await requestPromise);
      } catch {
        granted = false;
      }
      if (!granted) {
        shareCookies.input.checked = false;
        cookieAlert.textContent = t('settings.safety.cookiePermissionDenied');
        cookieAlert.hidden = false;
        ctx.announceAlert(cookieAlert.textContent);
        return;
      }
      await persistSafetyPatch({ agentShareCookieValues: true });
    })();
  });

  const readSafetyPatch = (): Partial<SyncSafetyConfig> => {
    const pace = VALID_PACES.has(paceSelect.value as ForumRequestPace)
      ? (paceSelect.value as ForumRequestPace)
      : DEFAULT_SYNC_SAFETY_CONFIG.forumRequestPace;
    return {
      agentMode: readMode(),
      agentSaveScriptsWithoutAsking: saveScriptsNoAsk.input.checked,
      agentShareCookieValues: shareCookies.input.checked,
      agentPageToolsEnabled: pageTools.input.checked,
      browserScriptsEnabled: browserScripts.input.checked,
      browserScriptsAIEnabled: browserScriptsAI.input.checked,
      checkScriptUpdatesEnabled: checkScriptUpdates.input.checked,
      forumRateLimitingEnabled: forumRateLimiting.input.checked,
      forumRequestPace: pace,
      watchAutoRefreshSummaries: watchAutoRefresh.input.checked,
      browserAgentMaxSteps: maxSteps.clampNow(),
      browserAgentTruncationLimit: truncationLimit.clampNow(),
      agentMaxTopicReads: maxTopicReads.clampNow(),
      agentReadLimit: agentReadLimit.clampNow(),
      forumContextLimit: forumContextLimit.clampNow(),
      summaryBatchLimit: summaryBatchLimit.clampNow()
    };
  };

  const renderTermsStatus = (): void => {
    const version = ctx.getConfig().general.termsVersionAccepted;
    termsStatusEl.textContent =
      version >= 1 ? t('settings.safety.termsStatus', { version: String(version) }) : t('settings.safety.termsNotAccepted');
  };

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.safety');
    modeLabel.textContent = t('settings.safety.agentMode');
    modeAskOpt.textContent = t('settings.safety.agentModeAsk');
    modeAutoOpt.textContent = t('settings.safety.agentModeAuto');
    modeHint.textContent = t('settings.safety.agentModeAutoHint');
    saveScriptsNoAsk.label.textContent = t('settings.safety.saveScriptsWithoutAsking');
    shareCookies.label.textContent = t('settings.safety.shareCookieValues');
    pageTools.label.textContent = t('settings.safety.pageToolsEnabled');
    browserScripts.label.textContent = t('settings.safety.enableBrowserScripts');
    browserScriptsAI.label.textContent = t('settings.safety.browserScriptsAI');
    checkScriptUpdates.label.textContent = t('settings.safety.checkScriptUpdates');
    forumRateLimiting.label.textContent = t('settings.safety.forumRateLimiting');
    watchAutoRefresh.label.textContent = t('settings.safety.watchAutoRefresh');

    paceLabel.textContent = t('settings.safety.forumRequestPace');
    paceGentleOpt.textContent = t('settings.safety.paceGentle');
    paceBalancedOpt.textContent = t('settings.safety.paceBalanced');
    paceFastOpt.textContent = t('settings.safety.paceFast');

    maxSteps.label.textContent = t('settings.safety.maxSteps');
    truncationLimit.label.textContent = t('settings.safety.truncationLimit');
    maxTopicReads.label.textContent = t('settings.safety.maxTopicReads');
    agentReadLimit.label.textContent = t('settings.safety.agentReadLimit');
    forumContextLimit.label.textContent = t('settings.safety.forumContextLimit');
    summaryBatchLimit.label.textContent = t('settings.safety.summaryBatchLimit');

    if (!cookieAlert.hidden) {
      cookieAlert.textContent = t('settings.safety.cookiePermissionDenied');
    }
    renderTermsStatus();
  };

  const hydrate = (config: PublicConfigSnapshot): void => {
    const s = config.safety;
    modeSelect.value = s.agentMode;
    showModeHint();
    saveScriptsNoAsk.input.checked = s.agentSaveScriptsWithoutAsking;
    shareCookies.input.checked = s.agentShareCookieValues;
    pageTools.input.checked = s.agentPageToolsEnabled;
    browserScripts.input.checked = s.browserScriptsEnabled;
    browserScriptsAI.input.checked = s.browserScriptsAIEnabled;
    checkScriptUpdates.input.checked = s.checkScriptUpdatesEnabled;
    forumRateLimiting.input.checked = s.forumRateLimitingEnabled;
    paceSelect.value = s.forumRequestPace;
    watchAutoRefresh.input.checked = s.watchAutoRefreshSummaries;

    maxSteps.input.value = String(s.browserAgentMaxSteps);
    truncationLimit.input.value = String(s.browserAgentTruncationLimit);
    maxTopicReads.input.value = String(s.agentMaxTopicReads);
    agentReadLimit.input.value = String(s.agentReadLimit);
    forumContextLimit.input.value = String(s.forumContextLimit);
    summaryBatchLimit.input.value = String(s.summaryBatchLimit);

    renderTermsStatus();
  };

  updateLabels();

  return {
    id: 'safety',
    element: section,
    hydrate,
    updateLabels,
    readSafetyPatch
  };
}
