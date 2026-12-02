// Linear-time (ReDoS-safe) Tampermonkey @match / @include / @exclude / @exclude-match parser,
// URL & domain matcher, and Chrome chrome.userScripts pattern compiler.
// Layer: shared (pure, zero DOM/chrome side effects).

import { parseIPv6 } from './connect-policy';

const ALLOWED_EXACT_SCHEMES = new Set(['http', 'https', 'file', 'ws', 'wss']);
const ALL_URL_SCHEMES = ['http', 'https', 'file', 'ws', 'wss'] as const;
const HTTP_WILDCARD_SCHEMES = ['http', 'https'] as const;
const CHROME_SUPPORTED_SCHEMES = new Set(['http', 'https']);

export type MatchPatternErrorCode =
  | 'emptyPattern'
  | 'missingSchemeSeparator'
  | 'invalidScheme'
  | 'missingPathSlash'
  | 'emptyHost'
  | 'invalidHost'
  | 'invalidPort';

export class MatchPatternError extends Error {
  readonly code: MatchPatternErrorCode;
  readonly pattern: string;

  constructor(code: MatchPatternErrorCode, pattern: string, message: string) {
    super(message);
    this.name = 'MatchPatternError';
    this.code = code;
    this.pattern = pattern;
  }
}

export type HostRule = { kind: 'any' } | { kind: 'fileAny' } | { kind: 'exact'; host: string } | { kind: 'subdomainOrExact'; base: string };

export type PortRule = { kind: 'ignore' } | { kind: 'any' } | { kind: 'exact'; port: number };

export interface ParsedMatchPattern {
  readonly raw: string;
  readonly isAllUrls: boolean;
  readonly allowedSchemes: readonly string[];
  readonly hostRule: HostRule;
  readonly portRule: PortRule;
  readonly pathPattern: string;
  readonly normalizedPathPattern: string;
}

export interface ChromeUserScriptMatchSpec {
  matches: string[];
  excludeMatches?: string[];
  includeGlobs?: string[];
  excludeGlobs?: string[];
}

/** Collapse consecutive '*' characters into a single '*' to keep wildcard matching strictly linear. */
export function collapseWildcardStars(pattern: string): string {
  let result = '';
  let prevStar = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? '';
    if (ch === '*') {
      if (!prevStar) {
        result += '*';
        prevStar = true;
      }
    } else {
      result += ch;
      prevStar = false;
    }
  }
  return result;
}

/**
 * Iterative two-pointer wildcard matcher where ONLY '*' is a wildcard (0+ of any char, including newlines).
 * Zero recursion, zero RegExp backtracking — guaranteed O(n + m) typical and O(n * m) worst-case,
 * completely immune to catastrophic backtracking (ReDoS).
 */
export function matchWildcardGlob(pattern: string, input: string): boolean {
  const collapsed = collapseWildcardStars(pattern);
  let pIdx = 0;
  let sIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (sIdx < input.length) {
    if (pIdx < collapsed.length && collapsed[pIdx] === input[sIdx]) {
      pIdx += 1;
      sIdx += 1;
    } else if (pIdx < collapsed.length && collapsed[pIdx] === '*') {
      starIdx = pIdx;
      matchIdx = sIdx;
      pIdx += 1;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      matchIdx += 1;
      sIdx = matchIdx;
    } else {
      return false;
    }
  }

  while (pIdx < collapsed.length && collapsed[pIdx] === '*') {
    pIdx += 1;
  }

  return pIdx === collapsed.length;
}

function isValidHostLabelSequence(host: string): boolean {
  if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..') || host.includes('*')) {
    return false;
  }
  for (let i = 0; i < host.length; i += 1) {
    const code = host.charCodeAt(i);
    const isAsciiLabelChar =
      (code >= 0x30 && code <= 0x39) // 0-9
      || (code >= 0x61 && code <= 0x7a) // a-z
      || code === 0x2d // -
      || code === 0x2e // .
      || code === 0x5f; // _
    if (!isAsciiLabelChar && code < 0x80) {
      return false;
    }
  }
  return true;
}

