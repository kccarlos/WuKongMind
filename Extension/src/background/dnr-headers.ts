// Idempotent dynamic Declarative Net Request rule for local AI servers (Ollama / LM Studio).
// Strips the `Origin` request header ONLY for requests initiated by this extension
// (initiatorDomains: [extensionId]) targeting localhost, 127.0.0.1, or explicitly granted custom hosts.
// Zero DOM globals, zero .then() chains.

import { loadLocalSecrets } from '@/services/storage/config-store';

export const LOCAL_MODEL_RULE_ID = 1;
export const DEFAULT_LOCAL_MODEL_DOMAINS = Object.freeze(['localhost', '127.0.0.1'] as const);
export const LOCAL_MODEL_PROVIDERS = Object.freeze(['ollama', 'lmstudio'] as const);
export const LOCAL_MODEL_RESOURCE_TYPES: readonly `${chrome.declarativeNetRequest.ResourceType}`[] = Object.freeze([
  'xmlhttprequest',
  'other'
] as const);

const DEFAULT_DOMAIN_SET: ReadonlySet<string> = new Set(DEFAULT_LOCAL_MODEL_DOMAINS);

export interface LocalProviderSecretLike {
  baseUrl?: string;
}

export type LocalSecretsLike = Partial<Record<string, LocalProviderSecretLike | undefined>> | null | undefined;

export interface PermissionsApiLike {
  contains: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
}

export interface DnrApiLike {
  getDynamicRules?: (filter?: chrome.declarativeNetRequest.GetRulesFilter) => Promise<chrome.declarativeNetRequest.Rule[]>;
  updateDynamicRules: (options: chrome.declarativeNetRequest.UpdateRuleOptions) => Promise<void>;
  getSessionRules?: (filter?: chrome.declarativeNetRequest.GetRulesFilter) => Promise<chrome.declarativeNetRequest.Rule[]>;
  updateSessionRules?: (options: chrome.declarativeNetRequest.UpdateRuleOptions) => Promise<void>;
}

export interface SyncLocalModelDnrOptions {
  secrets?: LocalSecretsLike;
  loadSecrets?: () => Promise<LocalSecretsLike>;
  extensionId?: string;
  dnr?: DnrApiLike;
  permissions?: PermissionsApiLike;
}

export interface SyncLocalModelDnrResult {
  updated: boolean;
  requestDomains: string[];
  rule: chrome.declarativeNetRequest.Rule | null;
}

function normalizeDnrDomain(rawHost: string): string {
  return rawHost
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
}

function formatOriginHost(domain: string): string {
  return domain.includes(':') ? `[${domain}]` : domain;
}

function parseHttpBaseUrl(rawUrl: unknown): { hostname: string; originPattern: string } | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const rawHostname = parsed.hostname.toLowerCase();
  const hostname = normalizeDnrDomain(rawHostname);
  if (!hostname) {
    return null;
  }
  return {
    hostname,
    originPattern: `${parsed.protocol}//${rawHostname}/*`
  };
}

function extractCustomHostPatterns(secrets: LocalSecretsLike): Map<string, string[]> {
  const map = new Map<string, Set<string>>();
  if (!secrets || typeof secrets !== 'object') {
    return new Map();
  }

  for (const providerId of LOCAL_MODEL_PROVIDERS) {
    if (!Object.hasOwn(secrets, providerId)) {
      continue;
    }
    const entry = secrets[providerId];
    const parsed = parseHttpBaseUrl(entry?.baseUrl);
    if (!parsed || DEFAULT_DOMAIN_SET.has(parsed.hostname)) {
      continue;
    }
    let patterns = map.get(parsed.hostname);
    if (!patterns) {
      patterns = new Set<string>();
      map.set(parsed.hostname, patterns);
    }
    patterns.add(parsed.originPattern);
  }

  const sorted = new Map<string, string[]>();
  for (const host of [...map.keys()].sort()) {
    const patterns = map.get(host);
    if (patterns) {
      sorted.set(host, [...patterns].sort());
    }
  }
  return sorted;
}

export function extractCustomLocalHosts(secrets: LocalSecretsLike): string[] {
  return [...extractCustomHostPatterns(secrets).keys()];
}

