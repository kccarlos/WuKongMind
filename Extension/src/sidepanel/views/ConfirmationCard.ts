// ConfirmationCard (`data-testid="confirmation-card"`) for interactive write/cookie/page_tool/notify confirmations, and
// the Your step card (`data-testid="your-step-card"`), which has only Continue: the user does the step on the page.
// Sends resolveConfirmation({ requestId, allow }) back to background SW.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { ConfirmationAction, ConfirmationRequest } from '@/shared/types/agent';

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

const isYourStep = (request: ConfirmationRequest | null): boolean => request?.kind.startsWith('your_step_') === true;
const ROLES: ReadonlySet<string> = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox']);

// "Click “Send message”", "Type “Ada” into “Full name”": the tool's verb and the element's short name, in the panel's language.
function actionTitle(action: ConfirmationAction): string {
  const value = action.value ?? '';
  const target = action.name
    ? t('confirm.target.named', { name: action.name })
    : action.verb === 'press_key' && !action.role
      ? ''
      : t(`confirm.role.${ROLES.has(action.role ?? '') ? action.role : 'element'}`);
  const key = action.verb === 'press_key' && target ? 'confirm.do.press_key_on' : `confirm.do.${action.verb}`;
  return t(key, { target, value });
}

const cardTitle = (request: ConfirmationRequest | null): string => t(isYourStep(request) ? 'confirm.yourStep' : 'confirm.title');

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
  let continueBtnEl: HTMLButtonElement | null = null;

  const updateLabels = (): void => {
    container.setAttribute('aria-label', cardTitle(currentRequest));
    if (!currentRequest) {
      return;
    }
    if (headingEl && currentRequest.action) {
      headingEl.textContent = actionTitle(currentRequest.action);
    } else if (headingEl && (isYourStep(currentRequest) || !currentRequest.title)) {
      headingEl.textContent = isYourStep(currentRequest) ? t(`confirm.kind.${currentRequest.kind}`) : t('confirm.title');
    }
    if (continueBtnEl) {
      continueBtnEl.textContent = t('confirm.continue');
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
    continueBtnEl = null;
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
    kindLineEl = null;
    declineBtnEl = null;
    allowBtnEl = null;
    continueBtnEl = null;

    container.setAttribute('aria-label', cardTitle(request));
    container.setAttribute('data-testid', isYourStep(request) ? 'your-step-card' : 'confirmation-card');

    const frag = doc.createDocumentFragment();

    if (isYourStep(request)) {
      // The background never runs the call; Continue only tells the agent the user did the step. Stop is the composer's.
      const heading = doc.createElement('h2');
      heading.className = 'wk-type-headline';
      heading.textContent = t(`confirm.kind.${request.kind}`);
      headingEl = heading;
      const actions = doc.createElement('div');
      actions.className = 'wk-dialog-actions';
      const continueBtn = doc.createElement('button');
      continueBtn.type = 'button';
      continueBtn.className = 'wk-btn wk-btn-primary';
      continueBtn.setAttribute('data-testid', 'your-step-continue');
      continueBtn.textContent = t('confirm.continue');
      continueBtn.addEventListener('click', () => resolveDecision(true));
      continueBtnEl = continueBtn;
      actions.appendChild(continueBtn);
      container.replaceChildren(heading, actions);
      container.hidden = false;
      return;
    }

    const heading = doc.createElement('h2');
    heading.className = 'wk-type-headline';
    heading.textContent = request.action ? actionTitle(request.action) : request.title || t('confirm.title');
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