function defaultPortForScheme(scheme: string): number | null {
  if (scheme === 'http' || scheme === 'ws') {
    return 80;
  }
  if (scheme === 'https' || scheme === 'wss') {
    return 443;
  }
  return null;
}

function normalizeUrlHost(rawHost: string): string {
  const lowered = rawHost.trim().toLowerCase();
  if (lowered.startsWith('[') && lowered.endsWith(']')) {
    return lowered.slice(1, -1);
  }
  return lowered.replace(/\.+$/, '');
}

function parsePortToken(rawPort: string, rawPattern: string): PortRule {
  if (rawPort === '*') {
    return { kind: 'any' };
  }
  if (!/^\d+$/.test(rawPort)) {
    throw new MatchPatternError('invalidPort', rawPattern, `Invalid port "${rawPort}" in match pattern "${rawPattern}".`);
  }
  const numeric = Number(rawPort);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) {
    throw new MatchPatternError('invalidPort', rawPattern, `Port "${rawPort}" out of range (1-65535) in match pattern "${rawPattern}".`);
  }
  return { kind: 'exact', port: numeric };
}

/** Parses and validates a Tampermonkey/WukongMind match pattern (`@match`, `@exclude`, `@exclude-match`, or valid `@include`). */
export function parseMatchPattern(rawPattern: string): ParsedMatchPattern {
  const trimmed = rawPattern.trim();
  if (!trimmed) {
    throw new MatchPatternError('emptyPattern', rawPattern, 'Match pattern cannot be empty.');
  }

  if (trimmed === '<all_urls>') {
    return {
      raw: '<all_urls>',
      isAllUrls: true,
      allowedSchemes: [...ALL_URL_SCHEMES],
      hostRule: { kind: 'any' },
      portRule: { kind: 'ignore' },
      pathPattern: '/*',
      normalizedPathPattern: '/*'
    };
  }

  const sepIdx = trimmed.indexOf('://');
  if (sepIdx <= 0) {
    throw new MatchPatternError('missingSchemeSeparator', rawPattern, `Match pattern "${trimmed}" is missing "://".`);
  }

  const schemePart = trimmed.slice(0, sepIdx).toLowerCase();
  let allowedSchemes: readonly string[];
  if (schemePart === '*' || schemePart === 'http*') {
    allowedSchemes = [...HTTP_WILDCARD_SCHEMES];
  } else if (ALLOWED_EXACT_SCHEMES.has(schemePart)) {
    allowedSchemes = [schemePart];
  } else {
    throw new MatchPatternError('invalidScheme', rawPattern, `Unsupported scheme "${schemePart}" in match pattern "${trimmed}".`);
  }

  const afterScheme = trimmed.slice(sepIdx + 3);
  const slashIdx = afterScheme.indexOf('/');
  if (slashIdx < 0) {
    throw new MatchPatternError('missingPathSlash', rawPattern, `Match pattern "${trimmed}" must include a path starting with "/".`);
  }

  const rawAuthority = afterScheme.slice(0, slashIdx);
  const pathPattern = afterScheme.slice(slashIdx);
  const normalizedPathPattern = collapseWildcardStars(pathPattern);

  if (schemePart === 'file' && (rawAuthority === '' || rawAuthority === '*')) {
    return {
      raw: trimmed,
      isAllUrls: false,
      allowedSchemes,
      hostRule: { kind: 'fileAny' },
      portRule: { kind: 'ignore' },
      pathPattern,
      normalizedPathPattern
    };
  }

  if (!rawAuthority) {
    throw new MatchPatternError('emptyHost', rawPattern, `Match pattern "${trimmed}" has an empty host.`);
  }

  if (/\s/.test(rawAuthority) || rawAuthority.includes('@')) {
    throw new MatchPatternError('invalidHost', rawPattern, `Match pattern "${trimmed}" contains an invalid host.`);
  }

  let hostPart = rawAuthority;
  let portRule: PortRule = { kind: 'ignore' };

  if (rawAuthority.startsWith('[')) {
    const closeIdx = rawAuthority.indexOf(']');
    if (closeIdx <= 1) {
      throw new MatchPatternError('invalidHost', rawPattern, `Invalid IPv6 host in match pattern "${trimmed}".`);
    }
    const ipv6Inner = rawAuthority.slice(1, closeIdx).toLowerCase();
    if (!ipv6Inner || ipv6Inner.includes('*') || ipv6Inner.includes('%') || ipv6Inner.includes('[') || ipv6Inner.endsWith('.')) {
      throw new MatchPatternError('invalidHost', rawPattern, `Invalid IPv6 host in match pattern "${trimmed}".`);
    }
    const parsedV6 = parseIPv6(ipv6Inner);
    if (!parsedV6 || parsedV6.zone !== null) {
      throw new MatchPatternError('invalidHost', rawPattern, `Invalid IPv6 host in match pattern "${trimmed}".`);
    }
    const remainder = rawAuthority.slice(closeIdx + 1);
    if (remainder) {
      if (!remainder.startsWith(':')) {
        throw new MatchPatternError('invalidHost', rawPattern, `Invalid authority suffix "${remainder}" in match pattern "${trimmed}".`);
      }
      portRule = parsePortToken(remainder.slice(1), rawPattern);
    }
    return {
      raw: trimmed,
      isAllUrls: false,
      allowedSchemes,
      hostRule: { kind: 'exact', host: ipv6Inner },
      portRule,
      pathPattern,
      normalizedPathPattern
    };
  }

  const firstColon = rawAuthority.indexOf(':');
  if (firstColon >= 0) {
    if (rawAuthority.indexOf(':', firstColon + 1) >= 0) {
      throw new MatchPatternError('invalidHost', rawPattern, `Invalid host "${rawAuthority}" in match pattern "${trimmed}".`);
    }
    hostPart = rawAuthority.slice(0, firstColon);
    portRule = parsePortToken(rawAuthority.slice(firstColon + 1), rawPattern);
  }

  const normalizedHost = hostPart.toLowerCase();
  if (!normalizedHost) {
    throw new MatchPatternError('emptyHost', rawPattern, `Match pattern "${trimmed}" has an empty host.`);
  }

  let hostRule: HostRule;
  if (normalizedHost === '*') {
    hostRule = { kind: 'any' };
  } else if (normalizedHost.startsWith('*.')) {
    const base = normalizedHost.slice(2);
    if (!isValidHostLabelSequence(base)) {
      throw new MatchPatternError('invalidHost', rawPattern, `Invalid wildcard host "${hostPart}" in match pattern "${trimmed}".`);
    }
    hostRule = { kind: 'subdomainOrExact', base };
  } else {
    if (normalizedHost.includes('*') || !isValidHostLabelSequence(normalizedHost)) {
      throw new MatchPatternError('invalidHost', rawPattern, `Invalid host "${hostPart}" in match pattern "${trimmed}".`);
    }
    hostRule = { kind: 'exact', host: normalizedHost };
  }

  return {
    raw: trimmed,
    isAllUrls: false,
    allowedSchemes,
    hostRule,
    portRule,
    pathPattern,
    normalizedPathPattern
  };
}

