// Per-provider AI data consent evaluation, loopback exemptions, and provider policy links.

import type { LocalConsentState } from '../types/config';
import type { ProviderId } from '../types/providers';
import type { ProviderConsentStatus, ProviderPolicyInfo } from '../types/safety';

const IPV4_LOOPBACK = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export const PROVIDER_POLICIES: Readonly<Partial<Record<ProviderId, ProviderPolicyInfo>>> = Object.freeze({
  openrouter: Object.freeze({
    termsUrl: 'https://openrouter.ai/terms',
    privacyUrl: 'https://openrouter.ai/privacy',
    noteKey: 'consent.note.openrouter'
  }),
  openai: Object.freeze({
    termsUrl: 'https://openai.com/policies/terms-of-use',
    privacyUrl: 'https://openai.com/policies/privacy-policy'
  }),
  anthropic: Object.freeze({
    termsUrl: 'https://www.anthropic.com/legal/commercial-terms',
    privacyUrl: 'https://www.anthropic.com/legal/privacy'
  }),
  gemini: Object.freeze({
    termsUrl: 'https://ai.google.dev/gemini-api/terms',
    privacyUrl: 'https://policies.google.com/privacy',
    noteKey: 'consent.note.gemini'
  }),
  vertexai: Object.freeze({
    termsUrl: 'https://cloud.google.com/terms',
    privacyUrl: 'https://cloud.google.com/terms/cloud-privacy-notice',
    noteKey: 'consent.note.vertexai'
  }),
  groq: Object.freeze({
    termsUrl: 'https://groq.com/terms-of-use/',
    privacyUrl: 'https://groq.com/privacy-policy/'
  }),
  xai: Object.freeze({
    termsUrl: 'https://x.ai/legal/terms-of-service',
    privacyUrl: 'https://x.ai/legal/privacy-policy'
  }),
  deepseek: Object.freeze({
    termsUrl: 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html',
    privacyUrl: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html'
  }),
  nvidia: Object.freeze({
    termsUrl: 'https://www.nvidia.com/en-us/agreements/enterprise-services/nvidia-api-trial-terms-and-conditions/',
    privacyUrl: 'https://www.nvidia.com/en-us/about-nvidia/privacy-policy/'
  })
});

export function isLoopbackBaseUrl(baseUrl?: string | null): boolean {
  if (baseUrl === undefined || baseUrl === null) {
    return true;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return true;
  }

  const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return false;
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0000:0000:0000:0000:0000:0000:0000:0001') {
    return true;
  }
  return IPV4_LOOPBACK.test(host);
}

export function isConsentExempt(providerId: ProviderId, baseUrl?: string | null): boolean {
  if (providerId === 'chromeBuiltin') {
    return true;
  }
  if (providerId === 'ollama' || providerId === 'lmstudio') {
    return isLoopbackBaseUrl(baseUrl);
  }
  return false;
}

export function evaluateProviderConsent(
  providerId: ProviderId,
  consentState: LocalConsentState,
  baseUrl?: string | null
): ProviderConsentStatus {
  if (isConsentExempt(providerId, baseUrl)) {
    return 'not_needed';
  }
  const providers = consentState.providers;
  const record = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
  return record?.status ?? 'undecided';
}

export function permitsProviderRequests(status: ProviderConsentStatus): boolean {
  return status === 'not_needed' || status === 'allowed';
}

export function recordProviderConsent(
  consentState: LocalConsentState,
  providerId: ProviderId,
  decision: 'allowed' | 'declined',
  now: Date = new Date()
): LocalConsentState {
  // Withdrawing consent ALWAYS stores a 'declined' tombstone and never deletes the record.
  return {
    providers: {
      ...consentState.providers,
      [providerId]: {
        status: decision,
        timestamp: now.toISOString()
      }
    },
    voice: { ...consentState.voice }
  };
}

export function getProviderPolicy(providerId: ProviderId): ProviderPolicyInfo | null {
  if (!Object.hasOwn(PROVIDER_POLICIES, providerId)) {
    return null;
  }
  return PROVIDER_POLICIES[providerId] ?? null;
}
