// Ephemeral MV3 Declarative Net Request session-rule redirect guard for Service Worker fetches.
// Uses dedicated session rule IDs (200_001..200_020, completely separate from dynamic Rule 1)
// with a serialized async mutex so concurrent fetches never collide on session rules.
//
// Scope: DNR has no request-header condition (Chrome 138-145), so a redirect hop can't be told apart from any other
// request the extension makes, and while the rules are installed they also apply to e.g. AI provider calls.
// fetchWithRedirectGuard() keeps that window small: GET/HEAD are tried first with redirect: 'error' and no rules,
// the rules are installed only for requests that actually redirect (or can't be sent directly), the window is capped
// at GUARDED_REDIRECT_WINDOW_MS, and Authorization is only stripped when the guarded request carries one.
// Layer: background (ZERO DOM globals, ZERO .then() chains).

import {
  isLocalOrPrivateHost,
  normalizeConnectHost,
  scriptRegistrableDomain,
  validateConnectHostEntry,
  WELL_KNOWN_LOOPBACK_DNS_SUFFIXES
} from '@/shared/scripts';
import type { DnrApiLike } from './dnr-headers';

export const HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID = 200_001;
export const HTTP_CLIENT_STRIP_DOWNGRADE_RULE_ID = 200_002;
export const HTTP_CLIENT_SAME_SITE_BLOCK_RULE_ID = 200_003;

export const GM_XHR_CONNECT_BLOCK_RULE_ID = 200_010;
export const GM_XHR_CONNECT_SSRF_REGEX_RULE_ID = 200_011;
export const GM_XHR_CONNECT_LOCAL_ALLOW_RULE_ID = 200_012;
export const GM_XHR_STRIP_CROSS_SITE_RULE_ID = 200_013;
export const GM_XHR_STRIP_DOWNGRADE_RULE_ID = 200_014;
export const GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID = 200_015;
export const GM_XHR_CONNECT_SSRF_IPV6_REGEX_RULE_ID = 200_016;

export const ALL_DNR_REDIRECT_RULE_IDS: readonly number[] = Object.freeze([
  HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID,
  HTTP_CLIENT_STRIP_DOWNGRADE_RULE_ID,
  HTTP_CLIENT_SAME_SITE_BLOCK_RULE_ID,
  GM_XHR_CONNECT_BLOCK_RULE_ID,
  GM_XHR_CONNECT_SSRF_REGEX_RULE_ID,
  GM_XHR_CONNECT_LOCAL_ALLOW_RULE_ID,
  GM_XHR_STRIP_CROSS_SITE_RULE_ID,
  GM_XHR_STRIP_DOWNGRADE_RULE_ID,
  GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID,
  GM_XHR_CONNECT_SSRF_IPV6_REGEX_RULE_ID
] as const);

export const DNR_REDIRECT_RESOURCE_TYPES: readonly `${chrome.declarativeNetRequest.ResourceType}`[] = Object.freeze([
  'xmlhttprequest',
  'other'
] as const);

export const SSRF_LOCAL_REQUEST_DOMAINS = Object.freeze([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '169.254.169.254',
  'local',
  'internal',
  ...WELL_KNOWN_LOOPBACK_DNS_SUFFIXES
]);

// Compact RE2-compliant IPv4 SSRF filter: allows optional userinfo, anchors numeric dotted octets to an authority delimiter
// (preventing false positives on public domains like 0.gravatar.com or 10.example.com), and covers loopback, RFC 1918,
// 0.0.0.0/8, link-local/metadata (169.254/16), CGNAT (100.64/10), and multicast/reserved (224/4, 240/4).
export const SSRF_LOCAL_IPV4_REGEX_FILTER =
  '^https?://([^/?#@]*@)?(127|10|0|192\\.168|169\\.254|172\\.(1[6-9]|2[0-9]|3[01])|100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])|22[4-9]|2[34][0-9]|25[0-5])(\\.[0-9]+)+([:/?#]|$)';

