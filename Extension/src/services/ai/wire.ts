// Redacted, size-bounded wire exchange capture for Developer Mode.

import { redactAuditText, redactUrlQuerySecrets } from '@/shared/safety/audit';
import { skipRedactedValue, URL_SECRET_QUERY_KEYS } from '@/shared/safety/redaction-marker';
import { REDACTED_API_KEY_MARKER, redactSecrets } from '@/shared/tools/untrusted-content';
import type { AIWireExchange, ProviderCredentials, ProviderId } from '@/shared/types';

export const WIRE_LIMITS = Object.freeze({
  maxRequestBodyChars: 128_000,
  maxResponseBodyChars: 128_000,
  secretOverlapGuardChars: 1_024,
  maxHeaderValueChars: 1_000
} as const);

export interface WireRedactionOptions {
  knownSecrets?: readonly string[];
  maxRequestBodyChars?: number;
  maxResponseBodyChars?: number;
}

export type HeaderInput = Headers | Record<string, string> | ReadonlyArray<readonly [string, string]> | undefined;

const HEADER_DENYLIST = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'x-xsrf-token'
]);

const HEADER_SAFE_ALLOWLIST = new Set([
  'anthropic-version',
  'anthropic-beta',
  'anthropic-dangerous-direct-browser-access',
  'x-goog-api-client',
  'x-request-id',
  'content-type',
  'content-length',
  'accept',
  'accept-encoding',
  'user-agent',
  'http-referer',
  'x-title',
  'cache-control',
  'date',
  'server',
  'etag',
  'vary',
  'retry-after',
  'cf-ray',
  'openai-organization',
  'openai-project'
]);

const SAFE_HEADER_PREFIXES = ['x-ratelimit-', 'anthropic-ratelimit-'] as const;

const HEURISTIC_SECRET_HEADER_NAME =
  /(auth|token|secret|apikey|api[-_]?key|cookie|password|passwd|credential|session|signature|sig|(?:^|[-_])keys?(?:$|[-_]))/i;

const URL_VALUE_TAIL = String.raw`${skipRedactedValue(String.raw`[^&#\s"'<>]`)}([^&#\s"'<>]+)`;

export const EXTENDED_URL_SECRET_PARAM = new RegExp(
  String.raw`([?&#](?:api-key|x-api-key|x-goog-api-key|refresh_token|password|passwd|client_secret|session_token|oauth_token|jwt|sig|signature)=)${URL_VALUE_TAIL}`,
  'gi'
);

const ALL_URL_SECRET_PARAM = new RegExp(String.raw`([?&#](?:${URL_SECRET_QUERY_KEYS})=)${URL_VALUE_TAIL}`, 'gi');

const EMBEDDED_URL_PATTERN = /(https?:\/\/[^\s"'<>]+|wss?:\/\/[^\s"'<>]+)/gi;

const OAUTH_BEARER_TOKEN_PATTERN = /\bya29\.[A-Za-z0-9._-]{12,}/g;

const JSON_SECRET_FIELD_PATTERN =
  /"((?:api[_-]?key|x-(?:goog-)?api-key|authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|cookie|set-cookie|password|secret))"\s*:\s*"((?:\\[\s\S]|[^"\\])*)"/gi;

const UNCLOSED_JSON_SECRET_FIELD_PATTERN =
  /"((?:api[_-]?key|x-(?:goog-)?api-key|authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|cookie|set-cookie|password|secret))"\s*:\s*"(?:\\[\s\S]|[^"\\])*\\?$/i;

const REDACTION_MARKER_PATTERN = /\[REDACTED(?:_API_KEY|_COOKIE)?\]|\[cookie\]/g;

function isAllowlistedHeader(lowerName: string): boolean {
  if (HEADER_SAFE_ALLOWLIST.has(lowerName)) {
    return true;
  }
  return SAFE_HEADER_PREFIXES.some(prefix => lowerName.startsWith(prefix));
}

function scrubOAuthTokens(text: string): string {
  return text.replace(OAUTH_BEARER_TOKEN_PATTERN, REDACTED_API_KEY_MARKER);
}

