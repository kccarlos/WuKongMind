// ConfirmationCard (`data-testid="confirmation-card"`) for interactive write/cookie/page_tool/notify confirmations, and
// the Your step card (`data-testid="your-step-card"`), which has only Continue: the user does the step on the page.
// Sends resolveConfirmation({ requestId, allow, forTask }) back to background SW. A write card the registry may grant
// also offers "Allow for this task on <site>" (forTask): the run skips the card for that site and action class.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { actionParts } from '@/shared/tools/action-label';
import type { ConfirmationAction, ConfirmationRequest } from '@/shared/types/agent';

export interface ConfirmationCardCallbacks {
  readonly onResolve: (requestId: string, allow: boolean, forTask?: boolean) => Promise<void> | void;
}

export interface ConfirmationCardView {
  readonly element: HTMLElement;
  /** `restored`: the card was already waiting when the panel opened, so it appears without the entry animation. */
  show(request: ConfirmationRequest, options?: { readonly restored?: boolean }): void;
  hide(): void;
  getCurrentRequestId(): string | null;
  getCurrentTaskId(): string | null;
  updateLabels(): void;
}

function normalizeAsciiApostrophe(value: string): string {
  return value.replace(/\u2019/g, "'");
}

const allowForTaskLabel = (request: ConfirmationRequest): string =>
  t(`confirm.allowForTask.${request.taskGrantKind ?? 'other'}`, { site: request.taskGrantSite ?? '' });
const isYourStep = (request: ConfirmationRequest | null): boolean => request?.kind.startsWith('your_step_') === true;
// Writes the action's words into the heading: page- and model-supplied text sits in <bdi>, so it cannot reorder the rest.
function setActionHeading(heading: HTMLElement, action: ConfirmationAction, doc: Document): void {
  heading.replaceChildren(
    ...actionParts(action).map(part => {
      if (!part.isolated) {
        return doc.createTextNode(part.text);
      }
      const isolated = doc.createElement('bdi');
      isolated.textContent = part.text;
      return isolated;
    })
  );
}

