// Developer Mode Views (strictly mounted/accessible ONLY when developerMode === true):
// 1. SiteInspectorView: discovered site.*/script.* tools + Trial buttons, 3 learned reader slots, learning log, Forget this site.
// 2. ToolTrialDialog: editable JSON <textarea> pre-populated via PageToolSchema.buildTrialSkeleton, Run -> result JSON & duration.
// 3. DeveloperWireModal: redacted wireExchanges viewer (zero leaked API keys/cookies).
// 4. TaskExportDialog: mandatory confirmation dialog before downloading redacted exportTask JSON.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { redactAuditText, redactUrlQuerySecrets } from '@/shared/safety/audit';
import type { AIWireExchange } from '@/shared/types/providers';
import type { SiteToolSlot } from '@/shared/types/sites';
import { SITE_TOOL_SLOTS } from '@/shared/types/sites';
import { PageToolSchema, type SiteInspectorDiscoveredTool, type SiteInspectorSnapshot, type ToolTrialResult } from '@/shared/types/webmcp';
import { createIcon } from '../components/icons';

function openNativeDialog(dialog: HTMLDialogElement): void {
  if (dialog.open) {
    return;
  }
  if (typeof dialog.showModal === 'function') {
    try {
      dialog.showModal();
      return;
    } catch {
      // Fallback for non-modal test environments.
    }
  }
  dialog.setAttribute('open', '');
}

function closeNativeDialog(dialog: HTMLDialogElement): void {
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
}

function attachNativeCloseCleanup(dialog: HTMLDialogElement): () => void {
  const handleNativeClose = (): void => {
    if (dialog.open || dialog.hasAttribute('open')) {
      return;
    }
    dialog.returnValue = '';
    dialog.replaceChildren();
  };
  dialog.addEventListener('close', handleNativeClose);
  return () => {
    dialog.removeEventListener('close', handleNativeClose);
  };
}

// ---------------------------------------------------------------------------
// 1. ToolTrialDialog
// ---------------------------------------------------------------------------

export interface ToolTrialCallbacks {
  readonly onRunTrial: (toolName: string, args: Record<string, unknown>, checkShape?: SiteToolSlot | boolean) => Promise<ToolTrialResult>;
  readonly onOpenChange?: (open: boolean) => void;
}

