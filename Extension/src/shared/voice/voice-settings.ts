// Cost-guard settings, bounds clamping, daily usage tracking with 60-day pruning, and engine resolution.
// Layer: shared (pure functions, zero chrome.* or DOM side effects).

import type {
  TtsEngine,
  TtsEngineResolution,
  VoiceAnswerLength,
  VoiceDailyUsageData,
  VoiceEyesFree,
  VoiceProviderId,
  VoiceSettings,
  VoiceUsageSnapshot
} from '../types/voice';
import { DEFAULT_LIVE_VOICE, DEFAULT_TTS_VOICE, resolveLiveVoiceName, resolveTtsVoiceName } from './voice-catalog';

export const VOICE_USAGE_STORAGE_KEY = 'wk_local_voice_usage';

export const DEFAULT_VOICE_IDLE_TIMEOUT_SECONDS = 20;
export const MIN_VOICE_IDLE_TIMEOUT_SECONDS = 15;
export const MAX_VOICE_IDLE_TIMEOUT_SECONDS = 600;
export const VOICE_IDLE_TIMEOUT_CHOICES = Object.freeze([20, 30, 60, 120, 300] as const);

export const DEFAULT_VOICE_SESSION_LIMIT_MINUTES = 15;
export const VOICE_SESSION_LIMIT_CHOICES = Object.freeze([5, 10, 15, 30, 60, 0] as const);

export const DEFAULT_VOICE_DAILY_LIMIT_MINUTES = 30;
export const VOICE_DAILY_LIMIT_CHOICES = Object.freeze([15, 30, 60, 120, 0] as const);

export const VOICE_USAGE_KEPT_DAYS = 60;
export const VOICE_RESUMPTION_WINDOW_MS = 5 * 60 * 1_000;
export const VOICE_LIMIT_GRACE_MS = 60 * 1_000;
export const VOICE_USAGE_FLUSH_INTERVAL_MS = 10 * 1_000;
export const VOICE_USAGE_MAX_TICK_DELTA_SECONDS = 5;

const VALID_PROVIDERS = new Set<VoiceProviderId>(['aistudio', 'vertex']);
const VALID_ANSWER_LENGTHS = new Set<VoiceAnswerLength>(['short', 'normal', 'detailed']);
const VALID_EYES_FREE = new Set<VoiceEyesFree>(['auto', 'on', 'off']);
const VALID_TTS_ENGINES = new Set<TtsEngine>(['automatic', 'google', 'ondevice']);
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const DEFAULT_VOICE_SETTINGS: Readonly<VoiceSettings> = Object.freeze({
  provider: 'aistudio',
  voiceName: DEFAULT_LIVE_VOICE,
  answerLength: 'normal',
  eyesFree: 'auto',
  ttsEngine: 'automatic',
  ttsVoice: DEFAULT_TTS_VOICE,
  idleTimeoutSeconds: DEFAULT_VOICE_IDLE_TIMEOUT_SECONDS,
  sessionLimitMinutes: DEFAULT_VOICE_SESSION_LIMIT_MINUTES,
  dailyLimitMinutes: DEFAULT_VOICE_DAILY_LIMIT_MINUTES,
  groundsOnScreenReference: true,
  groundsOnDwell: true
});

export function clampVoiceIdleTimeout(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_VOICE_IDLE_TIMEOUT_SECONDS;
  }
  const rounded = Math.round(raw);
  return Math.min(MAX_VOICE_IDLE_TIMEOUT_SECONDS, Math.max(MIN_VOICE_IDLE_TIMEOUT_SECONDS, rounded));
}

export function clampVoiceLimitMinutes(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(0, Math.round(raw));
}

export function normalizeVoiceSettings(raw?: Partial<VoiceSettings> | null): VoiceSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
  const provider: VoiceProviderId = raw.provider && VALID_PROVIDERS.has(raw.provider) ? raw.provider : DEFAULT_VOICE_SETTINGS.provider;
  const answerLength: VoiceAnswerLength =
    raw.answerLength && VALID_ANSWER_LENGTHS.has(raw.answerLength) ? raw.answerLength : DEFAULT_VOICE_SETTINGS.answerLength;
  const eyesFree: VoiceEyesFree = raw.eyesFree && VALID_EYES_FREE.has(raw.eyesFree) ? raw.eyesFree : DEFAULT_VOICE_SETTINGS.eyesFree;
  const ttsEngine: TtsEngine = raw.ttsEngine && VALID_TTS_ENGINES.has(raw.ttsEngine) ? raw.ttsEngine : DEFAULT_VOICE_SETTINGS.ttsEngine;

  return {
    provider,
    voiceName: resolveLiveVoiceName(raw.voiceName),
    answerLength,
    eyesFree,
    ttsEngine,
    ttsVoice: resolveTtsVoiceName(raw.ttsVoice),
    idleTimeoutSeconds: clampVoiceIdleTimeout(raw.idleTimeoutSeconds),
    sessionLimitMinutes: clampVoiceLimitMinutes(raw.sessionLimitMinutes, DEFAULT_VOICE_SESSION_LIMIT_MINUTES),
    dailyLimitMinutes: clampVoiceLimitMinutes(raw.dailyLimitMinutes, DEFAULT_VOICE_DAILY_LIMIT_MINUTES),
    groundsOnScreenReference: typeof raw.groundsOnScreenReference === 'boolean' ? raw.groundsOnScreenReference : true,
    groundsOnDwell: typeof raw.groundsOnDwell === 'boolean' ? raw.groundsOnDwell : true
  };
}

