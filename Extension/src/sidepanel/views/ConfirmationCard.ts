// ConfirmationCard (`data-testid="confirmation-card"`) for interactive write/cookie/page_tool/notify confirmations.
// Sends resolveConfirmation({ requestId, allow }) back to background SW.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { ConfirmationRequest } from '@/shared/types/agent';

export interface ConfirmationCardCallbacks {
  readonly onResolve: (requestId: string, allow: boolean) => Promise<void> | void;
}

export interface ConfirmationCardView {
  readonly element: HTMLElement;
  /** `restored`: the card was already waiting when the panel opened, so it appears without the entry animation. */
  show(request: ConfirmationRequest, options?: { readonly restored?: boolean }): void;
  hide(): void;
  getCurrentRequestId(): string | null;
  updateLabels(): void;
}

function normalizeAsciiApostrophe(value: string): string {
  return value.replace(/\u2019/g, "'");
}

export function mountConfirmationCard(container: HTMLElement, callbacks: ConfirmationCardCallbacks): ConfirmationCardView {
  const doc = container.ownerDocument ?? document;

  container.classList.add('wk-card', 'wk-confirmation-card');
  container.setAttribute('data-testid', 'confirmation-card');
  container.setAttribute('role', 'region');
  container.setAttribute('aria-label', t('confirm.title'));
  container.hidden = true;

  let currentRequest: ConfirmationRequest | null = null;
  let resolving = false;
  let headingEl: HTMLHeadingElement | null = null;
  let kindLineEl: HTMLParagraphElement | null = null;
  let urlLabelEl: HTMLParagraphElement | null = null;
  let argsLabelEl: HTMLParagraphElement | null = null;
  let declineBtnEl: HTMLButtonElement | null = null;
  let allowBtnEl: HTMLButtonElement | null = null;

  const updateLabels = (): void => {
    container.setAttribute('aria-label', t('confirm.title'));
    if (!currentRequest) {
      return;
    }
    if (headingEl && !currentRequest.title) {
      headingEl.textContent = t('confirm.title');
    }
    if (kindLineEl) {
      kindLineEl.textContent = t(`confirm.kind.${currentRequest.kind}`);
    }
    if (urlLabelEl) {
      urlLabelEl.textContent = t('confirm.targetUrl');
    }
    if (argsLabelEl) {
      argsLabelEl.textContent = t('confirm.arguments');
    }
    if (declineBtnEl) {
      declineBtnEl.textContent = normalizeAsciiApostrophe(t('confirm.decline'));
    }
    if (allowBtnEl) {
      allowBtnEl.textContent = normalizeAsciiApostrophe(t('confirm.allow'));
    }
  };

  const hide = (): void => {
    currentRequest = null;
    resolving = false;
    headingEl = null;
    kindLineEl = null;
    urlLabelEl = null;
    argsLabelEl = null;
    declineBtnEl = null;
    allowBtnEl = null;
    container.hidden = true;
    container.classList.remove('wk-enter');
    container.replaceChildren();
  };

  const resolveDecision = (allow: boolean): void => {
    if (!currentRequest || resolving) {
      return;
    }
    resolving = true;
    const reqId = currentRequest.requestId;
    hide();
    void callbacks.onResolve(reqId, allow);
  };

  const show = (request: ConfirmationRequest, options: { readonly restored?: boolean } = {}): void => {
    currentRequest = request;
    resolving = false;
    urlLabelEl = null;
    argsLabelEl = null;

    container.setAttribute('aria-label', t('confirm.title'));

    const frag = doc.createDocumentFragment();

    const heading = doc.createElement('h2');
    heading.className = 'wk-type-headline';
    heading.textContent = request.title || t('confirm.title');
    headingEl = heading;
    frag.appendChild(heading);

    const kindText = t(`confirm.kind.${request.kind}`);
    const kindLine = doc.createElement('p');
    kindLine.className = 'wk-type-footnote wk-muted';
    kindLine.textContent = kindText;
    kindLineEl = kindLine;
    frag.appendChild(kindLine);

    if (request.detail) {
      const detailEl = doc.createElement('p');
      detailEl.className = 'wk-type-subheadline';
      detailEl.textContent = request.detail;
      frag.appendChild(detailEl);
    }

    if (request.targetUrl) {
      const urlLabel = doc.createElement('p');
      urlLabel.className = 'wk-type-caption wk-muted';
      urlLabel.textContent = t('confirm.targetUrl');
      urlLabelEl = urlLabel;
      frag.appendChild(urlLabel);

      const urlCode = doc.createElement('code');
      urlCode.className = 'wk-type-code wk-code-inline';
      urlCode.textContent = request.targetUrl;
      frag.appendChild(urlCode);
    }

    if (request.argumentsPreview) {
      const argsLabel = doc.createElement('p');
      argsLabel.className = 'wk-type-caption wk-muted';
      argsLabel.textContent = t('confirm.arguments');
      argsLabelEl = argsLabel;
      frag.appendChild(argsLabel);

      const pre = doc.createElement('pre');
      pre.className = 'wk-code-block';
      const code = doc.createElement('code');
      code.textContent = request.argumentsPreview;
      pre.appendChild(code);
      frag.appendChild(pre);
    }

    const actions = doc.createElement('div');
    actions.className = 'wk-dialog-actions';

    const declineBtn = doc.createElement('button');
    declineBtn.type = 'button';
    declineBtn.className = 'wk-btn wk-btn-danger';
    declineBtn.textContent = normalizeAsciiApostrophe(t('confirm.decline'));
    declineBtn.addEventListener('click', () => resolveDecision(false));
    declineBtnEl = declineBtn;

    const allowBtn = doc.createElement('button');
    allowBtn.type = 'button';
    allowBtn.className = 'wk-btn wk-btn-primary';
    allowBtn.textContent = normalizeAsciiApostrophe(t('confirm.allow'));
    allowBtn.addEventListener('click', () => resolveDecision(true));
    allowBtnEl = allowBtn;

    actions.appendChild(declineBtn);
    actions.appendChild(allowBtn);
    frag.appendChild(actions);

    container.replaceChildren(frag);
    container.classList.toggle('wk-enter', !options.restored);
    container.hidden = false;
  };

  return {
    element: container,
    show,
    hide,
    getCurrentRequestId: () => currentRequest?.requestId ?? null,
    updateLabels
  };
}
