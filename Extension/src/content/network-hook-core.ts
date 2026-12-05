// MAIN-world network hook core: 200-entry fetch/XHR ring buffer, strict URL redaction, error counter, and nonce-gated CustomEvent bridge.

import { skipRedactedValue, WHOLE_REDACTION_MARKER } from '../shared/safety/redaction-marker';
import { redactSecrets } from '../shared/tools/untrusted-content';
import type { NetworkLogEntry, NetworkLogQuery } from '../shared/types/messages';

export const NETWORK_LOG_MAX_ENTRIES = 200;
export const NETWORK_LOG_DEFAULT_LIMIT = 50;
export const NETWORK_LOG_MAX_PREVIEW_CHARS = 2_000;
export const NETWORK_LOG_CLONE_MAX_BYTES = 65_536;
export const NETWORK_LOG_CLONE_TIMEOUT_MS = 150;
/** Responses declaring a larger Content-Length are logged without cloning their body for a preview. */
export const NETWORK_LOG_CLONE_SKIP_BYTES = 1_048_576;
/**
 * Only this many leading characters are decoded and redacted to build the 2,000-character preview,
 * leaving headroom so a secret that starts inside the preview is still matched whole.
 */
export const NETWORK_LOG_PREVIEW_SCAN_CHARS = 16_384;
/**
 * Raw URLs up to this length wait in the MAIN-world ring buffer and are redacted when network_log reads them.
 * Longer ones are redacted at capture, so a URL is never cut before redaction.
 */
export const NETWORK_LOG_RAW_URL_MAX_CHARS = 8_192;

export const NETWORK_BRIDGE_REQ_EVENT = '__wukong_network_bridge_req__';
export const NETWORK_BRIDGE_RES_EVENT = '__wukong_network_bridge_res__';

const EXTENDED_SECRET_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth_token',
  'csrf_token',
  'xsrf_token',
  'oauth_token',
  'session_token',
  'key',
  'api_key',
  'apikey',
  'api-key',
  'x-api-key',
  'x_api_key',
  'x-goog-api-key',
  'auth',
  'authorization',
  'secret',
  'client_secret',
  'password',
  'passwd',
  'pwd',
  'pass',
  'session',
  'session_id',
  'sessionid',
  'sid',
  'sig',
  'signature',
  'jwt',
  'bearer',
  'credential',
  'private_key',
  'code'
]);

const SENSITIVE_KEY_SUBSTRINGS = [
  'secret',
  'token',
  'password',
  'passwd',
  'apikey',
  'api_key',
  'api-key',
  'auth',
  'session',
  'signature',
  'credential',
  'private_key'
];