export function formatLocalDateKey(date: Date = new Date()): string {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeVoiceUsageData(raw: unknown): VoiceDailyUsageData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { secondsByDay: {}, lastSessionSeconds: 0 };
  }
  const record = raw as Record<string, unknown>;
  const secondsByDay: Record<string, number> = {};
  if (record.secondsByDay && typeof record.secondsByDay === 'object' && !Array.isArray(record.secondsByDay)) {
    for (const [key, val] of Object.entries(record.secondsByDay as Record<string, unknown>)) {
      if (DATE_KEY_PATTERN.test(key) && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        secondsByDay[key] = val;
      }
    }
  }
  const lastSessionSeconds =
    typeof record.lastSessionSeconds === 'number' && Number.isFinite(record.lastSessionSeconds) && record.lastSessionSeconds >= 0
      ? record.lastSessionSeconds
      : 0;
  return pruneVoiceUsage({ secondsByDay, lastSessionSeconds });
}

export function pruneVoiceUsage(data: VoiceDailyUsageData, keepDays: number = VOICE_USAGE_KEPT_DAYS): VoiceDailyUsageData {
  const limit = Math.max(1, Math.trunc(keepDays));
  const keys = Object.keys(data.secondsByDay)
    .filter(k => DATE_KEY_PATTERN.test(k))
    .sort();
  if (keys.length <= limit) {
    return {
      secondsByDay: { ...data.secondsByDay },
      lastSessionSeconds: data.lastSessionSeconds
    };
  }
  const keptKeys = keys.slice(keys.length - limit);
  const pruned: Record<string, number> = {};
  for (const key of keptKeys) {
    const val = data.secondsByDay[key];
    if (val !== undefined) {
      pruned[key] = val;
    }
  }
  return {
    secondsByDay: pruned,
    lastSessionSeconds: data.lastSessionSeconds
  };
}

export function recordVoiceUsageSeconds(
  data: VoiceDailyUsageData,
  deltaSeconds: number,
  options?: { readonly date?: Date; readonly sessionTotalSeconds?: number; readonly keepDays?: number }
): VoiceDailyUsageData {
  const safeDelta = Number.isFinite(deltaSeconds) && deltaSeconds > 0 ? deltaSeconds : 0;
  const dateKey = formatLocalDateKey(options?.date ?? new Date());
  const nextSecondsByDay: Record<string, number> = { ...data.secondsByDay };
  const current = nextSecondsByDay[dateKey] ?? 0;
  nextSecondsByDay[dateKey] = Math.round((current + safeDelta) * 1000) / 1000;
  const lastSessionSeconds =
    options?.sessionTotalSeconds !== undefined && Number.isFinite(options.sessionTotalSeconds) && options.sessionTotalSeconds >= 0
      ? Math.round(options.sessionTotalSeconds * 1000) / 1000
      : data.lastSessionSeconds;
  return pruneVoiceUsage({ secondsByDay: nextSecondsByDay, lastSessionSeconds }, options?.keepDays ?? VOICE_USAGE_KEPT_DAYS);
}

export function computeVoiceUsageSnapshot(
  data: VoiceDailyUsageData,
  dailyLimitMinutes: number,
  date: Date = new Date()
): VoiceUsageSnapshot {
  const dateKey = formatLocalDateKey(date);
  const usedSeconds = data.secondsByDay[dateKey] ?? 0;
  const clampedMinutes = clampVoiceLimitMinutes(dailyLimitMinutes, DEFAULT_VOICE_DAILY_LIMIT_MINUTES);
  const dailyLimitSeconds = clampedMinutes > 0 ? clampedMinutes * 60 : null;
  const remainingSeconds = dailyLimitSeconds !== null ? Math.max(0, dailyLimitSeconds - usedSeconds) : null;
  const exceeded = dailyLimitSeconds !== null && usedSeconds >= dailyLimitSeconds;
  return {
    dateKey,
    usedSeconds,
    dailyLimitSeconds,
    remainingSeconds,
    exceeded
  };
}

export function resolveTtsEngineChoice(engine: TtsEngine, hasConsentedGoogleProvider: boolean): TtsEngineResolution {
  if (engine === 'ondevice') {
    return 'ondevice';
  }
  if (engine === 'google') {
    return hasConsentedGoogleProvider ? 'google' : 'needsKey';
  }
  return hasConsentedGoogleProvider ? 'google' : 'ondevice';
}

export function resolveVoiceProviderOrder(
  preferred: VoiceProviderId,
  availability: Readonly<Record<VoiceProviderId, boolean>>
): VoiceProviderId[] {
  const all: VoiceProviderId[] = preferred === 'vertex' ? ['vertex', 'aistudio'] : ['aistudio', 'vertex'];
  return all.filter(id => availability[id]);
}

export function formatVoiceClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatVoiceTimeLine(elapsedSeconds: number, dailyLimitMinutes: number, todayUsedSeconds: number): string {
  const clock = formatVoiceClock(elapsedSeconds);
  const clampedLimit = clampVoiceLimitMinutes(dailyLimitMinutes, DEFAULT_VOICE_DAILY_LIMIT_MINUTES);
  if (clampedLimit <= 0) {
    return clock;
  }
  const minutesLeft = Math.max(0, Math.ceil(clampedLimit - Math.max(0, todayUsedSeconds) / 60));
  return `${clock} · ${minutesLeft} min left today`;
}
