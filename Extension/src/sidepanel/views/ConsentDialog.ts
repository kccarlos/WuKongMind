// Native <dialog> ConsentDialog (`data-testid="consent-dialog"`) for per-provider AI data consent.
// Displays provider display name, direct-to-provider explanation, policy links, optional provider note,
// and Allow / Don't allow buttons -> resolveConsent({ requestId, providerId, decision }).
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { getProviderPolicy } from '@/shared/safety/ai-consent';
import { PROVIDER_DEFAULTS, type ProviderId } from '@/shared/types/providers';
import type { ConsentRequest } from '@/shared/types/safety';

export interface ConsentDialogCallbacks {
  readonly onResolve: (request: ConsentRequest, decision: 'allowed' | 'declined') => Promise<void> | void;
}

export interface ConsentDialogView {
  readonly dialog: HTMLDialogElement;
  show(request: ConsentRequest): void;
  /** Asks for live voice with this provider. The answer goes to the caller, not to `onResolve`; the caller stores it. */
  askVoice(ask: { readonly providerId: ProviderId; readonly alsoPageContent: boolean }): Promise<'allowed' | 'declined'>;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function getProviderDisplayName(providerId: ProviderId): string {
  return Object.hasOwn(PROVIDER_DEFAULTS, providerId) ? PROVIDER_DEFAULTS[providerId].displayName : providerId;
}

export function mountConsentDialog(dialog: HTMLDialogElement, callbacks: ConsentDialogCallbacks): ConsentDialogView {
  const doc = dialog.ownerDocument ?? document;

  dialog.classList.add('wk-dialog', 'wk-consent-dialog');
  dialog.setAttribute('data-testid', 'consent-dialog');
  dialog.setAttribute('aria-labelledby', 'wk-consent-dialog-title');

  let currentRequest: ConsentRequest | null = null;
  let resolved = false;
  let answerVoice: ((decision: 'allowed' | 'declined') => void) | null = null;

  /** A voice question that gives way to another one was not answered with yes. */
  const dropVoiceQuestion = (): void => {
    answerVoice?.('declined');
    answerVoice = null;
  };

  const openNativeDialog = (): void => {
    if (dialog.open) {
      return;
    }
    if (typeof dialog.showModal === 'function') {
      try {
        dialog.showModal();
        return;
      } catch {
        // Fallback for non-browser test DOMs.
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

  const finish = (decision: 'allowed' | 'declined'): void => {
    if (!currentRequest || resolved) {
      return;
    }
    resolved = true;
    const req = currentRequest;
    currentRequest = null;
    closeNativeDialog();
    if (answerVoice) {
      answerVoice(decision);
      answerVoice = null;
      return;
    }
    void callbacks.onResolve(req, decision);
  };

  const onCancel = (event: Event): void => {
    event.preventDefault();
    finish('declined');
  };
  dialog.addEventListener('cancel', onCancel);

  const show = (request: ConsentRequest, voice?: { readonly alsoPageContent: boolean }): void => {
    dropVoiceQuestion();
    currentRequest = request;
    resolved = false;

    const providerName = getProviderDisplayName(request.providerId);
    const policy = getProviderPolicy(request.providerId);
    const frag = doc.createDocumentFragment();

    const title = doc.createElement('h2');
    title.id = 'wk-consent-dialog-title';
    title.className = 'wk-type-headline';
    title.textContent = t(voice ? 'consent.voiceTitle' : 'consent.title', { provider: providerName });
    frag.appendChild(title);

    const bodyKeys = voice ? ['consent.voiceBody', ...(voice.alsoPageContent ? ['consent.body'] : [])] : ['consent.body'];
    for (const key of bodyKeys) {
      const body = doc.createElement('p');
      body.className = 'wk-type-subheadline';
      body.textContent = t(key, { provider: providerName });
      frag.appendChild(body);
    }

    const direct = doc.createElement('p');
    direct.className = 'wk-type-footnote wk-muted';
    direct.textContent = t('consent.directToProvider', { provider: providerName });
    frag.appendChild(direct);

    if (policy?.noteKey) {
      const note = doc.createElement('p');
      note.className = 'wk-banner wk-type-footnote';
      note.textContent = t(policy.noteKey);
      frag.appendChild(note);
    }

    if (policy) {
      const linksRow = doc.createElement('div');
      linksRow.className = 'wk-dialog-links';

      const termsLink = doc.createElement('a');
      termsLink.href = policy.termsUrl;
      termsLink.target = '_blank';
      termsLink.rel = 'noopener noreferrer';
      termsLink.textContent = t('consent.providerTerms');
      linksRow.appendChild(termsLink);

      const privacyLink = doc.createElement('a');
      privacyLink.href = policy.privacyUrl;
      privacyLink.target = '_blank';
      privacyLink.rel = 'noopener noreferrer';
      privacyLink.textContent = t('consent.providerPrivacy');
      linksRow.appendChild(privacyLink);

      frag.appendChild(linksRow);
    }

    const actions = doc.createElement('div');
    actions.className = 'wk-dialog-actions';

    const declineBtn = doc.createElement('button');
    declineBtn.type = 'button';
    declineBtn.className = 'wk-btn wk-btn-secondary';
    declineBtn.textContent = t('consent.decline').replace(/\u2019/g, "'");
    declineBtn.addEventListener('click', () => finish('declined'));

    const allowBtn = doc.createElement('button');
    allowBtn.type = 'button';
    allowBtn.className = 'wk-btn wk-btn-primary';
    allowBtn.textContent = t('consent.allow');
    allowBtn.addEventListener('click', () => finish('allowed'));

    actions.appendChild(declineBtn);
    actions.appendChild(allowBtn);
    frag.appendChild(actions);

    dialog.replaceChildren(frag);
    openNativeDialog();
  };

  return {
    dialog,
    show: request => show(request),
    askVoice({ providerId, alsoPageContent }) {
      show({ requestId: 'voice', providerId }, { alsoPageContent });
      return new Promise(resolve => {
        answerVoice = resolve;
      });
    },
    close() {
      dropVoiceQuestion();
      currentRequest = null;
      resolved = true;
      closeNativeDialog();
    },
    isOpen: () => dialog.open || dialog.hasAttribute('open'),
    dispose() {
      dialog.removeEventListener('cancel', onCancel);
    }
  };
}
