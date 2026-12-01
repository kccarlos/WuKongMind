import '../shared/design/tokens.css';
import '../shared/design/base.css';
import { localizeDocument } from '@/shared/locales/i18n';

// Minimal M1b Settings entrypoint supporting standalone and ?embedded=1 modes (expanded in M6).
export function initSettings(doc: Document = document, search: string = globalThis.location?.search ?? ''): void {
  const params = new URLSearchParams(search);
  if (params.get('embedded') === '1') {
    doc.documentElement.dataset.embedded = 'true';
  }
  const theme = params.get('theme');
  if (theme === 'light' || theme === 'dark') {
    doc.documentElement.dataset.theme = theme;
  }
  doc.documentElement.dataset.surface = 'settings';
  localizeDocument(doc);
}

if (typeof document !== 'undefined') {
  initSettings();
}