const FALLBACK_SECRET_PARAM_PATTERN = new RegExp(
  String.raw`([?&#](?:[a-z0-9_.-]*(?:secret|token|password|passwd|apikey|api_key|api-key|auth|session|signature|credential|private_key)[a-z0-9_.-]*|key|pwd|pass|sid|sig|jwt|bearer|code)=)${skipRedactedValue(String.raw`[^&#\s"'<>]`)}([^&#\s"'<>]+)`,
  'gi'
);

const GOOGLE_OAUTH_BEARER_PATTERN = /\bya29\.[0-9A-Za-z._-]{16,}\b/g;
// Matches userinfo on any RFC 3986 scheme (https://, ftp://, myapp://), scheme-less (://), or protocol-relative (//)
// when anchored at start or a delimiter, using greedy [^/\s?#]+ so passwords containing '@' are scrubbed up to the host,
// without corrupting ordinary emails (user@domain.com) or /@handle paths.
const RAW_USERINFO_PATTERN = new RegExp(
  String.raw`((?:^|[\s"'(<[{,;:=])(?:[a-z][a-z0-9+.-]*:|:)?\/\/)(?!${WHOLE_REDACTION_MARKER}@)([^/\s?#]+)@`,
  'gi'
);
// Matches explicit scheme:// or :// authorities embedded inside a URL path (e.g. proxy/archive paths like
// /https://user:pass@host, /myapp://user:pass@host, /://user:pass@host), excluding bare '//' and /@handle paths.
const PATH_EMBEDDED_USERINFO_PATTERN = new RegExp(
  String.raw`((?:^|[/\s"'(<[{,;:=])(?:[a-z][a-z0-9+.-]*:|:)\/\/)(?!${WHOLE_REDACTION_MARKER}@)([^/\s?#]+)@`,
  'gi'
);
const EMBEDDED_URL_PATTERN = /(?:^|(?<=[\s"'(<[{,;:=]))(?:[a-z][a-z0-9+.-]*:|:)?\/\/[^\s"'<>]+/gi;
const ANY_SCHEME_AUTHORITY_PATTERN = /(?:[a-z][a-z0-9+.-]*:|:)?\/\//i;
const HASH_URL_AUTHORITY_PREFIX_PATTERN = /^(?:[a-z][a-z0-9+.-]*:|:)?\/\//i;
// Scrubs Bearer tokens separated by spaces, '+', '%20', '%09', '%2b', or repeated percent-encoding ('%2520', etc.).
// Skipped only for whole markers, raw or percent-encoded; raw markers glued to a token are consumed with it.
const BEARER_TOKEN_CHAR = String.raw`(?:%(?!20|09|0[aAdD])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=-])`;
const ENCODED_BEARER_PATTERN = new RegExp(
  String.raw`\b(Bearer(?:\s|\+|%(?:25)*20|%(?:25)*09|%(?:25)*2b)+)${skipRedactedValue(BEARER_TOKEN_CHAR, '', String.raw`(?:${WHOLE_REDACTION_MARKER}|%5BREDACTED(?:_API_KEY|_COOKIE)?%5D)`)}(?:(?:${WHOLE_REDACTION_MARKER})+${BEARER_TOKEN_CHAR}+|${BEARER_TOKEN_CHAR}{6,})`,
  'gi'
);

function isSensitiveParamName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) {
    return false;
  }
  if (EXTENDED_SECRET_KEYS.has(lower)) {
    return true;
  }
  for (const sub of SENSITIVE_KEY_SUBSTRINGS) {
    if (lower.includes(sub)) {
      return true;
    }
  }
  return false;
}

function safeDecodeParamName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function redactNetworkText(raw: string, depth = 0): string {
  if (!raw) {
    return '';
  }
  if (depth >= 3 && raw.length < 4 && !raw.includes('@') && !raw.includes('=')) {
    return raw;
  }
  let out = raw;
  if (depth < 3) {
    out = out.replace(EMBEDDED_URL_PATTERN, matchedUrl => redactNetworkUrlInner(matchedUrl, undefined, depth + 1));
  }
  out = out.replace(RAW_USERINFO_PATTERN, '$1[REDACTED]@');
  out = out.replace(PATH_EMBEDDED_USERINFO_PATTERN, '$1[REDACTED]@');
  out = out.replace(FALLBACK_SECRET_PARAM_PATTERN, '$1[REDACTED]');
  out = out.replace(ENCODED_BEARER_PATTERN, '$1[REDACTED]');
  out = out.replace(GOOGLE_OAUTH_BEARER_PATTERN, '[REDACTED]');
  return redactSecrets(out, [], { scrubPatterns: true });
}

function decodeEncodedAuthorityUrl(raw: string): string | null {
  if (!raw || raw.includes('&') || raw.includes('=')) {
    return null;
  }
  const once = safeDecodeParamName(raw);
  if (once !== raw && HASH_URL_AUTHORITY_PREFIX_PATTERN.test(once)) {
    return once;
  }
  const twice = safeDecodeParamName(once);
  if (twice !== once && HASH_URL_AUTHORITY_PREFIX_PATTERN.test(twice)) {
    return twice;
  }
  return null;
}

function scrubStructuredKey(key: string, safeDepth: number, keyDepth: number): string {
  if (!key.includes('?') && !key.includes('#')) {
    const eqIdx = key.indexOf('=');
    if (eqIdx >= 0 && !ANY_SCHEME_AUTHORITY_PATTERN.test(key.slice(0, eqIdx))) {
      return redactLeafQueryPairs(key, safeDepth, keyDepth);
    }
    return redactLeafValue(key, safeDepth, keyDepth);
  }
  if (!key.includes('?') && key.includes('#')) {
    const hashIdx = key.indexOf('#');
    const beforeHash = key.slice(0, hashIdx);
    const eqIdx = beforeHash.indexOf('=');
    if (eqIdx >= 0 && !ANY_SCHEME_AUTHORITY_PATTERN.test(beforeHash.slice(0, eqIdx))) {
      const rest = redactLeafValue(key.slice(hashIdx), safeDepth, keyDepth);
      return `${redactLeafQueryPairs(beforeHash, safeDepth, keyDepth)}${rest}`;
    }
  }
  return redactLeafValue(key, safeDepth, keyDepth);
}

function scrubParamKey(key: string, depth = 0, keyDepth = 0): string {
  if (!key) {
    return '';
  }
  const safeDepth = Math.max(depth, 3);
  let scrubbed = key;
  if (keyDepth < 2) {
    const decoded = safeDecodeParamName(key);
    const hasAuthority = HASH_URL_AUTHORITY_PREFIX_PATTERN.test(key);
    const decodedHasAuthority = !hasAuthority && decoded !== key && HASH_URL_AUTHORITY_PREFIX_PATTERN.test(decoded);
    if (hasAuthority) {
      scrubbed = redactDeepUrlFallback(key, safeDepth, keyDepth + 1);
    } else if (decodedHasAuthority) {
      scrubbed = redactDeepUrlFallback(decoded, safeDepth, keyDepth + 1);
    } else if (key.includes('?') || key.includes('=') || key.includes('#')) {
      scrubbed = scrubStructuredKey(key, safeDepth, keyDepth + 1);
    } else if (decoded !== key && (decoded.includes('?') || decoded.includes('=') || decoded.includes('#'))) {
      scrubbed = scrubStructuredKey(decoded, safeDepth, keyDepth + 1);
    }
  }
  scrubbed = scrubbed
    .replace(RAW_USERINFO_PATTERN, '$1[REDACTED]@')
    .replace(PATH_EMBEDDED_USERINFO_PATTERN, '$1[REDACTED]@')
    .replace(FALLBACK_SECRET_PARAM_PATTERN, '$1[REDACTED]')
    .replace(ENCODED_BEARER_PATTERN, '$1[REDACTED]')
    .replace(GOOGLE_OAUTH_BEARER_PATTERN, '[REDACTED]');
  return redactSecrets(scrubbed, [], { scrubPatterns: true });
}

function isSensitiveQueryTail(tail: string): boolean {
  const sepIdx = Math.max(tail.lastIndexOf('&'), tail.lastIndexOf('#'));
  const lastSegment = sepIdx >= 0 ? tail.slice(sepIdx + 1) : tail;
  const eqIdx = lastSegment.indexOf('=');
  if (eqIdx >= 0 && eqIdx < lastSegment.length - 1) {
    return false;
  }
  const decodedLast = safeDecodeParamName(lastSegment);
  const decodedEqIdx = decodedLast.indexOf('=');
  if (decodedEqIdx >= 0 && decodedEqIdx < decodedLast.length - 1) {
    return false;
  }
  return isSensitiveParamName(lastSegment) || isSensitiveParamName(decodedLast);
}

function isSensitiveParamKey(key: string): boolean {
  const decodedKey = safeDecodeParamName(key);
  const qIdx = key.lastIndexOf('?');
  const decodedQIdx = decodedKey.lastIndexOf('?');
  if (qIdx >= 0 || decodedQIdx >= 0) {
    if (qIdx >= 0 && isSensitiveQueryTail(key.slice(qIdx + 1))) {
      return true;
    }
    if (decodedQIdx >= 0 && isSensitiveQueryTail(decodedKey.slice(decodedQIdx + 1))) {
      return true;
    }
    return false;
  }
  if (HASH_URL_AUTHORITY_PREFIX_PATTERN.test(key) || HASH_URL_AUTHORITY_PREFIX_PATTERN.test(decodedKey)) {
    return false;
  }
  const rawEqIdx = key.indexOf('=');
  if (rawEqIdx >= 0 && rawEqIdx < key.length - 1) {
    return false;
  }
  const decodedEqIdx = decodedKey.indexOf('=');
  if (decodedEqIdx >= 0 && decodedEqIdx < decodedKey.length - 1) {
    return false;
  }
  return isSensitiveParamName(key) || isSensitiveParamName(decodedKey);
}

function redactLeafQueryPairs(rawParams: string, safeDepth: number, keyDepth = 0): string {
  const params = new URLSearchParams(rawParams);
  const parts: string[] = [];
  for (const [k, v] of params.entries()) {
    const safeK = scrubParamKey(k, safeDepth, keyDepth);
    if (isSensitiveParamKey(safeK) || isSensitiveParamKey(k)) {
      parts.push(`${encodeURIComponent(safeK)}=[REDACTED]`);
    } else if (v === '[REDACTED]' || v === '[REDACTED_API_KEY]') {
      parts.push(`${encodeURIComponent(safeK)}=${v}`);
    } else {
      const scrubbedV = redactNetworkText(v, safeDepth);
      parts.push(`${encodeURIComponent(safeK)}=${scrubbedV === '[REDACTED]' ? '[REDACTED]' : encodeURIComponent(scrubbedV)}`);
    }
  }
  return parts.join('&');
}

function redactLeafValue(value: string, safeDepth: number, keyDepth = 0): string {
  if (!value) {
    return '';
  }
  if (!value.includes('?') && !value.includes('#')) {
    return redactNetworkText(value, safeDepth);
  }
  return value
    .split('#')
    .map((segment, index) => {
      if (!segment) {
        return '';
      }
      const qIdx = segment.indexOf('?');
      const eqIdx = segment.indexOf('=');
      if (index > 0 && !HASH_URL_AUTHORITY_PREFIX_PATTERN.test(segment) && eqIdx >= 0 && (qIdx === -1 || eqIdx < qIdx)) {
        return redactLeafQueryPairs(segment, safeDepth, keyDepth);
      }
      if (qIdx >= 0 && segment.indexOf('=', qIdx + 1) >= 0) {
        const prefix = redactNetworkText(segment.slice(0, qIdx), safeDepth);
        const tail = segment.slice(qIdx + 1);
        return `${prefix}?${redactLeafQueryPairs(tail, safeDepth, keyDepth)}`;
      }
      return redactNetworkText(segment, safeDepth);
    })
    .join('#');
}

function redactLeafParamList(rawQuery: string, safeDepth: number, keyDepth = 0): string {
  if (!rawQuery) {
    return '';
  }
  const params = new URLSearchParams(rawQuery);
  const rewritten: string[] = [];
  for (const [key, value] of params.entries()) {
    const safeKey = scrubParamKey(key, safeDepth, keyDepth);
    if (isSensitiveParamKey(safeKey) || isSensitiveParamKey(key)) {
      rewritten.push(`${encodeURIComponent(safeKey)}=[REDACTED]`);
    } else if (value === '[REDACTED]' || value === '[REDACTED_API_KEY]') {
      rewritten.push(`${encodeURIComponent(safeKey)}=${value}`);
    } else {
      const scrubbedVal = redactLeafValue(value, safeDepth, keyDepth);
      rewritten.push(`${encodeURIComponent(safeKey)}=${scrubbedVal === '[REDACTED]' ? '[REDACTED]' : encodeURIComponent(scrubbedVal)}`);
    }
  }
  return rewritten.join('&');
}

function redactDeepUrlFallback(raw: string, depth: number, keyDepth = 0): string {
  if (!raw) {
    return '';
  }
  const safeDepth = Math.max(depth, 3);
  return raw
    .split('#')
    .map((segment, index) => {
      if (!segment) {
        return '';
      }
      if (index > 0 && !HASH_URL_AUTHORITY_PREFIX_PATTERN.test(segment)) {
        const eqIdx = segment.indexOf('=');
        const qIdx = segment.indexOf('?');
        if (eqIdx >= 0 && (qIdx === -1 || eqIdx < qIdx)) {
          return redactLeafParamList(segment, safeDepth, keyDepth);
        }
      }
      // Iteratively peel any chained bare-URL query prefixes (e.g. https://a/?https://b/?%74%6f%6b%65%6e=x)
      // in linear time and constant stack depth.
      const prefixes: string[] = [];
      let remainder = segment;
      while (true) {
        const queryIdx = remainder.indexOf('?');
        if (queryIdx < 0) {
          break;
        }
        const beforeQ = remainder.slice(0, queryIdx);
        const afterQ = remainder.slice(queryIdx + 1);
        prefixes.push(redactNetworkText(beforeQ, safeDepth));
        if (HASH_URL_AUTHORITY_PREFIX_PATTERN.test(afterQ)) {
          const nextQIdx = afterQ.indexOf('?');
          const ampIdx = nextQIdx >= 0 ? afterQ.slice(0, nextQIdx).indexOf('&') : afterQ.indexOf('&');
          if (ampIdx >= 0) {
            const bareUrlPart = afterQ.slice(0, ampIdx);
            const trailingParams = afterQ.slice(ampIdx + 1);
            prefixes.push(`${redactNetworkText(bareUrlPart, safeDepth)}&${redactLeafParamList(trailingParams, safeDepth, keyDepth)}`);
            return prefixes.join('?');
          }
          remainder = afterQ;
          continue;
        }
        if (keyDepth < 2) {
          const decodedBare = decodeEncodedAuthorityUrl(afterQ);
          if (decodedBare !== null) {
            prefixes.push(redactDeepUrlFallback(decodedBare, safeDepth, keyDepth + 1));
            return prefixes.join('?');
          }
        }
        prefixes.push(redactLeafParamList(afterQ, safeDepth, keyDepth));
        return prefixes.join('?');
      }
      if (prefixes.length > 0) {
        prefixes.push(redactNetworkText(remainder, safeDepth));
        return prefixes.join('?');
      }
      return redactNetworkText(remainder, safeDepth);
    })
    .join('#');
}

function redactParamList(rawQuery: string, depth = 0): string {
  if (!rawQuery) {
    return '';
  }
  // Bare authority-prefixed URL in query string (e.g. CORS proxy ?https://u:p@host/v1?token=x):
  // delegate directly so structure is preserved and userinfo/inner params are not hidden behind key encoding.
  if (HASH_URL_AUTHORITY_PREFIX_PATTERN.test(rawQuery)) {
    const qIdx = rawQuery.indexOf('?');
    const ampIdx = qIdx >= 0 ? rawQuery.slice(0, qIdx).indexOf('&') : rawQuery.indexOf('&');
    if (ampIdx >= 0) {
      const bareUrl = rawQuery.slice(0, ampIdx);
      const restQuery = rawQuery.slice(ampIdx + 1);
      const redactedBare = depth < 3 ? redactNetworkUrlInner(bareUrl, undefined, depth + 1) : redactDeepUrlFallback(bareUrl, depth);
      return `${redactedBare}&${redactLeafParamList(restQuery, Math.max(depth, 3))}`;
    }
    return depth < 3 ? redactNetworkUrlInner(rawQuery, undefined, depth + 1) : redactDeepUrlFallback(rawQuery, depth);
  }
  // Percent-encoded bare authority-prefixed proxy URL (e.g. corsproxy.io/?https%3A%2F%2F...):
  // decode (up to double-encoded) and delegate directly without appending a spurious '=[REDACTED]' suffix.
  if (!rawQuery.includes('&') && !rawQuery.includes('=')) {
    const decodedBare = decodeEncodedAuthorityUrl(rawQuery);
    if (decodedBare !== null) {
      return depth < 3 ? redactNetworkUrlInner(decodedBare, undefined, depth + 1) : redactDeepUrlFallback(decodedBare, depth);
    }
  } else {
    const firstAmp = rawQuery.indexOf('&');
    const firstEq = rawQuery.indexOf('=');
    if (firstAmp >= 0 && (firstEq === -1 || firstAmp < firstEq)) {
      const decodedBare = decodeEncodedAuthorityUrl(rawQuery.slice(0, firstAmp));
      if (decodedBare !== null) {
        const restQuery = rawQuery.slice(firstAmp + 1);
        const redactedBare =
          depth < 3 ? redactNetworkUrlInner(decodedBare, undefined, depth + 1) : redactDeepUrlFallback(decodedBare, depth);
        return `${redactedBare}&${redactLeafParamList(restQuery, Math.max(depth, 3))}`;
      }
    }
  }
  if (depth >= 3) {
    return redactLeafParamList(rawQuery, depth);
  }
  const params = new URLSearchParams(rawQuery);
  const rewritten: string[] = [];
  for (const [key, value] of params.entries()) {
    const safeKey = scrubParamKey(key, depth);
    if (isSensitiveParamKey(safeKey) || isSensitiveParamKey(key)) {
      rewritten.push(`${encodeURIComponent(safeKey)}=[REDACTED]`);
    } else if (value === '[REDACTED]' || value === '[REDACTED_API_KEY]') {
      rewritten.push(`${encodeURIComponent(safeKey)}=${value}`);
    } else {
      let scrubbedVal = value;
      if (ANY_SCHEME_AUTHORITY_PATTERN.test(scrubbedVal) || (scrubbedVal.includes('?') && scrubbedVal.includes('='))) {
        scrubbedVal = redactNetworkUrlInner(scrubbedVal, undefined, depth + 1);
      }
      scrubbedVal = redactNetworkText(scrubbedVal, depth + 1);
      rewritten.push(`${encodeURIComponent(safeKey)}=${scrubbedVal === '[REDACTED]' ? '[REDACTED]' : encodeURIComponent(scrubbedVal)}`);
    }
  }
  return rewritten.join('&');
}

function redactHashFragment(hash: string, depth = 0): string {
  if (!hash || hash.length <= 1) {
    return hash;
  }
  const body = hash.slice(1);
  // Full or authority-prefixed URL inside fragment (e.g. #https://u:p@host/a=b?token=x):
  // delegate directly so '=' in the URL path is never misparsed as a form parameter key.
  if (HASH_URL_AUTHORITY_PREFIX_PATTERN.test(body)) {
    return depth < 3 ? `#${redactNetworkUrlInner(body, undefined, depth + 1)}` : `#${redactDeepUrlFallback(body, depth)}`;
  }
  const decodedHashUrl = decodeEncodedAuthorityUrl(body);
  if (decodedHashUrl !== null) {
    return depth < 3
      ? `#${redactNetworkUrlInner(decodedHashUrl, undefined, depth + 1)}`
      : `#${redactDeepUrlFallback(decodedHashUrl, depth)}`;
  }
  const queryIdx = body.indexOf('?');
  const eqIdx = body.indexOf('=');
  // Hash-router query form ONLY when '?' precedes any '=' (e.g. #/callback?access_token=abc&page=2).
  // When '=' precedes '?' (e.g. #api-key=X&redirect=https://u:p@host/?x=1), redact the full parameter list.
  if (queryIdx >= 0 && (eqIdx === -1 || queryIdx < eqIdx)) {
    const prefix = redactNetworkText(body.slice(0, queryIdx), depth);
    const queryPart = body.slice(queryIdx + 1);
    return `#${prefix}?${redactParamList(queryPart, depth)}`;
  }
  // OAuth implicit fragment form: #access_token=xyz&state=123
  if (eqIdx >= 0) {
    return `#${redactParamList(body, depth)}`;
  }
  // Non-key/value hash fragment (e.g. #Bearer%20SECRET, #ya29.xxx)
  return `#${redactNetworkText(body, depth)}`;
}

function redactNetworkUrlInner(rawUrl: string, baseHref: string | undefined, depth: number): string {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    return '';
  }

  let candidate = trimmed;
  // Do not resolve scheme-less '://...' against baseHref (WHATWG URL treats it as a relative path '/://...').
  if (baseHref && !trimmed.startsWith('://')) {
    try {
      candidate = new URL(trimmed, baseHref).href;
    } catch {
      // Keep raw string for fallback scrubbing below.
    }
  }

  let output = candidate;
  try {
    const parsed = new URL(candidate);
    const hasUserinfo = Boolean(parsed.username || parsed.password);
    const hasAuthority = hasUserinfo || Boolean(parsed.host) || parsed.href.startsWith(`${parsed.protocol}//`);
    const rawSearch = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
    const redactedSearch = rawSearch ? `?${redactParamList(rawSearch, depth)}` : '';
    const redactedHash = redactHashFragment(parsed.hash, depth);

    if (hasAuthority) {
      const userinfo = hasUserinfo ? '[REDACTED]@' : '';
      const scrubbedPath = parsed.pathname.replace(PATH_EMBEDDED_USERINFO_PATTERN, '$1[REDACTED]@');
      output = `${parsed.protocol}//${userinfo}${parsed.host}${scrubbedPath}${redactedSearch}${redactedHash}`;
    } else if (rawSearch || parsed.hash) {
      const scrubbedPath = parsed.pathname
        .replace(RAW_USERINFO_PATTERN, '$1[REDACTED]@')
        .replace(PATH_EMBEDDED_USERINFO_PATTERN, '$1[REDACTED]@');
      output = `${parsed.protocol}${scrubbedPath}${redactedSearch}${redactedHash}`;
    } else {
      output = parsed.href.replace(RAW_USERINFO_PATTERN, '$1[REDACTED]@').replace(PATH_EMBEDDED_USERINFO_PATTERN, '$1[REDACTED]@');
    }
  } catch {
    const scrubbedUserinfo = candidate
      .replace(RAW_USERINFO_PATTERN, '$1[REDACTED]@')
      .replace(PATH_EMBEDDED_USERINFO_PATTERN, '$1[REDACTED]@');
    const hashIdx = scrubbedUserinfo.indexOf('#');
    let beforeHash = hashIdx >= 0 ? scrubbedUserinfo.slice(0, hashIdx) : scrubbedUserinfo;
    const rawHash = hashIdx >= 0 ? scrubbedUserinfo.slice(hashIdx) : '';
    const queryIdx = beforeHash.indexOf('?');
    if (queryIdx >= 0) {
      const pathPart = beforeHash.slice(0, queryIdx);
      const queryPart = beforeHash.slice(queryIdx + 1);
      beforeHash = `${pathPart}?${redactParamList(queryPart, depth)}`;
    }
    const redactedHash = rawHash ? redactHashFragment(rawHash, depth) : '';
    output = `${beforeHash}${redactedHash}`.replace(FALLBACK_SECRET_PARAM_PATTERN, '$1[REDACTED]');
  }

  const bearerRedacted = output.replace(ENCODED_BEARER_PATTERN, '$1[REDACTED]');
  const oauthRedacted = bearerRedacted.replace(GOOGLE_OAUTH_BEARER_PATTERN, '[REDACTED]');
  return redactSecrets(oauthRedacted, [], { scrubPatterns: true });
}

export function redactNetworkUrl(rawUrl: string, baseHref?: string): string {
  return redactNetworkUrlInner(rawUrl, baseHref, 0);
}

/**
 * A ring-buffer record. The page's request path stores the raw URL and a capped raw body slice; both are redacted
 * the first time the entry is read and only redacted copies ever leave the buffer.
 */
export interface StoredNetworkEntry extends NetworkLogEntry {
  pendingUrl?: { raw: string; baseHref: string | undefined };
  pendingBody?: string;
}

export type NetworkRingInput = Omit<NetworkLogEntry, 'id'> & Pick<StoredNetworkEntry, 'pendingUrl' | 'pendingBody'>;

function materializeEntry(item: StoredNetworkEntry, includeBodies: boolean): void {
  if (item.pendingUrl) {
    item.url = redactNetworkUrl(item.pendingUrl.raw, item.pendingUrl.baseHref);
    item.pendingUrl = undefined;
  }
  if (includeBodies && item.pendingBody !== undefined) {
    const preview = buildPreview(item.pendingBody);
    if (preview) {
      item.responsePreview = preview;
    }
    item.pendingBody = undefined;
  }
}

export interface NetworkRingBuffer {
  readonly maxEntries: number;
  push(entry: NetworkRingInput): StoredNetworkEntry;
  query(options?: NetworkLogQuery): NetworkLogEntry[];
  clear(): number;
  size(): number;
}

export function createNetworkRingBuffer(maxEntries = NETWORK_LOG_MAX_ENTRIES): NetworkRingBuffer {
  const safeMax = typeof maxEntries === 'number' && Number.isFinite(maxEntries) ? maxEntries : NETWORK_LOG_MAX_ENTRIES;
  const limitMax = Math.max(1, Math.floor(safeMax));
  const buffer: StoredNetworkEntry[] = [];
  let nextId = 1;

  return {
    maxEntries: limitMax,

    push(entry: NetworkRingInput): StoredNetworkEntry {
      const stored: StoredNetworkEntry = {
        ...entry,
        id: nextId
      };
      nextId += 1;
      if (buffer.length >= limitMax) {
        buffer.shift();
      }
      buffer.push(stored);
      return stored;
    },

    query(options: NetworkLogQuery = {}): NetworkLogEntry[] {
      const rawLimit = typeof options.limit === 'number' && Number.isFinite(options.limit) ? options.limit : NETWORK_LOG_DEFAULT_LIMIT;
      const limit = Math.max(1, Math.min(limitMax, Math.floor(rawLimit)));
      const filterText = (options.urlFilter ?? options.urlPattern ?? '').trim().toLowerCase();
      const methodFilter = options.method?.trim().toUpperCase();
      const since =
        typeof options.sinceTimestamp === 'number' && Number.isFinite(options.sinceTimestamp) ? options.sinceTimestamp : undefined;
      const includeBodies = options.includeBodies === true;

      const results: NetworkLogEntry[] = [];
      for (let i = buffer.length - 1; i >= 0 && results.length < limit; i -= 1) {
        const item = buffer[i];
        if (!item) {
          continue;
        }
        materializeEntry(item, includeBodies);
        if (filterText && !item.url.toLowerCase().includes(filterText)) {
          continue;
        }
        if (methodFilter && item.method !== methodFilter) {
          continue;
        }
        if (since !== undefined && item.timestamp < since) {
          continue;
        }
        const copy: NetworkLogEntry = {
          id: item.id,
          kind: item.kind,
          method: item.method,
          url: item.url,
          status: item.status,
          ok: item.ok,
          durationMs: item.durationMs,
          contentType: item.contentType,
          sizeBytes: item.sizeBytes,
          timestamp: item.timestamp,
          ...(item.isoTimestamp ? { isoTimestamp: item.isoTimestamp } : {}),
          ...(item.error ? { error: item.error } : {}),
          ...(includeBodies && item.responsePreview ? { responsePreview: item.responsePreview } : {})
        };
        results.push(copy);
      }

      return results;
    },

    clear(): number {
      const count = buffer.length;
      buffer.length = 0;
      return count;
    },

    size(): number {
      return buffer.length;
    }
  };
}

export interface XhrLike {
  open(method: string, url: string | URL, async?: boolean, username?: string | null, password?: string | null): void;
  send(body?: Document | XMLHttpRequestBodyInit | null): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  getResponseHeader(name: string): string | null;
  status?: number;
  responseType?: string;
  responseText?: string;
  response?: unknown;
}

export interface NetworkHookWindowLike {
  location?: { href?: string };
  document?: EventTarget | null;
  fetch?: typeof fetch;
  XMLHttpRequest?: {
    prototype: XhrLike;
  };
  CustomEvent?: typeof CustomEvent;
  URL?: typeof URL;
  TextEncoder?: typeof TextEncoder;
  TextDecoder?: typeof TextDecoder;
  performance?: { now?: () => number };
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => void;
  dispatchEvent?: (event: Event) => boolean;
}

export interface NetworkHookHandle {
  readonly isDisposed: boolean;
  getEntries(options?: NetworkLogQuery): NetworkLogEntry[];
  clear(): number;
  getPageErrorCount(): number;
  dispose(): void;
}

type NetworkBridgeRequestEnvelope =
  | {
      v: 1;
      requestId: string;
      op: 'get';
      urlFilter?: string;
      urlPattern?: string;
      method?: string;
      sinceTimestamp?: number;
      limit?: number;
      includeBodies?: boolean;
      clear?: boolean;
    }
  | { v: 1; requestId: string; op: 'clear' }
  | { v: 1; requestId: string; op: 'errorCount' };

type NetworkBridgeResponseEnvelope =
  | { v: 1; requestId: string; ok: true; op: 'get'; entries: NetworkLogEntry[] }
  | { v: 1; requestId: string; ok: true; op: 'clear'; cleared: number }
  | { v: 1; requestId: string; ok: true; op: 'errorCount'; count: number };

const INSTALLED_HOOKS = new WeakMap<object, NetworkHookHandle>();
const NETWORK_HOOK_INSTALLED_SYMBOL = Symbol.for('wukongmind.networkHook.v1');

// Streaming formats are never cloned: teeing a long-lived stream would buffer it for the page.
const STREAMING_CONTENT_TYPE_MARKERS = ['text/event-stream', 'ndjson', 'jsonl', 'json-seq', 'multipart/'] as const;

function isStreamingContentType(lower: string): boolean {
  return STREAMING_CONTENT_TYPE_MARKERS.some(marker => lower.includes(marker));
}

function isTextualContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  if (!lower || isStreamingContentType(lower)) {
    return false;
  }
  return (
    lower.startsWith('text/')
    || lower.includes('application/json')
    || lower.includes('+json')
    || lower.includes('application/xml')
    || lower.includes('+xml')
    || lower.includes('application/javascript')
    || lower.includes('application/x-www-form-urlencoded')
  );
}

