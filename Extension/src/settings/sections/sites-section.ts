// Section 6: Sites & Permissions (`id="section-sites"`, `data-section="sites"`).
// Covers synchronous MV3 all-sites permission toggle, agent rules by site (Allow / Ask / Block), reactive granted
// origins list with inline Revoke, watched topics list (Check now + Unfollow), and learned site states (Forget).
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { listGrantedSiteOrigins, OPTIONAL_HOST_PATTERNS, revokeHostPermission } from '@/shared/permissions';
import { siteRuleKey, storedSiteRuleKey } from '@/shared/tools/action-class';
import { MAX_SITE_RULES, type PublicConfigSnapshot, type SiteRule, type SiteToolState, type WatchedTopic } from '@/shared/types';
import type { SettingsContext, SettingsSectionHandle } from '../types';

const SITE_RULES: readonly SiteRule[] = ['allow', 'ask', 'block'];

export function createSitesSection(ctx: SettingsContext): SettingsSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-sites';
  section.dataset.section = 'sites';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-labelledby', 'wk-heading-sites');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-sites';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  // Optional "Allow access to all sites" switch
  const allSitesRow = doc.createElement('div');
  allSitesRow.className = 'wk-switch-row';
  const allSitesCopy = doc.createElement('div');
  allSitesCopy.className = 'wk-switch-copy';
  const allSitesLabel = doc.createElement('label');
  allSitesLabel.className = 'wk-field-label';
  allSitesLabel.htmlFor = 'wk-sites-allow-all';
  allSitesCopy.appendChild(allSitesLabel);

  const allSitesSwitch = doc.createElement('input');
  allSitesSwitch.type = 'checkbox';
  allSitesSwitch.id = 'wk-sites-allow-all';
  allSitesSwitch.name = 'allSitesGranted';
  allSitesSwitch.className = 'wk-switch';
  allSitesSwitch.setAttribute('role', 'switch');
  allSitesRow.append(allSitesCopy, allSitesSwitch);
  section.appendChild(allSitesRow);

  const sitesAlert = doc.createElement('p');
  sitesAlert.className = 'wk-field-error';
  sitesAlert.setAttribute('role', 'alert');
  sitesAlert.dataset.tone = 'error';
  sitesAlert.hidden = true;
  section.appendChild(sitesAlert);

  // Agent rules by site, enforced in the tool registry before every tool call.
  const rulesFieldset = doc.createElement('fieldset');
  rulesFieldset.className = 'wk-settings-fieldset';
  rulesFieldset.setAttribute('data-testid', 'site-rules');
  const rulesLegend = doc.createElement('legend');
  rulesLegend.className = 'wk-settings-legend';
  const rulesHint = doc.createElement('p');
  rulesHint.className = 'wk-field-hint';
  const rulesList = doc.createElement('ul');
  rulesList.className = 'wk-list';
  const makeRuleSelect = (value: SiteRule): HTMLSelectElement => {
    const select = doc.createElement('select');
    select.className = 'wk-select';
    for (const rule of SITE_RULES) {
      const option = doc.createElement('option');
      option.value = rule;
      option.textContent = t(`siteRule.${rule}`);
      select.appendChild(option);
    }
    select.value = value;
    return select;
  };
  const addRow = doc.createElement('div');
  addRow.className = 'wk-input-row';
  const addInput = doc.createElement('input');
  addInput.type = 'text';
  addInput.className = 'wk-input';
  addInput.name = 'siteRuleHost';
  addInput.autocomplete = 'off';
  addInput.spellcheck = false;
  addInput.placeholder = 'example.com';
  const addSelect = makeRuleSelect('block');
  const addBtn = doc.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'wk-btn wk-btn-secondary';
  addBtn.setAttribute('data-testid', 'site-rule-add');
  addRow.append(addInput, addSelect, addBtn);
  // The site a typed rule will apply to, shown before saving.
  const keyHint = doc.createElement('p');
  keyHint.className = 'wk-field-hint';
  keyHint.id = 'wk-site-rule-key';
  keyHint.setAttribute('data-testid', 'site-rule-key');
  keyHint.setAttribute('aria-live', 'polite');
  addInput.setAttribute('aria-describedby', keyHint.id);
  const rulesAlert = doc.createElement('p');
  rulesAlert.className = 'wk-field-error';
  rulesAlert.setAttribute('role', 'alert');
  rulesAlert.hidden = true;
  rulesFieldset.append(rulesLegend, rulesHint, rulesList, addRow, keyHint, rulesAlert);
  section.appendChild(rulesFieldset);

  // Granted origins list
  const originsFieldset = doc.createElement('fieldset');
  originsFieldset.className = 'wk-settings-fieldset';
  const originsLegend = doc.createElement('legend');
  originsLegend.className = 'wk-settings-legend';
  const originsList = doc.createElement('ul');
  originsList.className = 'wk-list';
  originsFieldset.append(originsLegend, originsList);
  section.appendChild(originsFieldset);

  // Watched topics list
  const watchedFieldset = doc.createElement('fieldset');
  watchedFieldset.className = 'wk-settings-fieldset';
  const watchedLegend = doc.createElement('legend');
  watchedLegend.className = 'wk-settings-legend';
  const watchedList = doc.createElement('ul');
  watchedList.className = 'wk-list';
  watchedFieldset.append(watchedLegend, watchedList);
  section.appendChild(watchedFieldset);

  // Learned site states list
  const learnedFieldset = doc.createElement('fieldset');
  learnedFieldset.className = 'wk-settings-fieldset';
  const learnedLegend = doc.createElement('legend');
  learnedLegend.className = 'wk-settings-legend';
  const learnedList = doc.createElement('ul');
  learnedList.className = 'wk-list';
  learnedFieldset.append(learnedLegend, learnedList);
  section.appendChild(learnedFieldset);

  let grantedOrigins: string[] = [];
  let watchedTopics: WatchedTopic[] = [];
  let learnedSites: SiteToolState[] = [];

  const showRulesAlert = (message: string): void => {
    rulesAlert.textContent = message;
    rulesAlert.hidden = !message;
    if (message) {
      ctx.announceAlert(message);
    }
  };

  const saveRules = async (siteRules: Record<string, SiteRule>): Promise<boolean> => {
    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', { safety: { siteRules } });
    if (res.success && res.data) {
      ctx.setConfig(res.data);
    }
    showRulesAlert(res.success ? '' : t('settings.sites.ruleSaveFailed'));
    renderRules();
    return res.success;
  };

  // Handlers read the rules saved now, not those the list was drawn from.
  const savedRules = (): Record<string, SiteRule> => ctx.getConfig().safety.siteRules ?? {};

  const renderRules = (): void => {
    const rows = Object.entries(savedRules()).map(([site, rule]) => {
      const li = doc.createElement('li');
      li.className = 'wk-list-row';
      li.setAttribute('data-testid', 'site-rule-row');
      const top = doc.createElement('div');
      top.className = 'wk-list-row-top';
      const title = doc.createElement('span');
      title.className = 'wk-list-row-title wk-type-code';
      title.textContent = site;
      const actions = doc.createElement('div');
      actions.className = 'wk-actions-row';
      const select = makeRuleSelect(rule);
      select.setAttribute('aria-label', `${t('settings.sites.ruleFor')} ${site}`);
      select.addEventListener('change', () => {
        void saveRules({ ...savedRules(), [site]: select.value as SiteRule });
      });
      const removeBtn = doc.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
      removeBtn.setAttribute('aria-label', `${t('settings.sites.ruleRemove')} ${site}`);
      removeBtn.textContent = t('settings.sites.ruleRemove');
      removeBtn.addEventListener('click', () => {
        const { [site]: _removed, ...rest } = savedRules();
        void saveRules(rest);
      });
      actions.append(select, removeBtn);
      top.append(title, actions);
      li.appendChild(top);
      return li;
    });
    if (rows.length === 0) {
      const li = doc.createElement('li');
      li.className = 'wk-field-hint';
      li.textContent = t('settings.sites.noRules');
      rows.push(li);
    }
    rulesList.replaceChildren(...rows);
  };

  // '' when the input names no site; otherwise why it cannot be added, or '' for a site that can.
  const ruleInputError = (typed: string, site: string): string => {
    if (!siteRuleKey(typed)) {
      return t('settings.sites.ruleInvalid');
    }
    if (!site) {
      return t('settings.sites.rulePublicSuffix', { site: siteRuleKey(typed) });
    }
    const rules = savedRules();
    return !Object.hasOwn(rules, site) && Object.keys(rules).length >= MAX_SITE_RULES
      ? t('settings.sites.ruleLimit', { max: MAX_SITE_RULES })
      : '';
  };

  const updateKeyHint = (): void => {
    const site = storedSiteRuleKey(addInput.value);
    keyHint.textContent = site ? t('settings.sites.ruleAppliesTo', { site }) : '';
  };
  addInput.addEventListener('input', updateKeyHint);

  addBtn.addEventListener('click', () => {
    const site = storedSiteRuleKey(addInput.value);
    const error = ruleInputError(addInput.value, site);
    addInput.setAttribute('aria-invalid', String(Boolean(error)));
    if (error) {
      showRulesAlert(error);
      return;
    }
    void (async () => {
      if (await saveRules({ ...savedRules(), [site]: addSelect.value as SiteRule })) {
        addInput.value = '';
        updateKeyHint();
      }
    })();
  });

  const renderOrigins = (): void => {
    const frag = doc.createDocumentFragment();
    if (grantedOrigins.length === 0) {
      const li = doc.createElement('li');
      li.className = 'wk-field-hint';
      li.textContent = t('settings.sites.noGrantedOrigins');
      frag.appendChild(li);
    } else {
      for (const origin of grantedOrigins) {
        const li = doc.createElement('li');
        li.className = 'wk-list-row';
        const top = doc.createElement('div');
        top.className = 'wk-list-row-top';

        const title = doc.createElement('span');
        title.className = 'wk-list-row-title wk-type-code';
        title.textContent = origin;

        const revokeBtn = doc.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
        revokeBtn.setAttribute('aria-label', `${t('settings.sites.revoke')} ${origin}`);
        revokeBtn.textContent = t('settings.sites.revoke');
        revokeBtn.addEventListener('click', () => {
          void (async () => {
            await revokeHostPermission(origin, ctx.chromeApi?.permissions);
            await refreshOrigins();
          })();
        });

        top.append(title, revokeBtn);
        li.appendChild(top);
        frag.appendChild(li);
      }
    }
    originsList.replaceChildren(frag);
  };

  const renderWatched = (): void => {
    const frag = doc.createDocumentFragment();
    if (watchedTopics.length === 0) {
      const li = doc.createElement('li');
      li.className = 'wk-field-hint';
      li.textContent = t('settings.sites.noWatchedTopics');
      frag.appendChild(li);
    } else {
      for (const topic of watchedTopics) {
        const li = doc.createElement('li');
        li.className = 'wk-list-row';
        const top = doc.createElement('div');
        top.className = 'wk-list-row-top';

        const copy = doc.createElement('div');
        copy.className = 'wk-switch-copy';
        const title = doc.createElement('span');
        title.className = 'wk-list-row-title';
        title.textContent = topic.title || topic.url;
        const meta = doc.createElement('span');
        meta.className = 'wk-list-row-meta wk-type-code';
        meta.textContent = topic.url;
        copy.append(title, meta);

        const actions = doc.createElement('div');
        actions.className = 'wk-actions-row';

        const checkBtn = doc.createElement('button');
        checkBtn.type = 'button';
        checkBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
        checkBtn.textContent = t('settings.sites.checkNow');
        checkBtn.addEventListener('click', () => {
          void (async () => {
            await ctx.sendMessage('checkWatchedNow', { id: topic.id });
            await refreshWatched();
          })();
        });

        const unfollowBtn = doc.createElement('button');
        unfollowBtn.type = 'button';
        unfollowBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
        unfollowBtn.textContent = t('sidepanel.history.unfollow');
        unfollowBtn.addEventListener('click', () => {
          void (async () => {
            await ctx.sendMessage('removeWatch', { id: topic.id });
            await refreshWatched();
          })();
        });

        actions.append(checkBtn, unfollowBtn);
        top.append(copy, actions);
        li.appendChild(top);
        frag.appendChild(li);
      }
    }
    watchedList.replaceChildren(frag);
  };

  const renderLearnedSites = (): void => {
    const frag = doc.createDocumentFragment();
    if (learnedSites.length === 0) {
      const li = doc.createElement('li');
      li.className = 'wk-field-hint';
      li.textContent = t('settings.sites.noLearnedSites');
      frag.appendChild(li);
    } else {
      for (const site of learnedSites) {
        const li = doc.createElement('li');
        li.className = 'wk-list-row';
        const top = doc.createElement('div');
        top.className = 'wk-list-row-top';

        const title = doc.createElement('span');
        title.className = 'wk-list-row-title wk-type-code';
        title.textContent = site.host;

        const forgetBtn = doc.createElement('button');
        forgetBtn.type = 'button';
        forgetBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
        forgetBtn.setAttribute('aria-label', `${t('settings.sites.forget')} ${site.host}`);
        forgetBtn.textContent = t('settings.sites.forget');
        forgetBtn.addEventListener('click', () => {
          void (async () => {
            await ctx.sendMessage('forgetSite', { host: site.host });
            await refreshLearnedSites();
          })();
        });

        top.append(title, forgetBtn);
        li.appendChild(top);
        frag.appendChild(li);
      }
    }
    learnedList.replaceChildren(frag);
  };

  const refreshOrigins = async (): Promise<void> => {
    grantedOrigins = await listGrantedSiteOrigins(ctx.chromeApi?.permissions);
    try {
      const perms = ctx.chromeApi?.permissions;
      if (typeof perms?.contains === 'function') {
        const hasAll = await perms.contains({ origins: [...OPTIONAL_HOST_PATTERNS] });
        allSitesSwitch.checked = Boolean(hasAll);
      }
    } catch {
      // Fall back to persisted flag.
    }
    renderOrigins();
  };

  const refreshWatched = async (): Promise<void> => {
    const res = await ctx.sendMessage<{ watched?: WatchedTopic[] }>('listWatched');
    if (res.success && Array.isArray(res.data?.watched)) {
      watchedTopics = res.data.watched;
    }
    renderWatched();
  };

  const refreshLearnedSites = async (): Promise<void> => {
    const res = await ctx.sendMessage<{ sites?: SiteToolState[] }>('listSiteStates');
    if (res.success && Array.isArray(res.data?.sites)) {
      learnedSites = res.data.sites;
    }
    renderLearnedSites();
  };

  // MV3 Rule 20: chrome.permissions.request({ origins: ['https://*/*', 'http://*/*'] }) MUST run synchronously BEFORE any await!
  allSitesSwitch.addEventListener('change', () => {
    sitesAlert.hidden = true;
    sitesAlert.textContent = '';
    const wantsOn = allSitesSwitch.checked;
    if (wantsOn) {
      let requestPromise: Promise<boolean>;
      try {
        const perms = ctx.chromeApi?.permissions;
        requestPromise =
          typeof perms?.request === 'function' ? perms.request({ origins: [...OPTIONAL_HOST_PATTERNS] }) : Promise.resolve(false);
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
          allSitesSwitch.checked = false;
          sitesAlert.textContent = t('settings.sites.allSitesDenied');
          sitesAlert.hidden = false;
          ctx.announceAlert(sitesAlert.textContent);
          return;
        }
        const flagRes = await ctx.sendMessage<{ flags: PublicConfigSnapshot['flags'] }>('updateFlags', { allSitesGranted: true });
        if (flagRes.success && flagRes.data?.flags) {
          ctx.setConfig({ ...ctx.getConfig(), flags: flagRes.data.flags });
        }
        await refreshOrigins();
      })();
      return;
    }

    void (async () => {
      try {
        const perms = ctx.chromeApi?.permissions;
        if (typeof perms?.remove === 'function') {
          await perms.remove({ origins: [...OPTIONAL_HOST_PATTERNS] });
        }
      } catch {
        // Ignore permission removal errors.
      }
      const flagRes = await ctx.sendMessage<{ flags: PublicConfigSnapshot['flags'] }>('updateFlags', { allSitesGranted: false });
      if (flagRes.success && flagRes.data?.flags) {
        ctx.setConfig({ ...ctx.getConfig(), flags: flagRes.data.flags });
      }
      await refreshOrigins();
    })();
  });

  // Subscribe to chrome.permissions.onAdded / onRemoved for live origin sync.
  const onPermissionsChanged = (): void => {
    void refreshOrigins();
  };
  let permissionsListenersAttached = false;
  try {
    const perms = ctx.chromeApi?.permissions;
    if (perms?.onAdded && perms?.onRemoved) {
      perms.onAdded.addListener(onPermissionsChanged);
      perms.onRemoved.addListener(onPermissionsChanged);
      permissionsListenersAttached = true;
    }
  } catch {
    // Ignore invalidated context errors.
  }

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.sites');
    allSitesLabel.textContent = t('settings.sites.allowAllSites');
    originsLegend.textContent = t('settings.sites.grantedOrigins');
    watchedLegend.textContent = t('settings.sites.watchedTopics');
    learnedLegend.textContent = t('settings.sites.learnedSites');
    rulesLegend.textContent = t('settings.sites.rules');
    rulesHint.textContent = t('settings.sites.rulesHint');
    addInput.setAttribute('aria-label', t('settings.sites.ruleHost'));
    addSelect.setAttribute('aria-label', t('settings.sites.ruleFor'));
    for (const option of addSelect.querySelectorAll('option')) {
      option.textContent = t(`siteRule.${option.value}`);
    }
    addBtn.textContent = t('settings.sites.ruleAdd');
    updateKeyHint();
    renderRules();
    if (!sitesAlert.hidden) {
      sitesAlert.textContent = t('settings.sites.allSitesDenied');
    }
    renderOrigins();
    renderWatched();
    renderLearnedSites();
  };

  const hydrate = async (config: PublicConfigSnapshot): Promise<void> => {
    allSitesSwitch.checked = config.flags.allSitesGranted;
    renderRules();
    await Promise.all([refreshOrigins(), refreshWatched(), refreshLearnedSites()]);
  };

  updateLabels();

  return {
    id: 'sites',
    element: section,
    hydrate,
    updateLabels,
    dispose() {
      if (permissionsListenersAttached) {
        permissionsListenersAttached = false;
        try {
          ctx.chromeApi?.permissions?.onAdded?.removeListener(onPermissionsChanged);
          ctx.chromeApi?.permissions?.onRemoved?.removeListener(onPermissionsChanged);
        } catch {
          // Ignore invalidated context errors.
        }
      }
    }
  };
}
