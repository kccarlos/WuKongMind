// Strict @connect host policy evaluator, SSRF private/loopback/IPv6/non-canonical IPv4 guard,
// same-site registrable domain helper, and per-hop redirect validator.
// Layer: shared (pure, zero DOM/chrome side effects).

import { isPublicSuffix, registrableDomainOf } from '../public-suffix';

const BARE_HOSTNAME_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Public DNS names that resolve to loopback (or to any IP embedded in the name). They are treated like `localhost`.
 * Host checks cannot stop DNS rebinding in general: any other public name can still resolve to a private address,
 * so `@connect *` is only as safe as the sites a script talks to. This list only covers the well-known helpers.
 */
export const WELL_KNOWN_LOOPBACK_DNS_SUFFIXES: readonly string[] = Object.freeze([
  'localtest.me',
  'lvh.me',
  'vcap.me',
  'localhost.direct',
  'nip.io',
  'sslip.io',
  'xip.io'
]);

export interface ParsedIPv6 {
  readonly bytes: Uint8Array;
  readonly zone: string | null;
}

export interface ConnectEvaluationResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly kind?: 'blocked';
}

export function normalizeConnectHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) {
    return '';
  }
  const strippedBrackets = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return strippedBrackets.replace(/\.+$/, '');
}

/**
 * Parses IPv4 addresses in standard dotted-quad AND inet_aton shorthand/octal/hex/integer forms:
 * - 4 parts: a.b.c.d (8, 8, 8, 8 bits)
 * - 3 parts: a.b.c   (8, 8, 16 bits)
 * - 2 parts: a.b     (8, 24 bits)
 * - 1 part:  a       (32 bits, e.g. 2130706433 or 0x7f000001)
 * Supports decimal, 0x/0X hex, and leading-zero octal (0177.0.0.1).
 * Returns uint32 or null if not an IPv4-like numeric host.
 */
export function parseIPv4ToUint32(rawHost: string): number | null {
  const host = normalizeConnectHost(rawHost);
  if (!host) {
    return null;
  }
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) {
    return null;
  }

  const parsedParts: number[] = [];
  for (const part of parts) {
    if (!part) {
      return null;
    }
    let val: number;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      val = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      val = Number.parseInt(part, 8);
    } else if (/^(?:0|[1-9][0-9]*)$/.test(part)) {
      val = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isFinite(val) || val < 0 || val > 0xffffffff) {
      return null;
    }
    parsedParts.push(val);
  }

  let u32: number;
  if (parsedParts.length === 1) {
    u32 = parsedParts[0] ?? 0;
  } else if (parsedParts.length === 2) {
    const a = parsedParts[0] ?? 0;
    const b = parsedParts[1] ?? 0;
    if (a > 0xff || b > 0xffffff) {
      return null;
    }
    u32 = ((a << 24) | b) >>> 0;
  } else if (parsedParts.length === 3) {
    const a = parsedParts[0] ?? 0;
    const b = parsedParts[1] ?? 0;
    const c = parsedParts[2] ?? 0;
    if (a > 0xff || b > 0xff || c > 0xffff) {
      return null;
    }
    u32 = ((a << 24) | (b << 16) | c) >>> 0;
  } else {
    const a = parsedParts[0] ?? 0;
    const b = parsedParts[1] ?? 0;
    const c = parsedParts[2] ?? 0;
    const d = parsedParts[3] ?? 0;
    if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) {
      return null;
    }
    u32 = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  }

  return u32 >>> 0;
}

/** Detects whether a hostname looks like a numeric/hex/octal IPv4 attempt (even if overflowing/malformed). */
function looksLikeNumericIPv4Attempt(host: string): boolean {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) {
    return false;
  }
  return parts.every(part => part.length > 0 && (/^[0-9]+$/.test(part) || /^0x[0-9a-f]+$/i.test(part)));
}

export function formatIPv4Uint32(u32: number): string {
  return `${(u32 >>> 24) & 0xff}.${(u32 >>> 16) & 0xff}.${(u32 >>> 8) & 0xff}.${u32 & 0xff}`;
}