function parseContentLength(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function buildPreview(text: string): string {
  return redactNetworkText(text.slice(0, NETWORK_LOG_PREVIEW_SCAN_CHARS)).slice(0, NETWORK_LOG_MAX_PREVIEW_CHARS);
}

/** Whether a fetch response is worth teeing for a size/preview estimate. */
function shouldInspectFetchBody(response: Response, contentType: string, headerLength: number | null): boolean {
  if (!isTextualContentType(contentType)) {
    return false;
  }
  if (response.type === 'opaque' || response.type === 'opaqueredirect') {
    return false;
  }
  if (response.body === null) {
    return false;
  }
  return headerLength === null || (headerLength > 0 && headerLength <= NETWORK_LOG_CLONE_SKIP_BYTES);
}

function formatCaughtError(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? 'Request failed');
  return redactNetworkText(raw).slice(0, 300);
}

function extractFetchUrlAndMethod(input: RequestInfo | URL, init?: RequestInit): { rawUrl: string; method: string } {
  let rawUrl = '';
  let requestMethod = '';
  if (typeof input === 'string') {
    rawUrl = input;
  } else if (input instanceof URL) {
    rawUrl = input.href;
  } else if (typeof input === 'object' && input !== null) {
    const req = input as { url?: unknown; method?: unknown };
    if (typeof req.url === 'string') {
      rawUrl = req.url;
    }
    if (typeof req.method === 'string') {
      requestMethod = req.method;
    }
  }
  const method = (init?.method || requestMethod || 'GET').trim().toUpperCase() || 'GET';
  return { rawUrl, method };
}