export function tryParseMatchPattern(rawPattern: string): ParsedMatchPattern | null {
  try {
    return parseMatchPattern(rawPattern);
  } catch {
    return null;
  }
}

export function isValidMatchPattern(rawPattern: string): boolean {
  return tryParseMatchPattern(rawPattern) !== null;
}

export function isBroadEverySiteRule(rawPattern: string): boolean {
  const parsed = tryParseMatchPattern(rawPattern);
  if (!parsed) {
    return false;
  }
  if (parsed.isAllUrls) {
    return true;
  }
  return (
    parsed.hostRule.kind === 'any'
    && (parsed.normalizedPathPattern === '/*' || parsed.normalizedPathPattern === '*')
    && (parsed.allowedSchemes.includes('http') || parsed.allowedSchemes.includes('https'))
  );
}

/** Matches a parsed pattern against an absolute URL (using pathname + search, ignoring #fragment). */
export function matchParsedPatternAgainstUrl(pattern: ParsedMatchPattern, urlInput: string | URL): boolean {
  let url: URL;
  try {
    url = urlInput instanceof URL ? urlInput : new URL(urlInput);
  } catch {
    return false;
  }

  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (!pattern.allowedSchemes.includes(scheme)) {
    return false;
  }

  const host = normalizeUrlHost(url.hostname);
  switch (pattern.hostRule.kind) {
    case 'fileAny':
      break;
    case 'any':
      if (scheme !== 'file' && !host) {
        return false;
      }
      break;
    case 'exact':
      if (host !== pattern.hostRule.host) {
        return false;
      }
      break;
    case 'subdomainOrExact':
      if (host !== pattern.hostRule.base && !host.endsWith(`.${pattern.hostRule.base}`)) {
        return false;
      }
      break;
  }

  if (pattern.portRule.kind === 'exact') {
    const effectivePort = url.port ? Number(url.port) : defaultPortForScheme(scheme);
    if (effectivePort !== pattern.portRule.port) {
      return false;
    }
  }

  const pathAndQuery = `${url.pathname || '/'}${url.search || ''}`;
  return matchWildcardGlob(pattern.normalizedPathPattern, pathAndQuery);
}