export interface ToolTrialDialogView {
  readonly dialog: HTMLDialogElement;
  open(tool: SiteInspectorDiscoveredTool): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function mountToolTrialDialog(dialog: HTMLDialogElement, callbacks: ToolTrialCallbacks): ToolTrialDialogView {
  const doc = dialog.ownerDocument ?? document;

  dialog.classList.add('wk-dialog', 'wk-tool-trial-dialog');
  dialog.setAttribute('data-testid', 'tool-trial-dialog');
  dialog.setAttribute('aria-labelledby', 'wk-tool-trial-title');

  let openNotified = false;
  const notifyOpenChange = (nextOpen: boolean): void => {
    if (openNotified === nextOpen) {
      return;
    }
    openNotified = nextOpen;
    callbacks.onOpenChange?.(nextOpen);
  };

  const closeDialog = (): void => {
    closeNativeDialog(dialog);
    notifyOpenChange(false);
  };

  const handleNativeClose = (): void => {
    if (dialog.open || dialog.hasAttribute('open')) {
      return;
    }
    dialog.returnValue = '';
    dialog.replaceChildren();
    notifyOpenChange(false);
  };
  dialog.addEventListener('close', handleNativeClose);

  const open = (tool: SiteInspectorDiscoveredTool): void => {
    const frag = doc.createDocumentFragment();

    const header = doc.createElement('div');
    header.className = 'wk-dialog-header';

    const title = doc.createElement('h2');
    title.id = 'wk-tool-trial-title';
    title.className = 'wk-type-headline';
    title.textContent = `${t('dev.trialTitle')}: ${tool.prefixedName}`;

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    closeBtn.textContent = t('common.close');
    closeBtn.addEventListener('click', () => closeDialog());

    header.appendChild(title);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    if (tool.description) {
      const desc = doc.createElement('p');
      desc.className = 'wk-type-footnote wk-muted';
      desc.textContent = tool.description;
      frag.appendChild(desc);
    }

    if (tool.warnsBeforeTrial || tool.source === 'site') {
      const warn = doc.createElement('p');
      warn.className = 'wk-banner wk-banner-warning';
      warn.textContent = t('dev.trialUntrustedWarning');
      frag.appendChild(warn);
    }

    const field = doc.createElement('div');
    field.className = 'wk-field';

    const argsLabel = doc.createElement('label');
    argsLabel.setAttribute('for', 'wk-tool-trial-args');
    argsLabel.className = 'wk-type-caption';
    argsLabel.textContent = t('dev.trialArgsLabel');
    field.appendChild(argsLabel);

    const textarea = doc.createElement('textarea');
    textarea.id = 'wk-tool-trial-args';
    textarea.className = 'wk-textarea wk-type-code';
    textarea.rows = 6;
    textarea.setAttribute('autocorrect', 'off');
    textarea.setAttribute('autocapitalize', 'none');
    textarea.setAttribute('spellcheck', 'false');
    const starter =
      tool.trialSkeleton && Object.keys(tool.trialSkeleton).length > 0 ? tool.trialSkeleton : PageToolSchema.buildTrialSkeleton(undefined);
    textarea.value = JSON.stringify(starter, null, 2);
    field.appendChild(textarea);
    frag.appendChild(field);

    const errorEl = doc.createElement('p');
    errorEl.className = 'wk-type-footnote wk-script-error-text';
    errorEl.dataset.tone = 'error';
    errorEl.hidden = true;
    frag.appendChild(errorEl);

    const actions = doc.createElement('div');
    actions.className = 'wk-dialog-actions';

    const backBtn = doc.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'wk-btn wk-btn-secondary';
    backBtn.textContent = t('common.back');
    backBtn.addEventListener('click', () => closeDialog());

    const runBtn = doc.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'wk-btn wk-btn-primary';
    runBtn.textContent = t('dev.trialRun');

    actions.appendChild(backBtn);
    actions.appendChild(runBtn);
    frag.appendChild(actions);

    const resultSection = doc.createElement('div');
    resultSection.className = 'wk-trial-result';
    resultSection.hidden = true;

    const resultHeading = doc.createElement('p');
    resultHeading.className = 'wk-type-caption wk-muted wk-tabular';
    resultHeading.textContent = t('dev.trialResultLabel');

    const resultPre = doc.createElement('pre');
    resultPre.className = 'wk-code-block';
    const resultCode = doc.createElement('code');
    resultPre.appendChild(resultCode);

    resultSection.appendChild(resultHeading);
    resultSection.appendChild(resultPre);
    frag.appendChild(resultSection);

    runBtn.addEventListener('click', () => {
      errorEl.hidden = true;
      errorEl.textContent = '';

      let parsedArgs: Record<string, unknown> = {};
      const rawText = textarea.value.trim();
      if (rawText) {
        try {
          const parsed = JSON.parse(rawText) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            errorEl.textContent = 'Arguments must be a JSON object.';
            errorEl.hidden = false;
            return;
          }
          parsedArgs = parsed as Record<string, unknown>;
        } catch (err: unknown) {
          errorEl.textContent = err instanceof Error ? err.message : 'Invalid JSON arguments.';
          errorEl.hidden = false;
          return;
        }
      }

      runBtn.disabled = true;
      void (async () => {
        try {
          const res = await callbacks.onRunTrial(tool.prefixedName, parsedArgs);
          resultSection.hidden = false;
          resultHeading.textContent = `${t('dev.trialResultLabel')} · ${Math.round(res.durationMs)} ms · ${res.resultBytes} B`;
          if (res.ok) {
            const displayJson = res.parsed !== undefined ? JSON.stringify(res.parsed, null, 2) : (res.rawJson ?? '{}');
            resultCode.textContent = displayJson;
          } else {
            resultCode.textContent = JSON.stringify({ ok: false, error: res.error ?? 'Tool trial failed.', code: res.errorCode }, null, 2);
          }
        } catch (err: unknown) {
          errorEl.textContent = err instanceof Error ? err.message : t('error.unknown');
          errorEl.hidden = false;
        } finally {
          runBtn.disabled = false;
        }
      })();
    });

    dialog.replaceChildren(frag);
    openNativeDialog(dialog);
    notifyOpenChange(true);
  };