/**
 * The first `maxChars` characters of `JSON.stringify(value)` for JSON-parsed values, without serializing the rest.
 * Stops walking as soon as the cap is reached.
 */
export function boundedJsonPrefix(value: unknown, maxChars: number, stringify: typeof JSON.stringify = JSON.stringify): string {
  const parts: string[] = [];
  let length = 0;
  const emit = (text: string): boolean => {
    parts.push(text);
    length += text.length;
    return length < maxChars;
  };
  // A string longer than the cap is cut first: its closing quote would fall past the cap anyway.
  const quote = (text: string): string => stringify(text.length > maxChars ? text.slice(0, maxChars) : text);
  const isSkipped = (v: unknown): boolean => v === undefined || typeof v === 'function' || typeof v === 'symbol';
  const walk = (v: unknown): boolean => {
    if (typeof v === 'string') {
      return emit(quote(v));
    }
    if (v === null || typeof v !== 'object' || typeof (v as { toJSON?: unknown }).toJSON === 'function') {
      return emit(stringify(v) ?? 'null');
    }
    if (Array.isArray(v)) {
      if (!emit('[')) {
        return false;
      }
      for (let i = 0; i < v.length; i += 1) {
        if ((i > 0 && !emit(',')) || !(isSkipped(v[i]) ? emit('null') : walk(v[i]))) {
          return false;
        }
      }
      return emit(']');
    }
    if (!emit('{')) {
      return false;
    }
    let first = true;
    for (const key of Object.keys(v)) {
      const child = (v as Record<string, unknown>)[key];
      if (isSkipped(child)) {
        continue;
      }
      if (!emit(`${first ? '' : ','}${quote(key)}:`) || !walk(child)) {
        return false;
      }
      first = false;
    }
    return emit('}');
  };
  walk(value);
  const joined = parts.join('');
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}

