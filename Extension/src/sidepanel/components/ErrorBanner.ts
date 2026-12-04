// Error card of a failed run: the message as an alert, with a Try again button that sends the same question once more.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';

export interface ErrorBannerOptions {
  readonly message: string;
  /** Without it the card shows the message only. */
  readonly onRetry?: () => void;
}

export function createErrorBannerElement(options: ErrorBannerOptions, doc: Document = document): HTMLElement {
  const banner = doc.createElement('div');
  banner.className = 'wk-banner wk-banner-danger';
  banner.setAttribute('role', 'alert');
  const text = doc.createElement('span');
  text.textContent = options.message;
  banner.appendChild(text);
  const { onRetry } = options;
  if (onRetry) {
    const retry = doc.createElement('button');
    retry.type = 'button';
    retry.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    retry.dataset.testid = 'error-retry';
    retry.textContent = t('common.retry');
    retry.addEventListener('click', () => {
      // A second click while the question is being sent again must not send it twice.
      if (!retry.disabled) {
        retry.disabled = true;
        onRetry();
      }
    });
    banner.appendChild(retry);
  }
  return banner;
}