export async function filterGrantedHosts(
  hosts: readonly string[],
  permissionsApi?: PermissionsApiLike,
  originPatternsByHost?: ReadonlyMap<string, readonly string[]>
): Promise<string[]> {
  const api = permissionsApi ?? (typeof chrome !== 'undefined' ? chrome.permissions : undefined);
  if (!api || typeof api.contains !== 'function') {
    // Fail closed: never include ungranted custom hosts.
    return [];
  }

  const normalizedHosts = [
    ...new Set(hosts.map(h => (typeof h === 'string' ? normalizeDnrDomain(h) : '')).filter(h => h.length > 0 && !DEFAULT_DOMAIN_SET.has(h)))
  ].sort();

  const granted: string[] = [];
  for (const host of normalizedHosts) {
    const specificPatterns = originPatternsByHost?.get(host);
    const originHost = formatOriginHost(host);
    const candidatePatterns =
      specificPatterns && specificPatterns.length > 0 ? specificPatterns : [`https://${originHost}/*`, `http://${originHost}/*`];

    let isGranted = false;
    for (const pattern of candidatePatterns) {
      try {
        if (await api.contains({ origins: [pattern] })) {
          isGranted = true;
          break;
        }
      } catch {
        // Treat permission check errors as not granted (fail closed).
      }
    }

    if (isGranted) {
      granted.push(host);
    }
  }

  return granted;
}

export function buildLocalModelDnrRule(
  extensionId: string,
  requestDomains: readonly string[] = DEFAULT_LOCAL_MODEL_DOMAINS
): chrome.declarativeNetRequest.Rule {
  const normalizedDomains = [
    ...new Set(requestDomains.map(d => (typeof d === 'string' ? normalizeDnrDomain(d) : '')).filter(d => d.length > 0))
  ];
  const domains = normalizedDomains.length > 0 ? normalizedDomains : [...DEFAULT_LOCAL_MODEL_DOMAINS];

  return {
    id: LOCAL_MODEL_RULE_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'origin',
          operation: 'remove'
        }
      ]
    },
    condition: {
      initiatorDomains: [extensionId],
      requestDomains: domains,
      resourceTypes: [...LOCAL_MODEL_RESOURCE_TYPES]
    }
  };
}

let syncQueueTail: Promise<void> = Promise.resolve();

async function runSerialized<T>(work: () => Promise<T>): Promise<T> {
  const previous = syncQueueTail;
  let release!: () => void;
  syncQueueTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

export function syncLocalModelDnrRule(options: SyncLocalModelDnrOptions = {}): Promise<SyncLocalModelDnrResult> {
  return runSerialized(async () => {
    const dnr = options.dnr ?? (typeof chrome !== 'undefined' ? chrome.declarativeNetRequest : undefined);
    const permissions = options.permissions ?? (typeof chrome !== 'undefined' ? chrome.permissions : undefined);
    const extensionId = (options.extensionId ?? (typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined))?.trim();

    if (!dnr || typeof dnr.updateDynamicRules !== 'function' || !extensionId) {
      return { updated: false, requestDomains: [], rule: null };
    }

    let secrets: LocalSecretsLike;
    if (options.secrets !== undefined) {
      secrets = options.secrets;
    } else if (options.loadSecrets) {
      secrets = await options.loadSecrets();
    } else {
      secrets = await loadLocalSecrets();
    }

    const patternsByHost = extractCustomHostPatterns(secrets);
    const customHosts = [...patternsByHost.keys()];
    const grantedHosts = await filterGrantedHosts(customHosts, permissions, patternsByHost);
    const requestDomains = [...DEFAULT_LOCAL_MODEL_DOMAINS, ...grantedHosts];
    const rule = buildLocalModelDnrRule(extensionId, requestDomains);

    if (typeof dnr.getDynamicRules === 'function') {
      const existingAll = await dnr.getDynamicRules({ ruleIds: [LOCAL_MODEL_RULE_ID] });
      const matching = existingAll.filter(r => r.id === LOCAL_MODEL_RULE_ID);
      if (matching.length === 1 && JSON.stringify(matching[0]) === JSON.stringify(rule)) {
        return { updated: false, requestDomains, rule };
      }
    }

    await dnr.updateDynamicRules({
      removeRuleIds: [LOCAL_MODEL_RULE_ID],
      addRules: [rule]
    });

    return { updated: true, requestDomains, rule };
  });
}