async function readBoundedClonePreview(
  response: Response,
  DecoderCtor: typeof TextDecoder
): Promise<{ sizeBytes: number; text: string } | null> {
  if (typeof response.clone !== 'function') {
    return null;
  }
  let cloned: Response;
  try {
    cloned = response.clone();
  } catch {
    return null;
  }
  const body = cloned.body;
  if (!body || typeof body.getReader !== 'function') {
    return null;
  }
  const reader = body.getReader();
  const decoder = new DecoderCtor('utf-8');
  let totalBytes = 0;
  let text = '';
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    void (async () => {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation errors on timeout.
      }
    })();
  }, NETWORK_LOG_CLONE_TIMEOUT_MS);

  try {
    while (!timedOut && totalBytes < NETWORK_LOG_CLONE_MAX_BYTES) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      const value = chunk.value;
      if (value instanceof Uint8Array) {
        const remaining = NETWORK_LOG_CLONE_MAX_BYTES - totalBytes;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        totalBytes += slice.byteLength;
        if (text.length < NETWORK_LOG_PREVIEW_SCAN_CHARS) {
          text += decoder.decode(slice, { stream: true });
        }
      }
    }
    if (text.length < NETWORK_LOG_PREVIEW_SCAN_CHARS) {
      text += decoder.decode();
    }
    try {
      await reader.cancel();
    } catch {
      // Ignore already-closed stream cancellation.
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }

  return { sizeBytes: totalBytes, text: text.slice(0, NETWORK_LOG_PREVIEW_SCAN_CHARS) };
}