function pushSecretVariants(target: string[], rawValue?: string): void {
  const trimmed = rawValue?.trim();
  if (!trimmed) {
    return;
  }
  target.push(trimmed);
  if (/^bearer\s+/i.test(trimmed)) {
    const stripped = trimmed.replace(/^bearer\s+/i, '').trim();
    if (stripped) {
      target.push(stripped);
    }
  }
}

export function expandKnownSecretsForUrl(knownSecrets: readonly string[]): string[] {
  if (knownSecrets.length === 0) {
    return [];
  }
  const expanded = new Set<string>();
  for (const secret of knownSecrets) {
    const trimmed = secret.trim();
    if (!trimmed) {
      continue;
    }
    const candidates = [trimmed];
    if (/^bearer\s+/i.test(trimmed)) {
      const stripped = trimmed.replace(/^bearer\s+/i, '').trim();
      if (stripped) {
        candidates.push(stripped);
      }
    }
    for (const candidate of candidates) {
      expanded.add(candidate);
      const encoded = encodeURIComponent(candidate);
      if (encoded !== candidate) {
        expanded.add(encoded);
        const lowerHex = encoded.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());
        if (lowerHex !== encoded) {
          expanded.add(lowerHex);
        }
      }
    }
  }
  return [...expanded];
}

export function collectCredentialSecrets(credentials?: ProviderCredentials, extraSecrets?: readonly string[]): string[] {
  const collected: string[] = [];
  pushSecretVariants(collected, credentials?.apiKey);
  pushSecretVariants(collected, credentials?.accessToken);
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      pushSecretVariants(collected, secret);
    }
  }
  return [...new Set(collected)];
}

export function redactWireUrl(rawUrl: string, knownSecrets: readonly string[] = []): string {
  if (!rawUrl) {
    return rawUrl;
  }
  const expandedSecrets = expandKnownSecretsForUrl(knownSecrets);
  let output = redactUrlQuerySecrets(rawUrl, expandedSecrets);
  output = output.replace(EXTENDED_URL_SECRET_PARAM, '$1[REDACTED]');
  output = scrubOAuthTokens(output);
  return output;
}

export function redactWireHeaders(headers: HeaderInput, knownSecrets: readonly string[] = []): Record<string, string> {
  if (!headers) {
    return {};
  }

  const merged = new Map<string, string>();
  const addEntry = (rawKey: string, rawValue: string): void => {
    const key = rawKey.trim().toLowerCase();
    if (!key) {
      return;
    }
    if (key === 'set-cookie') {
      merged.set(key, '[REDACTED]');
      return;
    }
    const existing = merged.get(key);
    merged.set(key, existing !== undefined ? `${existing}, ${rawValue}` : rawValue);
  };

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      addEntry(key, value);
    });
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      addEntry(key, value);
    }
  } else {
    for (const [key, value] of Object.entries(headers)) {
      addEntry(key, value);
    }
  }

  const expandedSecrets = expandKnownSecretsForUrl(knownSecrets);
  const entries: Array<[string, string]> = [];
  for (const [key, value] of merged.entries()) {
    if (HEADER_DENYLIST.has(key)) {
      entries.push([key, '[REDACTED]']);
      continue;
    }
    if (!isAllowlistedHeader(key) && HEURISTIC_SECRET_HEADER_NAME.test(key)) {
      entries.push([key, '[REDACTED]']);
      continue;
    }

    let scrubbed = value.replace(EMBEDDED_URL_PATTERN, url => redactWireUrl(url, knownSecrets));
    scrubbed = scrubbed.replace(ALL_URL_SECRET_PARAM, '$1[REDACTED]');
    scrubbed = redactSecrets(scrubbed, expandedSecrets, { scrubPatterns: true });
    scrubbed = scrubOAuthTokens(scrubbed);
    if (scrubbed.length > WIRE_LIMITS.maxHeaderValueChars) {
      scrubbed = `${scrubbed.slice(0, WIRE_LIMITS.maxHeaderValueChars)}...`;
    }
    entries.push([key, scrubbed]);
  }

  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

