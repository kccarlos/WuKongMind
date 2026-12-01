import '../shared/design/tokens.css';
import '../shared/design/base.css';
import { localizeDocument } from '@/shared/locales/i18n';

// Minimal M1b Side Panel entrypoint with i18n and ?tabId / ?theme handling (expanded in M6).
export function initSidePanel(doc: Document = document, search: string = globalThis.location?.search ?? ''): void {
  const params = new URLSearchParams(search);
  const tabId = params.get('tabId');
  if (tabId) {
    doc.documentElement.dataset.targetTabId = tabId;
  }
  const theme = params.get('theme');
  if (theme === 'light' || theme === 'dark') {
    doc.documentElement.dataset.theme = theme;
  }
  doc.documentElement.dataset.surface = 'sidepanel';
  localizeDocument(doc);
}

if (typeof document !== 'undefined') {
  initSidePanel();
}