  return {
    dialog,
    open,
    close: () => closeDialog(),
    isOpen: () => dialog.open || dialog.hasAttribute('open'),
    dispose() {
      dialog.removeEventListener('close', handleNativeClose);
      closeDialog();
    }
  };
}

// ---------------------------------------------------------------------------
// 2. SiteInspectorView
// ---------------------------------------------------------------------------

export interface SiteInspectorCallbacks {
  readonly onClose: () => void;
  readonly onTrialTool: (tool: SiteInspectorDiscoveredTool) => void;
  readonly onForgetSite: (host: string) => Promise<void> | void;
  /** Runs a switch back to the chat view (a cross-fade); default runs it at once. */
  readonly changeView?: (update: () => void) => void;
}

export interface SiteInspectorViewHandle {
  readonly element: HTMLElement;
  open(snapshot: SiteInspectorSnapshot): void;
  updateLabels(): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function mountSiteInspectorView(container: HTMLElement, callbacks: SiteInspectorCallbacks): SiteInspectorViewHandle {
  const doc = container.ownerDocument ?? document;

  container.classList.add('wk-drawer', 'wk-site-inspector');
  container.setAttribute('data-testid', 'site-inspector');
  container.hidden = true;

  let currentSnapshot: SiteInspectorSnapshot | null = null;
  let confirmingForget = false;

  const onKeyDown = (event: KeyboardEvent): void => {
    if (container.hidden || container.inert || container.getAttribute('aria-hidden') === 'true' || doc.querySelector('dialog[open]')) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };
  doc.addEventListener('keydown', onKeyDown);

  const close = (): void =>
    (callbacks.changeView ?? ((update: () => void) => update()))(() => {
      if (container.hidden) {
        return;
      }
      confirmingForget = false;
      container.hidden = true;
      container.replaceChildren();
      callbacks.onClose();
    });

  const render = (): void => {
    if (!currentSnapshot) {
      return;
    }
    const snap = currentSnapshot;
    const frag = doc.createDocumentFragment();

    const header = doc.createElement('div');
    header.className = 'wk-drawer-header';

    const titleWrap = doc.createElement('div');
    const heading = doc.createElement('h2');
    heading.className = 'wk-type-headline';
    heading.textContent = t('dev.siteInspectorTitle');
    titleWrap.appendChild(heading);

    const hostLine = doc.createElement('p');
    hostLine.className = 'wk-type-code wk-muted';
    hostLine.textContent = snap.host;
    titleWrap.appendChild(hostLine);

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    closeBtn.textContent = t('common.close');
    closeBtn.addEventListener('click', () => close());

    header.appendChild(titleWrap);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    const body = doc.createElement('div');
    body.className = 'wk-drawer-body';

    // Discovered site.*/script.* tools
    const toolsSec = doc.createElement('div');
    toolsSec.className = 'wk-inspector-section';
    const toolsHeading = doc.createElement('h3');
    toolsHeading.className = 'wk-type-subheadline';
    toolsHeading.textContent = t('dev.toolsHeading');
    toolsSec.appendChild(toolsHeading);

    if (snap.discoveredTools.length === 0) {
      const empty = doc.createElement('p');
      empty.className = 'wk-type-footnote wk-muted';
      empty.textContent = t('common.none');
      toolsSec.appendChild(empty);
    } else {
      const ul = doc.createElement('ul');
      ul.className = 'wk-inspector-list';
      for (const tool of snap.discoveredTools) {
        const li = doc.createElement('li');
        li.className = 'wk-card wk-inspector-tool-row';

        const meta = doc.createElement('div');
        meta.className = 'wk-inspector-tool-meta';

        const code = doc.createElement('code');
        code.className = 'wk-type-code';
        code.textContent = tool.prefixedName;
        meta.appendChild(code);

        if (tool.description) {
          const desc = doc.createElement('p');
          desc.className = 'wk-type-footnote wk-muted';
          desc.textContent = tool.description;
          meta.appendChild(desc);
        }

        const tryBtn = doc.createElement('button');
        tryBtn.type = 'button';
        tryBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
        tryBtn.textContent = t('dev.tryTool');
        tryBtn.setAttribute('aria-label', `${t('dev.tryTool')} ${tool.prefixedName}`);
        tryBtn.addEventListener('click', () => {
          callbacks.onTrialTool(tool);
        });

        li.appendChild(meta);
        li.appendChild(tryBtn);
        ul.appendChild(li);
      }
      toolsSec.appendChild(ul);
    }
    body.appendChild(toolsSec);

    // 3 Learned reader slots (read_topic, list_latest, search_forum)
    const slotsSec = doc.createElement('div');
    slotsSec.className = 'wk-inspector-section';
    const slotsHeading = doc.createElement('h3');
    slotsHeading.className = 'wk-type-subheadline';
    slotsHeading.textContent = t('dev.slotsHeading');
    slotsSec.appendChild(slotsHeading);

    const slotList = doc.createElement('ul');
    slotList.className = 'wk-inspector-list';
    for (const slotName of SITE_TOOL_SLOTS) {
      const slotSummary = snap.slots.find(s => s.slot === slotName);
      const li = doc.createElement('li');
      li.className = 'wk-card wk-inspector-slot-row';

      const slotCode = doc.createElement('code');
      slotCode.className = 'wk-type-code';
      slotCode.textContent = slotName;
      li.appendChild(slotCode);

      const statusSeal = doc.createElement('span');
      const status = slotSummary?.status ?? 'untried';
      statusSeal.className =
        status === 'learned' ? 'wk-seal wk-seal-jade' : status === 'broken' || status === 'failed' ? 'wk-seal wk-seal-danger' : 'wk-seal';
      statusSeal.textContent = status;
      li.appendChild(statusSeal);

      if (slotSummary?.scriptName) {
        const scriptSpan = doc.createElement('span');
        scriptSpan.className = 'wk-type-footnote wk-muted';
        scriptSpan.textContent = slotSummary.scriptName;
        li.appendChild(scriptSpan);
      }

      if (slotSummary?.failure?.sentence) {
        const failEl = doc.createElement('p');
        failEl.className = 'wk-type-footnote wk-muted';
        failEl.textContent = slotSummary.failure.sentence;
        li.appendChild(failEl);
      }

      slotList.appendChild(li);
    }
    slotsSec.appendChild(slotList);
    body.appendChild(slotsSec);

    // Learning log
    const logSec = doc.createElement('div');
    logSec.className = 'wk-inspector-section';
    const logHeading = doc.createElement('h3');
    logHeading.className = 'wk-type-subheadline';
    logHeading.textContent = t('dev.learningLogHeading');
    logSec.appendChild(logHeading);

    if (snap.log.length === 0) {
      const emptyLog = doc.createElement('p');
      emptyLog.className = 'wk-type-footnote wk-muted';
      emptyLog.textContent = t('common.none');
      logSec.appendChild(emptyLog);
    } else {
      const logList = doc.createElement('ul');
      logList.className = 'wk-inspector-log';
      for (const entry of snap.log.slice(0, 20)) {
        const li = doc.createElement('li');
        li.className = 'wk-type-footnote';
        li.textContent = `${entry.date} · ${entry.kind}${entry.slot ? ` (${entry.slot})` : ''}`;
        logList.appendChild(li);
      }
      logSec.appendChild(logList);
    }
    body.appendChild(logSec);

    // Forget this site (inline confirmation — zero window.confirm)
    const forgetSec = doc.createElement('div');
    forgetSec.className = 'wk-inspector-section';

    if (!confirmingForget) {
      const forgetBtn = doc.createElement('button');
      forgetBtn.type = 'button';
      forgetBtn.className = 'wk-btn wk-btn-danger wk-btn-compact';
      forgetBtn.textContent = t('dev.forgetSite');
      forgetBtn.addEventListener('click', () => {
        confirmingForget = true;
        render();
      });
      forgetSec.appendChild(forgetBtn);
    } else {
      const confirmBox = doc.createElement('div');
      confirmBox.className = 'wk-banner wk-banner-danger';
      const msg = doc.createElement('p');
      msg.className = 'wk-type-footnote';
      msg.textContent = t('dev.forgetSiteConfirm');
      confirmBox.appendChild(msg);

      const btnRow = doc.createElement('div');
      btnRow.className = 'wk-dialog-actions';

      const cancelForgetBtn = doc.createElement('button');
      cancelForgetBtn.type = 'button';
      cancelForgetBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
      cancelForgetBtn.textContent = t('common.cancel');
      cancelForgetBtn.addEventListener('click', () => {
        confirmingForget = false;
        render();
      });

      const confirmForgetBtn = doc.createElement('button');
      confirmForgetBtn.type = 'button';
      confirmForgetBtn.className = 'wk-btn wk-btn-danger wk-btn-compact';
      confirmForgetBtn.textContent = t('dev.forgetSite');
      confirmForgetBtn.addEventListener('click', () => {
        confirmingForget = false;
        void (async () => {
          await callbacks.onForgetSite(snap.host);
          close();
        })();
      });

      btnRow.appendChild(cancelForgetBtn);
      btnRow.appendChild(confirmForgetBtn);
      confirmBox.appendChild(btnRow);
      forgetSec.appendChild(confirmBox);
    }
    body.appendChild(forgetSec);

    frag.appendChild(body);
    container.replaceChildren(frag);
  };

  return {
    element: container,
    open(snapshot: SiteInspectorSnapshot) {
      currentSnapshot = snapshot;
      confirmingForget = false;
      container.hidden = false;
      render();
    },
    updateLabels() {
      if (!container.hidden && currentSnapshot) {
        render();
      }
    },
    close,
    isOpen: () => !container.hidden,
    dispose() {
      doc.removeEventListener('keydown', onKeyDown);
    }
  };
}

// ---------------------------------------------------------------------------
// 3. DeveloperWireModal
// ---------------------------------------------------------------------------

export interface DeveloperWireModalView {
  readonly dialog: HTMLDialogElement;
  open(exchanges: readonly AIWireExchange[]): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

const SENSITIVE_HEADER_KEYS = new Set(['authorization', 'x-api-key', 'api-key', 'cookie', 'set-cookie', 'x-goog-api-key']);

function redactHeadersForDisplay(headers?: Record<string, string>): Record<string, string> {
  if (!headers) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_KEYS.has(key.toLowerCase())) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactAuditText(value);
    }
  }
  return out;
}