export function isPrivateOrReservedIPv4(u32: number): boolean {
  const v = u32 >>> 0;
  // 0.0.0.0/8 ("this network")
  if ((v & 0xff000000) >>> 0 === 0x00000000) {
    return true;
  }
  // 10.0.0.0/8 (RFC 1918)
  if ((v & 0xff000000) >>> 0 === 0x0a000000) {
    return true;
  }
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if ((v & 0xffc00000) >>> 0 === 0x64400000) {
    return true;
  }
  // 127.0.0.0/8 (Loopback)
  if ((v & 0xff000000) >>> 0 === 0x7f000000) {
    return true;
  }
  // 169.254.0.0/16 (Link-local & Cloud Metadata 169.254.169.254)
  if ((v & 0xffff0000) >>> 0 === 0xa9fe0000) {
    return true;
  }
  // 172.16.0.0/12 (RFC 1918)
  if ((v & 0xfff00000) >>> 0 === 0xac100000) {
    return true;
  }
  // 192.0.0.0/24 (IETF Protocol Assignments)
  if ((v & 0xffffff00) >>> 0 === 0xc0000000) {
    return true;
  }
  // 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24 (TEST-NET)
  if ((v & 0xffffff00) >>> 0 === 0xc0000200 || (v & 0xffffff00) >>> 0 === 0xc6336400 || (v & 0xffffff00) >>> 0 === 0xcb007100) {
    return true;
  }
  // 192.168.0.0/16 (RFC 1918)
  if ((v & 0xffff0000) >>> 0 === 0xc0a80000) {
    return true;
  }
  // 198.18.0.0/15 (Benchmarking)
  if ((v & 0xfffe0000) >>> 0 === 0xc6120000) {
    return true;
  }
  // 224.0.0.0/4 (Multicast) and 240.0.0.0/4 (Reserved / Broadcast 255.255.255.255)
  if ((v & 0xe0000000) >>> 0 === 0xe0000000) {
    return true;
  }
  return false;
}

/** Parses an IPv6 literal (with optional `%zone` and optional embedded dotted-quad IPv4 tail). */
export function parseIPv6(rawHost: string): ParsedIPv6 | null {
  const host = normalizeConnectHost(rawHost);
  if (!host.includes(':')) {
    return null;
  }

  let addr = host;
  let zone: string | null = null;
  const pctIdx = addr.indexOf('%');
  if (pctIdx >= 0) {
    zone = addr.slice(pctIdx + 1);
    addr = addr.slice(0, pctIdx);
    if (!zone) {
      return null;
    }
  }

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4ToUint32(tail);
    if (v4 === null) {
      return null;
    }
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) {
      return [];
    }
    const tokens = segment.split(':');
    const nums: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) {
        return null;
      }
      nums.push(Number.parseInt(token, 16));
    }
    return nums;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0] ?? '');
    const right = parseGroups(doubleColonParts[1] ?? '');
    if (!left || !right) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(addr);
    if (parsed?.length !== 8) {
      return null;
    }
    groups = parsed;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i] ?? 0;
    bytes[i * 2] = (g >>> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  }
  return { bytes, zone };
}

function ipv6Equal(a: ParsedIPv6, b: ParsedIPv6): boolean {
  if (a.zone !== b.zone) {
    return false;
  }
  for (let i = 0; i < 16; i += 1) {
    if (a.bytes[i] !== b.bytes[i]) {
      return false;
    }
  }
  return true;
}

function bytesToUint32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0
  );
}

function allZero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] !== 0) {
      return false;
    }
  }
  return true;
}

