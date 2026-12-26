// VoiceOverlay (`data-testid="voice-overlay"`) wired directly to VoiceController.
// Displays connection state, JS-driven audio level meter (CSS custom properties, no bounce animations),
// live user/assistant transcript preview, Mute/Unmute, elapsed & daily budget (formatVoiceTimeLine),
// typed turn input, cinnabar Stop/End button, error display, and mic permission helper.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { VoiceLevelSnapshot, VoiceSessionState } from '@/shared/types/voice';
import { DEFAULT_VOICE_DAILY_LIMIT_MINUTES, formatVoiceTimeLine } from '@/shared/voice';
import { createIcon } from '../components/icons';
import type { VoiceControllerEvent } from '../voice-controller';

export interface VoiceOverlayCallbacks {
  readonly onToggleMute: (muted: boolean) => void;
  readonly onSendTypedTurn: (text: string) => void;
  readonly onStop: () => Promise<void> | void;
  readonly onOpenMicPermission?: () => Promise<void> | void;
}

export interface VoiceOverlayShowOptions {
  readonly dailyLimitMinutes?: number;
  readonly todayUsedSeconds?: number;
  readonly mode?: 'live' | 'dictation';
  /** Locale key of a line that says why this mode was chosen. */
  readonly noteKey?: string;
}

export interface VoiceOverlayView {
  readonly element: HTMLElement;
  show(options?: VoiceOverlayShowOptions): void;
  hide(): void;
  isVisible(): boolean;
  handleVoiceEvent(event: VoiceControllerEvent): void;
  showError(message: string, options?: { showMicPermissionAction?: boolean }): void;
  updateBudget(dailyLimitMinutes: number, todayUsedSeconds: number): void;
  updateLabels(): void;
  dispose(): void;
}

function getVoiceStateLabel(state: VoiceSessionState, mode: 'live' | 'dictation'): string {
  if (mode === 'dictation' && state === 'listening') {
    return t('voice.dictating');
  }
  switch (state) {
    case 'connecting':
      return t('voice.connecting');
    case 'listening':
      return t('voice.listening');
    case 'thinking':
      return t('voice.thinking');
    case 'speaking':
      return t('voice.speaking');
    case 'muted':
      return t('voice.mute');
    case 'error':
      return t('voice.closedError');
    case 'idle':
    case 'ended':
      return t('voice.title');
  }
}