// Compact RE2-compliant IPv6 SSRF filter (used with isUrlFilterCaseSensitive: false): allows optional userinfo and covers
// loopback/unspecified/IPv4-compat/IPv4-mapped (compressed and expanded), NAT64 (64:ff9b::), ULA (fc00::/7),
// link-local/site-local (fe80::/10, fec0::/10), and multicast (ff00::/8).
export const SSRF_LOCAL_IPV6_REGEX_FILTER =
  '^https?://([^/?#@]*@)?\\[(::[0-9a-f.:]*\\]|0*:0*:0*:0*:0*:0*:|0*:0*:0*:0*:0*:ffff:|64:ff9b:|f[cd][0-9a-f]{2}:|fe[89a-f][0-9a-f]:|ff[0-9a-f]{2}:)';

// Combined convenience pattern matching either SSRF regex rule (installed as two separate compact DNR rules for RE2 budget headroom).
export const SSRF_LOCAL_REGEX_FILTER = `${SSRF_LOCAL_IPV4_REGEX_FILTER}|${SSRF_LOCAL_IPV6_REGEX_FILTER}`;

const VALID_DNR_DOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

export interface DnrSessionSupport {
  readonly dnr: Pick<DnrApiLike, 'updateSessionRules'> & {
    updateSessionRules: (options: chrome.declarativeNetRequest.UpdateRuleOptions) => Promise<void>;
  };
  readonly extensionId: string;
}

export interface WithDnrSessionRulesOptions {
  readonly dnr?: Pick<DnrApiLike, 'updateSessionRules'>;
  readonly extensionId?: string;
}

function isRawIpv6Host(rawHost: string): boolean {
  if (typeof rawHost !== 'string') {
    return false;
  }
  const trimmed = rawHost.trim();
  return trimmed.includes(':') || trimmed.includes('[') || trimmed.includes(']');
}

function isHttpIpv6Url(rawUrl: string): boolean {
  if (!rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && isRawIpv6Host(parsed.hostname);
  } catch {
    return false;
  }
}

