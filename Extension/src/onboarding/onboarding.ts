import '../shared/design/tokens.css';
import '../shared/design/base.css';
import { localizeDocument } from '@/shared/locales/i18n';

// Minimal M1b Onboarding entrypoint (expanded in M6).
export function initOnboarding(doc: Document = document): void {
  doc.documentElement.dataset.surface = 'onboarding';
  localizeDocument(doc);
}

if (typeof document !== 'undefined') {
  initOnboarding();
}
