// Inline "Allow User Scripts" notice for flows that save or run a site script (never a permanent banner).
// The button opens the extension's details page; the raw extension ID is never shown.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';

export function createUserScriptsNotice(doc: Document, onOpenDetails: () => void): HTMLElement {
  const notice = doc.createElement('div');
  notice.className = 'wk-banner wk-banner-warning';
  notice.dataset.notice = 'user-scripts';

  const title = doc.createElement('p');
  title.className = 'wk-type-subheadline';
  title.textContent = t('sidepanel.composer.userScriptsTitle');

  const body = doc.createElement('p');
  body.className = 'wk-type-footnote';
  body.textContent = t('sidepanel.composer.userScriptsBody');

  const openBtn = doc.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
  openBtn.textContent = t('sidepanel.composer.userScriptsOpenDetails');
  openBtn.addEventListener('click', onOpenDetails);

  notice.append(title, body, openBtn);
  return notice;
}