export function mountVoiceOverlay(container: HTMLElement, callbacks: VoiceOverlayCallbacks): VoiceOverlayView {
  const doc = container.ownerDocument ?? document;

  container.classList.add('wk-card', 'wk-voice-overlay');
  container.setAttribute('data-testid', 'voice-overlay');
  container.setAttribute('role', 'region');
  container.setAttribute('aria-label', t('voice.title'));
  container.hidden = true;

  const header = doc.createElement('div');
  header.className = 'wk-voice-header';

  const statusWrap = doc.createElement('div');
  statusWrap.className = 'wk-voice-status-wrap';

  const stateEl = doc.createElement('p');
  stateEl.className = 'wk-type-headline wk-voice-state';
  stateEl.textContent = t('voice.connecting');

  const timerEl = doc.createElement('p');
  timerEl.className = 'wk-type-caption wk-muted wk-tabular wk-voice-timer';
  timerEl.textContent = formatVoiceTimeLine(0, DEFAULT_VOICE_DAILY_LIMIT_MINUTES, 0);

  statusWrap.appendChild(stateEl);
  statusWrap.appendChild(timerEl);

  const controls = doc.createElement('div');
  controls.className = 'wk-voice-controls';

  const muteBtn = doc.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
  muteBtn.setAttribute('aria-pressed', 'false');
  muteBtn.setAttribute('aria-label', t('voice.mute'));
  muteBtn.setAttribute('title', t('voice.mute'));
  muteBtn.appendChild(createIcon('mic', doc, 16));
  const muteLabel = doc.createElement('span');
  muteLabel.textContent = t('voice.mute');
  muteBtn.appendChild(muteLabel);

  const endBtn = doc.createElement('button');
  endBtn.type = 'button';
  endBtn.className = 'wk-btn wk-btn-danger wk-btn-compact';
  endBtn.setAttribute('aria-label', t('voice.end'));
  endBtn.setAttribute('title', t('voice.end'));
  endBtn.appendChild(createIcon('stop', doc, 15));
  const endLabel = doc.createElement('span');
  endLabel.textContent = t('voice.end');
  endBtn.appendChild(endLabel);

  controls.appendChild(muteBtn);
  controls.appendChild(endBtn);

  header.appendChild(statusWrap);
  header.appendChild(controls);

  const noteEl = doc.createElement('p');
  noteEl.className = 'wk-type-footnote wk-muted';
  noteEl.setAttribute('role', 'status');
  noteEl.hidden = true;

  // JS-driven audio level meters (CSS custom properties only, zero decorative CSS animations)
  const meterRow = doc.createElement('div');
  meterRow.className = 'wk-voice-meters';
  meterRow.setAttribute('aria-hidden', 'true');

  const inputMeter = doc.createElement('div');
  inputMeter.className = 'wk-voice-meter-track';
  const inputFill = doc.createElement('div');
  inputFill.className = 'wk-voice-meter-fill wk-voice-meter-input';
  inputMeter.appendChild(inputFill);

  const outputMeter = doc.createElement('div');
  outputMeter.className = 'wk-voice-meter-track';
  const outputFill = doc.createElement('div');
  outputFill.className = 'wk-voice-meter-fill wk-voice-meter-output';
  outputMeter.appendChild(outputFill);

  meterRow.appendChild(inputMeter);
  meterRow.appendChild(outputMeter);

  const transcriptEl = doc.createElement('p');
  transcriptEl.className = 'wk-type-footnote wk-voice-transcript';
  transcriptEl.setAttribute('aria-live', 'polite');

  const errorBox = doc.createElement('div');
  errorBox.className = 'wk-banner wk-banner-danger wk-voice-error';
  errorBox.setAttribute('role', 'alert');
  errorBox.hidden = true;

  const errorTextEl = doc.createElement('p');
  errorTextEl.className = 'wk-type-footnote';
  errorBox.appendChild(errorTextEl);

  const micPermBtn = doc.createElement('button');
  micPermBtn.type = 'button';
  micPermBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
  micPermBtn.textContent = t('voice.openMicSettings');
  micPermBtn.hidden = true;
  micPermBtn.addEventListener('click', () => {
    void callbacks.onOpenMicPermission?.();
  });
  errorBox.appendChild(micPermBtn);

  const typedForm = doc.createElement('form');
  typedForm.className = 'wk-voice-typed-form';

  const typedInput = doc.createElement('input');
  typedInput.type = 'text';
  typedInput.className = 'wk-input wk-voice-typed-input';
  typedInput.placeholder = t('voice.typedPlaceholder');
  typedInput.setAttribute('aria-label', t('voice.typedPlaceholder'));

  const typedSend = doc.createElement('button');
  typedSend.type = 'submit';
  typedSend.className = 'wk-btn wk-btn-primary wk-btn-compact';
  typedSend.textContent = t('sidepanel.composer.send');

  typedForm.appendChild(typedInput);
  typedForm.appendChild(typedSend);

  container.replaceChildren(header, noteEl, meterRow, transcriptEl, errorBox, typedForm);

  let visible = false;
  let muted = false;
  let mode: 'live' | 'dictation' = 'live';
  let currentSessionState: VoiceSessionState = 'connecting';
  let activeErrorI18nKey: string | null = null;
  let noteKey: string | null = null;
  let dailyLimitMinutes = DEFAULT_VOICE_DAILY_LIMIT_MINUTES;
  let todayUsedSeconds = 0;
  let elapsedSeconds = 0;
  let clockTimer: ReturnType<typeof setInterval> | null = null;

  const stopClock = (): void => {
    if (clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };

  const renderTimer = (): void => {
    timerEl.textContent = formatVoiceTimeLine(elapsedSeconds, dailyLimitMinutes, todayUsedSeconds + elapsedSeconds);
  };

  const startClock = (): void => {
    stopClock();
    elapsedSeconds = 0;
    renderTimer();
    clockTimer = setInterval(() => {
      elapsedSeconds += 1;
      renderTimer();
    }, 1_000);
  };

  const setLevels = (levels: VoiceLevelSnapshot): void => {
    const inPct = Math.round(Math.min(1, Math.max(0, levels.input)) * 100);
    const outPct = Math.round(Math.min(1, Math.max(0, levels.output)) * 100);
    container.style.setProperty('--wk-voice-input-level', `${inPct}%`);
    container.style.setProperty('--wk-voice-output-level', `${outPct}%`);
  };

  const renderMuteButton = (): void => {
    muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    const text = muted ? t('voice.unmute') : t('voice.mute');
    muteBtn.setAttribute('aria-label', text);
    muteBtn.setAttribute('title', text);
    muteBtn.replaceChildren(createIcon(muted ? 'micOff' : 'mic', doc, 16));
    const span = doc.createElement('span');
    span.textContent = text;
    muteBtn.appendChild(span);
  };

  const updateLabels = (): void => {
    container.setAttribute('aria-label', t('voice.title'));
    stateEl.textContent = getVoiceStateLabel(currentSessionState, mode);
    renderTimer();
    renderMuteButton();
    noteEl.hidden = noteKey === null;
    noteEl.textContent = noteKey === null ? '' : t(noteKey);

    const endText = t('voice.end');
    endBtn.setAttribute('aria-label', endText);
    endBtn.setAttribute('title', endText);
    endLabel.textContent = endText;

    micPermBtn.textContent = t('voice.openMicSettings');

    const typedPlaceholder = t('voice.typedPlaceholder');
    typedInput.placeholder = typedPlaceholder;
    typedInput.setAttribute('aria-label', typedPlaceholder);
    typedSend.textContent = t('sidepanel.composer.send');

    if (activeErrorI18nKey && !errorBox.hidden) {
      errorTextEl.textContent = t(activeErrorI18nKey);
    }
  };

  const hide = (): void => {
    visible = false;
    muted = false;
    currentSessionState = 'connecting';
    activeErrorI18nKey = null;
    noteKey = null;
    stopClock();
    setLevels({ input: 0, output: 0, rms: 0, dbfs: -120 });
    transcriptEl.textContent = '';
    errorBox.hidden = true;
    errorTextEl.textContent = '';
    micPermBtn.hidden = true;
    container.hidden = true;
    updateLabels();
  };

  const show = (opts?: VoiceOverlayShowOptions): void => {
    visible = true;
    muted = false;
    mode = opts?.mode ?? 'live';
    currentSessionState = mode === 'dictation' ? 'listening' : 'connecting';
    activeErrorI18nKey = null;
    noteKey = opts?.noteKey ?? null;
    if (typeof opts?.dailyLimitMinutes === 'number') {
      dailyLimitMinutes = opts.dailyLimitMinutes;
    }
    if (typeof opts?.todayUsedSeconds === 'number') {
      todayUsedSeconds = opts.todayUsedSeconds;
    }
    errorBox.hidden = true;
    errorTextEl.textContent = '';
    micPermBtn.hidden = true;
    typedForm.hidden = mode === 'dictation';
    muteBtn.hidden = mode === 'dictation';
    timerEl.hidden = mode === 'dictation';
    container.hidden = false;
    updateLabels();
    startClock();
  };

  const showError = (message: string, opts?: { showMicPermissionAction?: boolean; i18nKey?: string }): void => {
    visible = true;
    currentSessionState = 'error';
    activeErrorI18nKey = opts?.i18nKey ?? null;
    stopClock();
    container.hidden = false;
    stateEl.textContent = getVoiceStateLabel(currentSessionState, mode);
    errorTextEl.textContent = message;
    micPermBtn.textContent = t('voice.openMicSettings');
    micPermBtn.hidden = opts?.showMicPermissionAction !== true;
    errorBox.hidden = false;
  };

  const onMuteClick = (): void => {
    muted = !muted;
    renderMuteButton();
    callbacks.onToggleMute(muted);
  };

  const onEndClick = (): void => {
    hide();
    void callbacks.onStop();
  };

  const onTypedSubmit = (event: SubmitEvent): void => {
    event.preventDefault();
    const text = typedInput.value.trim();
    if (!text) {
      return;
    }
    typedInput.value = '';
    callbacks.onSendTypedTurn(text);
  };

  muteBtn.addEventListener('click', onMuteClick);
  endBtn.addEventListener('click', onEndClick);
  typedForm.addEventListener('submit', onTypedSubmit);

  return {
    element: container,
    show,
    hide,
    isVisible: () => visible,
    handleVoiceEvent(event: VoiceControllerEvent) {
      switch (event.type) {
        case 'state':
          if (event.state === 'ended' || event.state === 'idle') {
            if (errorBox.hidden) {
              hide();
            }
          } else {
            currentSessionState = event.state;
            stateEl.textContent = getVoiceStateLabel(currentSessionState, mode);
            if (event.state === 'muted') {
              muted = true;
              renderMuteButton();
            }
          }
          break;
        case 'levels':
          setLevels(event.levels);
          break;
        case 'transcript':
          transcriptEl.textContent = event.text;
          break;
        case 'dictation':
          transcriptEl.textContent = event.text;
          break;
        case 'micPermissionRequired':
          showError(event.message || t('voice.micPrompt'), {
            showMicPermissionAction: true,
            ...(event.message ? {} : { i18nKey: 'voice.micPrompt' })
          });
          break;
        case 'error':
          showError(event.message || t('voice.closedError'), event.message ? undefined : { i18nKey: 'voice.closedError' });
          break;
        case 'ended':
          if (event.reason === 'idle') {
            showError(t('voice.idleNotice'), { i18nKey: 'voice.idleNotice' });
          } else if (event.reason === 'sessionLimit') {
            showError(t('voice.sessionLimitNotice'), { i18nKey: 'voice.sessionLimitNotice' });
          } else if (event.reason === 'dailyLimit') {
            showError(t('voice.dailyLimitNotice'), { i18nKey: 'voice.dailyLimitNotice' });
          } else if (event.reason === 'error') {
            showError(event.detail || t('voice.closedError'), event.detail ? undefined : { i18nKey: 'voice.closedError' });
          } else {
            hide();
          }
          break;
        default:
          break;
      }
    },
    showError: (message, opts) => showError(message, opts),
    updateBudget(nextDailyLimitMinutes: number, nextTodayUsedSeconds: number) {
      dailyLimitMinutes = nextDailyLimitMinutes;
      todayUsedSeconds = nextTodayUsedSeconds;
      renderTimer();
    },
    updateLabels,
    dispose() {
      stopClock();
      muteBtn.removeEventListener('click', onMuteClick);
      endBtn.removeEventListener('click', onEndClick);
      typedForm.removeEventListener('submit', onTypedSubmit);
    }
  };
}
