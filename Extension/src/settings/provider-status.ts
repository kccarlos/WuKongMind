// Status of each provider for the Settings provider list: Connected, Key not checked, Needs consent, Error, Not added.
// Layer: settings (pure; no DOM, no messaging).

import type { ModelCatalogResult } from '@/services/ai/model-catalog';
import { evaluateProviderConsent, permitsProviderRequests } from '@/shared/safety/ai-consent';
import type { BuiltInAIAvailability, ProviderId, PublicConfigSnapshot, ResponseEnvelope } from '@/shared/types';
import { PROVIDER_DEFAULTS } from '@/shared/types';

/** Result of listing a provider's models with its saved key in this Settings session. */
export type ProviderCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type ProviderStatus =
  | { readonly kind: 'connected' | 'unchecked' | 'consent' | 'notAdded' }
  | { readonly kind: 'error'; readonly reason: string };

/** A key (or a local server's base URL) is saved for this provider. Built-in AI is never "added". */
export function isProviderAdded(pid: ProviderId, cfg: PublicConfigSnapshot): boolean {
  const meta = PROVIDER_DEFAULTS[pid];
  const saved = cfg.providers[pid];
  return !meta.isBuiltIn && (Boolean(saved?.hasApiKey) || (meta.isLocalServer && Boolean(saved?.baseUrl)));
}

export function providerStatus(
  pid: ProviderId,
  cfg: PublicConfigSnapshot,
  check: ProviderCheck | undefined,
  builtinLanguageModel: BuiltInAIAvailability | null
): ProviderStatus {
  if (PROVIDER_DEFAULTS[pid].isBuiltIn) {
    return { kind: builtinLanguageModel === 'available' ? 'connected' : 'notAdded' };
  }
  if (!isProviderAdded(pid, cfg)) {
    return { kind: 'notAdded' };
  }
  if (check && !check.ok) {
    return { kind: 'error', reason: check.reason };
  }
  if (!permitsProviderRequests(evaluateProviderConsent(pid, cfg.consent, cfg.providers[pid]?.baseUrl))) {
    return { kind: 'consent' };
  }
  return { kind: check?.ok ? 'connected' : 'unchecked' };
}

/** Only a live (or cached live) list proves the key works; a hand-kept list proves nothing. */
export function checkFromCatalog(res: ResponseEnvelope<ModelCatalogResult>): ProviderCheck | undefined {
  if (!res.success) {
    return { ok: false, reason: res.error };
  }
  if (res.data?.error) {
    return { ok: false, reason: res.data.error };
  }
  return res.data?.source === 'live' || res.data?.source === 'cache' ? { ok: true } : undefined;
}
