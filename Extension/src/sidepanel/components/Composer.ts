// Side Panel Composer component with IME-safe Enter submit, Shift+Enter newline,
// synchronous double-submit lock, ResizeObserver --composer-height tracking, and Stop/Mic/Send controls.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { createIcon } from './icons';

export interface ComposerCallbacks {
  readonly onSubmit: (prompt: string) => Promise<void> | void;
  readonly onStop: () => Promise<void> | void;
  readonly onMicClick: () => Promise<void> | void;
  readonly onInputChange?: (value: string) => void;
}

export interface ComposerView {
  readonly form: HTMLFormElement;
  readonly input: HTMLTextAreaElement;
  readonly sendButton: HTMLButtonElement;
  readonly stopButton: HTMLButtonElement;
  readonly micButton: HTMLButtonElement;
  setWorking(working: boolean): void;
  setBlocked(blocked: boolean, reason?: string): void;
  setValue(text: string, options?: { focus?: boolean }): void;
  getValue(): string;
  isSubmitting(): boolean;
  releaseSubmitLock(): void;
  updateLabels(): void;
  dispose(): void;
}

export function createComposer(container: HTMLElement, callbacks: ComposerCallbacks): ComposerView {
  const doc = container.ownerDocument ?? document;

  const form = doc.createElement('form');
  form.className = 'wk-composer-form';
  form.setAttribute('novalidate', '');

  const label = doc.createElement('label');
  label.className = 'visually-hidden';
  label.setAttribute('for', 'composer-input');
  label.setAttribute('data-i18n', 'sidepanel.composer.label');
  label.textContent = t('sidepanel.composer.label');

  const input = doc.createElement('textarea');
  input.id = 'composer-input';
  input.className = 'wk-composer-input';
  input.rows = 1;
  input.setAttribute('data-testid', 'composer-input');
  input.setAttribute('placeholder', t('sidepanel.composer.placeholder'));
  input.setAttribute('data-i18n-attr', 'placeholder:sidepanel.composer.placeholder;aria-label:sidepanel.composer.label');
  input.setAttribute('aria-label', t('sidepanel.composer.label'));

  const actions = doc.createElement('div');
  actions.className = 'wk-composer-actions';

  const micButton = doc.createElement('button');
  micButton.type = 'button';
  micButton.className = 'wk-btn wk-composer-ring-btn wk-composer-mic-btn';
  micButton.setAttribute('data-testid', 'composer-mic');
  micButton.setAttribute('aria-label', t('sidepanel.composer.mic'));
  micButton.setAttribute('title', t('sidepanel.composer.mic'));
  micButton.setAttribute('data-i18n-attr', 'aria-label:sidepanel.composer.mic;title:sidepanel.composer.mic');
  micButton.appendChild(createIcon('mic', doc, 18));

  const sendButton = doc.createElement('button');
  sendButton.type = 'submit';
  sendButton.className = 'wk-btn wk-btn-primary wk-composer-ring-btn wk-composer-send-btn';
  sendButton.setAttribute('data-testid', 'composer-send');
  sendButton.setAttribute('aria-label', t('sidepanel.composer.send'));
  sendButton.setAttribute('title', t('sidepanel.composer.send'));
  sendButton.setAttribute('data-i18n-attr', 'aria-label:sidepanel.composer.send;title:sidepanel.composer.send');
  sendButton.appendChild(createIcon('send', doc, 18));

  const stopButton = doc.createElement('button');
  stopButton.type = 'button';
  stopButton.className = 'wk-btn wk-btn-danger wk-composer-ring-btn wk-composer-stop-btn';
  stopButton.setAttribute('data-testid', 'composer-stop');
  stopButton.setAttribute('aria-label', t('sidepanel.composer.stop'));
  stopButton.setAttribute('title', t('sidepanel.composer.stop'));
  stopButton.setAttribute('data-i18n-attr', 'aria-label:sidepanel.composer.stop;title:sidepanel.composer.stop');
  stopButton.hidden = true;
  stopButton.appendChild(createIcon('stop', doc, 18));

  actions.appendChild(micButton);
  actions.appendChild(sendButton);
  actions.appendChild(stopButton);

  form.appendChild(label);
  form.appendChild(input);
  form.appendChild(actions);
  container.replaceChildren(form);

  const STOP_SWAP_GUARD_MS = 300;

  let working = false;
  let blocked = false;
  let submitLock = false;
  let pendingTrustedSendClick = false;
  let pendingClickResetTimer: ReturnType<typeof setTimeout> | null = null;
  let stopGuardActive = false;
  let stopGuardTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingClickReset = (): void => {
    if (pendingClickResetTimer !== null) {
      clearTimeout(pendingClickResetTimer);
      pendingClickResetTimer = null;
    }
    pendingTrustedSendClick = false;
  };

  const clearStopGuard = (): void => {
    if (stopGuardTimer !== null) {
      clearTimeout(stopGuardTimer);
      stopGuardTimer = null;
    }
    stopGuardActive = false;
  };

  const armStopSwapGuard = (): void => {
    clearStopGuard();
    stopGuardActive = true;
    stopGuardTimer = setTimeout(() => {
      stopGuardTimer = null;
      stopGuardActive = false;
      syncControlState();
    }, STOP_SWAP_GUARD_MS);
  };

  const autoResize = (): void => {
    input.style.blockSize = 'auto';
    const nextHeight = Math.min(160, Math.max(44, input.scrollHeight || 44));
    input.style.blockSize = `${nextHeight}px`;
  };

  const syncControlState = (): void => {
    stopButton.hidden = !working;
    stopButton.disabled = stopGuardActive;
    sendButton.hidden = working;
    sendButton.disabled = blocked || submitLock || working;
    micButton.disabled = blocked;
  };

  const markTrustedSendPointer = (): void => {
    pendingTrustedSendClick = true;
    if (pendingClickResetTimer !== null) {
      clearTimeout(pendingClickResetTimer);
    }
    // Use a macrotask (not microtask): Chromium runs a microtask checkpoint after click listeners
    // BEFORE dispatching the button's default form `submit` event in the same task.
    pendingClickResetTimer = setTimeout(() => {
      pendingClickResetTimer = null;
      pendingTrustedSendClick = false;
    }, 0);
  };

  const onSendPointerDown = (event: Event): void => {
    if (event.isTrusted) {
      markTrustedSendPointer();
    }
  };

  const onSendClick = (event: Event): void => {
    if (event.isTrusted) {
      markTrustedSendPointer();
    }
  };

  const attemptSubmit = (): void => {
    // Synchronous guard BEFORE any await prevents duplicate-run race on rapid double-clicks (T2-F21-05).
    if (submitLock || working || blocked) {
      clearPendingClickReset();
      return;
    }
    const text = input.value.trim();
    if (!text) {
      clearPendingClickReset();
      return;
    }
    submitLock = true;
    if (pendingTrustedSendClick) {
      clearPendingClickReset();
      armStopSwapGuard();
    }
    input.value = '';
    autoResize();
    callbacks.onInputChange?.('');
    syncControlState();

    void (async () => {
      try {
        await callbacks.onSubmit(text);
      } finally {
        if (!working) {
          submitLock = false;
          clearStopGuard();
          syncControlState();
        }
      }
    })();
  };

  const onFormSubmit = (event: SubmitEvent): void => {
    event.preventDefault();
    attemptSubmit();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter' && !event.shiftKey) {
      // IME-safe Enter handling per modern-web-guidance `ime-safe-enter-submit` (supports CJK IME + Safari 229).
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      event.preventDefault();
      attemptSubmit();
    }
  };

  const onInput = (): void => {
    autoResize();
    callbacks.onInputChange?.(input.value);
  };

  const onStopClick = (): void => {
    if (!working || stopButton.disabled) {
      return;
    }
    void (async () => {
      try {
        await callbacks.onStop();
      } catch {
        // Ignore stop errors; caller updates state.
      }
    })();
  };

  const onMicButtonClick = (): void => {
    if (blocked) {
      return;
    }
    void (async () => {
      try {
        await callbacks.onMicClick();
      } catch {
        // Ignore mic click errors; VoiceOverlay reports errors.
      }
    })();
  };

  form.addEventListener('submit', onFormSubmit);
  input.addEventListener('keydown', onKeyDown);
  input.addEventListener('input', onInput);
  sendButton.addEventListener('pointerdown', onSendPointerDown);
  sendButton.addEventListener('click', onSendClick);
  stopButton.addEventListener('click', onStopClick);
  micButton.addEventListener('click', onMicButtonClick);

  let resizeObserver: ResizeObserver | null = null;
  const updateComposerHeight = (): void => {
    const height = Math.round(container.getBoundingClientRect?.().height ?? form.offsetHeight ?? 0);
    if (height > 0) {
      doc.documentElement.style.setProperty('--composer-height', `${height}px`);
    }
  };

  try {
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        updateComposerHeight();
      });
      resizeObserver.observe(container);
    }
  } catch {
    resizeObserver = null;
  }

  syncControlState();
  updateComposerHeight();

  return {
    form,
    input,
    sendButton,
    stopButton,
    micButton,
    setWorking(nextWorking: boolean) {
      working = nextWorking;
      if (!nextWorking) {
        submitLock = false;
        clearStopGuard();
      }
      syncControlState();
    },
    setBlocked(nextBlocked: boolean, reason?: string) {
      blocked = nextBlocked;
      if (nextBlocked && reason) {
        input.setAttribute('aria-description', reason);
      } else {
        input.removeAttribute('aria-description');
      }
      syncControlState();
    },
    setValue(text: string, opts?: { focus?: boolean }) {
      input.value = text;
      autoResize();
      callbacks.onInputChange?.(text);
      if (opts?.focus) {
        input.focus();
        const len = text.length;
        try {
          input.setSelectionRange(len, len);
        } catch {
          // Ignore selection range errors in non-visual DOMs.
        }
      }
    },
    getValue: () => input.value,
    isSubmitting: () => submitLock || working,
    releaseSubmitLock() {
      submitLock = false;
      syncControlState();
    },
    updateLabels() {
      label.textContent = t('sidepanel.composer.label');
      input.setAttribute('placeholder', t('sidepanel.composer.placeholder'));
      input.setAttribute('aria-label', t('sidepanel.composer.label'));
      micButton.setAttribute('aria-label', t('sidepanel.composer.mic'));
      micButton.setAttribute('title', t('sidepanel.composer.mic'));
      sendButton.setAttribute('aria-label', t('sidepanel.composer.send'));
      sendButton.setAttribute('title', t('sidepanel.composer.send'));
      stopButton.setAttribute('aria-label', t('sidepanel.composer.stop'));
      stopButton.setAttribute('title', t('sidepanel.composer.stop'));
    },
    dispose() {
      clearStopGuard();
      clearPendingClickReset();
      form.removeEventListener('submit', onFormSubmit);
      input.removeEventListener('keydown', onKeyDown);
      input.removeEventListener('input', onInput);
      sendButton.removeEventListener('pointerdown', onSendPointerDown);
      sendButton.removeEventListener('click', onSendClick);
      stopButton.removeEventListener('click', onStopClick);
      micButton.removeEventListener('click', onMicButtonClick);
      resizeObserver?.disconnect();
    }
  };
}