export function isPrivateOrReservedIPv6(parsed: ParsedIPv6): boolean {
  const { bytes, zone } = parsed;
  // Any scoped zone ID (e.g. %eth0) is link/interface-local -> block on wildcard
  if (zone !== null) {
    return true;
  }
  // Unspecified ::
  if (allZero(bytes, 0, 16)) {
    return true;
  }
  // Loopback ::1
  if (allZero(bytes, 0, 15) && bytes[15] === 1) {
    return true;
  }
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  // ULA fc00::/7
  if ((b0 & 0xfe) === 0xfc) {
    return true;
  }
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if (b0 === 0xfe && ((b1 & 0xc0) === 0x80 || (b1 & 0xc0) === 0xc0)) {
    return true;
  }
  // Multicast ff00::/8
  if (b0 === 0xff) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96
  if (allZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isPrivateOrReservedIPv4(bytesToUint32(bytes, 12));
  }
  // IPv4-compatible ::/96
  if (allZero(bytes, 0, 12)) {
    return isPrivateOrReservedIPv4(bytesToUint32(bytes, 12));
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (allZero(bytes, 0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) {
    return isPrivateOrReservedIPv4(bytesToUint32(bytes, 12));
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && allZero(bytes, 4, 12)) {
    return isPrivateOrReservedIPv4(bytesToUint32(bytes, 12));
  }
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes[4] === 0x00 && bytes[5] === 0x01) {
    return true;
  }
  // 6to4 prefix 2002::/16 (RFC 3056) — inspect embedded IPv4 in bytes 2..5
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return isPrivateOrReservedIPv4(bytesToUint32(bytes, 2));
  }
  // Teredo prefix 2001:0000::/32 (RFC 4380)
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return true;
  }
  // Discard-Only prefix 100::/64 (RFC 6666)
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && allZero(bytes, 2, 8)) {
    return true;
  }
  return false;
}

/**
 * Returns true if `rawHost` is localhost, `.localhost`, `.local`, `.internal`, an unparseable IP literal,
 * or ANY private/loopback/link-local/metadata/CGNAT/ULA/multicast/reserved IPv4 or IPv6 address.
 */
export function isLocalOrPrivateHost(rawHost: string): boolean {
  const host = normalizeConnectHost(rawHost);
  if (!host) {
    return true;
  }
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === 'local'
    || host.endsWith('.local')
    || host === 'internal'
    || host.endsWith('.internal')
    || WELL_KNOWN_LOOPBACK_DNS_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
  ) {
    return true;
  }

  if (host.includes(':')) {
    const parsedV6 = parseIPv6(host);
    if (!parsedV6) {
      return true;
    }
    return isPrivateOrReservedIPv6(parsedV6);
  }

  if (looksLikeNumericIPv4Attempt(host)) {
    const u32 = parseIPv4ToUint32(host);
    if (u32 === null) {
      return true;
    }
    return isPrivateOrReservedIPv4(u32);
  }

  return false;
}

/** Computes the registrable domain (eTLD+1 from the bundled Public Suffix List) for same-site checks; IPs stay exact. */
export function scriptRegistrableDomain(rawHost: string): string {
  const host = normalizeConnectHost(rawHost);
  if (!host) {
    return '';
  }
  if (host === 'localhost') {
    return 'localhost';
  }
  if (host.includes(':')) {
    const v6 = parseIPv6(host);
    if (!v6) {
      return host;
    }
    let hex = '';
    for (let i = 0; i < 16; i += 1) {
      hex += (v6.bytes[i] ?? 0).toString(16).padStart(2, '0');
    }
    return v6.zone ? `${hex}%${v6.zone}` : hex;
  }
  if (looksLikeNumericIPv4Attempt(host)) {
    const v4 = parseIPv4ToUint32(host);
    return v4 !== null ? formatIPv4Uint32(v4) : host;
  }
  return registrableDomainOf(host);
}

export function isSameSiteHost(hostA: string, hostB: string): boolean {
  const regA = scriptRegistrableDomain(hostA);
  const regB = scriptRegistrableDomain(hostB);
  return Boolean(regA && regB && regA === regB);
}

export function isSameSiteUrl(urlA: string | URL | null | undefined, urlB: string | URL | null | undefined): boolean {
  if (!urlA || !urlB) {
    return false;
  }
  let parsedA: URL;
  let parsedB: URL;
  try {
    parsedA = urlA instanceof URL ? urlA : new URL(urlA);
    parsedB = urlB instanceof URL ? urlB : new URL(urlB);
  } catch {
    return false;
  }
  if ((parsedA.protocol !== 'http:' && parsedA.protocol !== 'https:') || (parsedB.protocol !== 'http:' && parsedB.protocol !== 'https:')) {
    return false;
  }
  return isSameSiteHost(parsedA.hostname, parsedB.hostname);
}

/**
 * Validates a single `@connect` host entry supplied by the Agent or user.
 * Accepts: `*`, `self`, `localhost`, a hostname with at least two labels that is not itself a public suffix
 * (so `com`, `co.uk` and `vercel.app` are rejected: they would match every site under them), a valid IPv4, or a
 * valid IPv6 literal. Rejects schemes, paths, ports, wildcard prefixes (`*.example.com`), and whitespace.
 */
