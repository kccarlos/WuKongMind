import '../shared/design/tokens.css';
import '../shared/design/base.css';
import { localizeDocument } from '@/shared/locales/i18n';

// Minimal M1b Microphone permission tab entrypoint (imports ONLY shared; full getUserMedia flow in M5).
export function initMicPermission(doc: Document = document): void {
  doc.documentElement.dataset.surface = 'mic-permission';
  localizeDocument(doc);
}

if (typeof document !== 'undefined') {
  initMicPermission();
}