export function toDnrDomain(rawHost: string): string | null {
  if (typeof rawHost !== 'string') {
    return null;
  }
  const normalized = rawHost.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized || isRawIpv6Host(normalized) || normalized.includes('..') || !VALID_DNR_DOMAIN_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

export function hasDnrSessionSupport(
  dnrOverride?: Pick<DnrApiLike, 'updateSessionRules'>,
  extensionIdOverride?: string
): DnrSessionSupport | null {
  const dnr = dnrOverride ?? (typeof chrome !== 'undefined' ? chrome.declarativeNetRequest : undefined);
  const extensionId = (extensionIdOverride ?? (typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined))?.trim();
  if (!dnr || typeof dnr.updateSessionRules !== 'function' || !extensionId) {
    return null;
  }
  return {
    dnr: dnr as DnrSessionSupport['dnr'],
    extensionId
  };
}

let dnrGuardTail: Promise<void> = Promise.resolve();

async function runDnrGuarded<T>(work: () => Promise<T>): Promise<T> {
  const previous = dnrGuardTail;
  let release!: () => void;
  dnrGuardTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

/** Clears any stale ephemeral redirect-guard session rules left behind by an earlier Service Worker termination. */
export function clearDnrRedirectSessionRules(options?: WithDnrSessionRulesOptions): Promise<void> {
  return runDnrGuarded(async () => {
    const dnr = options?.dnr ?? (typeof chrome !== 'undefined' ? chrome.declarativeNetRequest : undefined);
    if (!dnr || typeof dnr.updateSessionRules !== 'function') {
      return;
    }
    try {
      await dnr.updateSessionRules({
        removeRuleIds: [...ALL_DNR_REDIRECT_RULE_IDS]
      });
    } catch {
      // Best-effort cleanup on Service Worker startup.
    }
  });
}

export function withDnrSessionRules<T>(
  rules: readonly chrome.declarativeNetRequest.Rule[],
  fn: () => Promise<T>,
  options?: WithDnrSessionRulesOptions
): Promise<T> {
  return runDnrGuarded(async () => {
    const support = hasDnrSessionSupport(options?.dnr, options?.extensionId);
    const ruleIds = rules.map(rule => rule.id);
    if (support && ruleIds.length > 0) {
      await support.dnr.updateSessionRules({
        removeRuleIds: ruleIds,
        addRules: [...rules]
      });
    }
    try {
      return await fn();
    } finally {
      if (support && ruleIds.length > 0) {
        try {
          await support.dnr.updateSessionRules({ removeRuleIds: ruleIds });
        } catch {
          // Best-effort cleanup on Service Worker teardown.
        }
      }
    }
  });
}

/** Longest time the guard rules may stay installed while waiting for a redirecting request's final headers. */
export const GUARDED_REDIRECT_WINDOW_MS = 10_000;

export const GUARDED_REDIRECT_TIMEOUT_MESSAGE = `The site took longer than ${GUARDED_REDIRECT_WINDOW_MS / 1000} seconds to finish redirecting.`;

export interface FetchWithRedirectGuardOptions extends WithDnrSessionRulesOptions {
  readonly method: string;
  readonly rules: readonly chrome.declarativeNetRequest.Rule[];
  readonly signal?: AbortSignal;
  readonly windowMs?: number;
  /** Sends the request once with the given redirect mode and abort signal. */
  readonly fetchOnce: (redirect: RequestRedirect, signal: AbortSignal | undefined) => Promise<Response>;
}

/**
 * Sends a request whose redirects must be checked hop by hop. GET and HEAD are first sent with redirect: 'error' and
 * no session rules, so a direct answer never touches other extension traffic. If that fails (a redirect, or a network
 * error fetch reports the same way), or for other methods (which must not reach the server twice), the request is
 * sent with redirect: 'follow' while the guard rules are installed, for at most `windowMs` until headers arrive.
 */
export async function fetchWithRedirectGuard(options: FetchWithRedirectGuardOptions): Promise<Response> {
  const method = options.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    try {
      return await options.fetchOnce('error', options.signal);
    } catch (error: unknown) {
      if (options.signal?.aborted || !(error instanceof TypeError)) {
        throw error;
      }
      // Redirect (or an indistinguishable network error): repeat under the guard rules below.
    }
  }

  const guarded = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) {
      guarded.abort(options.signal.reason);
    } else {
      // Stays linked after headers arrive so the caller's timeout and cancel still stop the body stream.
      options.signal.addEventListener('abort', () => guarded.abort(options.signal?.reason), { once: true });
    }
  }
  const timer = setTimeout(
    () => guarded.abort(new Error(GUARDED_REDIRECT_TIMEOUT_MESSAGE)),
    options.windowMs ?? GUARDED_REDIRECT_WINDOW_MS
  );
  try {
    return await withDnrSessionRules(options.rules, () => options.fetchOnce('follow', guarded.signal), options);
  } catch (error: unknown) {
    const reason: unknown = guarded.signal.reason;
    if (!options.signal?.aborted && reason instanceof Error && reason.message === GUARDED_REDIRECT_TIMEOUT_MESSAGE) {
      throw reason;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function buildRemoveCredentialsAction(stripAuthorization: boolean): chrome.declarativeNetRequest.RuleAction {
  // Only strip Authorization when the guarded request carries one: the rule also matches unrelated extension requests
  // (AI provider calls send their keys in Authorization) during the guard window.
  return {
    type: 'modifyHeaders',
    requestHeaders: [
      { header: 'cookie', operation: 'remove' },
      ...(stripAuthorization
        ? ([
            { header: 'authorization', operation: 'remove' },
            { header: 'proxy-authorization', operation: 'remove' }
          ] as const)
        : [])
    ]
  };
}

export interface BuildHttpClientRedirectRulesInput {
  readonly extensionId: string;
  readonly startUrl: URL;
  readonly startSiteDomain: string;
  readonly stripCredentials: boolean;
  /** Also strip Authorization/Proxy-Authorization on cross-site hops. Defaults to `stripCredentials`. */
  readonly stripAuthorization?: boolean;
  readonly sameSiteOnlyDomain?: string;
}

export function buildHttpClientRedirectRules(
  input: BuildHttpClientRedirectRulesInput
): { ok: true; rules: chrome.declarativeNetRequest.Rule[] } | { ok: false } {
  if (
    isRawIpv6Host(input.startUrl.hostname)
    || isRawIpv6Host(input.startSiteDomain)
    || (input.sameSiteOnlyDomain !== undefined && isRawIpv6Host(input.sameSiteOnlyDomain))
  ) {
    return { ok: false };
  }

  const startDomain = toDnrDomain(input.startSiteDomain);
  if (!startDomain) {
    return { ok: false };
  }

  const rules: chrome.declarativeNetRequest.Rule[] = [];
  const stripAuthorization = input.stripAuthorization ?? input.stripCredentials;

  if (input.stripCredentials) {
    rules.push({
      id: HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID,
      priority: 30,
      action: buildRemoveCredentialsAction(stripAuthorization),
      condition: {
        initiatorDomains: [input.extensionId],
        excludedRequestDomains: [startDomain],
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });

    if (input.startUrl.protocol === 'https:') {
      rules.push({
        id: HTTP_CLIENT_STRIP_DOWNGRADE_RULE_ID,
        priority: 31,
        action: buildRemoveCredentialsAction(stripAuthorization),
        condition: {
          initiatorDomains: [input.extensionId],
          urlFilter: '|http://',
          resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
        }
      });
    }
  }

  if (input.sameSiteOnlyDomain !== undefined) {
    const sameSiteDomain = toDnrDomain(input.sameSiteOnlyDomain);
    if (!sameSiteDomain) {
      return { ok: false };
    }
    rules.push({
      id: HTTP_CLIENT_SAME_SITE_BLOCK_RULE_ID,
      priority: 20,
      action: { type: 'block' },
      condition: {
        initiatorDomains: [input.extensionId],
        excludedRequestDomains: [sameSiteDomain],
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });
  }

  return { ok: true, rules };
}

export interface BuildGmXhrRedirectRulesInput {
  readonly extensionId: string;
  readonly startUrl: URL;
  readonly pageUrl: string;
  readonly connectHosts: readonly string[];
  readonly confirmBeforeWrites: boolean;
  readonly sendCookies: boolean;
  readonly hasAuthorizationHeader: boolean;
}

function resolvePageRegistrableHost(pageUrl: string): string | null {
  if (!pageUrl) {
    return null;
  }
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (isRawIpv6Host(parsed.hostname)) {
      return null;
    }
    const domain = scriptRegistrableDomain(parsed.hostname);
    return domain || null;
  } catch {
    return null;
  }
}

export function buildGmXhrRedirectRules(
  input: BuildGmXhrRedirectRulesInput
): { ok: true; rules: chrome.declarativeNetRequest.Rule[] } | { ok: false } {
  // Reject IPv6 startUrl literals before scriptRegistrableDomain() collapses them into colonless 32-char hex strings.
  if (isRawIpv6Host(input.startUrl.hostname)) {
    return { ok: false };
  }

  const rules: chrome.declarativeNetRequest.Rule[] = [];
  const effectiveRules = input.connectHosts.length > 0 ? input.connectHosts : ['self'];

  // Always enforce @connect policy at priority 20 (and explicit local allow at priority 25).
  if (!effectiveRules.includes('*')) {
    const allowedSet = new Set<string>();
    for (const entry of effectiveRules) {
      if (entry === 'self') {
        const pageHost = resolvePageRegistrableHost(input.pageUrl);
        const pageDomain = pageHost ? toDnrDomain(pageHost) : null;
        if (!pageDomain) {
          return { ok: false };
        }
        allowedSet.add(pageDomain);
      } else {
        if (isRawIpv6Host(entry)) {
          return { ok: false };
        }
        // Bare public suffixes (`com`) and single labels are never honoured by evaluateConnectPolicy: don't widen DNR.
        if (validateConnectHostEntry(entry) === null) {
          continue;
        }
        const dnrHost = toDnrDomain(normalizeConnectHost(entry));
        if (!dnrHost) {
          return { ok: false };
        }
        allowedSet.add(dnrHost);
      }
    }
    const allowedDomains = [...allowedSet];
    if (allowedDomains.length === 0) {
      return { ok: false };
    }
    rules.push({
      id: GM_XHR_CONNECT_BLOCK_RULE_ID,
      priority: 20,
      action: { type: 'block' },
      condition: {
        initiatorDomains: [input.extensionId],
        excludedRequestDomains: allowedDomains,
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });
  } else {
    // @connect *: block loopback, RFC 1918, link-local, metadata, .local/.internal, CGNAT, multicast, ULA, and IPv4-mapped IPv6.
    rules.push({
      id: GM_XHR_CONNECT_BLOCK_RULE_ID,
      priority: 20,
      action: { type: 'block' },
      condition: {
        initiatorDomains: [input.extensionId],
        requestDomains: [...SSRF_LOCAL_REQUEST_DOMAINS],
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });
    rules.push({
      id: GM_XHR_CONNECT_SSRF_REGEX_RULE_ID,
      priority: 20,
      action: { type: 'block' },
      condition: {
        initiatorDomains: [input.extensionId],
        regexFilter: SSRF_LOCAL_IPV4_REGEX_FILTER,
        isUrlFilterCaseSensitive: false,
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });
    rules.push({
      id: GM_XHR_CONNECT_SSRF_IPV6_REGEX_RULE_ID,
      priority: 20,
      action: { type: 'block' },
      condition: {
        initiatorDomains: [input.extensionId],
        regexFilter: SSRF_LOCAL_IPV6_REGEX_FILTER,
        isUrlFilterCaseSensitive: false,
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });

    const explicitLocalAllows = new Set<string>();
    for (const entry of effectiveRules) {
      if (entry === '*') {
        continue;
      }
      if (entry === 'self') {
        if (isHttpIpv6Url(input.pageUrl)) {
          return { ok: false };
        }
        const pageHost = resolvePageRegistrableHost(input.pageUrl);
        if (pageHost && isLocalOrPrivateHost(pageHost)) {
          const dnrHost = toDnrDomain(pageHost);
          if (!dnrHost) {
            return { ok: false };
          }
          explicitLocalAllows.add(dnrHost);
        }
        continue;
      }
      if (isRawIpv6Host(entry)) {
        if (isLocalOrPrivateHost(entry)) {
          return { ok: false };
        }
        continue;
      }
      const resolvedHost = normalizeConnectHost(entry);
      if (resolvedHost && isLocalOrPrivateHost(resolvedHost)) {
        const dnrHost = toDnrDomain(resolvedHost);
        if (!dnrHost) {
          return { ok: false };
        }
        explicitLocalAllows.add(dnrHost);
      }
    }
    if (explicitLocalAllows.size > 0) {
      rules.push({
        id: GM_XHR_CONNECT_LOCAL_ALLOW_RULE_ID,
        priority: 25,
        action: { type: 'allow' },
        condition: {
          initiatorDomains: [input.extensionId],
          requestDomains: [...explicitLocalAllows],
          resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
        }
      });
    }
  }

  // Stack confirmBeforeWrites same-site block at priority 26 (> 25 local allow, < 30/31 modifyHeaders)
  // so wire-level enforcement matches the exact intersection of @connect AND same-site.
  if (input.confirmBeforeWrites) {
    const pageHost = resolvePageRegistrableHost(input.pageUrl);
    const pageDomain = pageHost ? toDnrDomain(pageHost) : null;
    if (!pageDomain) {
      return { ok: false };
    }
    rules.push({
      id: GM_XHR_CONFIRM_SAME_SITE_BLOCK_RULE_ID,
      priority: 26,
      action: { type: 'block' },
      condition: {
        initiatorDomains: [input.extensionId],
        excludedRequestDomains: [pageDomain],
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });
  }

  if (input.sendCookies || input.hasAuthorizationHeader) {
    const startDomain = toDnrDomain(scriptRegistrableDomain(input.startUrl.hostname));
    if (!startDomain) {
      return { ok: false };
    }
    rules.push({
      id: GM_XHR_STRIP_CROSS_SITE_RULE_ID,
      priority: 30,
      action: buildRemoveCredentialsAction(input.hasAuthorizationHeader),
      condition: {
        initiatorDomains: [input.extensionId],
        excludedRequestDomains: [startDomain],
        resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
      }
    });
    if (input.startUrl.protocol === 'https:') {
      rules.push({
        id: GM_XHR_STRIP_DOWNGRADE_RULE_ID,
        priority: 31,
        action: buildRemoveCredentialsAction(input.hasAuthorizationHeader),
        condition: {
          initiatorDomains: [input.extensionId],
          urlFilter: '|http://',
          resourceTypes: [...DNR_REDIRECT_RESOURCE_TYPES]
        }
      });
    }
  }

  return { ok: true, rules };
}