interface XhrMeta {
  method: string;
  rawUrl: string;
  attached: boolean;
  startedAt: number;
  recorded: boolean;
  failureReason: string;
}

export function installNetworkHook(win: NetworkHookWindowLike = globalThis as unknown as NetworkHookWindowLike): NetworkHookHandle {
  const existing = INSTALLED_HOOKS.get(win);
  if (existing && !existing.isDisposed) {
    return existing;
  }

  // Cross-IIFE idempotency guard: non-enumerable boolean sentinel prevents double-wrapping across separate executeScript runs
  // without exposing the handle or ring buffer to MAIN-world page scripts.
  if (
    Object.hasOwn(win, NETWORK_HOOK_INSTALLED_SYMBOL)
    && (win as unknown as Record<symbol, unknown>)[NETWORK_HOOK_INSTALLED_SYMBOL] === true
  ) {
    return {
      isDisposed: false,
      getEntries: () => [],
      clear: () => 0,
      getPageErrorCount: () => 0,
      dispose: () => {}
    };
  }

  // Capture native intrinsics before any page script can tamper with them.
  const nativeJsonStringify = JSON.stringify;
  const nativeJsonParse = JSON.parse;
  const NativeCustomEvent = win.CustomEvent ?? CustomEvent;
  const NativeTextDecoder = win.TextDecoder ?? TextDecoder;
  const perfNow = typeof win.performance?.now === 'function' ? win.performance.now.bind(win.performance) : () => Date.now();
  const getBaseHref = (): string | undefined => (typeof win.location?.href === 'string' ? win.location.href : undefined);
  // Redaction waits until network_log reads the entry; the base href is captured now because the page may navigate.
  const captureUrl = (rawUrl: string): Pick<NetworkRingInput, 'url' | 'pendingUrl'> =>
    rawUrl.length > NETWORK_LOG_RAW_URL_MAX_CHARS
      ? { url: redactNetworkUrl(rawUrl, getBaseHref()) }
      : { url: '', pendingUrl: { raw: rawUrl, baseHref: getBaseHref() } };
  // A slice of a large page string can keep the whole string alive; a JSON round trip stores an independent copy.
  const capRawBody = (text: string): string =>
    text.length > NETWORK_LOG_PREVIEW_SCAN_CHARS
      ? (nativeJsonParse(nativeJsonStringify(text.slice(0, NETWORK_LOG_PREVIEW_SCAN_CHARS))) as string)
      : text;

  const ring = createNetworkRingBuffer(NETWORK_LOG_MAX_ENTRIES);
  let pageErrorCount = 0;
  let disposed = false;

  const originalFetch = typeof win.fetch === 'function' ? win.fetch : undefined;
  let wrappedFetch: typeof fetch | undefined;

  if (originalFetch) {
    wrappedFetch = async function wukongWrappedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const { rawUrl, method } = extractFetchUrlAndMethod(input, init);
      const capturedUrl = captureUrl(rawUrl);
      const startedPerf = perfNow();
      const timestamp = Date.now();

      try {
        const response = await originalFetch.call(win, input, init);
        const durationMs = Math.max(0, Math.round(perfNow() - startedPerf));
        const contentType = response.headers?.get?.('content-type') ?? '';
        const headerLength = parseContentLength(response.headers?.get?.('content-length'));
        const entry = ring.push({
          kind: 'fetch',
          method,
          ...capturedUrl,
          status: response.status,
          ok: response.ok,
          durationMs,
          contentType,
          sizeBytes: headerLength ?? 0,
          timestamp,
          isoTimestamp: new Date(timestamp).toISOString()
        });

        // Estimate size/preview asynchronously from a bounded clone without consuming the caller's stream.
        // Non-textual, opaque, streaming, empty and very large bodies are never teed.
        if (shouldInspectFetchBody(response, contentType, headerLength)) {
          void (async () => {
            const inspected = await readBoundedClonePreview(response, NativeTextDecoder);
            if (!inspected) {
              return;
            }
            if (headerLength === null && inspected.sizeBytes > 0) {
              entry.sizeBytes = inspected.sizeBytes;
            }
            if (inspected.text) {
              entry.pendingBody = capRawBody(inspected.text);
            }
          })();
        }

        return response;
      } catch (error) {
        const durationMs = Math.max(0, Math.round(perfNow() - startedPerf));
        ring.push({
          kind: 'fetch',
          method,
          ...capturedUrl,
          status: 0,
          ok: false,
          durationMs,
          contentType: '',
          sizeBytes: 0,
          timestamp,
          isoTimestamp: new Date(timestamp).toISOString(),
          error: formatCaughtError(error)
        });
        throw error;
      }
    };
    win.fetch = wrappedFetch;
  }

  const xhrProto = win.XMLHttpRequest?.prototype;
  const originalXhrOpen = xhrProto?.open;
  const originalXhrSend = xhrProto?.send;
  let wrappedXhrOpen: XhrLike['open'] | undefined;
  let wrappedXhrSend: XhrLike['send'] | undefined;

  if (xhrProto && originalXhrOpen && originalXhrSend) {
    const xhrMetaMap = new WeakMap<object, XhrMeta>();

    const recordXhr = (xhr: XhrLike, meta: XhrMeta): void => {
      if (meta.recorded) {
        return;
      }
      meta.recorded = true;
      const durationMs = Math.max(0, Math.round(perfNow() - meta.startedAt));
      const timestamp = Date.now();
      const status = typeof xhr.status === 'number' && Number.isFinite(xhr.status) ? xhr.status : 0;
      const ok = status >= 200 && status < 300;
      let contentType = '';
      let headerSize: number | null = null;
      try {
        contentType = xhr.getResponseHeader('content-type') ?? '';
        headerSize = parseContentLength(xhr.getResponseHeader('content-length'));
      } catch {
        // Ignore XHR header errors in UNSENT/OPENED states.
      }

      let sizeBytes = headerSize ?? 0;
      let pendingBody: string | undefined;

      try {
        const rType = xhr.responseType ?? '';
        if (rType === '' || rType === 'text') {
          // Only a capped slice is kept; without Content-Length the size is the character count, never a full encode.
          const text = typeof xhr.responseText === 'string' ? xhr.responseText : '';
          if (headerSize === null && text) {
            sizeBytes = text.length;
          }
          if (text && (isTextualContentType(contentType) || !contentType)) {
            pendingBody = capRawBody(text);
          }
        } else if (
          rType === 'json'
          && xhr.response !== undefined
          && xhr.response !== null
          && (headerSize === null || headerSize <= NETWORK_LOG_CLONE_SKIP_BYTES)
        ) {
          // Without Content-Length, a JSON body longer than the cap reports the capped length as a lower bound.
          const serialized = boundedJsonPrefix(xhr.response, NETWORK_LOG_PREVIEW_SCAN_CHARS, nativeJsonStringify);
          if (headerSize === null) {
            sizeBytes = serialized.length;
          }
          pendingBody = serialized;
        } else if (rType === 'arraybuffer' && xhr.response instanceof ArrayBuffer) {
          if (headerSize === null) {
            sizeBytes = xhr.response.byteLength;
          }
        } else if (rType === 'blob' && typeof xhr.response === 'object' && xhr.response !== null && 'size' in xhr.response) {
          const blobSize = (xhr.response as { size?: unknown }).size;
          if (headerSize === null && typeof blobSize === 'number' && Number.isFinite(blobSize)) {
            sizeBytes = blobSize;
          }
        }
      } catch {
        // Never let InvalidStateError from inspecting responseText/response propagate to page code.
      }

      ring.push({
        kind: 'xhr',
        method: meta.method,
        ...captureUrl(meta.rawUrl),
        status,
        ok,
        durationMs,
        contentType,
        sizeBytes,
        timestamp,
        isoTimestamp: new Date(timestamp).toISOString(),
        ...(meta.failureReason ? { error: meta.failureReason } : {}),
        ...(pendingBody !== undefined ? { pendingBody } : {})
      });
    };

    wrappedXhrOpen = function wukongWrappedXhrOpen(
      this: XhrLike,
      methodArg: string,
      urlArg: string | URL,
      asyncArg?: boolean,
      usernameArg?: string | null,
      passwordArg?: string | null
    ): void {
      const method = typeof methodArg === 'string' ? methodArg.trim().toUpperCase() || 'GET' : 'GET';
      const rawUrl = typeof urlArg === 'string' ? urlArg : urlArg instanceof URL ? urlArg.href : '';
      let meta = xhrMetaMap.get(this);
      if (!meta) {
        meta = { method, rawUrl, attached: false, startedAt: 0, recorded: false, failureReason: '' };
        xhrMetaMap.set(this, meta);
      } else {
        meta.method = method;
        meta.rawUrl = rawUrl;
        meta.recorded = false;
        meta.failureReason = '';
      }
      if (asyncArg === undefined) {
        originalXhrOpen.call(this, methodArg, urlArg);
      } else {
        originalXhrOpen.call(this, methodArg, urlArg, asyncArg, usernameArg, passwordArg);
      }
    };

    wrappedXhrSend = function wukongWrappedXhrSend(this: XhrLike, body?: Document | XMLHttpRequestBodyInit | null): void {
      let meta = xhrMetaMap.get(this);
      if (!meta) {
        meta = { method: 'GET', rawUrl: '', attached: false, startedAt: perfNow(), recorded: false, failureReason: '' };
        xhrMetaMap.set(this, meta);
      } else {
        meta.startedAt = perfNow();
        meta.recorded = false;
        meta.failureReason = '';
      }

      if (!meta.attached && typeof this.addEventListener === 'function') {
        meta.attached = true;
        this.addEventListener('error', () => {
          const current = xhrMetaMap.get(this);
          if (current && !current.failureReason) {
            current.failureReason = 'Network error';
          }
        });
        this.addEventListener('abort', () => {
          const current = xhrMetaMap.get(this);
          if (current && !current.failureReason) {
            current.failureReason = 'Request aborted';
          }
        });
        this.addEventListener('timeout', () => {
          const current = xhrMetaMap.get(this);
          if (current && !current.failureReason) {
            current.failureReason = 'Request timed out';
          }
        });
        this.addEventListener('loadend', () => {
          const current = xhrMetaMap.get(this);
          if (current) {
            recordXhr(this, current);
          }
        });
      }

      originalXhrSend.call(this, body);
    };

    xhrProto.open = wrappedXhrOpen;
    xhrProto.send = wrappedXhrSend;
  }

  // Non-capturing error & unhandledrejection listeners for PageStateSnapshot.pageErrorCount.
  const onPageError = (): void => {
    pageErrorCount += 1;
  };
  const onUnhandledRejection = (): void => {
    pageErrorCount += 1;
  };
  win.addEventListener('error', onPageError, false);
  win.addEventListener('unhandledrejection', onUnhandledRejection, false);

  // JSON-string CustomEvent bridge for ISOLATED-world page-bridge queries.
  const eventTarget: EventTarget = win.document ?? (win as unknown as EventTarget);
  const onBridgeRequest = (event: Event): void => {
    if (disposed) {
      return;
    }
    const detail = (event as CustomEvent<unknown>).detail;
    if (typeof detail !== 'string') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = nativeJsonParse(detail);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return;
    }
    const req = parsed as Partial<NetworkBridgeRequestEnvelope>;
    if (req.v !== 1 || typeof req.requestId !== 'string' || !req.requestId) {
      return;
    }

    let responsePayload: NetworkBridgeResponseEnvelope | null = null;
    if (req.op === 'get') {
      const entries = ring.query({
        urlFilter: typeof req.urlFilter === 'string' ? req.urlFilter : undefined,
        urlPattern: typeof req.urlPattern === 'string' ? req.urlPattern : undefined,
        method: typeof req.method === 'string' ? req.method : undefined,
        sinceTimestamp: typeof req.sinceTimestamp === 'number' ? req.sinceTimestamp : undefined,
        limit: typeof req.limit === 'number' ? req.limit : undefined,
        includeBodies: req.includeBodies === true
      });
      if (req.clear === true) {
        ring.clear();
      }
      responsePayload = { v: 1, requestId: req.requestId, ok: true, op: 'get', entries };
    } else if (req.op === 'clear') {
      responsePayload = { v: 1, requestId: req.requestId, ok: true, op: 'clear', cleared: ring.clear() };
    } else if (req.op === 'errorCount') {
      responsePayload = { v: 1, requestId: req.requestId, ok: true, op: 'errorCount', count: pageErrorCount };
    }

    if (!responsePayload) {
      return;
    }

    eventTarget.dispatchEvent(
      new NativeCustomEvent(NETWORK_BRIDGE_RES_EVENT, {
        detail: nativeJsonStringify(responsePayload)
      })
    );
  };

  eventTarget.addEventListener(NETWORK_BRIDGE_REQ_EVENT, onBridgeRequest);

  const handle: NetworkHookHandle = {
    get isDisposed(): boolean {
      return disposed;
    },
    getEntries(options?: NetworkLogQuery): NetworkLogEntry[] {
      return ring.query(options);
    },
    clear(): number {
      return ring.clear();
    },
    getPageErrorCount(): number {
      return pageErrorCount;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (originalFetch && win.fetch === wrappedFetch) {
        win.fetch = originalFetch;
      }
      if (xhrProto && originalXhrOpen && xhrProto.open === wrappedXhrOpen) {
        xhrProto.open = originalXhrOpen;
      }
      if (xhrProto && originalXhrSend && xhrProto.send === wrappedXhrSend) {
        xhrProto.send = originalXhrSend;
      }
      win.removeEventListener('error', onPageError, false);
      win.removeEventListener('unhandledrejection', onUnhandledRejection, false);
      eventTarget.removeEventListener(NETWORK_BRIDGE_REQ_EVENT, onBridgeRequest);
      INSTALLED_HOOKS.delete(win);
      Reflect.deleteProperty(win, NETWORK_HOOK_INSTALLED_SYMBOL);
    }
  };

  Object.defineProperty(win, NETWORK_HOOK_INSTALLED_SYMBOL, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: true
  });
  INSTALLED_HOOKS.set(win, handle);
  return handle;
}

