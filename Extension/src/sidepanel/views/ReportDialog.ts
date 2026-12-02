// Native <dialog> ReportDialog for reporting AI answers or summaries.
// Contract: EXACTLY 7 <input type="radio"> reason options (ZERO <select> inside dialog),
// optional user note <textarea>, live readonly preview <textarea readonly data-report-draft>
// generated via buildOutputReportDraft() (<= 4,000 chars, secrets/cookies redacted),
// Copy button + safe mailto: link (stripped of \r/\n and &bcc=, never javascript:).
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import {
  buildMailtoUrl,
  buildOutputReportDraft,
  getReportReasonI18nKey,
  type OutputReportTarget,
  REPORT_REASONS,
  type ReportReason
} from '@/shared/safety/report';
import { createIcon } from '../components/icons';

const DEFAULT_REPORT_RECIPIENT = 'safety@wukongmind.app';
const MAX_REPORT_DRAFT_CHARS = 4_000;
const TRUNCATED_SUFFIX = '\n[truncated]';

function toWellFormedString(value: string): string {
  const maybeWellFormed = (value as string & { toWellFormed?: () => string }).toWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return maybeWellFormed.call(value);
  }
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += `${value[i]}${value[i + 1]}`;
        i += 1;
      } else {
        result += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += '\uFFFD';
    } else {
      result += value[i];
    }
  }
  return result;
}