export function validateConnectHostEntry(rawEntry: string): string | null {
  const trimmed = rawEntry.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('://') || trimmed.includes('/')) {
    return null;
  }
  if (trimmed === '*' || trimmed === 'self' || trimmed === 'localhost') {
    return trimmed;
  }
  if (trimmed.includes('*')) {
    return null;
  }
  const stripped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (stripped.includes(':')) {
    return parseIPv6(stripped) ? stripped : null;
  }
  if (looksLikeNumericIPv4Attempt(stripped)) {
    const v4 = parseIPv4ToUint32(stripped);
    return v4 !== null ? formatIPv4Uint32(v4) : null;
  }
  const hostname = stripped.replace(/\.+$/, '');
  if (BARE_HOSTNAME_REGEX.test(hostname) && hostname.includes('.') && !isPublicSuffix(hostname)) {
    return hostname;
  }
  return null;
}

export type ConnectHostRisk = 'any' | 'local' | 'invalid';

/**
 * Classifies a `@connect` entry for review UIs: `any` for `*`, `local` for loopback/private/LAN hosts (and the
 * well-known loopback DNS names), `invalid` for entries that are never honoured (bare public suffixes such as `com`,
 * single labels, malformed values). Returns null for an ordinary host or `self`.
 */
export function connectHostRisk(rawEntry: string): ConnectHostRisk | null {
  const trimmed = rawEntry.trim().toLowerCase();
  if (trimmed === '*') {
    return 'any';
  }
  if (trimmed === 'self') {
    return null;
  }
  const validated = validateConnectHostEntry(trimmed);
  if (!validated) {
    return 'invalid';
  }
  return isLocalOrPrivateHost(validated) ? 'local' : null;
}

function extractRawHostnameFromUrlString(rawUrl: string): string | null {
  // Node/V8 URL normalizes numeric/octal/hex IPv4 (e.g. http://0177.0.0.1/ -> 127.0.0.1),
  // AND we also inspect the pre-normalized authority host so malformed numeric hosts can't slip through.
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(rawUrl.trim());
  if (!match?.[1]) {
    return null;
  }
  let authority = match[1];
  const atIdx = authority.lastIndexOf('@');
  if (atIdx >= 0) {
    authority = authority.slice(atIdx + 1);
  }
  if (authority.startsWith('[')) {
    const endIdx = authority.indexOf(']');
    return endIdx > 0 ? authority.slice(1, endIdx) : authority;
  }
  const colonIdx = authority.indexOf(':');
  return colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
}

function matchConnectRule(rule: string, targetHost: string, rawTargetHost: string | null, pageUrl: URL | null): boolean {
  const normalizedRule = normalizeConnectHost(rule);
  if (!normalizedRule) {
    return false;
  }

  if (normalizedRule === 'self') {
    if (!pageUrl) {
      return false;
    }
    return isSameSiteHost(targetHost, pageUrl.hostname);
  }

  if (normalizedRule === '*') {
    if (isLocalOrPrivateHost(targetHost)) {
      return false;
    }
    if (rawTargetHost && isLocalOrPrivateHost(rawTargetHost)) {
      return false;
    }
    return true;
  }

  // Rule is IPv6 literal
  if (normalizedRule.includes(':')) {
    const ruleV6 = parseIPv6(normalizedRule);
    const targetV6 = parseIPv6(targetHost);
    return Boolean(ruleV6 && targetV6 && ipv6Equal(ruleV6, targetV6));
  }

  // Rule is IPv4 literal
  if (looksLikeNumericIPv4Attempt(normalizedRule)) {
    const ruleV4 = parseIPv4ToUint32(normalizedRule);
    const targetV4 = parseIPv4ToUint32(targetHost);
    return ruleV4 !== null && targetV4 !== null && ruleV4 === targetV4;
  }

  // Hostname rule: NEVER matches an IP literal!
  if (targetHost.includes(':') || looksLikeNumericIPv4Attempt(targetHost)) {
    return false;
  }

  // A bare public suffix (`com`, `co.uk`, `github.io`) or a single label would match every site under it: ignore it,
  // even when it came from a parsed userscript header instead of validateConnectHostEntry().
  if (normalizedRule !== 'localhost' && validateConnectHostEntry(normalizedRule) === null) {
    return false;
  }

  return targetHost === normalizedRule || targetHost.endsWith(`.${normalizedRule}`);
}

