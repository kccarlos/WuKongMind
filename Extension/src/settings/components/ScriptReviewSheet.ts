// Settings native <dialog> ScriptReviewSheet (`data-testid="script-review-sheet"`).
// Self-contained in settings layer (zero sidepanel/background imports; zero .then() chains).
// Highlights *://*/*, @connect * and local/ignored @connect hosts, unsupported grants, main-world injection, and upstream host changes in cinnabar.

import { t } from '@/shared/locales/i18n';
import { connectHostRisk, isBroadEverySiteRule } from '@/shared/scripts';
import type { ScriptImportPreview } from '@/shared/types/scripts';

export interface SettingsScriptReviewDecision {
  readonly url: string;
  readonly existingScriptId?: string;
  readonly confirmed: boolean;
  readonly enable: boolean;
}

export interface SettingsScriptReviewSheet {
  readonly dialog: HTMLDialogElement;
  showImportPreview(preview: ScriptImportPreview, onDecision: (decision: SettingsScriptReviewDecision) => Promise<void> | void): void;
  close(): void;
  isOpen(): boolean;
  sweepIfClosed(): void;
  dispose(): void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function mountSettingsScriptReviewSheet(dialog: HTMLDialogElement): SettingsScriptReviewSheet {
  const doc = dialog.ownerDocument ?? document;

  dialog.classList.add('wk-dialog', 'wk-script-review-dialog');
  dialog.setAttribute('data-testid', 'script-review-sheet');
  dialog.setAttribute('aria-labelledby', 'wk-settings-script-review-title');

  let activePreview: ScriptImportPreview | null = null;
  let activeCallback: ((decision: SettingsScriptReviewDecision) => Promise<void> | void) | null = null;
  let settled = false;
  let openGeneration = 0;

  const isOpen = (): boolean => dialog.open || dialog.hasAttribute('open');

  const openNativeDialog = (): void => {
    if (isOpen()) {
      return;
    }
    if (typeof dialog.showModal === 'function') {
      try {
        dialog.showModal();
        return;
      } catch {
        // Fallback for happy-dom / non-modal test environments.
      }
    }
    dialog.setAttribute('open', '');
  };

  const cleanupClosedDialog = (): void => {
    if (isOpen()) {
      return;
    }
    dialog.returnValue = '';
    dialog.replaceChildren();
  };

  const closeNativeDialog = (): void => {
    if (typeof dialog.close === 'function') {
      try {
        dialog.close();
      } catch {
        dialog.removeAttribute('open');
      }
    } else {
      dialog.removeAttribute('open');
    }
    dialog.returnValue = '';
    dialog.replaceChildren();
  };

  const settleCancel = (): void => {
    if (!activePreview || settled) {
      cleanupClosedDialog();
      return;
    }
    settled = true;
    openGeneration += 1;
    const preview = activePreview;
    const callback = activeCallback;
    activePreview = null;
    activeCallback = null;
    closeNativeDialog();
    if (callback) {
      let decisionPromise: Promise<void> | void;
      try {
        decisionPromise = callback({
          url: preview.installUrl,
          ...(preview.existingScriptId ? { existingScriptId: preview.existingScriptId } : {}),
          confirmed: false,
          enable: false
        });
      } catch {
        return;
      }
      void (async () => {
        try {
          await decisionPromise;
        } catch {
          // Handled by caller; swallow here to prevent unhandledRejection.
        }
      })();
    }
  };

  const onCancel = (event: Event): void => {
    event.preventDefault();
    settleCancel();
  };

  const onClose = (): void => {
    // Re-open race guard: never wipe DOM if dialog was already re-opened before a queued 'close' ran.
    if (isOpen()) {
      return;
    }
    if (activePreview && !settled) {
      settleCancel();
      return;
    }
    cleanupClosedDialog();
  };

  dialog.addEventListener('cancel', onCancel);
  dialog.addEventListener('close', onClose);

  const appendRiskBanner = (parent: DocumentFragment, message: string): void => {
    const banner = doc.createElement('p');
    banner.className = 'wk-banner wk-banner-danger wk-risk-cinnabar';
    banner.dataset.tone = 'risk';
    banner.textContent = message;
    parent.appendChild(banner);
  };

  const appendSectionList = (
    parent: DocumentFragment,
    label: string,
    items: readonly string[],
    isDangerItem?: (value: string) => boolean
  ): void => {
    if (items.length === 0) {
      return;
    }
    const sec = doc.createElement('div');
    sec.className = 'wk-review-section';

    const heading = doc.createElement('p');
    heading.className = 'wk-type-caption wk-muted';
    heading.textContent = label;
    sec.appendChild(heading);

    const chips = doc.createElement('div');
    chips.className = 'wk-review-chips';
    for (const item of items) {
      const chip = doc.createElement('code');
      const risky = isDangerItem?.(item) === true;
      chip.className = risky ? 'wk-seal wk-seal-danger wk-risk-cinnabar' : 'wk-seal';
      if (risky) {
        chip.dataset.tone = 'risk';
      }
      chip.textContent = item;
      chips.appendChild(chip);
    }
    sec.appendChild(chips);
    parent.appendChild(sec);
  };

  const showImportPreview = (
    preview: ScriptImportPreview,
    onDecision: (decision: SettingsScriptReviewDecision) => Promise<void> | void
  ): void => {
    openGeneration += 1;
    activePreview = preview;
    activeCallback = onDecision;
    settled = false;

    const resolveImport = (confirmed: boolean, enable: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      const gen = openGeneration;
      const callback = activeCallback;
      activePreview = null;
      activeCallback = null;
      for (const btn of dialog.querySelectorAll('button')) {
        btn.disabled = true;
      }
      if (!callback) {
        if (openGeneration === gen) {
          closeNativeDialog();
        }
        return;
      }
      let decisionPromise: Promise<void> | void;
      try {
        decisionPromise = callback({
          url: preview.installUrl,
          ...(preview.existingScriptId ? { existingScriptId: preview.existingScriptId } : {}),
          confirmed,
          enable
        });
      } catch {
        if (openGeneration === gen) {
          closeNativeDialog();
        }
        return;
      }
      void (async () => {
        try {
          await decisionPromise;
        } catch {
          // Handled by caller; prevent unhandledRejection.
        } finally {
          if (openGeneration === gen) {
            closeNativeDialog();
          }
        }
      })();
    };

    const frag = doc.createDocumentFragment();
    const isUpdate = preview.mode === 'update';

    const titleEl = doc.createElement('h2');
    titleEl.id = 'wk-settings-script-review-title';
    titleEl.className = 'wk-type-headline';
    titleEl.textContent = isUpdate ? t('scriptReview.titleUpdate') : t('scriptReview.titleNew');
    frag.appendChild(titleEl);

    const nameEl = doc.createElement('p');
    nameEl.className = 'wk-type-subheadline wk-review-name';
    nameEl.textContent = preview.candidate.name;
    frag.appendChild(nameEl);

    const metaRow = doc.createElement('div');
    metaRow.className = 'wk-review-meta';

    const sourceSeal = doc.createElement('span');
    sourceSeal.className = 'wk-seal';
    sourceSeal.textContent = `${t('scriptReview.sourceLabel')}: ${preview.sourceHost || preview.finalUrl}`;
    metaRow.appendChild(sourceSeal);

    if (preview.candidate.metadata.authorVersion) {
      const verSeal = doc.createElement('span');
      verSeal.className = 'wk-seal wk-seal-gold';
      verSeal.textContent = `${t('scriptReview.versionLabel')}: ${preview.candidate.metadata.authorVersion}`;
      metaRow.appendChild(verSeal);
    }
    frag.appendChild(metaRow);

    const matchRules = preview.candidate.matchRules;
    const grants = preview.candidate.metadata.grants;
    const connectHosts = preview.candidate.metadata.connectHosts;
    const unsupportedGrants = preview.unsupportedItems.filter(item => item.kind === 'grant').map(item => item.value);

    // High-risk cinnabar warnings
    if (preview.diff?.changedHost) {
      appendRiskBanner(
        frag,
        t('scriptReview.warningHostChanged', {
          previousHost: preview.diff.changedHost.oldHost,
          nextHost: preview.diff.changedHost.newHost
        })
      );
    }

    if (matchRules.some(rule => isBroadEverySiteRule(rule) || rule.trim() === '*://*/*')) {
      appendRiskBanner(frag, t('scriptReview.warningAllSites'));
    }

    if (connectHosts.some(host => connectHostRisk(host) === 'any')) {
      appendRiskBanner(frag, t('scriptReview.warningAnyConnect'));
    }

    const localConnects = connectHosts.filter(host => connectHostRisk(host) === 'local');
    if (localConnects.length > 0) {
      appendRiskBanner(frag, t('scriptReview.warningLocalConnect', { hosts: localConnects.join(', ') }));
    }

    const ignoredConnects = connectHosts.filter(host => connectHostRisk(host) === 'invalid');
    if (ignoredConnects.length > 0) {
      appendRiskBanner(frag, t('scriptReview.warningIgnoredConnect', { hosts: ignoredConnects.join(', ') }));
    }

    if (unsupportedGrants.length > 0) {
      appendRiskBanner(frag, t('scriptReview.warningUnsupportedGrants', { grants: unsupportedGrants.join(', ') }));
    }

    if (preview.candidate.environment === 'page') {
      appendRiskBanner(frag, t('scriptReview.warningMainWorld'));
    }

    for (const warn of preview.warnings) {
      if (
        warn.code !== 'every_site'
        && warn.code !== 'connect_all'
        && warn.code !== 'host_changed'
        && warn.code !== 'unsupported_grant'
        && warn.message.trim()
      ) {
        appendRiskBanner(frag, warn.message.trim());
      }
    }

    appendSectionList(frag, t('scriptReview.matchesLabel'), matchRules, rule => isBroadEverySiteRule(rule) || rule.trim() === '*://*/*');

    const unsupportedSet = new Set(unsupportedGrants);
    const allGrants = [...grants, ...unsupportedGrants.filter(g => !grants.includes(g))];
    appendSectionList(frag, t('scriptReview.grantsLabel'), allGrants, grant => unsupportedSet.has(grant));

    appendSectionList(frag, t('scriptReview.connectsLabel'), connectHosts, host => connectHostRisk(host) !== null);

    // Saved scripts run without a connect-src limit (see ScriptManager.registerScriptInChrome), so say it plainly.
    const networkNote = doc.createElement('p');
    networkNote.className = 'wk-type-caption wk-muted';
    networkNote.dataset.testid = 'script-review-network-note';
    networkNote.textContent = t('scriptReview.networkNote');
    frag.appendChild(networkNote);

    if (preview.requires.length > 0) {
      const reqItems = preview.requires.map(r => `${r.url} (${formatBytes(r.sizeBytes)})`);
      appendSectionList(frag, t('scriptReview.requiresLabel'), reqItems);
    }

    // Update diff highlights
    const diffLines: string[] = [];
    if (preview.diff?.addedGrants && preview.diff.addedGrants.length > 0) {
      diffLines.push(`+ @grant: ${preview.diff.addedGrants.join(', ')}`);
    }
    if (preview.diff?.addedMatches && preview.diff.addedMatches.length > 0) {
      diffLines.push(`+ @match: ${preview.diff.addedMatches.join(', ')}`);
    }
    if (preview.diff?.addedConnects && preview.diff.addedConnects.length > 0) {
      diffLines.push(`+ @connect: ${preview.diff.addedConnects.join(', ')}`);
    }
    if (preview.diff?.addedLibraries && preview.diff.addedLibraries.length > 0) {
      diffLines.push(`+ @require: ${preview.diff.addedLibraries.join(', ')}`);
    }
    if (diffLines.length > 0) {
      const diffSec = doc.createElement('div');
      diffSec.className = 'wk-review-section';
      const diffHeading = doc.createElement('p');
      diffHeading.className = 'wk-type-caption wk-muted';
      diffHeading.textContent = t('scriptReview.diffLabel');
      diffSec.appendChild(diffHeading);

      const diffPre = doc.createElement('pre');
      diffPre.className = 'wk-code-block';
      const diffCode = doc.createElement('code');
      diffCode.textContent = diffLines.join('\n');
      diffPre.appendChild(diffCode);
      diffSec.appendChild(diffPre);
      frag.appendChild(diffSec);
    }

    // Code preview
    const codeSec = doc.createElement('div');
    codeSec.className = 'wk-review-section';
    const codeHeading = doc.createElement('p');
    codeHeading.className = 'wk-type-caption wk-muted';
    codeHeading.textContent = t('scriptReview.codeLabel');
    codeSec.appendChild(codeHeading);

    const pre = doc.createElement('pre');
    pre.className = 'wk-code-block';
    pre.tabIndex = 0;
    const code = doc.createElement('code');
    code.textContent = (preview.rawSource || preview.candidate.js).slice(0, 12_000);
    pre.appendChild(code);
    codeSec.appendChild(pre);
    frag.appendChild(codeSec);

    // Actions
    const actions = doc.createElement('div');
    actions.className = 'wk-dialog-actions';

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'wk-btn wk-btn-secondary';
    cancelBtn.textContent = t('common.cancel');
    cancelBtn.autofocus = true;
    cancelBtn.addEventListener('click', () => resolveImport(false, false));
    actions.appendChild(cancelBtn);

    if (isUpdate) {
      const updateBtn = doc.createElement('button');
      updateBtn.type = 'button';
      updateBtn.className = 'wk-btn wk-btn-primary';
      updateBtn.textContent = t('scriptReview.approveUpdate');
      updateBtn.addEventListener('click', () => resolveImport(true, true));
      actions.appendChild(updateBtn);
    } else {
      const keepOffBtn = doc.createElement('button');
      keepOffBtn.type = 'button';
      keepOffBtn.className = 'wk-btn wk-btn-secondary';
      keepOffBtn.textContent = t('scriptReview.addKeepOff');
      keepOffBtn.addEventListener('click', () => resolveImport(true, false));
      actions.appendChild(keepOffBtn);

      const addOnBtn = doc.createElement('button');
      addOnBtn.type = 'button';
      addOnBtn.className = 'wk-btn wk-btn-primary';
      addOnBtn.textContent = t('scriptReview.addAndTurnOn');
      addOnBtn.addEventListener('click', () => resolveImport(true, true));
      actions.appendChild(addOnBtn);
    }

    frag.appendChild(actions);
    dialog.replaceChildren(frag);
    openNativeDialog();
  };

  return {
    dialog,
    showImportPreview,
    close() {
      openGeneration += 1;
      activePreview = null;
      activeCallback = null;
      settled = true;
      closeNativeDialog();
    },
    isOpen,
    sweepIfClosed() {
      cleanupClosedDialog();
    },
    dispose() {
      openGeneration += 1;
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onClose);
      activePreview = null;
      activeCallback = null;
      settled = true;
      closeNativeDialog();
    }
  };
}
