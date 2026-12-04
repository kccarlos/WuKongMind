// Native <dialog> ScriptReviewSheet (`data-testid="script-review-sheet"`).
// Handles BOTH Agent `scriptApprovalRequested` and URL import `ScriptImportPreview`.
// Highlights *://*/*, @connect * and local/ignored @connect hosts, unsupported grants, and upstream host changes in cinnabar.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { connectHostRisk, isBroadEverySiteRule } from '@/shared/scripts';
import type { ScriptApprovalRequest, ScriptImportPreview } from '@/shared/types/scripts';

export type ScriptReviewDecision =
  | { readonly kind: 'approval'; readonly requestId: string; readonly approved: boolean; readonly turnOn: boolean }
  | {
      readonly kind: 'import';
      readonly url: string;
      readonly existingScriptId?: string;
      readonly confirmed: boolean;
      readonly enable: boolean;
    };

export interface ScriptReviewSheetCallbacks {
  readonly onDecision: (decision: ScriptReviewDecision) => Promise<void> | void;
  /** Inline Allow User Scripts notice, or null while user scripts are on. */
  readonly userScriptsNotice?: () => HTMLElement | null;
}

export interface ScriptReviewSheetView {
  readonly dialog: HTMLDialogElement;
  showApproval(request: ScriptApprovalRequest): void;
  showImportPreview(preview: ScriptImportPreview): void;
  close(): void;
  isOpen(): boolean;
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

export function mountScriptReviewSheet(dialog: HTMLDialogElement, callbacks: ScriptReviewSheetCallbacks): ScriptReviewSheetView {
  const doc = dialog.ownerDocument ?? document;

  dialog.classList.add('wk-dialog', 'wk-script-review-dialog');
  dialog.setAttribute('data-testid', 'script-review-sheet');
  dialog.setAttribute('aria-labelledby', 'wk-script-review-title');

  let activeMode: { kind: 'approval'; requestId: string } | { kind: 'import'; url: string; existingScriptId?: string } | null = null;
  let settled = false;
  let openGeneration = 0;

  const openNativeDialog = (): void => {
    if (dialog.open) {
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
    if (!activeMode || settled) {
      return;
    }
    settled = true;
    openGeneration += 1;
    const mode = activeMode;
    activeMode = null;
    closeNativeDialog();
    const decision: ScriptReviewDecision =
      mode.kind === 'approval'
        ? { kind: 'approval', requestId: mode.requestId, approved: false, turnOn: false }
        : {
            kind: 'import',
            url: mode.url,
            ...(mode.existingScriptId ? { existingScriptId: mode.existingScriptId } : {}),
            confirmed: false,
            enable: false
          };
    let decisionPromise: Promise<void> | void;
    try {
      decisionPromise = callbacks.onDecision(decision);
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
  };

  const onCancel = (event: Event): void => {
    event.preventDefault();
    settleCancel();
  };
  dialog.addEventListener('cancel', onCancel);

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

  const renderCommonBody = (opts: {
    title: string;
    scriptName: string;
    sourceText: string;
    versionText?: string;
    matchRules: readonly string[];
    grants: readonly string[];
    connectHosts: readonly string[];
    unsupportedGrants: readonly string[];
    changedHost?: { readonly oldHost: string; readonly newHost: string };
    isPageWorld?: boolean;
    requires: ReadonlyArray<{ readonly url: string; readonly sizeBytes: number }>;
    addedGrants?: readonly string[];
    addedMatches?: readonly string[];
    addedConnects?: readonly string[];
    extraWarnings?: readonly string[];
    codeText: string;
    buttons: ReadonlyArray<{ readonly label: string; readonly variant: 'primary' | 'secondary' | 'danger'; readonly onClick: () => void }>;
  }): void => {
    const frag = doc.createDocumentFragment();

    const titleEl = doc.createElement('h2');
    titleEl.id = 'wk-script-review-title';
    titleEl.className = 'wk-type-headline';
    titleEl.textContent = opts.title;
    frag.appendChild(titleEl);

    const nameEl = doc.createElement('p');
    nameEl.className = 'wk-type-subheadline wk-review-name';
    nameEl.textContent = opts.scriptName;
    frag.appendChild(nameEl);

    const metaRow = doc.createElement('div');
    metaRow.className = 'wk-review-meta';

    const sourceSeal = doc.createElement('span');
    sourceSeal.className = 'wk-seal';
    sourceSeal.textContent = `${t('scriptReview.sourceLabel')}: ${opts.sourceText}`;
    metaRow.appendChild(sourceSeal);

    if (opts.versionText) {
      const verSeal = doc.createElement('span');
      verSeal.className = 'wk-seal wk-seal-gold';
      verSeal.textContent = `${t('scriptReview.versionLabel')}: ${opts.versionText}`;
      metaRow.appendChild(verSeal);
    }
    frag.appendChild(metaRow);

    // High-risk cinnabar warnings
    if (opts.changedHost) {
      appendRiskBanner(
        frag,
        t('scriptReview.warningHostChanged', {
          previousHost: opts.changedHost.oldHost,
          nextHost: opts.changedHost.newHost
        })
      );
    }

    if (opts.matchRules.some(rule => isBroadEverySiteRule(rule) || rule.trim() === '*://*/*')) {
      appendRiskBanner(frag, t('scriptReview.warningAllSites'));
    }

    if (opts.connectHosts.some(host => connectHostRisk(host) === 'any')) {
      appendRiskBanner(frag, t('scriptReview.warningAnyConnect'));
    }

    const localConnects = opts.connectHosts.filter(host => connectHostRisk(host) === 'local');
    if (localConnects.length > 0) {
      appendRiskBanner(frag, t('scriptReview.warningLocalConnect', { hosts: localConnects.join(', ') }));
    }

    const ignoredConnects = opts.connectHosts.filter(host => connectHostRisk(host) === 'invalid');
    if (ignoredConnects.length > 0) {
      appendRiskBanner(frag, t('scriptReview.warningIgnoredConnect', { hosts: ignoredConnects.join(', ') }));
    }

    if (opts.unsupportedGrants.length > 0) {
      appendRiskBanner(
        frag,
        t('scriptReview.warningUnsupportedGrants', {
          grants: opts.unsupportedGrants.join(', ')
        })
      );
    }

    if (opts.isPageWorld) {
      appendRiskBanner(frag, t('scriptReview.warningMainWorld'));
    }

    if (opts.extraWarnings) {
      for (const warn of opts.extraWarnings) {
        if (warn.trim()) {
          appendRiskBanner(frag, warn.trim());
        }
      }
    }

    appendSectionList(
      frag,
      t('scriptReview.matchesLabel'),
      opts.matchRules,
      rule => isBroadEverySiteRule(rule) || rule.trim() === '*://*/*'
    );

    const unsupportedSet = new Set(opts.unsupportedGrants);
    const allGrants = [...opts.grants, ...opts.unsupportedGrants.filter(g => !opts.grants.includes(g))];
    appendSectionList(frag, t('scriptReview.grantsLabel'), allGrants, grant => unsupportedSet.has(grant));

    appendSectionList(frag, t('scriptReview.connectsLabel'), opts.connectHosts, host => connectHostRisk(host) !== null);

    // Saved scripts run without a connect-src limit (see ScriptManager.registerScriptInChrome), so say it plainly.
    const networkNote = doc.createElement('p');
    networkNote.className = 'wk-type-caption wk-muted';
    networkNote.dataset.testid = 'script-review-network-note';
    networkNote.textContent = t('scriptReview.networkNote');
    frag.appendChild(networkNote);

    if (opts.requires.length > 0) {
      const reqItems = opts.requires.map(r => `${r.url} (${formatBytes(r.sizeBytes)})`);
      appendSectionList(frag, t('scriptReview.requiresLabel'), reqItems);
    }

    // Update diff highlights
    const diffLines: string[] = [];
    if (opts.addedGrants && opts.addedGrants.length > 0) {
      diffLines.push(`+ @grant: ${opts.addedGrants.join(', ')}`);
    }
    if (opts.addedMatches && opts.addedMatches.length > 0) {
      diffLines.push(`+ @match: ${opts.addedMatches.join(', ')}`);
    }
    if (opts.addedConnects && opts.addedConnects.length > 0) {
      diffLines.push(`+ @connect: ${opts.addedConnects.join(', ')}`);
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
    pre.className = 'wk-code-block wk-review-code';
    pre.tabIndex = 0;
    const code = doc.createElement('code');
    code.textContent = opts.codeText.slice(0, 12_000);
    pre.appendChild(code);
    codeSec.appendChild(pre);
    frag.appendChild(codeSec);

    const userScriptsNotice = callbacks.userScriptsNotice?.();
    if (userScriptsNotice) {
      frag.appendChild(userScriptsNotice);
    }

    // Actions
    const actions = doc.createElement('div');
    actions.className = 'wk-dialog-actions';
    for (const spec of opts.buttons) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className =
        spec.variant === 'primary'
          ? 'wk-btn wk-btn-primary'
          : spec.variant === 'danger'
            ? 'wk-btn wk-btn-danger'
            : 'wk-btn wk-btn-secondary';
      btn.textContent = spec.label;
      btn.addEventListener('click', spec.onClick);
      actions.appendChild(btn);
    }
    frag.appendChild(actions);

    dialog.replaceChildren(frag);
    openNativeDialog();
  };

  const showApproval = (request: ScriptApprovalRequest): void => {
    openGeneration += 1;
    activeMode = { kind: 'approval', requestId: request.requestId };
    settled = false;

    const resolveApproval = (approved: boolean, turnOn: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      activeMode = null;
      const gen = openGeneration;
      for (const btn of dialog.querySelectorAll('button')) {
        btn.disabled = true;
      }
      let decisionPromise: Promise<void> | void;
      try {
        decisionPromise = callbacks.onDecision({ kind: 'approval', requestId: request.requestId, approved, turnOn });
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

    const codeParts = [request.js, request.css ? `/* CSS */\n${request.css}` : ''].filter(Boolean);

    const isUpdate = request.mode === 'update';
    const buttons = isUpdate
      ? ([
          { label: t('common.cancel'), variant: 'secondary', onClick: () => resolveApproval(false, false) },
          { label: t('scriptReview.approveUpdate'), variant: 'primary', onClick: () => resolveApproval(true, true) }
        ] as const)
      : ([
          { label: t('common.cancel'), variant: 'secondary', onClick: () => resolveApproval(false, false) },
          { label: t('scriptReview.addKeepOff'), variant: 'secondary', onClick: () => resolveApproval(true, false) },
          { label: t('scriptReview.addAndTurnOn'), variant: 'primary', onClick: () => resolveApproval(true, true) }
        ] as const);

    renderCommonBody({
      title: isUpdate ? t('scriptReview.titleUpdate') : t('scriptReview.titleAgent'),
      scriptName: request.name,
      sourceText: request.sourceHost || 'Agent',
      matchRules: request.matchRules,
      grants: request.grants,
      connectHosts: request.connectHosts,
      unsupportedGrants: request.unsupportedGrants,
      requires: request.requireSizes ?? [],
      extraWarnings: request.warnings,
      codeText: codeParts.join('\n\n'),
      buttons
    });
  };

  const showImportPreview = (preview: ScriptImportPreview): void => {
    openGeneration += 1;
    activeMode = {
      kind: 'import',
      url: preview.installUrl,
      ...(preview.existingScriptId ? { existingScriptId: preview.existingScriptId } : {})
    };
    settled = false;

    const resolveImport = (confirmed: boolean, enable: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      activeMode = null;
      const gen = openGeneration;
      for (const btn of dialog.querySelectorAll('button')) {
        btn.disabled = true;
      }
      let decisionPromise: Promise<void> | void;
      try {
        decisionPromise = callbacks.onDecision({
          kind: 'import',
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

    const unsupportedGrants = preview.unsupportedItems.filter(item => item.kind === 'grant').map(item => item.value);
    const isUpdate = preview.mode === 'update';
    const buttons = isUpdate
      ? ([
          { label: t('common.cancel'), variant: 'secondary', onClick: () => resolveImport(false, false) },
          { label: t('scriptReview.approveUpdate'), variant: 'primary', onClick: () => resolveImport(true, true) }
        ] as const)
      : ([
          { label: t('common.cancel'), variant: 'secondary', onClick: () => resolveImport(false, false) },
          { label: t('scriptReview.addKeepOff'), variant: 'secondary', onClick: () => resolveImport(true, false) },
          { label: t('scriptReview.addAndTurnOn'), variant: 'primary', onClick: () => resolveImport(true, true) }
        ] as const);

    const extraWarnings = preview.warnings
      .filter(w => w.code !== 'every_site' && w.code !== 'connect_all' && w.code !== 'host_changed' && w.code !== 'unsupported_grant')
      .map(w => w.message);

    renderCommonBody({
      title: isUpdate ? t('scriptReview.titleUpdate') : t('scriptReview.titleNew'),
      scriptName: preview.candidate.name,
      sourceText: preview.sourceHost || preview.finalUrl,
      versionText: preview.candidate.metadata.authorVersion,
      matchRules: preview.candidate.matchRules,
      grants: preview.candidate.metadata.grants,
      connectHosts: preview.candidate.metadata.connectHosts,
      unsupportedGrants,
      changedHost: preview.diff?.changedHost,
      isPageWorld: preview.candidate.environment === 'page',
      requires: preview.requires.map(r => ({ url: r.url, sizeBytes: r.sizeBytes })),
      addedGrants: preview.diff?.addedGrants,
      addedMatches: preview.diff?.addedMatches,
      addedConnects: preview.diff?.addedConnects,
      extraWarnings,
      codeText: preview.rawSource || preview.candidate.js,
      buttons
    });
  };

  return {
    dialog,
    showApproval,
    showImportPreview,
    close() {
      openGeneration += 1;
      activeMode = null;
      settled = true;
      closeNativeDialog();
    },
    isOpen: () => dialog.open || dialog.hasAttribute('open'),
    dispose() {
      openGeneration += 1;
      activeMode = null;
      settled = true;
      dialog.removeEventListener('cancel', onCancel);
    }
  };
}