/**
 * Evaluates whether `targetUrl` is permitted by a script's `@connect` rules (defaulting to `['self']`).
 * Enforces `http:`/`https:` scheme-only and SSRF private/loopback protection on `@connect *`.
 */
export function evaluateConnectPolicy(options: {
  targetUrl: string | URL;
  pageUrl?: string | URL | null;
  connectHosts?: readonly string[];
  isRedirect?: boolean;
}): ConnectEvaluationResult {
  const rawUrlStr = typeof options.targetUrl === 'string' ? options.targetUrl : options.targetUrl.href;
  let parsedTarget: URL;
  try {
    parsedTarget = options.targetUrl instanceof URL ? options.targetUrl : new URL(options.targetUrl);
  } catch {
    return {
      allowed: false,
      kind: 'blocked',
      reason: options.isRedirect ? 'Redirect target must be an http or https URL.' : 'GM_xmlhttpRequest requires an http or https URL.'
    };
  }

  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return {
      allowed: false,
      kind: 'blocked',
      reason: options.isRedirect ? 'Redirect target must be an http or https URL.' : 'GM_xmlhttpRequest requires an http or https URL.'
    };
  }

  const targetHost = normalizeConnectHost(parsedTarget.hostname);
  if (!targetHost) {
    return {
      allowed: false,
      kind: 'blocked',
      reason: 'GM_xmlhttpRequest requires a valid host.'
    };
  }

  const rawHost = typeof options.targetUrl === 'string' ? extractRawHostnameFromUrlString(rawUrlStr) : null;

  let parsedPage: URL | null = null;
  if (options.pageUrl) {
    try {
      parsedPage = options.pageUrl instanceof URL ? options.pageUrl : new URL(options.pageUrl);
    } catch {
      parsedPage = null;
    }
  }

  const effectiveRules =
    options.connectHosts && options.connectHosts.length > 0 ? options.connectHosts.map(h => h.trim()).filter(Boolean) : ['self'];

  const matched = effectiveRules.some(rule => matchConnectRule(rule, targetHost, rawHost, parsedPage));
  if (matched) {
    return { allowed: true };
  }

  const hasWildcard = effectiveRules.some(rule => rule.trim() === '*');
  if (hasWildcard && (isLocalOrPrivateHost(targetHost) || (rawHost !== null && isLocalOrPrivateHost(rawHost)))) {
    return {
      allowed: false,
      kind: 'blocked',
      reason: `Host "${targetHost}" is a local or private network address and cannot be reached via @connect *.`
    };
  }

  return {
    allowed: false,
    kind: 'blocked',
    reason: `Host "${targetHost}" is not in @connect.`
  };
}

/**
 * Validates a single HTTP hop (initial request OR redirect hop) for `GM_xmlhttpRequest`:
 * 1. `http:` / `https:` scheme only
 * 2. `@connect` policy (including SSRF private/loopback block on `*`)
 * 3. `confirmBeforeWrites` gate: when ON, only same-site GET and HEAD requests may run.
 */
export function validateConnectHop(options: {
  targetUrl: string | URL;
  method: string;
  pageUrl?: string | URL | null;
  connectHosts?: readonly string[];
  confirmBeforeWrites: boolean;
  isRedirect?: boolean;
}): ConnectEvaluationResult {
  const connectResult = evaluateConnectPolicy({
    targetUrl: options.targetUrl,
    pageUrl: options.pageUrl,
    connectHosts: options.connectHosts,
    isRedirect: options.isRedirect
  });
  if (!connectResult.allowed) {
    return connectResult;
  }

  if (options.confirmBeforeWrites) {
    const upperMethod = options.method.trim().toUpperCase() || 'GET';
    const isReadMethod = upperMethod === 'GET' || upperMethod === 'HEAD';
    if (!isReadMethod || !isSameSiteUrl(options.targetUrl, options.pageUrl)) {
      return {
        allowed: false,
        kind: 'blocked',
        reason: 'Blocked while the agent asks before changes: only same-site GET and HEAD requests may run.'
      };
    }
  }

  return { allowed: true };
}