/** Checks whether a parsed pattern can match a given bare domain/hostname. */
export function matchParsedPatternAgainstDomain(pattern: ParsedMatchPattern, rawDomain: string): boolean {
  const domain = normalizeUrlHost(rawDomain);
  if (!domain) {
    return false;
  }
  switch (pattern.hostRule.kind) {
    case 'any':
      return true;
    case 'fileAny':
      return false;
    case 'exact':
      return pattern.hostRule.host === domain || pattern.hostRule.host.endsWith(`.${domain}`);
    case 'subdomainOrExact':
      return (
        pattern.hostRule.base === domain || domain.endsWith(`.${pattern.hostRule.base}`) || pattern.hostRule.base.endsWith(`.${domain}`)
      );
  }
}

function patternCoversAllPaths(pattern: ParsedMatchPattern): boolean {
  return pattern.isAllUrls || pattern.normalizedPathPattern === '/*' || pattern.normalizedPathPattern === '*';
}

function portRulesCompatible(exclude: PortRule, include: PortRule): boolean {
  if (exclude.kind === 'ignore' || exclude.kind === 'any') {
    return true;
  }
  return include.kind === 'exact' && exclude.port === include.port;
}

function schemesCover(excludeSchemes: readonly string[], includeSchemes: readonly string[]): boolean {
  return includeSchemes.every(scheme => excludeSchemes.includes(scheme));
}

function excludeCoversDomain(exclude: ParsedMatchPattern, domain: string): boolean {
  switch (exclude.hostRule.kind) {
    case 'any':
      return true;
    case 'fileAny':
      return false;
    case 'exact':
      return exclude.hostRule.host === domain;
    case 'subdomainOrExact':
      return domain === exclude.hostRule.base || domain.endsWith(`.${exclude.hostRule.base}`);
  }
}

function excludeCoversIncludeOnDomain(exclude: ParsedMatchPattern, domain: string, include: ParsedMatchPattern): boolean {
  if (include.hostRule.kind === 'exact') {
    return excludeCoversDomain(exclude, include.hostRule.host);
  }
  if (include.hostRule.kind === 'subdomainOrExact' && include.hostRule.base.endsWith(`.${domain}`)) {
    return excludeCoversDomain(exclude, include.hostRule.base);
  }
  return excludeCoversDomain(exclude, domain);
}

/** Returns true iff an exclude rule completely vetoes a given include rule on a given domain. */
export function excludeVetoesDomain(exclude: ParsedMatchPattern, domain: string, include: ParsedMatchPattern): boolean {
  const normalized = normalizeUrlHost(domain);
  if (!normalized) {
    return false;
  }
  return (
    excludeCoversIncludeOnDomain(exclude, normalized, include)
    && patternCoversAllPaths(exclude)
    && portRulesCompatible(exclude.portRule, include.portRule)
    && schemesCover(exclude.allowedSchemes, include.allowedSchemes)
  );
}

