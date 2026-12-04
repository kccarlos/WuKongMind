// Section 5: Voice & Speech (`id="section-voice"`, `data-section="voice"`).
// Covers 30 voices from VOICE_CATALOG, strict [15, 600] idle timeout clamping,
// session/daily limits, daily usage display, voice consent status & withdraw, and mic permission button.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type {
  PublicConfigSnapshot,
  SyncVoiceConfig,
  TtsEngine,
  VoiceAnswerLength,
  VoiceEyesFree,
  VoiceProviderId,
  VoiceUsageSnapshot
} from '@/shared/types';
import { DEFAULT_SYNC_VOICE_CONFIG } from '@/shared/types';
import { hasVoiceKey } from '@/shared/voice/voice-requirements';
import {
  clampVoiceIdleTimeout,
  DEFAULT_LIVE_VOICE,
  DEFAULT_TTS_VOICE,
  formatVoiceLabel,
  MAX_VOICE_IDLE_TIMEOUT_SECONDS,
  MIN_VOICE_IDLE_TIMEOUT_SECONDS,
  VOICE_CATALOG
} from '@/shared/voice';
import { clampInteger, type SettingsContext, type SettingsSectionHandle } from '../types';

export interface VoiceSectionHandle extends SettingsSectionHandle {
  readVoicePatch(): SyncVoiceConfig;
}

const VALID_PROVIDERS = new Set<VoiceProviderId>(['aistudio', 'vertex']);
const VALID_LENGTHS = new Set<VoiceAnswerLength>(['short', 'normal', 'detailed']);
const VALID_EYES_FREE = new Set<VoiceEyesFree>(['auto', 'on', 'off']);
const VALID_TTS_ENGINES = new Set<TtsEngine>(['automatic', 'google', 'ondevice']);

const MAX_SESSION_LIMIT_MINUTES = 120;
const MAX_DAILY_LIMIT_MINUTES = 480;

