// 8-second non-blocking UndoToast for Settings script deletion (`role="status"`, `data-toast="undo"`).
// Layer: settings (zero sidepanel/background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';

export const SETTINGS_UNDO_WINDOW_MS = 8_000;

export interface SettingsUndoToast {
  offer(message: string, onUndo: () => Promise<void> | void): void;
  updateLabels(): void;
  dismiss(): void;
  dispose(): void;
}

export function mountSettingsUndoToast(host: HTMLElement): SettingsUndoToast {
  const doc = host.ownerDocument ?? document;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let remainingMs = 0;
  let startedAt = 0;
  let paused = false;
  let activeUndo: (() => Promise<void> | void) | null = null;
  let undoBtnEl: HTMLButtonElement | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const dismiss = (): void => {
    clearTimer();
    activeUndo = null;
    undoBtnEl = null;
    paused = false;
    remainingMs = 0;
    host.hidden = true;
    host.replaceChildren();
  };

  const scheduleExpire = (ms: number): void => {
    clearTimer();
    startedAt = Date.now();
    remainingMs = Math.max(0, ms);
    timer = setTimeout(() => {
      dismiss();
    }, remainingMs);
  };

  const pause = (): void => {
    if (!activeUndo || paused) {
      return;
    }
    paused = true;
    const elapsed = Date.now() - startedAt;
    remainingMs = Math.max(500, remainingMs - elapsed);
    clearTimer();
  };

  const resume = (): void => {
    if (!activeUndo || !paused) {
      return;
    }
    paused = false;
    scheduleExpire(remainingMs);
  };

  host.addEventListener('pointerenter', pause);
  host.addEventListener('focusin', pause);
  host.addEventListener('pointerleave', resume);
  host.addEventListener('focusout', resume);

  const offer = (message: string, onUndo: () => Promise<void> | void): void => {
    dismiss();
    activeUndo = onUndo;

    const toast = doc.createElement('div');
    toast.className = 'wk-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    toast.dataset.toast = 'undo';

    const msgEl = doc.createElement('span');
    msgEl.className = 'wk-type-footnote';
    msgEl.textContent = message;
    toast.appendChild(msgEl);

    const undoBtn = doc.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'wk-btn wk-btn-quiet wk-btn-sm';
    undoBtn.textContent = t('common.undo');
    undoBtn.addEventListener('click', () => {
      const fn = activeUndo;
      dismiss();
      if (fn) {
        void (async () => {
          try {
            await fn();
          } catch {
            // Undo handler errors are reported by caller if needed.
          }
        })();
      }
    });
    undoBtnEl = undoBtn;
    toast.appendChild(undoBtn);

    host.replaceChildren(toast);
    host.hidden = false;
    scheduleExpire(SETTINGS_UNDO_WINDOW_MS);
  };

  return {
    offer,
    updateLabels() {
      if (undoBtnEl) {
        undoBtnEl.textContent = t('common.undo');
      }
    },
    dismiss,
    dispose() {
      host.removeEventListener('pointerenter', pause);
      host.removeEventListener('focusin', pause);
      host.removeEventListener('pointerleave', resume);
      host.removeEventListener('focusout', resume);
      dismiss();
    }
  };
}
