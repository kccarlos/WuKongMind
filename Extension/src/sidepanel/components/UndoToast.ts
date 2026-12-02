// 8-second UndoToast component (`role="status"`, `data-toast="undo"`).
// Supports pause on pointerenter/focusin, resume remaining ms on pointerleave/focusout,
// global Ctrl/Cmd+Z (ignoring text inputs), and clean expiry commit callbacks.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';

export const UNDO_WINDOW_MS = 8_000;

export interface UndoOffer {
  readonly message: string;
  readonly undoLabel?: string;
  readonly windowMs?: number;
  readonly onUndo: () => Promise<void> | void;
  readonly onExpire?: () => Promise<void> | void;
}

export interface UndoSlotTimers {
  readonly now?: () => number;
  readonly setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
}

export type UndoSlotState = 'idle' | 'pending' | 'paused';

/**
 * Pure timer-injectable UndoSlot state machine for deterministic 8s pause/resume/expire testing.
 */
export class UndoSlot {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;

  private state: UndoSlotState = 'idle';
  private activeOffer: UndoOffer | null = null;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private startedAt = 0;
  private remainingMs = 0;
  private onStateChange?: (state: UndoSlotState, offer: UndoOffer | null) => void;

  constructor(timers: UndoSlotTimers = {}, onStateChange?: (state: UndoSlotState, offer: UndoOffer | null) => void) {
    this.now = timers.now ?? (() => Date.now());
    this.setTimer = timers.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = timers.clearTimeout ?? (id => clearTimeout(id));
    this.onStateChange = onStateChange;
  }

  getState(): UndoSlotState {
    return this.state;
  }

  getRemainingMs(): number {
    if (this.state === 'idle') {
      return 0;
    }
    if (this.state === 'paused') {
      return this.remainingMs;
    }
    const elapsed = Math.max(0, this.now() - this.startedAt);
    return Math.max(0, this.remainingMs - elapsed);
  }

  getActiveOffer(): UndoOffer | null {
    return this.activeOffer;
  }

  offer(next: UndoOffer): void {
    // Commit any previously pending offer cleanly before replacing it.
    if (this.activeOffer) {
      this.expire();
    }
    this.activeOffer = next;
    this.remainingMs = typeof next.windowMs === 'number' && next.windowMs > 0 ? next.windowMs : UNDO_WINDOW_MS;
    this.scheduleCountdown();
  }

  pause(): void {
    if (this.state !== 'pending') {
      return;
    }
    this.cancelTimer();
    const elapsed = Math.max(0, this.now() - this.startedAt);
    this.remainingMs = Math.max(1, this.remainingMs - elapsed);
    this.state = 'paused';
    this.onStateChange?.(this.state, this.activeOffer);
  }

  resume(): void {
    if (this.state !== 'paused' || !this.activeOffer) {
      return;
    }
    this.scheduleCountdown();
  }

  undo(): boolean {
    if (!this.activeOffer) {
      return false;
    }
    const offer = this.activeOffer;
    this.clearInternal();
    void offer.onUndo();
    return true;
  }

  expire(): void {
    if (!this.activeOffer) {
      return;
    }
    const offer = this.activeOffer;
    this.clearInternal();
    void offer.onExpire?.();
  }

  dispose(): void {
    this.clearInternal();
  }

  private scheduleCountdown(): void {
    this.cancelTimer();
    this.startedAt = this.now();
    this.state = 'pending';
    this.timerId = this.setTimer(() => {
      this.expire();
    }, this.remainingMs);
    this.onStateChange?.(this.state, this.activeOffer);
  }

  private cancelTimer(): void {
    if (this.timerId !== null) {
      this.clearTimer(this.timerId);
      this.timerId = null;
    }
  }

  private clearInternal(): void {
    this.cancelTimer();
    this.activeOffer = null;
    this.remainingMs = 0;
    this.state = 'idle';
    this.onStateChange?.(this.state, null);
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object' || !('tagName' in target)) {
    return false;
  }
  const el = target as HTMLElement;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return el.isContentEditable === true || el.getAttribute?.('contenteditable') === 'true';
}

export interface UndoToastView {
  readonly element: HTMLElement;
  readonly slot: UndoSlot;
  offer(offer: UndoOffer): void;
  dismiss(): void;
  updateLabels(): void;
  dispose(): void;
}

export function mountUndoToast(container: HTMLElement, timers: UndoSlotTimers = {}): UndoToastView {
  const doc = container.ownerDocument ?? document;

  container.classList.add('wk-toast', 'wk-undo-toast');
  container.setAttribute('role', 'status');
  container.setAttribute('aria-live', 'polite');
  container.setAttribute('data-toast', 'undo');
  container.hidden = true;

  const messageEl = doc.createElement('span');
  messageEl.className = 'wk-undo-toast-message';

  const undoBtn = doc.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact wk-undo-toast-btn';
  const initialUndoLabel = t('sidepanel.toast.undo');
  undoBtn.textContent = initialUndoLabel;
  undoBtn.setAttribute('aria-label', initialUndoLabel);

  container.replaceChildren(messageEl, undoBtn);

  const applyUndoButtonLabel = (customLabel?: string): void => {
    const label = customLabel ?? t('sidepanel.toast.undo');
    undoBtn.textContent = label;
    undoBtn.setAttribute('aria-label', label);
  };

  const slot = new UndoSlot(timers, (state, active) => {
    if (state === 'idle' || !active) {
      if (doc.activeElement && container.contains(doc.activeElement) && doc.activeElement instanceof HTMLElement) {
        doc.activeElement.blur();
      }
      container.hidden = true;
      messageEl.textContent = '';
      applyUndoButtonLabel();
      return;
    }
    messageEl.textContent = active.message;
    applyUndoButtonLabel(active.undoLabel);
    container.hidden = false;
  });

  const updateLabels = (): void => {
    const active = slot.getActiveOffer();
    applyUndoButtonLabel(active?.undoLabel);
  };

  const onUndoClick = (): void => {
    slot.undo();
  };

  const onPointerEnter = (): void => {
    slot.pause();
  };

  const onPointerLeave = (): void => {
    slot.resume();
  };

  const onFocusIn = (): void => {
    slot.pause();
  };

  const onFocusOut = (event: FocusEvent): void => {
    const next = event.relatedTarget as Node | null;
    if (!next || !container.contains(next)) {
      slot.resume();
    }
  };

  const onGlobalKeyDown = (event: KeyboardEvent): void => {
    if (slot.getState() === 'idle') {
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z') {
      if (isEditableElement(event.target)) {
        return;
      }
      event.preventDefault();
      slot.undo();
    }
  };

  undoBtn.addEventListener('click', onUndoClick);
  container.addEventListener('pointerenter', onPointerEnter);
  container.addEventListener('pointerleave', onPointerLeave);
  container.addEventListener('focusin', onFocusIn);
  container.addEventListener('focusout', onFocusOut);
  doc.addEventListener('keydown', onGlobalKeyDown);

  return {
    element: container,
    slot,
    offer(offer: UndoOffer) {
      slot.offer(offer);
    },
    dismiss() {
      slot.expire();
    },
    updateLabels,
    dispose() {
      slot.dispose();
      undoBtn.removeEventListener('click', onUndoClick);
      container.removeEventListener('pointerenter', onPointerEnter);
      container.removeEventListener('pointerleave', onPointerLeave);
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('focusout', onFocusOut);
      doc.removeEventListener('keydown', onGlobalKeyDown);
    }
  };
}