// The kind line names the other site: its host comes from the address the card shows.
const hostOf = (url: string | undefined): string => {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
};
const kindLineOf = (request: ConfirmationRequest): string => t(`confirm.kind.${request.kind}`, { host: hostOf(request.targetUrl) });
const argsLabelOf = (request: ConfirmationRequest): string =>
  t(request.kind === 'send_cross_site' ? 'confirm.sendPreview' : 'confirm.arguments');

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
  let allowForTaskBtnEl: HTMLButtonElement | null = null;
  let continueBtnEl: HTMLButtonElement | null = null;
  let warningEl: HTMLParagraphElement | null = null;

  const updateLabels = (): void => {
    container.setAttribute('aria-label', cardTitle(currentRequest));
    if (!currentRequest) {
      return;
    }
    if (headingEl && currentRequest.action) {
      setActionHeading(headingEl, currentRequest.action, doc);
    } else if (headingEl && (isYourStep(currentRequest) || !currentRequest.title)) {
      headingEl.textContent = isYourStep(currentRequest) ? t(`confirm.kind.${currentRequest.kind}`) : t('confirm.title');
    }
    if (continueBtnEl) {
      continueBtnEl.textContent = t('confirm.continue');
    }
    if (warningEl) {
      warningEl.textContent = t('confirm.handoverWarning');
    }
    if (kindLineEl) {
      kindLineEl.textContent = kindLineOf(currentRequest);
    }
    if (urlLabelEl) {
      urlLabelEl.textContent = t('confirm.targetUrl');
    }
    if (argsLabelEl) {
      argsLabelEl.textContent = argsLabelOf(currentRequest);
    }
    if (declineBtnEl) {
      declineBtnEl.textContent = normalizeAsciiApostrophe(t('confirm.decline'));
    }
    if (allowBtnEl) {
      allowBtnEl.textContent = normalizeAsciiApostrophe(t('confirm.allow'));
    }
    if (allowForTaskBtnEl) {
      allowForTaskBtnEl.textContent = allowForTaskLabel(currentRequest);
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
    allowForTaskBtnEl = null;
    continueBtnEl = null;
    warningEl = null;
    container.hidden = true;
    container.classList.remove('wk-enter');
    container.replaceChildren();
  };

  const resolveDecision = (allow: boolean, requestId: string, forTask = false): void => {
    if (!currentRequest || resolving || currentRequest.requestId !== requestId) {
      return;
    }
    resolving = true;
    const reqId = currentRequest.requestId;
    hide();
    void (forTask ? callbacks.onResolve(reqId, true, true) : callbacks.onResolve(reqId, allow));
  };

  const show = (request: ConfirmationRequest, options: { readonly restored?: boolean } = {}): void => {
    currentRequest = request;
    resolving = false;
    urlLabelEl = null;
    argsLabelEl = null;
    kindLineEl = null;
    declineBtnEl = null;
    allowBtnEl = null;
    allowForTaskBtnEl = null;
    continueBtnEl = null;
    warningEl = null;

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
      continueBtn.addEventListener('click', () => resolveDecision(true, request.requestId));
      continueBtnEl = continueBtn;
      actions.appendChild(continueBtn);
      // A hand-over carries the model's short instruction: plain text only, never a link or a button.
      const instruction = request.detail ? doc.createElement('p') : null;
      if (instruction) {
        instruction.className = 'wk-type-subheadline';
        instruction.setAttribute('data-testid', 'your-step-instruction');
        instruction.textContent = request.detail;
      }
      // A hand-over also carries our own fixed warning, never the model's words: do it on the page, tell no one the code.
      if (request.kind === 'your_step_handover') {
        warningEl = doc.createElement('p');
        warningEl.className = 'wk-type-footnote wk-muted';
        warningEl.setAttribute('data-testid', 'your-step-warning');
        warningEl.textContent = t('confirm.handoverWarning');
      }
      container.replaceChildren(heading, ...(instruction ? [instruction] : []), ...(warningEl ? [warningEl] : []), actions);
      container.hidden = false;
      return;
    }

    const heading = doc.createElement('h2');
    heading.className = 'wk-type-headline';
    if (request.action) {
      setActionHeading(heading, request.action, doc);
    } else {
      heading.textContent = request.title || t('confirm.title');
    }
    headingEl = heading;
    frag.appendChild(heading);

    const kindText = kindLineOf(request);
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
      argsLabel.textContent = argsLabelOf(request);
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
    declineBtn.addEventListener('click', () => resolveDecision(false, request.requestId));
    declineBtnEl = declineBtn;

    const allowBtn = doc.createElement('button');
    allowBtn.type = 'button';
    allowBtn.className = 'wk-btn wk-btn-primary';
    allowBtn.textContent = normalizeAsciiApostrophe(t('confirm.allow'));
    allowBtn.addEventListener('click', () => resolveDecision(true, request.requestId));
    allowBtnEl = allowBtn;

    actions.appendChild(declineBtn);
    if ((request.kind === 'write' || request.kind === 'send_cross_site') && request.taskGrantSite) {
      // A real button: keyboard reachable, named by its text with the site as a registrable domain, never a URL.
      const allowForTaskBtn = doc.createElement('button');
      allowForTaskBtn.type = 'button';
      allowForTaskBtn.className = 'wk-btn wk-btn-secondary';
      allowForTaskBtn.setAttribute('data-testid', 'confirm-allow-for-task');
      allowForTaskBtn.textContent = allowForTaskLabel(request);
      allowForTaskBtn.addEventListener('click', () => resolveDecision(true, request.requestId, true));
      allowForTaskBtnEl = allowForTaskBtn;
      actions.appendChild(allowForTaskBtn);
    }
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
    getCurrentTaskId: () => currentRequest?.taskId ?? null,
    updateLabels
  };
}
