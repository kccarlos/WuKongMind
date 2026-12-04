// Error card of a failed run: the message as an alert, with a Try again button that sends the same question once more.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';

export interface ErrorBannerOptions {
  readonly message: string;
  /** Without it the card shows the message only. */
  readonly onRetry?: () => void;
}

// Steps that only read or move around: replaying them is harmless. Anything else (a click, a typed field, a script, a
// request, a file write) may already have changed something, so the run is not replayed from the start.
const REPLAYABLE_TOOLS = new Set(
  'read_page scroll hover wait_for screenshot network_log cookies_get file_read file_list search_forum search_comments list_latest read_topic summarize_topic script_list script_read page_tools_list ask_user_step'.split(
    ' '
  )
);

/** True when no step that can change state succeeded, so Try again cannot repeat an action. */
export function retryIsSafe(steps: readonly { toolName: string; isError: boolean; argumentsJson?: string }[]): boolean {
  return steps.every(step => step.isError || REPLAYABLE_TOOLS.has(step.toolName) || plainNavigate(step));
}

// A GET can change state too (/unsubscribe?id=…), so only a navigate to a URL with no query is replayed.
function plainNavigate(step: { toolName: string; argumentsJson?: string }): boolean {
  try {
    return step.toolName === 'navigate' && !new URL(JSON.parse(step.argumentsJson ?? '').url).search;
  } catch {
    return false;
  }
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
