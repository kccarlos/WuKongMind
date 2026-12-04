// `This page` native popover (`data-testid="this-page-popover"`).
// Strictly scoped to targetTabId URL/host: Following switch, matching scripts with switches,
// GM_registerMenuCommand buttons, Delete -> 8s UndoToast, `Let the Agent fix it` ONLY for script/api errors,
// muted --ink-muted notice (ZERO fix button, ZERO cinnabar) for service-only errors,
// synchronous host permission request, the agent's rule for this site (Allow / Ask / Block),
// non-link Allow User Scripts banner, and Dev Mode Site Inspector button.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { buildExtensionsSettingsUrl, isRestrictedBrowserUrl, requestHostPermission } from '@/shared/permissions';
import { matchesUrlRules } from '@/shared/scripts';
import type { PageContext } from '@/shared/types/agent';
import type { SiteRule } from '@/shared/types/config';
import type { ScriptMenuCommand, UserScriptRecord } from '@/shared/types/scripts';
import { SITE_IDS } from '@/shared/types/sites';
import { createIcon } from '../components/icons';

const FORUM_SITE_SET: ReadonlySet<string> = new Set(SITE_IDS);

export interface ThisPagePopoverData {
  readonly pageContext: (PageContext & { adapter?: string | null }) | null;
  readonly scripts: readonly UserScriptRecord[];
  readonly menuCommands: readonly ScriptMenuCommand[];
  readonly developerMode: boolean;
  readonly userScriptsAvailable: boolean;
  readonly hasHostAccess: boolean;
  readonly extensionId: string;
  /** The agent's rule for this page's site; undefined when the site follows the mode. */
  readonly siteRule?: SiteRule;
}

export interface ThisPagePopoverCallbacks {
  readonly onToggleFollow: (following: boolean) => Promise<void> | void;
  readonly onCheckWatchNow: () => Promise<void> | void;
  readonly onToggleScript: (scriptId: string, enabled: boolean) => Promise<void> | void;
  readonly onInvokeMenuCommand: (scriptId: string, commandId: string) => Promise<void> | void;
  readonly onFixScript: (scriptId: string) => Promise<void> | void;
  readonly onDeleteScript: (script: UserScriptRecord) => Promise<void> | void;
  readonly onHostPermissionResult?: (granted: boolean) => Promise<void> | void;
  readonly onRevokeHostPermission?: (url: string) => Promise<void> | void;
  readonly onOpenSiteInspector: () => Promise<void> | void;
  readonly onSetSiteRule?: (rule: SiteRule | undefined) => Promise<void> | void;
  readonly requestHostPermissionFn?: (url: string) => Promise<boolean>;
}

