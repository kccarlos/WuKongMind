// What voice needs, in one place. Live voice conversations and Google read-aloud voices use a Google Gemini
// (AI Studio) or Vertex AI key. Dictation uses Chrome's built-in speech recognition and needs no key.
// Layer: shared (pure, no DOM, no chrome.*).

import { t } from '@/shared/locales/i18n';
import type { VoiceProviderId } from '@/shared/types';

export type MicMode = 'live' | 'dictation' | 'unavailable';

export function hasVoiceKey(providers: Readonly<Record<string, { readonly hasApiKey?: boolean } | undefined>>): boolean {
  return providers.gemini?.hasApiKey === true || providers.vertexai?.hasApiKey === true;
}

export function resolveMicMode(input: { readonly hasKey: boolean; readonly dictationAvailable: boolean }): MicMode {
  if (input.hasKey) {
    return 'live';
  }
  return input.dictationAvailable ? 'dictation' : 'unavailable';
}

export function voiceProviderLabel(provider: VoiceProviderId): string {
  return provider === 'vertex' ? t('voice.providerVertex') : t('voice.providerGemini');
}

/** Turns a raw voice API failure into a message that names the provider (bad key, quota, or anything else). */
export function describeVoiceApiError(raw: string | undefined, provider: VoiceProviderId): string {
  const name = voiceProviderLabel(provider);
  const detail = raw?.trim() || t('voice.closedError');
  if (/api key|unauthenticated|permission[_ ]denied|\b(401|403)\b/i.test(detail)) {
    return t('voice.errorKey', { provider: name });
  }
  if (/quota|resource[_ ]exhausted|rate limit|\b429\b/i.test(detail)) {
    return t('voice.errorQuota', { provider: name });
  }
  return t('voice.errorGeneric', { provider: name, detail });
}

/** Microphone failures are about the device, not the provider, so they keep their own message. */
export function isMicrophoneProblem(message: string | undefined): boolean {
  return /microphone|getUserMedia|NotAllowed|NotFound/i.test(message ?? '');
}