export function mountDeveloperWireModal(dialog: HTMLDialogElement): DeveloperWireModalView {
  const doc = dialog.ownerDocument ?? document;

  dialog.classList.add('wk-dialog', 'wk-wire-dialog');
  dialog.setAttribute('data-testid', 'wire-modal');
  dialog.setAttribute('aria-labelledby', 'wk-wire-modal-title');

  const detachNativeClose = attachNativeCloseCleanup(dialog);

  const open = (exchanges: readonly AIWireExchange[]): void => {
    const frag = doc.createDocumentFragment();

    const header = doc.createElement('div');
    header.className = 'wk-dialog-header';

    const title = doc.createElement('h2');
    title.id = 'wk-wire-modal-title';
    title.className = 'wk-type-headline';
    title.textContent = t('dev.wireTitle');

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    closeBtn.appendChild(createIcon('close', doc, 15));
    const closeText = doc.createElement('span');
    closeText.textContent = t('common.close');
    closeBtn.appendChild(closeText);
    closeBtn.addEventListener('click', () => closeNativeDialog(dialog));

    header.appendChild(title);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    if (exchanges.length === 0) {
      const empty = doc.createElement('p');
      empty.className = 'wk-type-footnote wk-muted';
      empty.textContent = t('dev.wireEmpty');
      frag.appendChild(empty);
    } else {
      const list = doc.createElement('div');
      list.className = 'wk-wire-list';
      for (const ex of exchanges) {
        const card = doc.createElement('article');
        card.className = 'wk-card wk-wire-item';

        const meta = doc.createElement('p');
        meta.className = 'wk-type-code wk-tabular';
        const safeUrl = redactUrlQuerySecrets(ex.url);
        const statusText = ex.status !== undefined ? ` · HTTP ${ex.status}` : '';
        const durText = ex.durationMs !== undefined ? ` · ${Math.round(ex.durationMs)} ms` : '';
        meta.textContent = `${ex.method} ${safeUrl}${statusText}${durText}`;
        card.appendChild(meta);

        const safePayload = {
          requestHeaders: redactHeadersForDisplay(ex.requestHeaders),
          requestBody: redactAuditText(ex.requestBody),
          responseHeaders: redactHeadersForDisplay(ex.responseHeaders),
          responseBody: redactAuditText(ex.responseBody)
        };
        const pre = doc.createElement('pre');
        pre.className = 'wk-code-block';
        const code = doc.createElement('code');
        code.textContent = JSON.stringify(safePayload, null, 2);
        pre.appendChild(code);
        card.appendChild(pre);

        list.appendChild(card);
      }
      frag.appendChild(list);
    }

    dialog.replaceChildren(frag);
    openNativeDialog(dialog);
  };

  return {
    dialog,
    open,
    close: () => closeNativeDialog(dialog),
    isOpen: () => dialog.open || dialog.hasAttribute('open'),
    dispose() {
      detachNativeClose();
      closeNativeDialog(dialog);
    }
  };
}