function redactWireText(text: string, knownSecrets: readonly string[] = []): string {
  if (!text) {
    return text;
  }
  const expandedSecrets = expandKnownSecretsForUrl(knownSecrets);
  // Every body path redacts the whole text before slicing it, so no thinking value is cut in half first.
  let output = redactAuditText(scrubThinkingFromWireBody(text), { secrets: expandedSecrets });
  output = output.replace(EXTENDED_URL_SECRET_PARAM, '$1[REDACTED]');
  output = scrubOAuthTokens(output);
  output = output.replace(JSON_SECRET_FIELD_PATTERN, '"$1":"[REDACTED]"');
  return output;
}

// JSON string values hold no raw newline, so a value cut off at capture ends at the input end or at the truncation note.
const CLOSED_VALUE = String.raw`"((?:[^"\\\n]|\\.)*)"`;
const CUT_VALUE = String.raw`"((?:[^"\\\n]|\\.)*\\?)(?=\n\.\.\.\[TRUNCATED|$)`;
const THINKING_KEY = String.raw`"thinking"\s*:\s*|"signature"\s*:\s*|"type"\s*:\s*"redacted_thinking"\s*,\s*"data"\s*:\s*`;
const THINKING_VALUES = new RegExp(
  String.raw`(${THINKING_KEY})(?:${CLOSED_VALUE}|${CUT_VALUE})`
    + String.raw`|("data"\s*:\s*)${CLOSED_VALUE}(?=\s*,\s*"type"\s*:\s*"redacted_thinking")`,
  'g'
);
const THINKING_MARKER = /^\[thinking: \d+ chars\]$/;

/**
 * A raw Anthropic request or response body without reasoning: thinking text and redacted data become
 * `[thinking: N chars]`, signatures are emptied. Works on JSON and SSE text; capture scrubs before truncating, and a
 * value already cut off (at the end of a stored body, or before its truncation note) is scrubbed too. Idempotent.
 */
export function scrubThinkingFromWireBody(body: string): string {
  if (!body.includes('thinking')) {
    return body;
  }
  return body.replace(THINKING_VALUES, (match, ...groups: Array<string | undefined>) => {
    const key = groups[0] ?? groups[3] ?? '';
    const value = groups[1] ?? groups[2] ?? groups[4] ?? '';
    if (key.startsWith('"signature"')) {
      return `${key}""`;
    }
    return groups[2] === undefined && THINKING_MARKER.test(value) ? match : `${key}"[thinking: ${value.length} chars]"`;
  });
}

export function redactWireBody(
  body: string,
  options: { knownSecrets?: readonly string[]; maxChars?: number } = {}
): { body: string; truncated: boolean } {
  const maxChars = options.maxChars ?? WIRE_LIMITS.maxRequestBodyChars;
  // Redact FIRST before slicing so secrets crossing the truncation boundary are never partially leaked.
  const redacted = redactWireText(body, options.knownSecrets);
  if (redacted.length <= maxChars) {
    return { body: redacted, truncated: false };
  }
  const omitted = redacted.length - maxChars;
  return {
    body: `${redacted.slice(0, maxChars)}\n...[TRUNCATED ${omitted} chars]`,
    truncated: true
  };
}

export class WireBodyAccumulator {
  private readonly maxChars: number;
  private readonly bufferLimit: number;
  private chunks: string[] = [];
  private bufferedChars = 0;
  private totalChars = 0;

  constructor(maxChars: number = WIRE_LIMITS.maxResponseBodyChars) {
    this.maxChars = Math.max(0, maxChars);
    this.bufferLimit = this.maxChars + WIRE_LIMITS.secretOverlapGuardChars;
  }

  append(chunk: string): void {
    if (!chunk) {
      return;
    }
    this.totalChars += chunk.length;
    if (this.bufferedChars >= this.bufferLimit) {
      return;
    }
    const remaining = this.bufferLimit - this.bufferedChars;
    const slice = chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
    this.chunks.push(slice);
    this.bufferedChars += slice.length;
  }