// --- ISOLATED-world defensive bridge query client (validates every field, strips prototype keys, re-redacts URLs) ---

let bridgeNonceCounter = 0;

function createBridgeNonce(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  bridgeNonceCounter += 1;
  return `wk_${Date.now()}_${bridgeNonceCounter}`;
}

function sanitizeIncomingNetworkEntry(raw: unknown, baseHref?: string): NetworkLogEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = Object.hasOwn(rec, 'id') && typeof rec.id === 'number' && Number.isFinite(rec.id) ? rec.id : null;
  const kind = Object.hasOwn(rec, 'kind') && (rec.kind === 'fetch' || rec.kind === 'xhr') ? rec.kind : null;
  const method = Object.hasOwn(rec, 'method') && typeof rec.method === 'string' ? rec.method.slice(0, 24).toUpperCase() : null;
  const rawUrl = Object.hasOwn(rec, 'url') && typeof rec.url === 'string' ? rec.url : null;
  const status = Object.hasOwn(rec, 'status') && typeof rec.status === 'number' && Number.isFinite(rec.status) ? rec.status : 0;
  const ok = Object.hasOwn(rec, 'ok') && typeof rec.ok === 'boolean' ? rec.ok : status >= 200 && status < 300;
  const durationMs =
    Object.hasOwn(rec, 'durationMs') && typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs)
      ? Math.max(0, Math.round(rec.durationMs))
      : 0;
  const contentType = Object.hasOwn(rec, 'contentType') && typeof rec.contentType === 'string' ? rec.contentType.slice(0, 200) : '';
  const sizeBytes =
    Object.hasOwn(rec, 'sizeBytes') && typeof rec.sizeBytes === 'number' && Number.isFinite(rec.sizeBytes)
      ? Math.max(0, Math.round(rec.sizeBytes))
      : 0;
  const timestamp =
    Object.hasOwn(rec, 'timestamp') && typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp) ? rec.timestamp : Date.now();

  if (id === null || kind === null || method === null || rawUrl === null) {
    return null;
  }

  const entry: NetworkLogEntry = {
    id,
    kind,
    method,
    url: redactNetworkUrl(rawUrl, baseHref),
    status,
    ok,
    durationMs,
    contentType,
    sizeBytes,
    timestamp
  };

  if (Object.hasOwn(rec, 'isoTimestamp') && typeof rec.isoTimestamp === 'string') {
    entry.isoTimestamp = rec.isoTimestamp.slice(0, 64);
  }
  if (Object.hasOwn(rec, 'error') && typeof rec.error === 'string') {
    entry.error = redactNetworkText(rec.error).slice(0, 300);
  }
  if (Object.hasOwn(rec, 'responsePreview') && typeof rec.responsePreview === 'string') {
    entry.responsePreview = redactNetworkText(rec.responsePreview).slice(0, NETWORK_LOG_MAX_PREVIEW_CHARS);
  }

  return entry;
}