function clampReportDraftBody(body: string): string {
  if (body.length <= MAX_REPORT_DRAFT_CHARS) {
    return body;
  }
  const maxContentLen = MAX_REPORT_DRAFT_CHARS - TRUNCATED_SUFFIX.length;
  let end = maxContentLen;
  if (end > 0) {
    const lastCode = body.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  let slice = body.slice(0, end).trimEnd();
  if (slice.endsWith('[truncated]')) {
    slice = slice.slice(0, -'[truncated]'.length).trimEnd();
  }
  return `${slice}${TRUNCATED_SUFFIX}`;
}

export interface ReportDialogOptions {
  readonly recipient?: string;
  readonly appVersion?: string;
  readonly onCopy?: (text: string) => Promise<void> | void;
}

export interface ReportDialogView {
  readonly dialog: HTMLDialogElement;
  open(target: OutputReportTarget): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function sanitizeMailtoHref(rawHref: string | null | undefined): string | null {
  if (typeof rawHref !== 'string') {
    return null;
  }
  const stripped = rawHref.replace(/[\r\n]/g, '').trim();
  if (!stripped.toLowerCase().startsWith('mailto:')) {
    return null;
  }
  // Defensively strip any &bcc= or ?bcc= injection parameter.
  const withoutBcc = stripped
    .replace(/([?&])bcc=[^&]*/gi, '$1')
    .replace(/\?&/, '?')
    .replace(/&&+/g, '&')
    .replace(/[?&]$/, '');
  return withoutBcc.toLowerCase().startsWith('mailto:') ? withoutBcc : null;
}

export function mountReportDialog(dialog: HTMLDialogElement, options: ReportDialogOptions = {}): ReportDialogView {
  const doc = dialog.ownerDocument ?? document;

  dialog.classList.add('wk-dialog', 'wk-report-dialog');
  dialog.setAttribute('data-testid', 'report-dialog');
  dialog.setAttribute('aria-labelledby', 'wk-report-dialog-title');

  const openNativeDialog = (): void => {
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
  };

  const handleNativeClose = (): void => {
    if (dialog.open || dialog.hasAttribute('open')) {
      return;
    }
    dialog.returnValue = '';
    dialog.replaceChildren();
  };
  dialog.addEventListener('close', handleNativeClose);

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

  const open = (target: OutputReportTarget): void => {
    let selectedReason: ReportReason = REPORT_REASONS[0];
    const frag = doc.createDocumentFragment();

    const header = doc.createElement('div');
    header.className = 'wk-dialog-header';

    const title = doc.createElement('h2');
    title.id = 'wk-report-dialog-title';
    title.className = 'wk-type-headline';
    title.textContent = target.feature === 'summary' ? t('report.title.summary') : t('report.title.answer');

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-icon';
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.appendChild(createIcon('close', doc, 16));
    closeBtn.addEventListener('click', () => closeNativeDialog());

    header.appendChild(title);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    // Strictly 7 <input type="radio"> reasons (ZERO <select> elements inside ReportDialog!)
    const fieldset = doc.createElement('fieldset');
    fieldset.className = 'wk-report-reasons';

    const legend = doc.createElement('legend');
    legend.className = 'wk-type-subheadline';
    legend.textContent = t('report.reasonPrompt');
    fieldset.appendChild(legend);

    const draftTextarea = doc.createElement('textarea');
    draftTextarea.id = 'wk-report-draft';
    draftTextarea.className = 'wk-textarea wk-report-draft';
    draftTextarea.readOnly = true;
    draftTextarea.rows = 7;
    draftTextarea.setAttribute('data-report-draft', 'true');

    const noteTextarea = doc.createElement('textarea');
    noteTextarea.id = 'wk-report-note';
    noteTextarea.className = 'wk-textarea wk-report-note';
    noteTextarea.rows = 3;
    noteTextarea.maxLength = 2_000;
    noteTextarea.setAttribute('data-report-note', 'true');
    noteTextarea.placeholder = t('report.notePlaceholder');

    const mailLink = doc.createElement('a');
    mailLink.className = 'wk-btn wk-btn-secondary';
    mailLink.textContent = t('report.openMail');

    const statusLine = doc.createElement('p');
    statusLine.className = 'wk-type-footnote wk-muted';
    statusLine.setAttribute('role', 'status');

    let latestClipboardText = '';

    const refreshDraft = (): void => {
      const reasonLabel = t(getReportReasonI18nKey(selectedReason));
      const recipient = options.recipient ?? DEFAULT_REPORT_RECIPIENT;
      const draft = buildOutputReportDraft(target, selectedReason, noteTextarea.value, {
        recipient: null,
        appVersion: options.appVersion,
        reasonLabel
      });
      const safeBody = toWellFormedString(clampReportDraftBody(draft.body));
      const safeSubject = toWellFormedString(draft.subject);
      draftTextarea.value = safeBody;
      const mailtoHref = recipient ? sanitizeMailtoHref(buildMailtoUrl(recipient, safeSubject, safeBody)) : null;
      const recipientTrimmed = recipient.trim();
      const clipboardHeader =
        mailtoHref && recipientTrimmed ? `To: ${recipientTrimmed}\nSubject: ${safeSubject}` : `Subject: ${safeSubject}`;
      latestClipboardText = `${clipboardHeader}\n\n${safeBody}`;
      if (mailtoHref) {
        mailLink.href = mailtoHref;
        mailLink.hidden = false;
      } else {
        mailLink.removeAttribute('href');
        mailLink.hidden = true;
      }
    };

    for (let i = 0; i < REPORT_REASONS.length; i += 1) {
      const reason = REPORT_REASONS[i];
      if (!reason) {
        continue;
      }
      const radioLabel = doc.createElement('label');
      radioLabel.className = 'wk-radio-row';

      const radio = doc.createElement('input');
      radio.type = 'radio';
      radio.name = 'report-reason';
      radio.value = reason;
      radio.checked = i === 0;
      radio.addEventListener('change', () => {
        if (radio.checked) {
          selectedReason = reason;
          refreshDraft();
        }
      });

      const span = doc.createElement('span');
      span.textContent = t(getReportReasonI18nKey(reason));

      radioLabel.appendChild(radio);
      radioLabel.appendChild(span);
      fieldset.appendChild(radioLabel);
    }
    frag.appendChild(fieldset);

    const noteField = doc.createElement('div');
    noteField.className = 'wk-field';
    const noteLabel = doc.createElement('label');
    noteLabel.setAttribute('for', 'wk-report-note');
    noteLabel.className = 'wk-type-caption';
    noteLabel.textContent = t('report.noteLabel');
    noteTextarea.addEventListener('input', () => refreshDraft());
    noteField.appendChild(noteLabel);
    noteField.appendChild(noteTextarea);
    frag.appendChild(noteField);

    const draftField = doc.createElement('div');
    draftField.className = 'wk-field';
    const draftLabel = doc.createElement('label');
    draftLabel.setAttribute('for', 'wk-report-draft');
    draftLabel.className = 'wk-type-caption';
    draftLabel.textContent = t('report.draftLabel');
    draftField.appendChild(draftLabel);
    draftField.appendChild(draftTextarea);
    frag.appendChild(draftField);

    frag.appendChild(statusLine);

    const actions = doc.createElement('div');
    actions.className = 'wk-dialog-actions';

    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wk-btn wk-btn-primary';
    copyBtn.textContent = t('report.copyReport');
    copyBtn.addEventListener('click', () => {
      void (async () => {
        try {
          if (options.onCopy) {
            await options.onCopy(latestClipboardText);
          } else if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
            await navigator.clipboard.writeText(latestClipboardText);
          }
          statusLine.textContent = t('report.copiedNotice');
        } catch {
          statusLine.textContent = t('error.unknown');
        }
      })();
    });

    actions.appendChild(mailLink);
    actions.appendChild(copyBtn);
    frag.appendChild(actions);

    dialog.replaceChildren(frag);
    refreshDraft();
    openNativeDialog();
  };

  return {
    dialog,
    open,
    close: closeNativeDialog,
    isOpen: () => dialog.open || dialog.hasAttribute('open'),
    dispose() {
      dialog.removeEventListener('close', handleNativeClose);
      closeNativeDialog();
    }
  };
}