export interface ThisPagePopoverView {
  readonly element: HTMLElement;
  render(data: ThisPagePopoverData): void;
  toggle(triggerEl?: HTMLElement | null): void;
  open(triggerEl?: HTMLElement | null): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function filterScriptsForPage(
  pageContext: (PageContext & { adapter?: string | null }) | null,
  scripts: readonly UserScriptRecord[]
): UserScriptRecord[] {
  const url = pageContext?.url?.trim() ?? '';
  if (!url) {
    return [];
  }
  return scripts.filter(script => {
    const excludes = script.metadata?.excludePatterns ?? [];
    return matchesUrlRules(url, script.matchRules, excludes);
  });
}

export function classifyScriptErrorState(script: UserScriptRecord): 'none' | 'fixable' | 'service-only' {
  const hasFixable = Boolean(script.disabledReason) || script.errors.some(err => err.kind === 'script' || err.kind === 'api');
  if (hasFixable) {
    return 'fixable';
  }
  const hasService = script.errors.some(err => err.kind === 'service');
  return hasService ? 'service-only' : 'none';
}

export function mountThisPagePopover(container: HTMLElement, callbacks: ThisPagePopoverCallbacks): ThisPagePopoverView {
  const doc = container.ownerDocument ?? document;
  const reqHostPerm = callbacks.requestHostPermissionFn ?? (url => requestHostPermission(url));

  container.id = container.id || 'this-page-popover';
  container.classList.add('wk-popover', 'wk-this-page-popover');
  container.setAttribute('popover', 'auto');
  container.setAttribute('data-testid', 'this-page-popover');

  let openState = false;
  let lastTrigger: HTMLElement | null = null;
  const supportsNativePopover = typeof (container as HTMLElement & { showPopover?: () => void }).showPopover === 'function';
  if (!supportsNativePopover) {
    container.hidden = true;
    container.removeAttribute('data-fallback-open');
  }

  const onNativeToggle = (event: Event): void => {
    const toggleEv = event as ToggleEvent;
    openState = toggleEv.newState === 'open';
    if (!openState && lastTrigger) {
      lastTrigger.focus();
    }
  };
  container.addEventListener('toggle', onNativeToggle);

  const open = (triggerEl?: HTMLElement | null): void => {
    if (triggerEl) {
      lastTrigger = triggerEl;
    }
    if (supportsNativePopover) {
      try {
        container.removeAttribute('data-fallback-open');
        (container as HTMLElement & { showPopover: () => void }).showPopover();
        openState = true;
        return;
      } catch {
        // Fall through to hidden fallback if popover API throws in test DOM.
      }
    }
    container.hidden = false;
    container.setAttribute('data-fallback-open', 'true');
    openState = true;
  };

  const close = (): void => {
    if (supportsNativePopover) {
      try {
        container.removeAttribute('data-fallback-open');
        (container as HTMLElement & { hidePopover: () => void }).hidePopover();
        openState = false;
        return;
      } catch {
        // Fall through to hidden fallback.
      }
    }
    container.hidden = true;
    container.removeAttribute('data-fallback-open');
    openState = false;
    lastTrigger?.focus();
  };

  const toggle = (triggerEl?: HTMLElement | null): void => {
    if (openState) {
      close();
    } else {
      open(triggerEl);
    }
  };

  const render = (data: ThisPagePopoverData): void => {
    const frag = doc.createDocumentFragment();
    const ctx = data.pageContext;
    const pageUrl = ctx?.url ?? '';
    const pageHost = ctx?.host ?? '';

    // 1. Header
    const header = doc.createElement('div');
    header.className = 'wk-popover-header';

    const titleWrap = doc.createElement('div');
    titleWrap.className = 'wk-popover-title-wrap';

    const heading = doc.createElement('h2');
    heading.className = 'wk-type-headline';
    heading.textContent = ctx?.title || t('sidepanel.thisPage.title');
    titleWrap.appendChild(heading);

    if (pageHost || pageUrl) {
      const urlLine = doc.createElement('p');
      urlLine.className = 'wk-type-code wk-muted wk-truncate';
      urlLine.textContent = pageHost || pageUrl;
      titleWrap.appendChild(urlLine);
    }

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-icon';
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.appendChild(createIcon('close', doc, 16));
    closeBtn.addEventListener('click', () => close());

    header.appendChild(titleWrap);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    // 2. Allow User Scripts warning (non-link chrome://extensions/?id=<id>)
    if (!data.userScriptsAvailable) {
      const banner = doc.createElement('div');
      banner.className = 'wk-banner wk-banner-warning';

      const bannerTitle = doc.createElement('p');
      bannerTitle.className = 'wk-type-subheadline';
      bannerTitle.textContent = t('settings.scripts.allowUserScriptsBanner');
      banner.appendChild(bannerTitle);

      const bannerDesc = doc.createElement('p');
      bannerDesc.className = 'wk-type-footnote';
      bannerDesc.textContent = t('sidepanel.composer.userScriptsBody');
      banner.appendChild(bannerDesc);

      const urlCode = doc.createElement('code');
      urlCode.className = 'wk-type-code wk-extensions-url';
      urlCode.textContent = buildExtensionsSettingsUrl(data.extensionId);
      banner.appendChild(urlCode);

      frag.appendChild(banner);
    }

    // 3. Following section (recognized forum thread)
    const adapter = ctx?.adapter ?? ctx?.siteId ?? null;
    const isForumThread = typeof adapter === 'string' && FORUM_SITE_SET.has(adapter) && Boolean(ctx?.topicId);
    if (isForumThread) {
      const discSection = doc.createElement('section');
      discSection.className = 'wk-popover-section';

      const secTitle = doc.createElement('h3');
      secTitle.className = 'wk-type-caption wk-muted';
      secTitle.textContent = t('sidepanel.thisPage.discussionSection');
      discSection.appendChild(secTitle);

      const followRow = doc.createElement('div');
      followRow.className = 'wk-popover-row';

      const followLabel = doc.createElement('label');
      followLabel.className = 'wk-switch-label';
      followLabel.setAttribute('for', 'wk-this-page-follow-switch');
      followLabel.textContent = t('sidepanel.thisPage.following');

      const followSwitch = doc.createElement('input');
      followSwitch.type = 'checkbox';
      followSwitch.id = 'wk-this-page-follow-switch';
      followSwitch.role = 'switch';
      followSwitch.className = 'wk-switch';
      followSwitch.checked = ctx?.isFollowing === true;
      followSwitch.setAttribute('aria-label', t('sidepanel.thisPage.following'));
      followSwitch.addEventListener('change', () => {
        void callbacks.onToggleFollow(followSwitch.checked);
      });

      followRow.appendChild(followLabel);
      followRow.appendChild(followSwitch);
      discSection.appendChild(followRow);

      const checkNowBtn = doc.createElement('button');
      checkNowBtn.type = 'button';
      checkNowBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
      checkNowBtn.textContent = t('sidepanel.thisPage.checkNow');
      checkNowBtn.addEventListener('click', () => {
        void callbacks.onCheckWatchNow();
      });
      discSection.appendChild(checkNowBtn);

      frag.appendChild(discSection);
    }

    // 4. Scripts strictly matching this page
    const scriptsSection = doc.createElement('section');
    scriptsSection.className = 'wk-popover-section';

    const scriptsHeading = doc.createElement('h3');
    scriptsHeading.className = 'wk-type-caption wk-muted';
    scriptsHeading.textContent = t('sidepanel.thisPage.scriptsSection');
    scriptsSection.appendChild(scriptsHeading);

    const matchingScripts = filterScriptsForPage(ctx, data.scripts);
    if (matchingScripts.length === 0) {
      const empty = doc.createElement('p');
      empty.className = 'wk-type-footnote wk-muted';
      empty.textContent = t('sidepanel.thisPage.noScripts');
      scriptsSection.appendChild(empty);
    } else {
      const list = doc.createElement('ul');
      list.className = 'wk-popover-script-list';

      for (const script of matchingScripts) {
        const li = doc.createElement('li');
        li.className = 'wk-popover-script-item';
        li.dataset.scriptId = script.id;

        const top = doc.createElement('div');
        top.className = 'wk-popover-row';

        const nameCol = doc.createElement('div');
        nameCol.className = 'wk-popover-script-meta';

        const nameEl = doc.createElement('span');
        nameEl.className = 'wk-type-subheadline';
        nameEl.textContent = script.name;
        nameCol.appendChild(nameEl);

        if (script.metadata?.provides && script.metadata.provides.length > 0) {
          const readerTag = doc.createElement('span');
          readerTag.className = 'wk-type-caption wk-muted';
          readerTag.textContent = t('sidepanel.thisPage.readsThisSite');
          nameCol.appendChild(readerTag);
        }

        const sw = doc.createElement('input');
        sw.type = 'checkbox';
        sw.role = 'switch';
        sw.className = 'wk-switch';
        sw.checked = script.enabled;
        sw.setAttribute('aria-label', script.name);
        sw.addEventListener('change', () => {
          void callbacks.onToggleScript(script.id, sw.checked);
        });

        top.appendChild(nameCol);
        top.appendChild(sw);
        li.appendChild(top);

        // Registered GM_registerMenuCommand buttons for this script
        const cmds = data.menuCommands.filter(cmd => cmd.scriptId === script.id);
        if (cmds.length > 0) {
          const cmdWrap = doc.createElement('div');
          cmdWrap.className = 'wk-popover-cmd-list';
          for (const cmd of cmds) {
            const cmdBtn = doc.createElement('button');
            cmdBtn.type = 'button';
            cmdBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
            cmdBtn.textContent = cmd.title;
            cmdBtn.addEventListener('click', () => {
              void callbacks.onInvokeMenuCommand(script.id, cmd.commandId);
            });
            cmdWrap.appendChild(cmdBtn);
          }
          li.appendChild(cmdWrap);
        }

        // Error state differentiation: script/api -> fixable with "Let the Agent fix it"; service -> muted notice ONLY!
        const errState = classifyScriptErrorState(script);
        if (errState === 'fixable') {
          const latestErr =
            script.errors.find(err => err.kind === 'script' || err.kind === 'api') ?? script.errors[script.errors.length - 1];
          const errText = latestErr?.message || script.disabledReason || t('error.unknown');

          const errEl = doc.createElement('p');
          errEl.className = 'wk-type-footnote wk-script-error-text';
          errEl.dataset.tone = 'error';
          errEl.textContent = errText;
          li.appendChild(errEl);

          const fixBtn = doc.createElement('button');
          fixBtn.type = 'button';
          fixBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
          fixBtn.textContent = t('sidepanel.thisPage.fixScript');
          fixBtn.addEventListener('click', () => {
            close();
            void callbacks.onFixScript(script.id);
          });
          li.appendChild(fixBtn);
        } else if (errState === 'service-only') {
          // Strictly muted --ink-muted notice: ZERO fix button, ZERO cinnabar!
          const latestSvc = script.errors.find(err => err.kind === 'service');
          const svcEl = doc.createElement('p');
          svcEl.className = 'wk-type-footnote wk-service-notice';
          svcEl.dataset.errorKind = 'service';
          svcEl.textContent = latestSvc?.message
            ? `${t('sidepanel.thisPage.serviceErrorNotice')} ${latestSvc.message}`
            : t('sidepanel.thisPage.serviceErrorNotice');
          li.appendChild(svcEl);
        }

        const itemActions = doc.createElement('div');
        itemActions.className = 'wk-popover-item-actions';

        const delBtn = doc.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'wk-btn wk-btn-danger wk-btn-compact';
        delBtn.textContent = t('common.delete');
        delBtn.setAttribute('aria-label', `${t('common.delete')} ${script.name}`);
        delBtn.addEventListener('click', () => {
          void callbacks.onDeleteScript(script);
        });
        itemActions.appendChild(delBtn);
        li.appendChild(itemActions);

        list.appendChild(li);
      }

      scriptsSection.appendChild(list);
    }
    frag.appendChild(scriptsSection);

    // 5. Learned reader status
    if (ctx?.hasLearnedReader) {
      const readerSection = doc.createElement('section');
      readerSection.className = 'wk-popover-section';

      const rTitle = doc.createElement('h3');
      rTitle.className = 'wk-type-caption wk-muted';
      rTitle.textContent = t('sidepanel.thisPage.learnedReaderSection');
      readerSection.appendChild(rTitle);

      const rStatus = doc.createElement('p');
      rStatus.className = 'wk-type-footnote';
      rStatus.textContent = ctx.hasScriptErrors ? t('sidepanel.thisPage.learnedReaderBroken') : t('sidepanel.thisPage.learnedReaderActive');
      readerSection.appendChild(rStatus);

      frag.appendChild(readerSection);
    }

    // 6. Site host permission section (synchronous click gesture BEFORE any await!)
    if (pageUrl && !isRestrictedBrowserUrl(pageUrl)) {
      const siteSection = doc.createElement('section');
      siteSection.className = 'wk-popover-section';

      const sTitle = doc.createElement('h3');
      sTitle.className = 'wk-type-caption wk-muted';
      sTitle.textContent = t('sidepanel.thisPage.siteSection');
      siteSection.appendChild(sTitle);

      const sStatus = doc.createElement('p');
      sStatus.className = 'wk-type-footnote wk-muted';
      sStatus.textContent = data.hasHostAccess
        ? t('sidepanel.thisPage.hostGranted', { host: pageHost || pageUrl })
        : t('sidepanel.thisPage.hostNotGranted', { host: pageHost || pageUrl });
      siteSection.appendChild(sStatus);

      const ruleRow = doc.createElement('div');
      ruleRow.className = 'wk-popover-row';
      const ruleLabel = doc.createElement('label');
      ruleLabel.className = 'wk-switch-label';
      ruleLabel.htmlFor = 'wk-this-page-site-rule';
      ruleLabel.textContent = t('sidepanel.thisPage.siteRule');
      const ruleSelect = doc.createElement('select');
      ruleSelect.id = 'wk-this-page-site-rule';
      ruleSelect.className = 'wk-popover-select';
      ruleSelect.setAttribute('data-testid', 'select-site-rule');
      for (const [value, label] of [
        ['', t('sidepanel.thisPage.siteRuleDefault')],
        ['allow', t('siteRule.allow')],
        ['ask', t('siteRule.ask')],
        ['block', t('siteRule.block')]
      ] as const) {
        const option = doc.createElement('option');
        option.value = value;
        option.textContent = label;
        ruleSelect.appendChild(option);
      }
      ruleSelect.value = data.siteRule ?? '';
      ruleSelect.addEventListener('change', () => {
        void callbacks.onSetSiteRule?.((ruleSelect.value || undefined) as SiteRule | undefined);
      });
      ruleRow.append(ruleLabel, ruleSelect);
      siteSection.appendChild(ruleRow);

      if (!data.hasHostAccess) {
        const grantBtn = doc.createElement('button');
        grantBtn.type = 'button';
        grantBtn.className = 'wk-btn wk-btn-primary wk-btn-compact';
        grantBtn.textContent = t('sidepanel.thisPage.grantHost');
        grantBtn.addEventListener('click', () => {
          // MV3 Rule 20: invoke permissions.request synchronously in the click turn BEFORE any await!
          const grantPromise = reqHostPerm(pageUrl);
          void (async () => {
            try {
              const granted = await grantPromise;
              await callbacks.onHostPermissionResult?.(granted);
            } catch {
              await callbacks.onHostPermissionResult?.(false);
            }
          })();
        });
        siteSection.appendChild(grantBtn);
      } else if (callbacks.onRevokeHostPermission) {
        const revokeBtn = doc.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
        revokeBtn.textContent = t('sidepanel.thisPage.revokeHost');
        revokeBtn.addEventListener('click', () => {
          void callbacks.onRevokeHostPermission?.(pageUrl);
        });
        siteSection.appendChild(revokeBtn);
      }

      frag.appendChild(siteSection);
    }

    // 7. Developer section — MUST NOT exist in DOM when developerMode === false!
    if (data.developerMode) {
      const devSection = doc.createElement('section');
      devSection.className = 'wk-popover-section';

      const devTitle = doc.createElement('h3');
      devTitle.className = 'wk-type-caption wk-muted';
      devTitle.textContent = t('sidepanel.thisPage.developerSection');
      devSection.appendChild(devTitle);

      const inspectorBtn = doc.createElement('button');
      inspectorBtn.type = 'button';
      inspectorBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
      inspectorBtn.textContent = t('sidepanel.thisPage.siteInspector');
      inspectorBtn.addEventListener('click', () => {
        close();
        void callbacks.onOpenSiteInspector();
      });
      devSection.appendChild(inspectorBtn);
      frag.appendChild(devSection);
    }

    container.replaceChildren(frag);
  };

  return {
    element: container,
    render,
    toggle,
    open,
    close,
    isOpen: () => openState,
    dispose() {
      container.removeEventListener('toggle', onNativeToggle);
    }
  };
}