// ---------------------------------------------------------------------------
// 4. TaskExportDialog
// ---------------------------------------------------------------------------

export interface TaskExportDialogCallbacks {
  readonly onConfirmExport: (taskId: string) => Promise<void> | void;
}

export interface TaskExportDialogView {
  readonly dialog: HTMLDialogElement;
  open(taskId: string): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function mountTaskExportDialog(dialog: HTMLDialogElement, callbacks: TaskExportDialogCallbacks): TaskExportDialogView {
  const doc = dialog.ownerDocument ?? document;

  dialog.classList.add('wk-dialog', 'wk-export-dialog');
  dialog.setAttribute('data-testid', 'task-export-dialog');
  dialog.setAttribute('aria-labelledby', 'wk-export-dialog-title');

  const detachNativeClose = attachNativeCloseCleanup(dialog);

  const open = (taskId: string): void => {
    const frag = doc.createDocumentFragment();

    const title = doc.createElement('h2');
    title.id = 'wk-export-dialog-title';
    title.className = 'wk-type-headline';
    title.textContent = t('dev.exportTaskTitle');
    frag.appendChild(title);

    const warning = doc.createElement('p');
    warning.className = 'wk-type-subheadline';
    warning.textContent = t('dev.exportTaskWarning');
    frag.appendChild(warning);

    const actions = doc.createElement('div');
    actions.className = 'wk-dialog-actions';

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'wk-btn wk-btn-secondary';
    cancelBtn.autofocus = true;
    cancelBtn.textContent = t('common.cancel');
    cancelBtn.addEventListener('click', () => closeNativeDialog(dialog));

    const confirmBtn = doc.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'wk-btn wk-btn-primary';
    confirmBtn.textContent = t('dev.exportTaskConfirm');
    confirmBtn.addEventListener('click', () => {
      closeNativeDialog(dialog);
      void callbacks.onConfirmExport(taskId);
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    frag.appendChild(actions);

    dialog.replaceChildren(frag);
    openNativeDialog(dialog);
  };

  return {
    dialog,
    open,
    close: () => closeNativeDialog(dialog),
    isOpen: () => dialog.open || dialog.hasAttribute('open'),
    dispose() {
      detachNativeClose();
      closeNativeDialog(dialog);
    }
  };
}