function sendBridgeCommand(
  target: EventTarget,
  payload: NetworkBridgeRequestEnvelope,
  CustomEventCtor: typeof CustomEvent = CustomEvent
): unknown | null {
  let received: unknown | null = null;
  const onResponse = (event: Event): void => {
    if (received !== null) {
      return;
    }
    const detail = (event as CustomEvent<unknown>).detail;
    if (typeof detail !== 'string') {
      return;
    }
    try {
      const parsed = JSON.parse(detail) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return;
      }
      const rec = parsed as Record<string, unknown>;
      if (
        Object.hasOwn(rec, 'v')
        && rec.v === 1
        && Object.hasOwn(rec, 'requestId')
        && rec.requestId === payload.requestId
        && Object.hasOwn(rec, 'ok')
        && rec.ok === true
        && Object.hasOwn(rec, 'op')
        && rec.op === payload.op
      ) {
        received = rec;
      }
    } catch {
      // Ignore malformed responses from hostile page scripts.
    }
  };

  target.addEventListener(NETWORK_BRIDGE_RES_EVENT, onResponse);
  try {
    target.dispatchEvent(
      new CustomEventCtor(NETWORK_BRIDGE_REQ_EVENT, {
        detail: JSON.stringify(payload)
      })
    );
  } finally {
    target.removeEventListener(NETWORK_BRIDGE_RES_EVENT, onResponse);
  }

  return received;
}

export function queryNetworkLogFromBridge(
  doc: Document,
  options: NetworkLogQuery = {}
): { entries: NetworkLogEntry[]; available: boolean } {
  const win = doc.defaultView;
  const EventCtor = win?.CustomEvent ?? CustomEvent;
  const baseHref = win?.location?.href;
  const requestId = createBridgeNonce();
  const raw = sendBridgeCommand(
    doc,
    {
      v: 1,
      requestId,
      op: 'get',
      ...(options.urlFilter !== undefined ? { urlFilter: options.urlFilter } : {}),
      ...(options.urlPattern !== undefined ? { urlPattern: options.urlPattern } : {}),
      ...(options.method !== undefined ? { method: options.method } : {}),
      ...(options.sinceTimestamp !== undefined ? { sinceTimestamp: options.sinceTimestamp } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.includeBodies !== undefined ? { includeBodies: options.includeBodies } : {}),
      ...(options.clear !== undefined ? { clear: options.clear } : {})
    },
    EventCtor
  );

  if (!raw || typeof raw !== 'object') {
    return { entries: [], available: false };
  }
  const rec = raw as Record<string, unknown>;
  const rawEntries = Object.hasOwn(rec, 'entries') && Array.isArray(rec.entries) ? rec.entries : [];
  const sanitized: NetworkLogEntry[] = [];
  for (const item of rawEntries.slice(0, NETWORK_LOG_MAX_ENTRIES)) {
    const clean = sanitizeIncomingNetworkEntry(item, baseHref);
    if (clean) {
      sanitized.push(clean);
    }
  }
  return { entries: sanitized, available: true };
}

export function clearNetworkLogViaBridge(doc: Document): { cleared: number; available: boolean } {
  const EventCtor = doc.defaultView?.CustomEvent ?? CustomEvent;
  const raw = sendBridgeCommand(doc, { v: 1, requestId: createBridgeNonce(), op: 'clear' }, EventCtor);
  if (!raw || typeof raw !== 'object') {
    return { cleared: 0, available: false };
  }
  const rec = raw as Record<string, unknown>;
  const cleared = Object.hasOwn(rec, 'cleared') && typeof rec.cleared === 'number' && Number.isFinite(rec.cleared) ? rec.cleared : 0;
  return { cleared, available: true };
}

export function queryPageErrorCountFromBridge(doc: Document): number | null {
  const EventCtor = doc.defaultView?.CustomEvent ?? CustomEvent;
  const raw = sendBridgeCommand(doc, { v: 1, requestId: createBridgeNonce(), op: 'errorCount' }, EventCtor);
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (Object.hasOwn(rec, 'count') && typeof rec.count === 'number' && Number.isFinite(rec.count) && rec.count >= 0) {
    return Math.floor(rec.count);
  }
  return null;
}