export function createVoiceSection(ctx: SettingsContext): VoiceSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-voice';
  section.dataset.section = 'voice';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-labelledby', 'wk-heading-voice');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-voice';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  // What voice needs: a Google Gemini key for live voice and Google read-aloud voices; dictation and Browser voice need none.
  const keyRow = doc.createElement('div');
  keyRow.className = 'wk-field-hint wk-voice-key-row';
  const keyHint = doc.createElement('p');
  keyHint.setAttribute('data-testid', 'voice-key-hint');
  const addKeyBtn = doc.createElement('button');
  addKeyBtn.type = 'button';
  addKeyBtn.className = 'wk-btn wk-btn-secondary wk-btn-sm';
  addKeyBtn.setAttribute('data-testid', 'voice-add-key');
  keyRow.append(keyHint, addKeyBtn);
  section.appendChild(keyRow);

  // Enable voice switch
  const enableRow = doc.createElement('div');
  enableRow.className = 'wk-switch-row';
  const enableCopy = doc.createElement('div');
  enableCopy.className = 'wk-switch-copy';
  const enableLabel = doc.createElement('label');
  enableLabel.className = 'wk-field-label';
  enableLabel.htmlFor = 'wk-voice-enable';
  enableCopy.appendChild(enableLabel);
  const enableSwitch = doc.createElement('input');
  enableSwitch.type = 'checkbox';
  enableSwitch.id = 'wk-voice-enable';
  enableSwitch.name = 'voiceEnabled';
  enableSwitch.className = 'wk-switch';
  enableSwitch.setAttribute('role', 'switch');
  enableRow.append(enableCopy, enableSwitch);
  section.appendChild(enableRow);

  // Voice settings grid
  const grid = doc.createElement('div');
  grid.className = 'wk-field-grid';

  const makeSelectField = (id: string, name: string) => {
    const field = doc.createElement('div');
    field.className = 'wk-field';
    const label = doc.createElement('label');
    label.className = 'wk-field-label';
    label.htmlFor = id;
    const select = doc.createElement('select');
    select.id = id;
    select.name = name;
    select.className = 'wk-select';
    field.append(label, select);
    grid.appendChild(field);
    return { label, select };
  };

  const providerField = makeSelectField('wk-voice-provider', 'voiceProvider');
  const aiStudioOpt = doc.createElement('option');
  aiStudioOpt.value = 'aistudio';
  const vertexOpt = doc.createElement('option');
  vertexOpt.value = 'vertex';
  providerField.select.append(aiStudioOpt, vertexOpt);

  const liveVoiceField = makeSelectField('wk-voice-live-name', 'voiceName');
  for (const entry of VOICE_CATALOG) {
    const opt = doc.createElement('option');
    opt.value = entry.name;
    opt.textContent = formatVoiceLabel(entry);
    liveVoiceField.select.appendChild(opt);
  }
  liveVoiceField.select.value = DEFAULT_LIVE_VOICE;

  const lengthField = makeSelectField('wk-voice-answer-length', 'answerLength');
  const lenShortOpt = doc.createElement('option');
  lenShortOpt.value = 'short';
  const lenNormalOpt = doc.createElement('option');
  lenNormalOpt.value = 'normal';
  const lenDetailedOpt = doc.createElement('option');
  lenDetailedOpt.value = 'detailed';
  lengthField.select.append(lenShortOpt, lenNormalOpt, lenDetailedOpt);

  const eyesFreeField = makeSelectField('wk-voice-eyes-free', 'eyesFree');
  const eyesAutoOpt = doc.createElement('option');
  eyesAutoOpt.value = 'auto';
  const eyesOnOpt = doc.createElement('option');
  eyesOnOpt.value = 'on';
  const eyesOffOpt = doc.createElement('option');
  eyesOffOpt.value = 'off';
  eyesFreeField.select.append(eyesAutoOpt, eyesOnOpt, eyesOffOpt);

  const ttsEngineField = makeSelectField('wk-voice-tts-engine', 'ttsEngine');
  const ttsAutoOpt = doc.createElement('option');
  ttsAutoOpt.value = 'automatic';
  const ttsGoogleOpt = doc.createElement('option');
  ttsGoogleOpt.value = 'google';
  const ttsOnDeviceOpt = doc.createElement('option');
  ttsOnDeviceOpt.value = 'ondevice';
  ttsEngineField.select.append(ttsAutoOpt, ttsGoogleOpt, ttsOnDeviceOpt);

  const ttsVoiceField = makeSelectField('wk-voice-tts-name', 'ttsVoice');
  for (const entry of VOICE_CATALOG) {
    const opt = doc.createElement('option');
    opt.value = entry.name;
    opt.textContent = formatVoiceLabel(entry);
    ttsVoiceField.select.appendChild(opt);
  }
  ttsVoiceField.select.value = DEFAULT_TTS_VOICE;

  // Idle timeout (seconds) — strictly clamped [15, 600]
  const idleField = doc.createElement('div');
  idleField.className = 'wk-field';
  const idleLabel = doc.createElement('label');
  idleLabel.className = 'wk-field-label';
  idleLabel.htmlFor = 'wk-voice-idle-timeout';
  const idleInput = doc.createElement('input');
  idleInput.type = 'number';
  idleInput.id = 'wk-voice-idle-timeout';
  idleInput.name = 'idleTimeoutSeconds';
  idleInput.className = 'wk-input';
  idleInput.min = String(MIN_VOICE_IDLE_TIMEOUT_SECONDS);
  idleInput.max = String(MAX_VOICE_IDLE_TIMEOUT_SECONDS);
  idleInput.value = String(DEFAULT_SYNC_VOICE_CONFIG.idleTimeoutSeconds);
  idleField.append(idleLabel, idleInput);
  grid.appendChild(idleField);

  // Session limit (minutes)
  const sessionField = doc.createElement('div');
  sessionField.className = 'wk-field';
  const sessionLabel = doc.createElement('label');
  sessionLabel.className = 'wk-field-label';
  sessionLabel.htmlFor = 'wk-voice-session-limit';
  const sessionInput = doc.createElement('input');
  sessionInput.type = 'number';
  sessionInput.id = 'wk-voice-session-limit';
  sessionInput.name = 'sessionLimitMinutes';
  sessionInput.className = 'wk-input';
  sessionInput.min = '0';
  sessionInput.max = String(MAX_SESSION_LIMIT_MINUTES);
  sessionInput.value = String(DEFAULT_SYNC_VOICE_CONFIG.sessionLimitMinutes);
  sessionField.append(sessionLabel, sessionInput);
  grid.appendChild(sessionField);

  // Daily limit (minutes)
  const dailyField = doc.createElement('div');
  dailyField.className = 'wk-field';
  const dailyLabel = doc.createElement('label');
  dailyLabel.className = 'wk-field-label';
  dailyLabel.htmlFor = 'wk-voice-daily-limit';
  const dailyInput = doc.createElement('input');
  dailyInput.type = 'number';
  dailyInput.id = 'wk-voice-daily-limit';
  dailyInput.name = 'dailyLimitMinutes';
  dailyInput.className = 'wk-input';
  dailyInput.min = '0';
  dailyInput.max = String(MAX_DAILY_LIMIT_MINUTES);
  dailyInput.value = String(DEFAULT_SYNC_VOICE_CONFIG.dailyLimitMinutes);
  dailyField.append(dailyLabel, dailyInput);
  grid.appendChild(dailyField);

  section.appendChild(grid);

  // Usage, Consent, and Mic permission footer
  const usageEl = doc.createElement('p');
  usageEl.className = 'wk-field-hint wk-tabular';
  section.appendChild(usageEl);

  const consentRow = doc.createElement('div');
  consentRow.className = 'wk-list-row';
  const consentTop = doc.createElement('div');
  consentTop.className = 'wk-list-row-top';
  const consentLabel = doc.createElement('span');
  consentLabel.className = 'wk-field-label';
  const consentBadge = doc.createElement('span');
  consentBadge.className = 'wk-seal';
  const withdrawConsentBtn = doc.createElement('button');
  withdrawConsentBtn.type = 'button';
  withdrawConsentBtn.className = 'wk-btn wk-btn-danger wk-btn-sm';
  withdrawConsentBtn.hidden = true;
  consentTop.append(consentLabel, consentBadge, withdrawConsentBtn);
  consentRow.appendChild(consentTop);
  section.appendChild(consentRow);

  const actionsRow = doc.createElement('div');
  actionsRow.className = 'wk-actions-row';
  const micPermBtn = doc.createElement('button');
  micPermBtn.type = 'button';
  micPermBtn.className = 'wk-btn wk-btn-secondary';
  actionsRow.appendChild(micPermBtn);
  section.appendChild(actionsRow);

  let usedTodaySeconds = 0;

  const clampIdleNow = (): number => {
    const trimmed = idleInput.value.trim();
    const parsed = trimmed.length === 0 ? Number.NaN : Number(trimmed);
    const clamped = clampVoiceIdleTimeout(Number.isFinite(parsed) ? parsed : DEFAULT_SYNC_VOICE_CONFIG.idleTimeoutSeconds);
    idleInput.value = String(clamped);
    return clamped;
  };

  const clampSessionNow = (): number => {
    const clamped = clampInteger(sessionInput.value, 0, MAX_SESSION_LIMIT_MINUTES, DEFAULT_SYNC_VOICE_CONFIG.sessionLimitMinutes);
    sessionInput.value = String(clamped);
    return clamped;
  };

  const clampDailyNow = (): number => {
    const clamped = clampInteger(dailyInput.value, 0, MAX_DAILY_LIMIT_MINUTES, DEFAULT_SYNC_VOICE_CONFIG.dailyLimitMinutes);
    dailyInput.value = String(clamped);
    return clamped;
  };

  const readVoicePatch = (): SyncVoiceConfig => {
    const current = ctx.getConfig().voice;
    const provider = VALID_PROVIDERS.has(providerField.select.value as VoiceProviderId)
      ? (providerField.select.value as VoiceProviderId)
      : DEFAULT_SYNC_VOICE_CONFIG.provider;
    const answerLength = VALID_LENGTHS.has(lengthField.select.value as VoiceAnswerLength)
      ? (lengthField.select.value as VoiceAnswerLength)
      : DEFAULT_SYNC_VOICE_CONFIG.answerLength;
    const eyesFree = VALID_EYES_FREE.has(eyesFreeField.select.value as VoiceEyesFree)
      ? (eyesFreeField.select.value as VoiceEyesFree)
      : DEFAULT_SYNC_VOICE_CONFIG.eyesFree;
    const ttsEngine = VALID_TTS_ENGINES.has(ttsEngineField.select.value as TtsEngine)
      ? (ttsEngineField.select.value as TtsEngine)
      : DEFAULT_SYNC_VOICE_CONFIG.ttsEngine;

    return {
      provider,
      voiceName: liveVoiceField.select.value || DEFAULT_LIVE_VOICE,
      answerLength,
      eyesFree,
      ttsEngine,
      ttsVoice: ttsVoiceField.select.value || DEFAULT_TTS_VOICE,
      idleTimeoutSeconds: clampIdleNow(),
      sessionLimitMinutes: clampSessionNow(),
      dailyLimitMinutes: clampDailyNow(),
      groundsOnScreenReference: current.groundsOnScreenReference,
      groundsOnDwell: current.groundsOnDwell
    };
  };

  const persistVoiceImmediate = async (): Promise<void> => {
    const voice = readVoicePatch();
    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', { voice });
    if (res.success && res.data) {
      ctx.setConfig(res.data);
    }
  };

  const renderKeyHint = (): void => {
    const hasKey = hasVoiceKey(ctx.getConfig().providers);
    keyHint.textContent = t(hasKey ? 'settings.voice.keyHintReady' : 'settings.voice.keyHintMissing');
    addKeyBtn.textContent = t('voice.addKey');
    addKeyBtn.hidden = hasKey;
  };

  addKeyBtn.addEventListener('click', () => {
    const nav = doc.querySelector<HTMLElement>('[data-section-target="providers"]');
    if (nav) {
      nav.click();
    } else {
      doc.getElementById('section-providers')?.scrollIntoView?.();
    }
  });

  const renderUsage = (): void => {
    const mins = (Math.max(0, usedTodaySeconds) / 60).toFixed(1);
    usageEl.textContent = t('settings.voice.usageToday', { minutes: mins });
  };

  const renderVoiceConsent = (): void => {
    const cfg = ctx.getConfig();
    const endpoint: VoiceProviderId = providerField.select.value === 'vertex' ? 'vertex' : 'aistudio';
    const backingProvider = endpoint === 'vertex' ? 'vertexai' : 'gemini';
    const voiceRecord = cfg.consent.voice[endpoint];
    const providerDeclined = cfg.consent.providers[backingProvider]?.status === 'declined';
    const granted = Boolean(voiceRecord) && !providerDeclined;

    consentLabel.textContent = t('settings.voice.consentLabel');
    if (granted) {
      consentBadge.className = 'wk-seal wk-seal-gold';
      consentBadge.textContent = t('settings.voice.consentGranted');
      withdrawConsentBtn.hidden = false;
    } else {
      consentBadge.className = 'wk-seal';
      consentBadge.textContent = t('settings.voice.consentNotGranted');
      withdrawConsentBtn.hidden = true;
    }
  };

  enableSwitch.addEventListener('change', () => {
    void (async () => {
      const res = await ctx.sendMessage<{ flags: PublicConfigSnapshot['flags'] }>('updateFlags', {
        voiceEnabled: enableSwitch.checked
      });
      if (res.success && res.data?.flags) {
        const cfg = ctx.getConfig();
        ctx.setConfig({ ...cfg, flags: res.data.flags });
      }
    })();
  });

  providerField.select.addEventListener('change', () => {
    renderVoiceConsent();
    void persistVoiceImmediate();
  });
  liveVoiceField.select.addEventListener('change', () => {
    void persistVoiceImmediate();
  });
  lengthField.select.addEventListener('change', () => {
    void persistVoiceImmediate();
  });
  eyesFreeField.select.addEventListener('change', () => {
    void persistVoiceImmediate();
  });
  ttsEngineField.select.addEventListener('change', () => {
    void persistVoiceImmediate();
  });
  ttsVoiceField.select.addEventListener('change', () => {
    void persistVoiceImmediate();
  });

  idleInput.addEventListener('blur', () => {
    clampIdleNow();
  });
  idleInput.addEventListener('change', () => {
    void persistVoiceImmediate();
  });

  sessionInput.addEventListener('blur', () => {
    clampSessionNow();
  });
  sessionInput.addEventListener('change', () => {
    void persistVoiceImmediate();
  });

  dailyInput.addEventListener('blur', () => {
    clampDailyNow();
  });
  dailyInput.addEventListener('change', () => {
    void persistVoiceImmediate();
  });

  withdrawConsentBtn.addEventListener('click', () => {
    void (async () => {
      const backingProvider = providerField.select.value === 'vertex' ? 'vertexai' : 'gemini';
      const res = await ctx.sendMessage<{ consent: PublicConfigSnapshot['consent'] }>('updateConsent', {
        providerId: backingProvider,
        status: 'declined'
      });
      if (res.success && res.data?.consent) {
        const cfg = ctx.getConfig();
        ctx.setConfig({ ...cfg, consent: res.data.consent });
        renderVoiceConsent();
      }
    })();
  });

  micPermBtn.addEventListener('click', () => {
    void ctx.sendMessage('voiceOpenMicPermission');
  });

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.voice');
    enableLabel.textContent = t('settings.voice.enable');
    providerField.label.textContent = t('settings.voice.provider');
    aiStudioOpt.textContent = t('settings.voice.providerAiStudio');
    vertexOpt.textContent = t('settings.voice.providerVertex');

    liveVoiceField.label.textContent = t('settings.voice.liveVoice');
    lengthField.label.textContent = t('settings.voice.answerLength');
    lenShortOpt.textContent = t('settings.voice.answerLengthShort');
    lenNormalOpt.textContent = t('settings.voice.answerLengthNormal');
    lenDetailedOpt.textContent = t('settings.voice.answerLengthDetailed');

    eyesFreeField.label.textContent = t('settings.voice.eyesFree');
    eyesAutoOpt.textContent = t('settings.voice.eyesFreeAuto');
    eyesOnOpt.textContent = t('settings.voice.eyesFreeOn');
    eyesOffOpt.textContent = t('settings.voice.eyesFreeOff');

    ttsEngineField.label.textContent = t('settings.voice.ttsEngine');
    ttsAutoOpt.textContent = t('settings.voice.ttsEngineAuto');
    ttsGoogleOpt.textContent = t('settings.voice.ttsEngineGoogle');
    ttsOnDeviceOpt.textContent = t('settings.voice.ttsEngineBrowser');

    ttsVoiceField.label.textContent = t('settings.voice.ttsVoice');
    idleLabel.textContent = t('settings.voice.idleTimeout');
    sessionLabel.textContent = t('settings.voice.sessionLimit');
    dailyLabel.textContent = t('settings.voice.dailyLimit');
    withdrawConsentBtn.textContent = t('settings.voice.withdrawConsent');
    micPermBtn.textContent = t('settings.voice.micPermission');

    renderUsage();
    renderVoiceConsent();
    renderKeyHint();
  };

  const hydrate = async (config: PublicConfigSnapshot): Promise<void> => {
    const v = config.voice;
    enableSwitch.checked = config.flags.voiceEnabled;
    providerField.select.value = v.provider;
    liveVoiceField.select.value = v.voiceName;
    lengthField.select.value = v.answerLength;
    eyesFreeField.select.value = v.eyesFree;
    ttsEngineField.select.value = v.ttsEngine;
    ttsVoiceField.select.value = v.ttsVoice;
    idleInput.value = String(clampVoiceIdleTimeout(v.idleTimeoutSeconds));
    sessionInput.value = String(v.sessionLimitMinutes);
    dailyInput.value = String(v.dailyLimitMinutes);

    renderVoiceConsent();
    renderKeyHint();

    const voiceRes = await ctx.sendMessage<{ usage?: VoiceUsageSnapshot }>('voiceGetConfig');
    if (voiceRes.success && voiceRes.data?.usage && typeof voiceRes.data.usage.usedSeconds === 'number') {
      usedTodaySeconds = voiceRes.data.usage.usedSeconds;
    }
    renderUsage();
  };

  updateLabels();

  return {
    id: 'voice',
    element: section,
    hydrate,
    updateLabels,
    readVoicePatch
  };
}
