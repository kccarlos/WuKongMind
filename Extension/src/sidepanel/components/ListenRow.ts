// ListenRow component (`data-testid="listen-row"`) for `read_aloud` playback.
// Wired directly to VoiceController TTS events. Hidden when idle, stopped, ended, or failed.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { VoiceControllerEvent } from '../voice-controller';
import { createIcon } from './icons';

export type TtsStateEvent = Extract<VoiceControllerEvent, { type: 'ttsState' }>;

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;

export interface ListenRowCallbacks {
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onSpeedChange: (rate: number) => void;
  readonly onSeek?: (percent: number) => void;
  readonly onStop: () => Promise<void> | void;
}

export interface ListenRowView {
  readonly element: HTMLElement;
  handleTtsEvent(event: TtsStateEvent): void;
  show(options: { title?: string; engine?: 'google' | 'ondevice'; playbackId?: string }): void;
  hide(): void;
  isVisible(): boolean;
  getPlaybackRate(): number;
  updateLabels(): void;
  dispose(): void;
}

export function mountListenRow(container: HTMLElement, callbacks: ListenRowCallbacks): ListenRowView {
  const doc = container.ownerDocument ?? document;

  container.classList.add('wk-card', 'wk-listen-row');
  container.removeAttribute('data-testid');
  container.hidden = true;

  const topRow = doc.createElement('div');
  topRow.className = 'wk-listen-top';

  const playPauseBtn = doc.createElement('button');
  playPauseBtn.type = 'button';
  playPauseBtn.className = 'wk-btn wk-listen-play-btn';
  playPauseBtn.setAttribute('aria-label', t('sidepanel.listen.pause'));
  playPauseBtn.setAttribute('title', t('sidepanel.listen.pause'));
  playPauseBtn.appendChild(createIcon('pause', doc, 16));

  const titleWrap = doc.createElement('div');
  titleWrap.className = 'wk-listen-meta';

  const titleEl = doc.createElement('p');
  titleEl.className = 'wk-type-subheadline wk-listen-title';
  titleEl.textContent = t('sidepanel.listen.title');

  const engineSeal = doc.createElement('span');
  engineSeal.className = 'wk-seal wk-seal-gold';
  engineSeal.textContent = t('sidepanel.listen.engineBrowser');

  titleWrap.appendChild(titleEl);
  titleWrap.appendChild(engineSeal);

  const speedSelect = doc.createElement('select');
  speedSelect.className = 'wk-listen-speed';
  speedSelect.setAttribute('aria-label', t('sidepanel.listen.speed'));
  speedSelect.setAttribute('title', t('sidepanel.listen.speed'));
  for (const rate of SPEED_OPTIONS) {
    const opt = doc.createElement('option');
    opt.value = String(rate);
    opt.textContent = `${rate}x`;
    if (rate === 1) {
      opt.selected = true;
    }
    speedSelect.appendChild(opt);
  }

  const stopBtn = doc.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'wk-btn wk-btn-danger wk-btn-compact wk-listen-stop-btn';
  stopBtn.setAttribute('aria-label', t('sidepanel.listen.stop'));
  stopBtn.setAttribute('title', t('sidepanel.listen.stop'));
  stopBtn.appendChild(createIcon('stop', doc, 15));

  topRow.appendChild(playPauseBtn);
  topRow.appendChild(titleWrap);
  topRow.appendChild(speedSelect);
  topRow.appendChild(stopBtn);

  const seekSlider = doc.createElement('input');
  seekSlider.type = 'range';
  seekSlider.min = '0';
  seekSlider.max = '100';
  seekSlider.value = '0';
  seekSlider.className = 'wk-listen-seek';
  seekSlider.setAttribute('aria-label', t('sidepanel.listen.seek'));
  seekSlider.setAttribute('title', t('sidepanel.listen.seek'));

  container.replaceChildren(topRow, seekSlider);

  let visible = false;
  let paused = false;
  let currentRate = 1;
  let currentEngine: 'google' | 'ondevice' = 'ondevice';
  let customTitle: string | null = null;
  let progressTimer: ReturnType<typeof setInterval> | null = null;
  let currentProgress = 0;

  const stopProgressTimer = (): void => {
    if (progressTimer !== null) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
  };

  const startProgressTimer = (): void => {
    stopProgressTimer();
    progressTimer = setInterval(() => {
      if (!visible || paused) {
        return;
      }
      currentProgress = Math.min(98, currentProgress + 2 * currentRate);
      seekSlider.value = String(Math.round(currentProgress));
    }, 500);
  };

  const renderPlayPause = (): void => {
    playPauseBtn.replaceChildren(createIcon(paused ? 'play' : 'pause', doc, 16));
    const label = paused ? t('sidepanel.listen.play') : t('sidepanel.listen.pause');
    playPauseBtn.setAttribute('aria-label', label);
    playPauseBtn.setAttribute('title', label);
  };

  const renderEngineSeal = (): void => {
    engineSeal.textContent = currentEngine === 'google' ? t('sidepanel.listen.engineGoogle') : t('sidepanel.listen.engineBrowser');
  };

  const updateLabels = (): void => {
    renderPlayPause();
    titleEl.textContent = customTitle ?? t('sidepanel.listen.title');
    renderEngineSeal();

    const speedLabel = t('sidepanel.listen.speed');
    speedSelect.setAttribute('aria-label', speedLabel);
    speedSelect.setAttribute('title', speedLabel);

    const stopLabel = t('sidepanel.listen.stop');
    stopBtn.setAttribute('aria-label', stopLabel);
    stopBtn.setAttribute('title', stopLabel);

    const seekLabel = t('sidepanel.listen.seek');
    seekSlider.setAttribute('aria-label', seekLabel);
    seekSlider.setAttribute('title', seekLabel);
  };

  const hide = (): void => {
    visible = false;
    paused = false;
    customTitle = null;
    currentProgress = 0;
    seekSlider.value = '0';
    stopProgressTimer();
    container.removeAttribute('data-testid');
    container.hidden = true;
    updateLabels();
  };

  const show = (opts: { title?: string; engine?: 'google' | 'ondevice'; playbackId?: string }): void => {
    visible = true;
    paused = false;
    if (opts.title?.trim()) {
      customTitle = opts.title;
    } else if (opts.title !== undefined || customTitle === null) {
      customTitle = null;
    }
    if (opts.engine === 'google' || opts.engine === 'ondevice') {
      currentEngine = opts.engine;
    }
    if (opts.playbackId) {
      container.dataset.playbackId = opts.playbackId;
    }
    container.setAttribute('data-testid', 'listen-row');
    container.hidden = false;
    updateLabels();
    startProgressTimer();
  };

  const onPlayPauseClick = (): void => {
    if (!visible) {
      return;
    }
    if (paused) {
      paused = false;
      if (currentProgress >= 100) {
        currentProgress = 0;
        seekSlider.value = '0';
      }
      renderPlayPause();
      startProgressTimer();
      callbacks.onResume();
    } else {
      paused = true;
      stopProgressTimer();
      renderPlayPause();
      callbacks.onPause();
    }
  };

  const onSpeedSelectChange = (): void => {
    const parsed = Number.parseFloat(speedSelect.value);
    currentRate = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
    callbacks.onSpeedChange(currentRate);
  };

  const onSeekInput = (): void => {
    const parsed = Number.parseFloat(seekSlider.value);
    if (Number.isFinite(parsed)) {
      currentProgress = Math.min(100, Math.max(0, parsed));
      callbacks.onSeek?.(currentProgress);
    }
  };

  const onStopClick = (): void => {
    hide();
    // Always halt browser speechSynthesis defensively alongside VoiceController stop.
    try {
      const win = doc.defaultView ?? globalThis;
      (win as { speechSynthesis?: { cancel?: () => void } }).speechSynthesis?.cancel?.();
    } catch {
      // Ignore environments without speechSynthesis.
    }
    void callbacks.onStop();
  };

  playPauseBtn.addEventListener('click', onPlayPauseClick);
  speedSelect.addEventListener('change', onSpeedSelectChange);
  seekSlider.addEventListener('input', onSeekInput);
  stopBtn.addEventListener('click', onStopClick);

  return {
    element: container,
    handleTtsEvent(event: TtsStateEvent) {
      switch (event.status) {
        case 'started':
          currentProgress = 0;
          seekSlider.value = '0';
          show({ title: event.title, engine: event.engine, playbackId: event.playbackId });
          break;
        case 'playing':
          if (!visible) {
            show({ title: event.title, engine: event.engine, playbackId: event.playbackId });
          } else {
            paused = false;
            renderPlayPause();
          }
          break;
        case 'paused':
          if (visible) {
            paused = true;
            renderPlayPause();
          }
          break;
        case 'ended':
          if (visible) {
            paused = true;
            currentProgress = 100;
            seekSlider.value = '100';
            stopProgressTimer();
            renderPlayPause();
          }
          break;
        case 'stopped':
        case 'error':
          hide();
          break;
      }
    },
    show,
    hide,
    isVisible: () => visible,
    getPlaybackRate: () => currentRate,
    updateLabels,
    dispose() {
      stopProgressTimer();
      playPauseBtn.removeEventListener('click', onPlayPauseClick);
      speedSelect.removeEventListener('change', onSpeedSelectChange);
      seekSlider.removeEventListener('input', onSeekInput);
      stopBtn.removeEventListener('click', onStopClick);
    }
  };
}