/**
 * Evaluates a legacy `@include` or `@exclude` rule that may be a standard MatchPattern OR a plain wildcard glob
 * (regex `/.../` patterns are intentionally unsupported and return false to guarantee ReDoS safety).
 */
export function matchRuleOrGlobAgainstUrl(rawRule: string, urlInput: string | URL): boolean {
  const trimmed = rawRule.trim();
  if (!trimmed) {
    return false;
  }
  const parsed = tryParseMatchPattern(trimmed);
  if (parsed) {
    return matchParsedPatternAgainstUrl(parsed, urlInput);
  }
  // Reject regex literals (/.../) to avoid ReDoS; support safe linear glob fallback for URLs without fragment.
  if (trimmed.startsWith('/') && trimmed.endsWith('/') && trimmed.length >= 2) {
    return false;
  }
  let url: URL;
  try {
    url = urlInput instanceof URL ? urlInput : new URL(urlInput);
  } catch {
    return false;
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (!ALLOWED_EXACT_SCHEMES.has(scheme)) {
    return false;
  }
  const withoutHash = `${url.protocol}//${url.host}${url.pathname || '/'}${url.search || ''}`;
  return matchWildcardGlob(trimmed, withoutHash);
}

/** Checks whether a URL matches any include/match rule and is NOT vetoed by any exclude rule. */
export function matchesUrlRules(urlInput: string | URL, matchRules: readonly string[], excludePatterns: readonly string[] = []): boolean {
  if (matchRules.length === 0) {
    return false;
  }
  let matched = false;
  for (const rule of matchRules) {
    const parsed = tryParseMatchPattern(rule);
    if (parsed) {
      if (matchParsedPatternAgainstUrl(parsed, urlInput)) {
        matched = true;
        break;
      }
    } else if (matchRuleOrGlobAgainstUrl(rule, urlInput)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return false;
  }
  for (const excludeRule of excludePatterns) {
    const parsed = tryParseMatchPattern(excludeRule);
    if (parsed) {
      if (matchParsedPatternAgainstUrl(parsed, urlInput)) {
        return false;
      }
    } else if (matchRuleOrGlobAgainstUrl(excludeRule, urlInput)) {
      return false;
    }
  }
  return true;
}

/** Checks whether a script's match rules match a domain filter, accounting for full-domain exclude vetoes. */
export function matchesDomainFilter(matchRules: readonly string[], rawDomain: string, excludePatterns: readonly string[] = []): boolean {
  const domain = normalizeUrlHost(rawDomain);
  if (!domain) {
    return false;
  }
  const parsedExcludes: ParsedMatchPattern[] = [];
  for (const ex of excludePatterns) {
    const parsed = tryParseMatchPattern(ex);
    if (parsed) {
      parsedExcludes.push(parsed);
    }
  }

  for (const rule of matchRules) {
    const parsed = tryParseMatchPattern(rule);
    if (!parsed) {
      continue;
    }
    if (!matchParsedPatternAgainstDomain(parsed, domain)) {
      continue;
    }
    const vetoed = parsedExcludes.some(exclude => excludeVetoesDomain(exclude, domain, parsed));
    if (!vetoed) {
      return true;
    }
  }
  return false;
}

/** Returns the manager grouping label for the first `@match` rule (or null for "All sites"). */
export function getManagerHostLabel(matchRules: readonly string[]): string | null {
  const first = matchRules[0];
  if (!first) {
    return null;
  }
  const parsed = tryParseMatchPattern(first);
  if (!parsed || parsed.isAllUrls) {
    return null;
  }
  switch (parsed.hostRule.kind) {
    case 'exact':
      return parsed.hostRule.host;
    case 'subdomainOrExact':
      return `*.${parsed.hostRule.base}`;
    case 'any':
    case 'fileAny':
      return null;
  }
}

function formatChromeHost(hostRule: HostRule): string | null {
  switch (hostRule.kind) {
    case 'any':
      return '*';
    case 'exact':
      // Chrome MatchPattern requires bracketed IPv6 literals or bare hostname without port.
      return hostRule.host.includes(':') ? `[${hostRule.host}]` : hostRule.host;
    case 'subdomainOrExact':
      return `*.${hostRule.base}`;
    case 'fileAny':
      return null;
  }
}

function compileSingleRuleToChromeMatches(parsed: ParsedMatchPattern): string[] {
  if (parsed.isAllUrls) {
    return ['http://*/*', 'https://*/*'];
  }
  const hostStr = formatChromeHost(parsed.hostRule);
  if (!hostStr) {
    return [];
  }
  const schemes = parsed.allowedSchemes.filter(s => CHROME_SUPPORTED_SCHEMES.has(s));
  if (schemes.length === 0) {
    return [];
  }
  // Chrome userScripts MatchPattern cannot match query strings or ports directly, so compile to host-level
  // `scheme://host/*` (or path without query when safe) while exact scheme/port/query/exclude verification
  // always runs inside the injected userscript wrapper as well.
  const qIdx = parsed.normalizedPathPattern.indexOf('?');
  const chromePath = qIdx >= 0 ? `${parsed.normalizedPathPattern.slice(0, qIdx)}*` : parsed.normalizedPathPattern;
  const safePath = chromePath.startsWith('/') ? chromePath : '/*';

  const out: string[] = [];
  if (schemes.length === 2 && schemes.includes('http') && schemes.includes('https')) {
    out.push(`*://${hostStr}${safePath}`);
  } else {
    for (const scheme of schemes) {
      out.push(`${scheme}://${hostStr}${safePath}`);
    }
  }
  return out;
}

/**
 * Compiles Tampermonkey match/include/exclude patterns into validated Chrome `chrome.userScripts.register()`
 * `matches` / `excludeMatches` / `includeGlobs` / `excludeGlobs` arrays so Chrome never rejects invalid syntax.
 */
export function toChromeMatchPatterns(matchRules: readonly string[], excludePatterns: readonly string[] = []): ChromeUserScriptMatchSpec {
  const matchesSet = new Set<string>();
  const includeGlobsSet = new Set<string>();
  const excludeMatchesSet = new Set<string>();
  const excludeGlobsSet = new Set<string>();

  for (const rule of matchRules) {
    const parsed = tryParseMatchPattern(rule);
    if (!parsed) {
      continue;
    }
    const compiled = compileSingleRuleToChromeMatches(parsed);
    for (const m of compiled) {
      matchesSet.add(m);
    }
    // If the original pattern contains a query filter, pass an includeGlob for Chrome-level pre-filtering
    // only when there is a single rule (multiple rules would intersect with includeGlobs in Chrome).
  }

  for (const ex of excludePatterns) {
    const parsed = tryParseMatchPattern(ex);
    if (!parsed) {
      const trimmed = ex.trim();
      if (trimmed && !(trimmed.startsWith('/') && trimmed.endsWith('/'))) {
        excludeGlobsSet.add(trimmed);
      }
      continue;
    }
    // Only add to Chrome excludeMatches when there's no port or query restriction that Chrome MatchPattern would over-exclude.
    const hasQuery = parsed.normalizedPathPattern.includes('?');
    const hasExactPort = parsed.portRule.kind === 'exact';
    if (!hasQuery && !hasExactPort) {
      for (const m of compileSingleRuleToChromeMatches(parsed)) {
        excludeMatchesSet.add(m);
      }
    }
  }

  const spec: ChromeUserScriptMatchSpec = {
    matches: [...matchesSet]
  };
  if (excludeMatchesSet.size > 0) {
    spec.excludeMatches = [...excludeMatchesSet];
  }
  if (includeGlobsSet.size > 0) {
    spec.includeGlobs = [...includeGlobsSet];
  }
  if (excludeGlobsSet.size > 0) {
    spec.excludeGlobs = [...excludeGlobsSet];
  }
  return spec;
}