  finalize(knownSecrets: readonly string[] = []): { body: string; truncated: boolean } {
    const raw = this.chunks.join('');
    if (this.totalChars <= this.bufferLimit) {
      // Entire input fit inside bufferLimit so no token was bisected at the buffer boundary.
      const redacted = redactWireText(raw, knownSecrets);
      if (redacted.length <= this.maxChars) {
        return { body: redacted, truncated: false };
      }
      const omitted = redacted.length - this.maxChars;
      return {
        body: `${redacted.slice(0, this.maxChars)}\n...[TRUNCATED ${omitted} chars]`,
        truncated: true
      };
    }

    // Input exceeded bufferLimit, so raw ends at a hard cutoff that may bisect a secret.
    // Prevent shrinkage attacks by capping emitted output to the redacted representation of
    // raw[0..safeCutoff) plus any single redaction marker spanning safeCutoff.
    const expandedSecrets = expandKnownSecretsForUrl(knownSecrets);
    const maxSecretLen = expandedSecrets.reduce((max, s) => Math.max(max, s.length), 0);
    const guardChars = Math.max(WIRE_LIMITS.secretOverlapGuardChars, maxSecretLen);
    const safeCutoff = Math.max(0, raw.length - guardChars);

    const scrubbedRaw = raw.replace(UNCLOSED_JSON_SECRET_FIELD_PATTERN, '"$1":"[REDACTED]"');
    const fullRedacted = redactWireText(scrubbedRaw, knownSecrets);
    const prefixRedacted = redactWireText(raw.slice(0, safeCutoff), knownSecrets);

    let lcp = 0;
    const minLen = Math.min(prefixRedacted.length, fullRedacted.length);
    while (lcp < minLen && prefixRedacted.charCodeAt(lcp) === fullRedacted.charCodeAt(lcp)) {
      lcp += 1;
    }

    let safeEnd = lcp;
    REDACTION_MARKER_PATTERN.lastIndex = Math.max(0, lcp - 24);
    let markerMatch = REDACTION_MARKER_PATTERN.exec(fullRedacted);
    while (markerMatch !== null) {
      const start = markerMatch.index;
      const end = start + markerMatch[0].length;
      if (start <= lcp && end > lcp) {
        safeEnd = end;
        break;
      }
      if (start > lcp) {
        break;
      }
      markerMatch = REDACTION_MARKER_PATTERN.exec(fullRedacted);
    }

    const bounded = fullRedacted.slice(0, Math.min(this.maxChars, safeEnd));
    const omitted = Math.max(1, this.totalChars - bounded.length);
    return {
      body: `${bounded}\n...[TRUNCATED ${omitted} chars]`,
      truncated: true
    };
  }
}

export interface BuildWireExchangeInput {
  url: string;
  method: string;
  requestHeaders?: HeaderInput;
  requestBody: string;
  status?: number;
  responseHeaders?: HeaderInput;
  responseBody: string | WireBodyAccumulator;
  durationMs?: number;
  timestamp?: string;
  providerId?: ProviderId;
  modelId?: string;
}

export function buildRedactedWireExchange(input: BuildWireExchangeInput, options: WireRedactionOptions = {}): AIWireExchange {
  const knownSecrets = options.knownSecrets ?? [];
  const reqResult = redactWireBody(input.requestBody, {
    knownSecrets,
    maxChars: options.maxRequestBodyChars ?? WIRE_LIMITS.maxRequestBodyChars
  });
  const resResult =
    input.responseBody instanceof WireBodyAccumulator
      ? input.responseBody.finalize(knownSecrets)
      : redactWireBody(input.responseBody, {
          knownSecrets,
          maxChars: options.maxResponseBodyChars ?? WIRE_LIMITS.maxResponseBodyChars
        });

  const requestHeaders = input.requestHeaders !== undefined ? redactWireHeaders(input.requestHeaders, knownSecrets) : undefined;
  const responseHeaders = input.responseHeaders !== undefined ? redactWireHeaders(input.responseHeaders, knownSecrets) : undefined;

  return {
    url: redactWireUrl(input.url, knownSecrets),
    method: input.method.toUpperCase(),
    ...(requestHeaders ? { requestHeaders } : {}),
    requestBody: reqResult.body,
    ...(reqResult.truncated ? { requestBodyTruncated: true } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(responseHeaders ? { responseHeaders } : {}),
    responseBody: resResult.body,
    ...(resResult.truncated ? { responseBodyTruncated: true } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    timestamp: input.timestamp ?? new Date().toISOString(),
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {})
  };
}
