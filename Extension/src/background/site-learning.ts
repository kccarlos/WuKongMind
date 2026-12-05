// WukongMind Site Learning Service (Feature F18):
// - IndexedDB `siteStates` persistence (14-day cooldown, newest 20 log entries, forgetSite, <page_context> status lines)
// - 9-step `SiteToolVerifier` (with draft-ID stashing & 3-refusal 14-day cooldown)
// - 4-step `SiteFailureClassifier` (service vs page vs tool, inline-login no-false-positive, broken marking & 3-repair auto-disable)
// - 4-probe `LearningCapTracker` (unarmed nudge vs armed pre-execution refusal)
// - `LearnedSlotDelegate` implementation for `forum-tools.ts` & `capability-tools.ts`
// - Site Inspector & Developer Mode Tool Trial Run (with pre-redacted pageUrl audit logging)
// Layer: background (ZERO DOM globals, ZERO .then() chains, strict MV3 compliance).

import { parseModule, parseScript } from 'meriyah';
import { type ConfigStore, sha256Hex } from '@/services/storage/config-store';
import type { StoreRecordMap, WukongDatabase } from '@/services/storage/db';
import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { normalizeSiteHost } from '@/shared/permissions';
import { createToolTrialAuditEntry, redactUrlQuerySecrets } from '@/shared/safety/audit';
import { matchesUrlRules, parseMatchPattern, resolvesToPageWorld } from '@/shared/scripts';
import { findPrototypePollutionKey } from '@/shared/tools/schema-validator';
import { type KnownCookie, TOOL_NOTES } from '@/shared/tools/untrusted-content';
import type {
  AuditLogEntry,
  ForumShape,
  ListHit,
  ListItem,
  ListShape,
  ReadTopicArgs,
  RecognizedSite,
  SearchForumArgs,
  SiteFailureCode,
  SiteLogEntry,
  SiteLogEventKind,
  SiteSlotCheck,
  SiteSlotFailure,
  SiteSlotState,
  SiteSlotStatus,
  SiteToolSlot,
  SiteToolState,
  ThreadPost,
  ThreadShape,
  ToolCall,
  ToolNote,
  ToolResult,
  UserScriptRecord
} from '@/shared/types';
import { SITE_TOOL_SLOTS } from '@/shared/types';
import {
  type FailureClassificationResult,
  type LearnedScriptVerificationReport,
  type LearnedToolResultEnvelope,
  type LearningCapProbeOutcome,
  MAX_LEARNING_LOG_ENTRIES,
  MAX_PRE_SAVE_PROBES,
  MAX_REPAIR_FAILURES,
  MAX_RESPONSE_BYTES,
  MAX_VERIFICATION_REFUSALS,
  type PageToolCallResult,
  PageToolSchema,
  parsePrefixedToolName,
  SITE_LEARNING_COOLDOWN_MS,
  type SiteFetchProbeResult,
  type SiteInspectorDiscoveredTool,
  type SiteInspectorSlotSummary,
  type SiteInspectorSnapshot,
  TOOL_TIMEOUT_MS,
  type ToolTrialRequest,
  type ToolTrialResult,
  type VerificationCheckName,
  type VerificationStepResult
} from '@/shared/types/webmcp';
import type { LearnedScriptVerificationOutcome, ScriptManager } from './script-manager';
import type { LearnedSlotCallResult, LearnedSlotDelegate, ToolExecutionContext } from './tool-registry';
import type { PageToolClientLike, SiteLearningReportInput, SiteLearningReportResult } from './tools/page-tools';

export const COOLDOWN_MS = SITE_LEARNING_COOLDOWN_MS;
export { MAX_LEARNING_LOG_ENTRIES, MAX_PRE_SAVE_PROBES, MAX_REPAIR_FAILURES, MAX_VERIFICATION_REFUSALS };

export const FAILURE_CODE_SENTENCES: Readonly<Record<SiteFailureCode, string>> = Object.freeze({
  no_posts: 'the tool returned no posts',
  shape: 'the tool returned an invalid shape',
  threw: 'the tool threw an error',
  timeout: 'the tool timed out',
  refused_3: 'three attempts were refused',
  repair_3: 'three repairs failed',
  load_errors_3: 'the script failed on three page loads',
  gave_up: 'the site could not be read'
});

const VALID_SLOT_SET = new Set<string>(SITE_TOOL_SLOTS);
const VALID_STATUS_SET = new Set<SiteSlotStatus>(['untried', 'learned', 'broken', 'failed', 'notApplicable']);
const VALID_FAILURE_CODES = new Set<SiteFailureCode>(Object.keys(FAILURE_CODE_SENTENCES) as SiteFailureCode[]);
const VALID_LOG_KINDS = new Set<SiteLogEventKind>(['learned', 'failed', 'broken', 'repaired', 'turned_off', 'forgotten']);

const SEARCH_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'your',
  'have',
  'are',
  'was',
  'were',
  'not',
  'but',
  'you',
  'all',
  'can',
  'her',
  'his',
  'one',
  'our',
  'out',
  'has',
  'about',
  'what',
  'when',
  'will',
  'how',
  'why'
]);

const HTML_CLOSING_TAG_REGEX = /<\/(?:p|div|span|article|section|blockquote|li|ul|ol|table|tr|td|h[1-6]|a|html|body)\s*>/i;
const HTML_BR_REGEX = /<br\s*\/?>/i;
const HTML_DOCTYPE_REGEX = /<!doctype\s+html/i;
const HTML_OUTER_ELEMENT_REGEX = /^\s*<([a-z][a-z0-9-]*)\b[^>]*>[\s\S]*<\/\1>\s*$/i;
const BARE_NETWORK_URL_REGEX = /(?:https?|wss?|ftp):\/\/[^\s"'`<>\\)/?#,;${}]+/gi;
const SIGN_IN_PATH_REGEX = /\/(log-?in|sign-?in|log-?on|sso|auth)(\/|\.|$)/i;

const BLOCK_HTML_TAGS = new Set([
  'p',
  'div',
  'br',
  'li',
  'ul',
  'ol',
  'tr',
  'td',
  'th',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'article',
  'section',
  'blockquote',
  'header',
  'footer',
  'nav',
  'main',
  'pre'
]);

const PROBE_FETCH_TIMEOUT_MS = 15_000;
const PROBE_FETCH_MAX_BYTES = 1024 * 1024; // 1 MB

// ---------------------------------------------------------------------------
// Pure URL, Text, Envelope & Host Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function foldWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function extractPostStart(body: string, maxChars = 40): string {
  const folded = foldWhitespace(body);
  if (!folded) {
    return '';
  }
  return folded.slice(0, maxChars);
}

export function containsHtmlMarkup(text: string): boolean {
  return (
    HTML_CLOSING_TAG_REGEX.test(text) || HTML_BR_REGEX.test(text) || HTML_DOCTYPE_REGEX.test(text) || HTML_OUTER_ELEMENT_REGEX.test(text)
  );
}

export function canonicalThreadKey(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const host = normalizeSiteHost(parsed.hostname);
    if (!host) {
      return null;
    }
    const isDefaultPort =
      parsed.port === ''
      || (parsed.protocol === 'http:' && parsed.port === '80')
      || (parsed.protocol === 'https:' && parsed.port === '443');
    const portSuffix = isDefaultPort ? '' : `:${parsed.port}`;
    const pathname = parsed.pathname || '/';
    return `${parsed.protocol}//${host}${portSuffix}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function isSameDocument(urlA: string, urlB: string): boolean {
  const keyA = canonicalThreadKey(urlA);
  const keyB = canonicalThreadKey(urlB);
  return keyA !== null && keyB !== null && keyA === keyB;
}

export function isSameSiteHttpUrl(rawUrl: string, expectedHost: string): boolean {
  const targetHost = normalizeSiteHost(expectedHost);
  if (!targetHost) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    const urlHost = normalizeSiteHost(parsed.hostname);
    return urlHost !== null && urlHost === targetHost;
  } catch {
    return false;
  }
}

/**
 * Validates that every match rule is a valid http(s) MatchPattern targeting the exact same
 * single normalized host (no `<all_urls>`, no wildcard hosts).
 */
export function singleNormalizedHost(matchRules: readonly string[]): string | null {
  if (!Array.isArray(matchRules) || matchRules.length === 0) {
    return null;
  }
  let resolvedHost: string | null = null;
  for (const rule of matchRules) {
    const trimmed = rule.trim();
    if (!trimmed || trimmed === '<all_urls>') {
      return null;
    }
    let parsed: ReturnType<typeof parseMatchPattern>;
    try {
      parsed = parseMatchPattern(trimmed);
    } catch {
      return null;
    }
    if (parsed.isAllUrls) {
      return null;
    }
    if (parsed.allowedSchemes.length === 0 || !parsed.allowedSchemes.every(scheme => scheme === 'http' || scheme === 'https')) {
      return null;
    }
    if (parsed.hostRule.kind !== 'exact') {
      return null;
    }
    const normalized = normalizeSiteHost(parsed.hostRule.host);
    if (!normalized) {
      return null;
    }
    if (resolvedHost === null) {
      resolvedHost = normalized;
    } else if (resolvedHost !== normalized) {
      return null;
    }
  }
  return resolvedHost;
}

const NETWORK_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);
const WHOLE_SPECIAL_SCHEME_REGEX = /^(?:https?|wss?|ftp):/i;
const WHOLE_SPECIAL_SLASH_SCHEME_REGEX = /^(?:https?|wss?|ftp):[/\\]+/i;
const WHOLE_PROTO_REL_REGEX = /^[/\\]{2,}/;
const EMBEDDED_SLASH_SCHEME_REGEX = /(?:https?|wss?|ftp):[/\\]+/gi;
const EMBEDDED_SLASHLESS_SCHEME_REGEX = /(?<![a-z0-9+.-])(?:https?|wss?|ftp):(?=[^/\\])/gi;
const EMBEDDED_PROTO_REL_SLASHES_REGEX = /[/\\]{2,}/g;
const VALID_DNS_OR_IP_HOST_REGEX = /^(?:\[[0-9a-f:]+\]|[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*\.?)$/i;
const CSS_URL_OR_IMPORT_HINT_REGEX = /url\(|@import|image-set\(|src\(/i;
const UNPARSEABLE_SCRIPT_SENTINEL = '<unparseable-script>';

interface UrlCandidate {
  readonly raw: string;
  readonly isProtocolRelative: boolean;
  readonly isSlashless: boolean;
  readonly requirePlausibleHost: boolean;
}

interface EmbeddedScanOptions {
  readonly isProtocolRelative: boolean;
  readonly isSlashless: boolean;
  readonly requirePlausibleHost: boolean;
  readonly stopAtLineBreak: boolean;
  readonly requireProtoRelPrefix?: boolean;
}

interface DelimiterSegmentState {
  segEnd: number;
  segLastPlausibleAt: number;
  segLastPlausibleHostEnd: number;
  segPlausibleEvaluated: boolean;
  segLastAnyAt: number;
  segLastAnyHostEnd: number;
  segAnyEvaluated: boolean;
}

export interface FirstExternalHostOptions {
  readonly requireValidJs?: boolean;
}

type AstRecord = Record<string, unknown>;

function normalizeExpectedSiteHost(siteHost: string): string | null {
  const trimmed = siteHost.trim();
  if (!trimmed) {
    return null;
  }
  return normalizeSiteHost(trimmed.includes('://') ? trimmed : `https://${trimmed}`) ?? normalizeSiteHost(trimmed);
}

function isPlausibleNetworkHost(parsed: URL): boolean {
  const host = parsed.hostname;
  if (!host || !VALID_DNS_OR_IP_HOST_REGEX.test(host)) {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return true;
  }
  return host.startsWith('[') || host === 'localhost' || host.includes('.');
}

function evaluateNetworkUrlCandidate(candidate: UrlCandidate, expected: string): string | null {
  if (!candidate.raw) {
    return null;
  }
  try {
    const parsed = candidate.isProtocolRelative ? new URL(candidate.raw, 'https://placeholder.invalid/') : new URL(candidate.raw);
    if (!NETWORK_SCHEMES.has(parsed.protocol)) {
      return null;
    }
    const rawHost = parsed.hostname;
    if (candidate.requirePlausibleHost && !isPlausibleNetworkHost(parsed)) {
      return null;
    }
    // Fail closed on any URL containing userinfo (username or password).
    if (parsed.username !== '' || parsed.password !== '') {
      return rawHost.toLowerCase() || candidate.raw;
    }
    const normalized = normalizeSiteHost(rawHost);
    if (!normalized) {
      return rawHost.toLowerCase() || candidate.raw;
    }
    return normalized !== expected ? normalized : null;
  } catch {
    if (candidate.isSlashless || candidate.isProtocolRelative) {
      return null;
    }
    // Fail closed on malformed/unparseable explicit-slash network URLs with an authority.
    const schemeMatch = /^(?:https?|wss?|ftp):[/\\]+/i.exec(candidate.raw);
    const afterScheme = schemeMatch ? candidate.raw.slice(schemeMatch[0].length) : candidate.raw;
    const authorityEnd = afterScheme.search(/[/?#\\]/);
    const authority = (authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme).trim();
    if (authority.length > 0) {
      const atIdx = authority.lastIndexOf('@');
      const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
      return hostPort.toLowerCase() || candidate.raw;
    }
    return null;
  }
}

function trimAsciiC0AndSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  while (end > start && text.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

function isHostStopChar(ch: string): boolean {
  return (
    (ch.length > 0 && ch.charCodeAt(0) <= 0x20)
    || ch === '/'
    || ch === '?'
    || ch === '#'
    || ch === '\\'
    || ch === '"'
    || ch === "'"
    || ch === '<'
    || ch === '>'
    || ch === ')'
    || ch === ','
    || ch === ';'
    || ch === '`'
  );
}

function isProtoRelPrefixCharCode(code: number): boolean {
  if (code <= 0x20) {
    return true;
  }
  // `"`, `'`, `` ` ``, `(`, `=`, `,`, `;`
  if (code === 0x22 || code === 0x27 || code === 0x60 || code === 0x28 || code === 0x3d || code === 0x2c || code === 0x3b) {
    return true;
  }
  return code >= 0x80 && /\s/.test(String.fromCharCode(code));
}

function isPlausibleRawAtHostPort(rawHostPort: string, cache: Map<string, boolean>): boolean {
  if (!rawHostPort) {
    return false;
  }
  const cached = cache.get(rawHostPort);
  if (cached !== undefined) {
    return cached;
  }

  let hasSpecialHostChar = rawHostPort.charCodeAt(0) === 0x5b || rawHostPort.includes('%');
  for (let i = 0; i < rawHostPort.length; i += 1) {
    const c = rawHostPort.charCodeAt(i);
    if (c <= 0x20) {
      cache.set(rawHostPort, false);
      return false;
    }
    if (c >= 0x80) {
      hasSpecialHostChar = true;
    }
  }

  if (!hasSpecialHostChar) {
    const colonIdx = rawHostPort.indexOf(':');
    let host = rawHostPort;
    if (colonIdx >= 0) {
      host = rawHostPort.slice(0, colonIdx);
      const port = rawHostPort.slice(colonIdx + 1);
      if (port.length > 0) {
        for (let i = 0; i < port.length; i += 1) {
          const c = port.charCodeAt(i);
          if (c < 0x30 || c > 0x39) {
            cache.set(rawHostPort, false);
            return false;
          }
        }
        if (Number(port) > 65_535) {
          cache.set(rawHostPort, false);
          return false;
        }
      }
    }
    if (!host || !VALID_DNS_OR_IP_HOST_REGEX.test(host)) {
      cache.set(rawHostPort, false);
      return false;
    }
  }

  let valid = false;
  try {
    const parsed = new URL(`http://${rawHostPort}`);
    valid = isPlausibleNetworkHost(parsed);
  } catch {
    valid = false;
  }
  cache.set(rawHostPort, valid);
  return valid;
}

function evaluateDeduplicatedCandidate(candidate: UrlCandidate, expected: string, seenCandidates: Set<string>): string | null {
  const key = `${candidate.isProtocolRelative ? 'P' : candidate.isSlashless ? 'S' : 'N'}:${candidate.requirePlausibleHost ? '1' : '0'}:${candidate.raw}`;
  if (seenCandidates.has(key)) {
    return null;
  }
  seenCandidates.add(key);
  return evaluateNetworkUrlCandidate(candidate, expected);
}

function scanEmbeddedUrls(
  text: string,
  regex: RegExp,
  opts: EmbeddedScanOptions,
  expected: string,
  seenCandidates: Set<string>
): string | null {
  const len = text.length;
  const lastAtInText = text.lastIndexOf('@');
  let noAtCoveredUntil = 0;
  // Forward-only non-whitespace cursor so `closingDelim` sees enclosing `"`, `'`, `(` across
  // arbitrary leading ASCII C0+space (`<= 0x20`) in strictly O(n) total time.
  let wsScanIdx = 0;
  let lastNonWsCh = '';
  const atHostValidCache = new Map<string, boolean>();
  // Per-delimiter segment cache guarantees strictly O(n) scanning even under adversarial repeated
  // patterns like `(http: `.repeat(20_000) + `@=` while never letting a trailing invalid `@=` mask
  // an earlier valid `@evil.example`.
  const segmentStates: Record<'' | '"' | "'" | ')', DelimiterSegmentState> = {
    '': {
      segEnd: -1,
      segLastPlausibleAt: -1,
      segLastPlausibleHostEnd: -1,
      segPlausibleEvaluated: false,
      segLastAnyAt: -1,
      segLastAnyHostEnd: -1,
      segAnyEvaluated: false
    },
    '"': {
      segEnd: -1,
      segLastPlausibleAt: -1,
      segLastPlausibleHostEnd: -1,
      segPlausibleEvaluated: false,
      segLastAnyAt: -1,
      segLastAnyHostEnd: -1,
      segAnyEvaluated: false
    },
    "'": {
      segEnd: -1,
      segLastPlausibleAt: -1,
      segLastPlausibleHostEnd: -1,
      segPlausibleEvaluated: false,
      segLastAnyAt: -1,
      segLastAnyHostEnd: -1,
      segAnyEvaluated: false
    },
    ')': {
      segEnd: -1,
      segLastPlausibleAt: -1,
      segLastPlausibleHostEnd: -1,
      segPlausibleEvaluated: false,
      segLastAnyAt: -1,
      segLastAnyHostEnd: -1,
      segAnyEvaluated: false
    }
  };

  regex.lastIndex = 0;
  let match = regex.exec(text);
  while (match !== null) {
    const start = match.index;
    const matched = match[0];

    if (opts.requireProtoRelPrefix === true && start > 0 && !isProtoRelPrefixCharCode(text.charCodeAt(start - 1))) {
      match = regex.exec(text);
      continue;
    }

    const authorityStart = start + matched.length;

    while (wsScanIdx < start) {
      if (text.charCodeAt(wsScanIdx) > 0x20) {
        lastNonWsCh = text[wsScanIdx] ?? '';
      }
      wsScanIdx += 1;
    }
    const closingDelim: '' | '"' | "'" | ')' =
      start > 0 && (lastNonWsCh === '"' || lastNonWsCh === "'") ? lastNonWsCh : start > 0 && lastNonWsCh === '(' ? ')' : '';

    // Strictly O(n) non-`@` authority scan: outside bracketed IPv6 `[...]`, a non-`@` authority
    // allows at most one `:` followed solely by ASCII digits; inside `[...]`, only hex/`.`:`/`]`.
    // This eliminates quadratic rescanning on `"ws:".repeat(60_000)` / `"http:".repeat(40_000)`.
    const evaluateNoAtCandidate = (): string | null => {
      let endIdx = authorityStart;
      if (endIdx < len && text.charCodeAt(endIdx) === 0x5b) {
        endIdx += 1;
        let closedBracket = false;
        while (endIdx < len) {
          const ch = text[endIdx] ?? '';
          if (ch === closingDelim || isHostStopChar(ch)) {
            break;
          }
          if (ch === ']') {
            endIdx += 1;
            closedBracket = true;
            break;
          }
          const c = text.charCodeAt(endIdx);
          if (hexDigitValue(c) < 0 && c !== 0x3a && c !== 0x2e) {
            break;
          }
          endIdx += 1;
        }
        if (closedBracket && endIdx < len && text.charCodeAt(endIdx) === 0x3a) {
          const colonPos = endIdx;
          endIdx += 1;
          let digits = 0;
          while (endIdx < len) {
            const c = text.charCodeAt(endIdx);
            if (c >= 0x30 && c <= 0x39) {
              digits += 1;
              endIdx += 1;
            } else {
              break;
            }
          }
          if (digits === 0) {
            endIdx = colonPos;
          }
        }
      } else {
        while (endIdx < len) {
          const ch = text[endIdx] ?? '';
          if (ch === closingDelim || isHostStopChar(ch)) {
            break;
          }
          if (ch === ':') {
            const colonPos = endIdx;
            endIdx += 1;
            let digits = 0;
            while (endIdx < len) {
              const c = text.charCodeAt(endIdx);
              if (c >= 0x30 && c <= 0x39) {
                digits += 1;
                endIdx += 1;
              } else {
                break;
              }
            }
            if (digits === 0) {
              endIdx = colonPos;
            }
            break;
          }
          endIdx += 1;
        }
      }
      return evaluateDeduplicatedCandidate(
        {
          raw: text.slice(start, endIdx),
          isProtocolRelative: opts.isProtocolRelative,
          isSlashless: opts.isSlashless,
          requirePlausibleHost: opts.requirePlausibleHost
        },
        expected,
        seenCandidates
      );
    };

    if (authorityStart > lastAtInText || authorityStart < noAtCoveredUntil) {
      const badHost = evaluateNoAtCandidate();
      if (badHost !== null) {
        return badHost;
      }
      match = regex.exec(text);
      continue;
    }

    const state = segmentStates[closingDelim];
    if (authorityStart >= state.segEnd) {
      let authorityEnd = authorityStart;
      let lastPlausibleAt = -1;
      let lastPlausibleHostEnd = -1;
      let lastAnyAt = -1;
      let lastAnyHostEnd = -1;
      let stoppedByClosingDelim = false;
      while (authorityEnd < len) {
        const ch = text[authorityEnd] ?? '';
        if (ch === '/' || ch === '?' || ch === '#' || ch === '\\') {
          break;
        }
        if (opts.stopAtLineBreak && (ch === '\r' || ch === '\n')) {
          break;
        }
        if (closingDelim !== '' && ch === closingDelim) {
          stoppedByClosingDelim = true;
          break;
        }
        if (ch === '@') {
          let hostEnd = authorityEnd + 1;
          while (hostEnd < len) {
            const hc = text[hostEnd] ?? '';
            if (hc === '@' || hc === closingDelim || isHostStopChar(hc)) {
              break;
            }
            hostEnd += 1;
          }
          lastAnyAt = authorityEnd;
          lastAnyHostEnd = hostEnd;
          if (hostEnd > authorityEnd + 1 && isPlausibleRawAtHostPort(text.slice(authorityEnd + 1, hostEnd), atHostValidCache)) {
            lastPlausibleAt = authorityEnd;
            lastPlausibleHostEnd = hostEnd;
          }
        }
        authorityEnd += 1;
      }

      state.segEnd = authorityEnd;
      state.segLastPlausibleAt = lastPlausibleAt;
      state.segLastPlausibleHostEnd = lastPlausibleHostEnd;
      state.segPlausibleEvaluated = false;
      state.segLastAnyAt = lastAnyAt;
      state.segLastAnyHostEnd = lastAnyHostEnd;
      state.segAnyEvaluated = false;

      if (lastAnyAt < 0 && !stoppedByClosingDelim) {
        // Soundness rule: advance the global no-`@` watermark ONLY when termination was unconditional
        // (never when stopped by a prefix-specific closing delimiter `"`, `'`, `)`).
        noAtCoveredUntil = Math.max(noAtCoveredUntil, authorityEnd);
      }
    }

    if (state.segLastPlausibleAt >= authorityStart) {
      if (!state.segPlausibleEvaluated) {
        state.segPlausibleEvaluated = true;
        const badAtHost = evaluateDeduplicatedCandidate(
          {
            raw: text.slice(start, state.segLastPlausibleHostEnd),
            isProtocolRelative: opts.isProtocolRelative,
            isSlashless: opts.isSlashless,
            requirePlausibleHost: opts.requirePlausibleHost
          },
          expected,
          seenCandidates
        );
        if (badAtHost !== null) {
          return badAtHost;
        }
      }
    } else if (!opts.isSlashless && !opts.isProtocolRelative && state.segLastAnyAt >= authorityStart && !state.segAnyEvaluated) {
      state.segAnyEvaluated = true;
      const badAtHost = evaluateDeduplicatedCandidate(
        {
          raw: text.slice(start, state.segLastAnyHostEnd),
          isProtocolRelative: opts.isProtocolRelative,
          isSlashless: opts.isSlashless,
          requirePlausibleHost: opts.requirePlausibleHost
        },
        expected,
        seenCandidates
      );
      if (badAtHost !== null) {
        return badAtHost;
      }
    }

    const badHost = evaluateNoAtCandidate();
    if (badHost !== null) {
      return badHost;
    }

    match = regex.exec(text);
  }
  return null;
}

function hexDigitValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) {
    return code - 0x30;
  }
  if (code >= 0x41 && code <= 0x46) {
    return code - 0x41 + 10;
  }
  if (code >= 0x61 && code <= 0x66) {
    return code - 0x61 + 10;
  }
  return -1;
}

function isCssWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

function isCssIdentCharCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || code === 0x5f
    || code === 0x2d
    || code >= 0x80
  );
}

function isValidCssEscapeStart(css: string, pos: number): boolean {
  if (css.charCodeAt(pos) !== 0x5c || pos + 1 >= css.length) {
    return false;
  }
  const next = css.charCodeAt(pos + 1);
  return next !== 0x0a && next !== 0x0d && next !== 0x0c;
}

function consumeCssEscapeEnd(css: string, slashIdx: number): number {
  const len = css.length;
  if (slashIdx + 1 >= len) {
    return len;
  }
  const next = css.charCodeAt(slashIdx + 1);
  if (next === 0x0d && slashIdx + 2 < len && css.charCodeAt(slashIdx + 2) === 0x0a) {
    return slashIdx + 3;
  }
  if (hexDigitValue(next) >= 0) {
    let k = slashIdx + 2;
    let count = 1;
    while (k < len && count < 6 && hexDigitValue(css.charCodeAt(k)) >= 0) {
      k += 1;
      count += 1;
    }
    if (k < len && isCssWhitespaceCode(css.charCodeAt(k))) {
      k += css.charCodeAt(k) === 0x0d && k + 1 < len && css.charCodeAt(k + 1) === 0x0a ? 2 : 1;
    }
    return k;
  }
  return slashIdx + 2;
}

function decodeCssEscapes(raw: string): string {
  if (!raw.includes('\\')) {
    return raw;
  }
  let out = '';
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i] ?? '';
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= len) {
      break;
    }
    const nextCode = raw.charCodeAt(i + 1);
    if (nextCode === 0x0a || nextCode === 0x0c) {
      i += 2;
      continue;
    }
    if (nextCode === 0x0d) {
      i += i + 2 < len && raw.charCodeAt(i + 2) === 0x0a ? 3 : 2;
      continue;
    }
    const firstHex = hexDigitValue(nextCode);
    if (firstHex >= 0) {
      let codePoint = firstHex;
      let j = i + 2;
      let count = 1;
      while (j < len && count < 6) {
        const val = hexDigitValue(raw.charCodeAt(j));
        if (val < 0) {
          break;
        }
        codePoint = (codePoint << 4) | val;
        j += 1;
        count += 1;
      }
      // CSS hex escapes consume a single optional trailing whitespace character (CRLF counts as one).
      if (j < len && isCssWhitespaceCode(raw.charCodeAt(j))) {
        if (raw.charCodeAt(j) === 0x0d && j + 1 < len && raw.charCodeAt(j + 1) === 0x0a) {
          j += 2;
        } else {
          j += 1;
        }
      }
      if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        out += '\ufffd';
      } else {
        out += String.fromCodePoint(codePoint);
      }
      i = j;
      continue;
    }
    out += raw[i + 1] ?? '';
    i += 2;
  }
  return out;
}

function mightContainCssUrlOrEscape(text: string): boolean {
  if (CSS_URL_OR_IMPORT_HINT_REGEX.test(text)) {
    return true;
  }
  return text.includes('\\') && (text.includes('(') || text.includes('"') || text.includes("'") || text.includes('@'));
}

/**
 * Strictly O(n) CSS comment-stripping scanner that extracts quoted CSS strings (`"..."`, `'...'`)
 * and unquoted `url(...)` arguments (including CSS-escaped `url(` identifiers such as `\75 rl(`
 * and `u\72 l(`) with full CSS escape & CRLF line-continuation decoding.
 */
function extractCssUrlLiterals(css: string): string[] {
  const literals: string[] = [];
  const len = css.length;
  let i = 0;

  while (i < len) {
    const code = css.charCodeAt(i);

    // Skip CSS block comments `/* ... */` outside quoted strings.
    if (code === 0x2f && i + 1 < len && css.charCodeAt(i + 1) === 0x2a) {
      const closeIdx = css.indexOf('*/', i + 2);
      if (closeIdx < 0) {
        break;
      }
      i = closeIdx + 2;
      continue;
    }

    // Quoted CSS string (`"..."` or `'...'`) — covers `@import "..."`, `url("...")`, `image-set("...")`, etc.
    if (code === 0x22 || code === 0x27) {
      const quoteCode = code;
      const start = i + 1;
      i += 1;
      while (i < len) {
        const c = css.charCodeAt(i);
        if (c === 0x5c) {
          i = consumeCssEscapeEnd(css, i);
          continue;
        }
        if (c === quoteCode) {
          break;
        }
        if (c === 0x0a || c === 0x0d || c === 0x0c) {
          break;
        }
        i += 1;
      }
      if (i > start) {
        literals.push(decodeCssEscapes(css.slice(start, i)));
      }
      if (i < len && css.charCodeAt(i) === quoteCode) {
        i += 1;
      }
      continue;
    }

    // Consume any CSS identifier token (including backslash/hex escapes per CSS Syntax Level 3 §4.3.4)
    // in a single monotonic pass so both literal `url(...)` and escaped `\75 rl(...)` / `u\72 l(...)`
    // enter `url(...)` argument extraction cleanly without backtracking.
    if (isCssIdentCharCode(code) || isValidCssEscapeStart(css, i)) {
      const identStart = i;
      let hasEscape = false;
      while (i < len) {
        const c = css.charCodeAt(i);
        if (isCssIdentCharCode(c)) {
          i += 1;
          continue;
        }
        if (isValidCssEscapeStart(css, i)) {
          hasEscape = true;
          i = consumeCssEscapeEnd(css, i);
          continue;
        }
        break;
      }

      if (i < len && css.charCodeAt(i) === 0x28) {
        const isUrlFn = hasEscape
          ? decodeCssEscapes(css.slice(identStart, i)).toLowerCase() === 'url'
          : i - identStart === 3
            && (css.charCodeAt(identStart) === 0x75 || css.charCodeAt(identStart) === 0x55)
            && (css.charCodeAt(identStart + 1) === 0x72 || css.charCodeAt(identStart + 1) === 0x52)
            && (css.charCodeAt(identStart + 2) === 0x6c || css.charCodeAt(identStart + 2) === 0x4c);
        if (isUrlFn) {
          let j = i + 1;
          while (j < len) {
            if (isCssWhitespaceCode(css.charCodeAt(j))) {
              j += 1;
              continue;
            }
            if (css.charCodeAt(j) === 0x2f && j + 1 < len && css.charCodeAt(j + 1) === 0x2a) {
              const closeIdx = css.indexOf('*/', j + 2);
              if (closeIdx < 0) {
                j = len;
                break;
              }
              j = closeIdx + 2;
              continue;
            }
            break;
          }
          if (j < len && (css.charCodeAt(j) === 0x22 || css.charCodeAt(j) === 0x27)) {
            // Quoted `url("...")` / `url('...')` — let the quoted-string branch above extract it cleanly.
            i = j;
            continue;
          }
          const argStart = j;
          while (j < len) {
            const c = css.charCodeAt(j);
            if (c === 0x5c) {
              j = consumeCssEscapeEnd(css, j);
              continue;
            }
            if (c === 0x29 || isCssWhitespaceCode(c)) {
              break;
            }
            j += 1;
          }
          if (j > argStart) {
            literals.push(decodeCssEscapes(css.slice(argStart, j)));
          }
          i = j < len && css.charCodeAt(j) === 0x29 ? j + 1 : j;
          continue;
        }
      }
      continue;
    }

    i += 1;
  }

  return literals;
}

const HTML5_NAMED_ENTITIES = new Map<string, string>([
  ['colon', ':'],
  ['sol', '/'],
  ['bsol', '\\'],
  ['period', '.'],
  ['commat', '@'],
  ['Tab', '\t'],
  ['NewLine', '\n'],
  ['amp', '&'],
  ['AMP', '&'],
  ['lt', '<'],
  ['LT', '<'],
  ['gt', '>'],
  ['GT', '>'],
  ['quot', '"'],
  ['QUOT', '"'],
  ['apos', "'"],
  ['num', '#'],
  ['quest', '?'],
  ['equals', '='],
  ['lpar', '('],
  ['rpar', ')'],
  ['lsqb', '['],
  ['rsqb', ']'],
  ['lcub', '{'],
  ['rcub', '}'],
  ['percnt', '%'],
  ['plus', '+'],
  ['lowbar', '_'],
  ['semi', ';'],
  ['comma', ','],
  ['excl', '!'],
  ['dollar', '$'],
  ['ast', '*'],
  ['nbsp', '\u00a0'],
  ['verbar', '|'],
  ['vert', '|'],
  ['Hat', '^'],
  ['grave', '`']
]);

function decodeHtmlCodePoint(cp: number): string {
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\uFFFD';
  }
  return String.fromCodePoint(cp);
}

/**
 * Single-pass O(n) HTML5 character-reference decoder supporting hex (`&#x...;?`), decimal
 * (`&#...;?`, including leading zeros and optional trailing semicolon per HTML5 §13.2.5.78),
 * and URL/HTML-attribute-relevant named entities (`&sol;`, `&colon;`, `&period;`, etc.).
 */
function decodeHtmlCharRefs(input: string): string {
  const firstAmp = input.indexOf('&');
  if (firstAmp === -1) {
    return input;
  }

  const len = input.length;
  const parts: string[] = [];
  let lastFlush = 0;
  let i = firstAmp;

  while (i < len) {
    const ch = input.charCodeAt(i);
    if (ch !== 0x26) {
      i += 1;
      continue;
    }

    if (i + 1 < len && input.charCodeAt(i + 1) === 0x23) {
      // Numeric character reference: `&#...` or `&#x...` / `&#X...`
      const next = i + 2 < len ? input.charCodeAt(i + 2) : -1;
      if (next === 0x78 || next === 0x58) {
        // Hex numeric reference
        let j = i + 3;
        while (j < len && input.charCodeAt(j) === 0x30) {
          j += 1;
        }
        const firstNonZero = j;
        let cp = 0;
        let digitCount = firstNonZero - (i + 3);
        while (j < len) {
          const c = input.charCodeAt(j);
          let d = -1;
          if (c >= 0x30 && c <= 0x39) {
            d = c - 0x30;
          } else if (c >= 0x41 && c <= 0x46) {
            d = c - 0x41 + 10;
          } else if (c >= 0x61 && c <= 0x66) {
            d = c - 0x61 + 10;
          } else {
            break;
          }
          if (cp <= 0x10ffff) {
            cp = cp * 16 + d;
          }
          digitCount += 1;
          j += 1;
        }
        if (digitCount > 0) {
          if (j < len && input.charCodeAt(j) === 0x3b) {
            j += 1;
          }
          if (i > lastFlush) {
            parts.push(input.slice(lastFlush, i));
          }
          parts.push(decodeHtmlCodePoint(cp));
          lastFlush = j;
          i = j;
          continue;
        }
      } else {
        // Decimal numeric reference
        let j = i + 2;
        while (j < len && input.charCodeAt(j) === 0x30) {
          j += 1;
        }
        const firstNonZero = j;
        let cp = 0;
        let digitCount = firstNonZero - (i + 2);
        while (j < len) {
          const c = input.charCodeAt(j);
          if (c < 0x30 || c > 0x39) {
            break;
          }
          if (cp <= 0x10ffff) {
            cp = cp * 10 + (c - 0x30);
          }
          digitCount += 1;
          j += 1;
        }
        if (digitCount > 0) {
          if (j < len && input.charCodeAt(j) === 0x3b) {
            j += 1;
          }
          if (i > lastFlush) {
            parts.push(input.slice(lastFlush, i));
          }
          parts.push(decodeHtmlCodePoint(cp));
          lastFlush = j;
          i = j;
          continue;
        }
      }
    } else {
      // Named character reference with trailing `;`
      let j = i + 1;
      const maxEnd = Math.min(len, i + 1 + 12);
      while (j < maxEnd) {
        const c = input.charCodeAt(j);
        if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
          j += 1;
        } else {
          break;
        }
      }
      if (j > i + 1 && j < len && input.charCodeAt(j) === 0x3b) {
        const mapped = HTML5_NAMED_ENTITIES.get(input.slice(i + 1, j));
        if (mapped !== undefined) {
          if (i > lastFlush) {
            parts.push(input.slice(lastFlush, i));
          }
          parts.push(mapped);
          lastFlush = j + 1;
          i = j + 1;
          continue;
        }
      }
    }

    i += 1;
  }

  if (parts.length === 0) {
    return input;
  }
  if (lastFlush < len) {
    parts.push(input.slice(lastFlush));
  }
  return parts.join('');
}

/**
 * Strictly O(n) single-pass extractor for quoted HTML attribute values (`attr="..."` or
 * `attr='...'`, per HTML5 attribute value state where backslashes do NOT escape quotes).
 * Advancing `i = eqIdx + 1` ensures stray `="` in preceding text or unquoted attributes cannot
 * desynchronize subsequent real attributes, while all extracted slices for each quote delimiter
 * remain pairwise disjoint (total extracted characters <= 2 * text.length).
 */
function extractQuotedHtmlAttrValues(text: string): string[] {
  if (!text.includes('=') || (!text.includes('"') && !text.includes("'"))) {
    return [];
  }
  const values: string[] = [];
  const len = text.length;
  let i = 0;
  while (i < len) {
    const eqIdx = text.indexOf('=', i);
    if (eqIdx === -1) {
      break;
    }
    let j = eqIdx + 1;
    while (j < len && text.charCodeAt(j) <= 0x20) {
      j += 1;
    }
    if (j < len) {
      const q = text.charCodeAt(j);
      if (q === 0x22 || q === 0x27) {
        const valStart = j + 1;
        const end = text.indexOf(q === 0x22 ? '"' : "'", valStart);
        if (end !== -1 && end > valStart) {
          values.push(text.slice(valStart, end));
        }
      }
    }
    i = eqIdx + 1;
  }
  return values;
}

function checkLiteralForExternalHost(
  literal: string,
  expected: string,
  seenCandidates: Set<string>,
  checkEmbeddedCss = true,
  checkEmbeddedHtml = true
): string | null {
  const hasDirectUrlTrigger = literal.includes(':') || literal.includes('/') || literal.includes('\\');
  const firstAmp = checkEmbeddedHtml ? literal.indexOf('&') : -1;
  const mightHaveHtmlRef = firstAmp !== -1;
  if (!hasDirectUrlTrigger && !mightHaveHtmlRef) {
    return null;
  }

  if (hasDirectUrlTrigger) {
    // WHATWG URL preprocessing strips all ASCII tab (\t), LF (\n), and CR (\r) before scheme parsing.
    const hasControlBreak = literal.includes('\t') || literal.includes('\n') || literal.includes('\r');
    const normalized = hasControlBreak ? literal.replace(/[\t\r\n]+/g, '') : literal;
    const trimmed = trimAsciiC0AndSpace(normalized);

    // Mode 1: Whole-literal WHATWG exact match (special schemes including slashless + protocol-relative).
    if (WHOLE_SPECIAL_SCHEME_REGEX.test(trimmed)) {
      const isSlashless = !WHOLE_SPECIAL_SLASH_SCHEME_REGEX.test(trimmed);
      const badHost = evaluateDeduplicatedCandidate(
        {
          raw: trimmed,
          isProtocolRelative: false,
          isSlashless,
          requirePlausibleHost: isSlashless
        },
        expected,
        seenCandidates
      );
      if (badHost !== null) {
        return badHost;
      }
    } else if (WHOLE_PROTO_REL_REGEX.test(trimmed)) {
      const badHost = evaluateDeduplicatedCandidate(
        {
          raw: trimmed,
          isProtocolRelative: true,
          isSlashless: false,
          requirePlausibleHost: true
        },
        expected,
        seenCandidates
      );
      if (badHost !== null) {
        return badHost;
      }
    }

    // Mode 2a: Embedded explicit-slash special network schemes (`http(s)|ws(s)|ftp://` or backslash variants).
    const bad2a = scanEmbeddedUrls(
      normalized,
      EMBEDDED_SLASH_SCHEME_REGEX,
      {
        isProtocolRelative: false,
        isSlashless: false,
        requirePlausibleHost: false,
        stopAtLineBreak: false
      },
      expected,
      seenCandidates
    );
    if (bad2a !== null) {
      return bad2a;
    }

    // Mode 2b: Embedded slashless special network schemes (`http:evil.example`, `http: @evil.example`, etc.).
    const bad2bNormalized = scanEmbeddedUrls(
      normalized,
      EMBEDDED_SLASHLESS_SCHEME_REGEX,
      {
        isProtocolRelative: false,
        isSlashless: true,
        requirePlausibleHost: true,
        stopAtLineBreak: false
      },
      expected,
      seenCandidates
    );
    if (bad2bNormalized !== null) {
      return bad2bNormalized;
    }

    // Mode 2c: Embedded protocol-relative URLs (`//evil.example`, `\\evil.example`, `/\evil.example`, etc.).
    const bad2cNormalized = scanEmbeddedUrls(
      normalized,
      EMBEDDED_PROTO_REL_SLASHES_REGEX,
      {
        isProtocolRelative: true,
        isSlashless: false,
        requirePlausibleHost: true,
        stopAtLineBreak: false,
        requireProtoRelPrefix: true
      },
      expected,
      seenCandidates
    );
    if (bad2cNormalized !== null) {
      return bad2cNormalized;
    }

    // When the literal contained `\t`/`\r`/`\n`, also run 2b and 2c on the raw literal with
    // `stopAtLineBreak: true` so line breaks act as word boundaries (e.g. `hello\nhttp:evil.example/x`).
    if (hasControlBreak) {
      const bad2bRaw = scanEmbeddedUrls(
        literal,
        EMBEDDED_SLASHLESS_SCHEME_REGEX,
        {
          isProtocolRelative: false,
          isSlashless: true,
          requirePlausibleHost: true,
          stopAtLineBreak: true
        },
        expected,
        seenCandidates
      );
      if (bad2bRaw !== null) {
        return bad2bRaw;
      }

      const bad2cRaw = scanEmbeddedUrls(
        literal,
        EMBEDDED_PROTO_REL_SLASHES_REGEX,
        {
          isProtocolRelative: true,
          isSlashless: false,
          requirePlausibleHost: true,
          stopAtLineBreak: true,
          requireProtoRelPrefix: true
        },
        expected,
        seenCandidates
      );
      if (bad2cRaw !== null) {
        return bad2cRaw;
      }
    }

    // CSS-in-JS hex escape defense: if a JS string literal contains CSS `url(`, `@import`, `image-set(`,
    // `src(`, or CSS backslash escape syntax, decode CSS escapes on extracted CSS URL arguments too.
    if (checkEmbeddedCss && mightContainCssUrlOrEscape(literal)) {
      const cssLiterals = extractCssUrlLiterals(literal);
      for (const cssLit of cssLiterals) {
        if (cssLit !== literal) {
          const badCss = checkLiteralForExternalHost(cssLit, expected, seenCandidates, false, false);
          if (badCss !== null) {
            return badCss;
          }
        }
      }
    }
  }

  // Single-pass O(n) quoted HTML attribute value pass: isolates raw `attr="..."`/`attr='...'`
  // values from enclosing HTML attribute quotes so embedded CSS-escaped delimiters (`\)`, `\'`, `\"`)
  // and HTML5 quote entities (`&quot;`, `&#34;`, `&#x22;`, `&apos;`, `&#39;`) cannot collide with
  // outer attribute delimiters.
  if (checkEmbeddedHtml) {
    const quotedAttrs = extractQuotedHtmlAttrValues(literal);
    for (const rawAttr of quotedAttrs) {
      if (checkEmbeddedCss && mightContainCssUrlOrEscape(rawAttr)) {
        const cssLiterals = extractCssUrlLiterals(rawAttr);
        for (const cssLit of cssLiterals) {
          if (cssLit !== rawAttr) {
            const badCss = checkLiteralForExternalHost(cssLit, expected, seenCandidates, false, false);
            if (badCss !== null) {
              return badCss;
            }
          }
        }
      }
      const attrAmp = rawAttr.indexOf('&');
      if (attrAmp !== -1 && (rawAttr.includes('&#') || rawAttr.indexOf(';', attrAmp) !== -1)) {
        const decodedAttr = decodeHtmlCharRefs(rawAttr);
        if (decodedAttr !== rawAttr) {
          const badAttr = checkLiteralForExternalHost(decodedAttr, expected, seenCandidates, checkEmbeddedCss, false);
          if (badAttr !== null) {
            return badAttr;
          }
        }
      }
    }
  }

  // Single-pass O(n) HTML5 character-reference defense for unquoted HTML attributes and bare entity strings.
  if (mightHaveHtmlRef && (literal.includes('&#') || literal.indexOf(';', firstAmp) !== -1)) {
    const decoded = decodeHtmlCharRefs(literal);
    if (decoded !== literal) {
      const badHtml = checkLiteralForExternalHost(decoded, expected, seenCandidates, checkEmbeddedCss, false);
      if (badHtml !== null) {
        return badHtml;
      }
    }
  }

  return null;
}

function scanBareNetworkUrls(source: string, expected: string, seenCandidates: Set<string>): string | null {
  BARE_NETWORK_URL_REGEX.lastIndex = 0;
  let match = BARE_NETWORK_URL_REGEX.exec(source);
  while (match !== null) {
    const rawCandidate = match[0];
    if (rawCandidate) {
      const badHost = evaluateDeduplicatedCandidate(
        {
          raw: rawCandidate,
          isProtocolRelative: false,
          isSlashless: false,
          requirePlausibleHost: false
        },
        expected,
        seenCandidates
      );
      if (badHost !== null) {
        return badHost;
      }
    }
    match = BARE_NETWORK_URL_REGEX.exec(source);
  }
  return null;
}

function parseEcmaScriptProgram(source: string): AstRecord | null {
  try {
    return parseScript(source, { webcompat: true, globalReturn: true, next: true, validateRegex: false }) as unknown as AstRecord;
  } catch {
    try {
      return parseModule(source, { webcompat: true, next: true, validateRegex: false }) as unknown as AstRecord;
    } catch {
      return null;
    }
  }
}

function isFoldableRootNode(node: AstRecord): boolean {
  const t = node.type;
  return (t === 'BinaryExpression' && node.operator === '+') || t === 'TemplateLiteral' || t === 'TaggedTemplateExpression';
}

const MAX_STATIC_FOLD_DEPTH = 32;
const MAX_STATIC_FOLD_ARRAY_LEN = 256;
const MAX_STATIC_FOLD_OBJECT_PROPS = 64;
const MAX_STATIC_FOLD_NODES = 1024;
const MAX_STATIC_FOLD_UNARY_CHAIN = 4096;
const MAX_STATIC_FOLD_STRING_LEN = 65_536;
const MAX_BIGINT_POW_EXP = 128n;
const MAX_BIGINT_SHIFT = 256n;
const MAX_BIGINT_GROWTH_OPERAND = 1n << 2048n;
const MAX_BIGINT_RESULT_BITS = 4096n;

type StaticFoldPrimitive =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'bigint'; readonly value: bigint }
  | { readonly kind: 'null' }
  | { readonly kind: 'undefined' };

type StaticFoldValue =
  | StaticFoldPrimitive
  | { readonly kind: 'regex'; readonly pattern: string; readonly flags: string }
  | { readonly kind: 'array'; readonly text: string }
  | { readonly kind: 'object' };

interface StaticFoldBudget {
  remaining: number;
  hitLimit: boolean;
}

function isObjectLikeFoldValue(val: StaticFoldValue): boolean {
  return val.kind === 'regex' || val.kind === 'array' || val.kind === 'object';
}

function isToPrimitiveString(val: StaticFoldValue): boolean {
  return val.kind === 'string' || val.kind === 'regex' || val.kind === 'array' || val.kind === 'object';
}

function staticFoldValueToString(val: StaticFoldValue): string {
  switch (val.kind) {
    case 'string':
      return val.value;
    case 'number':
      return String(val.value);
    case 'boolean':
      return val.value ? 'true' : 'false';
    case 'bigint':
      return String(val.value);
    case 'null':
      return 'null';
    case 'undefined':
      return 'undefined';
    case 'regex':
      return `/${val.pattern}/${val.flags}`;
    case 'array':
      return val.text;
    case 'object':
      return '[object Object]';
  }
}

function staticFoldToPrimitive(val: StaticFoldValue): StaticFoldPrimitive {
  if (isObjectLikeFoldValue(val)) {
    return { kind: 'string', value: staticFoldValueToString(val) };
  }
  return val as StaticFoldPrimitive;
}

function staticFoldValueToBoolean(val: StaticFoldValue): boolean {
  switch (val.kind) {
    case 'string':
      return val.value.length > 0;
    case 'number':
      return Boolean(val.value);
    case 'boolean':
      return val.value;
    case 'bigint':
      return val.value !== 0n;
    case 'null':
    case 'undefined':
      return false;
    case 'regex':
    case 'array':
    case 'object':
      return true;
  }
}

function staticFoldValueToNumber(val: StaticFoldValue): number | null {
  switch (val.kind) {
    case 'string':
      return Number(val.value);
    case 'number':
      return val.value;
    case 'boolean':
      return val.value ? 1 : 0;
    case 'bigint':
      return null;
    case 'null':
      return 0;
    case 'undefined':
    case 'regex':
    case 'object':
      return Number.NaN;
    case 'array':
      return Number(val.text);
  }
}

function staticFoldValueTypeof(val: StaticFoldValue): string {
  switch (val.kind) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'bigint':
      return 'bigint';
    case 'undefined':
      return 'undefined';
    case 'null':
    case 'regex':
    case 'array':
    case 'object':
      return 'object';
  }
}

function safeStringToBigInt(str: string): bigint | null {
  if (str.length > 1024) {
    return null;
  }
  try {
    return BigInt(str);
  } catch {
    return null;
  }
}

function strictEqualsStaticFoldValues(left: StaticFoldValue, right: StaticFoldValue): boolean {
  if (isObjectLikeFoldValue(left) || isObjectLikeFoldValue(right)) {
    return false;
  }
  if (left.kind !== right.kind) {
    return false;
  }
  switch (left.kind) {
    case 'null':
    case 'undefined':
      return true;
    case 'string':
      return left.value === (right as { kind: 'string'; value: string }).value;
    case 'number':
      return left.value === (right as { kind: 'number'; value: number }).value;
    case 'boolean':
      return left.value === (right as { kind: 'boolean'; value: boolean }).value;
    case 'bigint':
      return left.value === (right as { kind: 'bigint'; value: bigint }).value;
    default:
      return false;
  }
}

function abstractEqualsPrimitives(left: StaticFoldPrimitive, right: StaticFoldPrimitive): boolean {
  let l = left;
  let r = right;
  for (let step = 0; step < 3; step += 1) {
    if (l.kind === r.kind) {
      return strictEqualsStaticFoldValues(l, r);
    }
    if ((l.kind === 'null' && r.kind === 'undefined') || (l.kind === 'undefined' && r.kind === 'null')) {
      return true;
    }
    if (l.kind === 'null' || l.kind === 'undefined' || r.kind === 'null' || r.kind === 'undefined') {
      return false;
    }
    if (l.kind === 'boolean') {
      l = { kind: 'number', value: l.value ? 1 : 0 };
      continue;
    }
    if (r.kind === 'boolean') {
      r = { kind: 'number', value: r.value ? 1 : 0 };
      continue;
    }
    if (l.kind === 'number' && r.kind === 'string') {
      return l.value === Number(r.value);
    }
    if (l.kind === 'string' && r.kind === 'number') {
      return Number(l.value) === r.value;
    }
    if (l.kind === 'bigint' && r.kind === 'string') {
      const parsed = safeStringToBigInt(r.value);
      return parsed !== null && l.value === parsed;
    }
    if (l.kind === 'string' && r.kind === 'bigint') {
      const parsed = safeStringToBigInt(l.value);
      return parsed !== null && parsed === r.value;
    }
    if (l.kind === 'bigint' && r.kind === 'number') {
      if (!Number.isFinite(r.value) || !Number.isInteger(r.value)) {
        return false;
      }
      return l.value === BigInt(r.value);
    }
    if (l.kind === 'number' && r.kind === 'bigint') {
      if (!Number.isFinite(l.value) || !Number.isInteger(l.value)) {
        return false;
      }
      return BigInt(l.value) === r.value;
    }
    return false;
  }
  return false;
}

function abstractEqualsStaticFoldValues(left: StaticFoldValue, right: StaticFoldValue): boolean {
  const leftObj = isObjectLikeFoldValue(left);
  const rightObj = isObjectLikeFoldValue(right);
  if (leftObj && rightObj) {
    return false;
  }
  if (
    (leftObj && (right.kind === 'null' || right.kind === 'undefined'))
    || (rightObj && (left.kind === 'null' || left.kind === 'undefined'))
  ) {
    return false;
  }
  return abstractEqualsPrimitives(staticFoldToPrimitive(left), staticFoldToPrimitive(right));
}

function compareIsLessThan(left: StaticFoldValue, right: StaticFoldValue): boolean | undefined {
  const lp = staticFoldToPrimitive(left);
  const rp = staticFoldToPrimitive(right);
  if (lp.kind === 'string' && rp.kind === 'string') {
    return lp.value < rp.value;
  }
  if (lp.kind === 'bigint' && rp.kind === 'string') {
    const rb = safeStringToBigInt(rp.value);
    return rb === null ? undefined : lp.value < rb;
  }
  if (lp.kind === 'string' && rp.kind === 'bigint') {
    const lb = safeStringToBigInt(lp.value);
    return lb === null ? undefined : lb < rp.value;
  }
  if (lp.kind === 'bigint' && rp.kind === 'bigint') {
    return lp.value < rp.value;
  }
  if (lp.kind === 'bigint') {
    const rn = staticFoldValueToNumber(rp);
    if (rn === null || Number.isNaN(rn)) {
      return undefined;
    }
    if (rn === Number.POSITIVE_INFINITY) {
      return true;
    }
    if (rn === Number.NEGATIVE_INFINITY) {
      return false;
    }
    const floor = Math.floor(rn);
    const floorBi = BigInt(floor);
    return rn === floor ? lp.value < floorBi : lp.value <= floorBi;
  }
  if (rp.kind === 'bigint') {
    const ln = staticFoldValueToNumber(lp);
    if (ln === null || Number.isNaN(ln)) {
      return undefined;
    }
    if (ln === Number.NEGATIVE_INFINITY) {
      return true;
    }
    if (ln === Number.POSITIVE_INFINITY) {
      return false;
    }
    const floor = Math.floor(ln);
    const floorBi = BigInt(floor);
    return floorBi < rp.value;
  }
  const ln = staticFoldValueToNumber(lp);
  const rn = staticFoldValueToNumber(rp);
  if (ln === null || rn === null || Number.isNaN(ln) || Number.isNaN(rn)) {
    return undefined;
  }
  return ln < rn;
}

function recordDiscardedSideString(val: StaticFoldValue, sideStrings: string[] | undefined): void {
  if (!sideStrings) {
    return;
  }
  if (val.kind === 'string' && val.value.length > 0) {
    sideStrings.push(val.value);
  }
}

function isWithinBigIntGrowthOperand(val: bigint): boolean {
  return val >= -MAX_BIGINT_GROWTH_OPERAND && val <= MAX_BIGINT_GROWTH_OPERAND;
}

function evaluateStaticBinaryOp(
  op: string,
  left: StaticFoldValue,
  right: StaticFoldValue,
  budget: StaticFoldBudget,
  sideStrings: string[] | undefined
): StaticFoldValue | null {
  switch (op) {
    case '+': {
      if (isToPrimitiveString(left) || isToPrimitiveString(right)) {
        const ls = staticFoldValueToString(left);
        const rs = staticFoldValueToString(right);
        if (ls.length + rs.length > MAX_STATIC_FOLD_STRING_LEN) {
          budget.hitLimit = true;
          return null;
        }
        return { kind: 'string', value: ls + rs };
      }
      if (left.kind === 'bigint' || right.kind === 'bigint') {
        if (left.kind === 'bigint' && right.kind === 'bigint') {
          if (!isWithinBigIntGrowthOperand(left.value) || !isWithinBigIntGrowthOperand(right.value)) {
            budget.hitLimit = true;
            return null;
          }
          return { kind: 'bigint', value: left.value + right.value };
        }
        return null;
      }
      const ln = staticFoldValueToNumber(left);
      const rn = staticFoldValueToNumber(right);
      if (ln === null || rn === null) {
        return null;
      }
      return { kind: 'number', value: ln + rn };
    }
    case '-':
    case '*':
    case '/':
    case '%':
    case '**': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      if (left.kind === 'bigint' || right.kind === 'bigint') {
        if (left.kind !== 'bigint' || right.kind !== 'bigint') {
          return null;
        }
        if (op === '-') {
          if (!isWithinBigIntGrowthOperand(left.value) || !isWithinBigIntGrowthOperand(right.value)) {
            budget.hitLimit = true;
            return null;
          }
          return { kind: 'bigint', value: left.value - right.value };
        }
        if (op === '*') {
          if (left.value === 0n || right.value === 0n) {
            return { kind: 'bigint', value: 0n };
          }
          if (!isWithinBigIntGrowthOperand(left.value) || !isWithinBigIntGrowthOperand(right.value)) {
            budget.hitLimit = true;
            return null;
          }
          return { kind: 'bigint', value: left.value * right.value };
        }
        if (op === '/') {
          if (right.value === 0n) {
            return null;
          }
          if (!isWithinBigIntGrowthOperand(left.value) || !isWithinBigIntGrowthOperand(right.value)) {
            budget.hitLimit = true;
            return null;
          }
          return { kind: 'bigint', value: left.value / right.value };
        }
        if (op === '%') {
          if (right.value === 0n) {
            return null;
          }
          if (!isWithinBigIntGrowthOperand(left.value) || !isWithinBigIntGrowthOperand(right.value)) {
            budget.hitLimit = true;
            return null;
          }
          return { kind: 'bigint', value: left.value % right.value };
        }
        // op === '**'
        if (right.value < 0n) {
          return null;
        }
        if (right.value === 0n) {
          return { kind: 'bigint', value: 1n };
        }
        if (left.value === 0n || left.value === 1n) {
          return left;
        }
        if (left.value === -1n) {
          return { kind: 'bigint', value: (right.value & 1n) === 0n ? 1n : -1n };
        }
        if (right.value === 1n) {
          return left;
        }
        if (right.value > MAX_BIGINT_POW_EXP || !isWithinBigIntGrowthOperand(left.value)) {
          budget.hitLimit = true;
          return null;
        }
        const absBase = left.value < 0n ? -left.value : left.value;
        const estBits = BigInt(absBase.toString(16).length * 4) * right.value;
        if (estBits > MAX_BIGINT_RESULT_BITS) {
          budget.hitLimit = true;
          return null;
        }
        return { kind: 'bigint', value: left.value ** right.value };
      }
      const ln = staticFoldValueToNumber(left);
      const rn = staticFoldValueToNumber(right);
      if (ln === null || rn === null) {
        return null;
      }
      if (op === '-') {
        return { kind: 'number', value: ln - rn };
      }
      if (op === '*') {
        return { kind: 'number', value: ln * rn };
      }
      if (op === '/') {
        return { kind: 'number', value: ln / rn };
      }
      if (op === '%') {
        return { kind: 'number', value: ln % rn };
      }
      return { kind: 'number', value: ln ** rn };
    }
    case '|':
    case '&':
    case '^':
    case '<<':
    case '>>':
    case '>>>': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      if (op === '>>>') {
        if (left.kind === 'bigint' || right.kind === 'bigint') {
          return null;
        }
        const ln = staticFoldValueToNumber(left);
        const rn = staticFoldValueToNumber(right);
        return ln === null || rn === null ? null : { kind: 'number', value: ln >>> rn };
      }
      if (left.kind === 'bigint' || right.kind === 'bigint') {
        if (left.kind !== 'bigint' || right.kind !== 'bigint') {
          return null;
        }
        if (op === '|' || op === '&' || op === '^') {
          if (!isWithinBigIntGrowthOperand(left.value) || !isWithinBigIntGrowthOperand(right.value)) {
            budget.hitLimit = true;
            return null;
          }
          if (op === '|') {
            return { kind: 'bigint', value: left.value | right.value };
          }
          if (op === '&') {
            return { kind: 'bigint', value: left.value & right.value };
          }
          return { kind: 'bigint', value: left.value ^ right.value };
        }
        if (right.value < -MAX_BIGINT_SHIFT || right.value > MAX_BIGINT_SHIFT) {
          budget.hitLimit = true;
          return null;
        }
        if (left.value !== 0n && !isWithinBigIntGrowthOperand(left.value)) {
          budget.hitLimit = true;
          return null;
        }
        return { kind: 'bigint', value: op === '<<' ? left.value << right.value : left.value >> right.value };
      }
      const ln = staticFoldValueToNumber(left);
      const rn = staticFoldValueToNumber(right);
      if (ln === null || rn === null) {
        return null;
      }
      if (op === '|') {
        return { kind: 'number', value: ln | rn };
      }
      if (op === '&') {
        return { kind: 'number', value: ln & rn };
      }
      if (op === '^') {
        return { kind: 'number', value: ln ^ rn };
      }
      if (op === '<<') {
        return { kind: 'number', value: ln << rn };
      }
      return { kind: 'number', value: ln >> rn };
    }
    case '===':
    case '!==': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      const eq = strictEqualsStaticFoldValues(left, right);
      return { kind: 'boolean', value: op === '===' ? eq : !eq };
    }
    case '==':
    case '!=': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      const eq = abstractEqualsStaticFoldValues(left, right);
      return { kind: 'boolean', value: op === '==' ? eq : !eq };
    }
    case '<': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      return { kind: 'boolean', value: compareIsLessThan(left, right) === true };
    }
    case '<=': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      const r = compareIsLessThan(right, left);
      return { kind: 'boolean', value: r === false };
    }
    case '>': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      return { kind: 'boolean', value: compareIsLessThan(right, left) === true };
    }
    case '>=': {
      recordDiscardedSideString(left, sideStrings);
      recordDiscardedSideString(right, sideStrings);
      const r = compareIsLessThan(left, right);
      return { kind: 'boolean', value: r === false };
    }
    default:
      return null;
  }
}

function evaluateStaticPrimitiveNodeInner(
  node: AstRecord,
  depth: number,
  budget: StaticFoldBudget,
  evalMemo: WeakMap<AstRecord, StaticFoldValue | null>,
  sideStrings: string[] | undefined
): StaticFoldValue | null {
  const nodeType = node.type;
  if (nodeType === 'Literal') {
    const regex = node.regex;
    if (regex && typeof regex === 'object') {
      const pattern = (regex as { pattern?: unknown }).pattern;
      const flags = (regex as { flags?: unknown }).flags;
      if (typeof pattern === 'string' && typeof flags === 'string') {
        // ECMAScript §22.2.6.4 canonical flag order (`dgimsuvy` is strictly alphabetical).
        const canonicalFlags = flags.length > 1 ? flags.split('').sort().join('') : flags;
        return { kind: 'regex', pattern, flags: canonicalFlags };
      }
      return null;
    }
    const value = node.value;
    if (typeof value === 'string') {
      return { kind: 'string', value };
    }
    if (typeof value === 'number') {
      return { kind: 'number', value };
    }
    if (typeof value === 'boolean') {
      return { kind: 'boolean', value };
    }
    if (typeof value === 'bigint') {
      return { kind: 'bigint', value };
    }
    if (typeof node.bigint === 'string') {
      try {
        return { kind: 'bigint', value: BigInt(node.bigint) };
      } catch {
        return null;
      }
    }
    if (value === null) {
      return { kind: 'null' };
    }
    return null;
  }

  if (nodeType === 'Identifier') {
    const name = node.name;
    if (name === 'undefined') {
      return { kind: 'undefined' };
    }
    if (name === 'NaN') {
      return { kind: 'number', value: Number.NaN };
    }
    if (name === 'Infinity') {
      return { kind: 'number', value: Number.POSITIVE_INFINITY };
    }
    return null;
  }

  if (nodeType === 'UnaryExpression') {
    // Iteratively collapse consecutive unary chains (`!!!!!!!!!0`, up to 4096 deep) with O(1) stack depth.
    const ops: string[] = [];
    let cur: AstRecord = node;
    while (cur.type === 'UnaryExpression') {
      if (ops.length >= MAX_STATIC_FOLD_UNARY_CHAIN) {
        budget.hitLimit = true;
        return null;
      }
      const op = cur.operator;
      const argNode = cur.argument as AstRecord | undefined;
      if (
        (op !== '+' && op !== '-' && op !== '!' && op !== '~' && op !== 'void' && op !== 'typeof')
        || !argNode
        || typeof argNode !== 'object'
        || typeof argNode.type !== 'string'
      ) {
        return null;
      }
      ops.push(op);
      cur = argNode;
    }
    let val = evaluateStaticPrimitiveNode(cur, depth + 1, budget, evalMemo, sideStrings);
    if (val === null) {
      return null;
    }
    recordDiscardedSideString(val, sideStrings);
    for (let idx = ops.length - 1; idx >= 0; idx -= 1) {
      const op = ops[idx];
      switch (op) {
        case '+': {
          const num = staticFoldValueToNumber(val);
          if (num === null) {
            return null;
          }
          val = { kind: 'number', value: num };
          break;
        }
        case '-': {
          if (val.kind === 'bigint') {
            if (!isWithinBigIntGrowthOperand(val.value)) {
              budget.hitLimit = true;
              return null;
            }
            val = { kind: 'bigint', value: -val.value };
          } else {
            const num = staticFoldValueToNumber(val);
            if (num === null) {
              return null;
            }
            val = { kind: 'number', value: -num };
          }
          break;
        }
        case '!':
          val = { kind: 'boolean', value: !staticFoldValueToBoolean(val) };
          break;
        case '~': {
          if (val.kind === 'bigint') {
            if (!isWithinBigIntGrowthOperand(val.value)) {
              budget.hitLimit = true;
              return null;
            }
            val = { kind: 'bigint', value: ~val.value };
          } else {
            const num = staticFoldValueToNumber(val);
            if (num === null) {
              return null;
            }
            val = { kind: 'number', value: ~num };
          }
          break;
        }
        case 'void':
          val = { kind: 'undefined' };
          break;
        case 'typeof':
          val = { kind: 'string', value: staticFoldValueTypeof(val) };
          break;
        default:
          return null;
      }
    }
    return val;
  }

  if (nodeType === 'BinaryExpression') {
    const op = node.operator;
    const leftNode = node.left as AstRecord | undefined;
    const rightNode = node.right as AstRecord | undefined;
    if (
      typeof op !== 'string'
      || !leftNode
      || !rightNode
      || typeof leftNode !== 'object'
      || typeof rightNode !== 'object'
      || typeof leftNode.type !== 'string'
      || typeof rightNode.type !== 'string'
    ) {
      return null;
    }
    const left = evaluateStaticPrimitiveNode(leftNode, depth + 1, budget, evalMemo, sideStrings);
    if (left === null) {
      return null;
    }
    const right = evaluateStaticPrimitiveNode(rightNode, depth + 1, budget, evalMemo, sideStrings);
    if (right === null) {
      return null;
    }
    return evaluateStaticBinaryOp(op, left, right, budget, sideStrings);
  }

  if (nodeType === 'TemplateLiteral') {
    const quasis = node.quasis;
    const expressions = node.expressions;
    if (!Array.isArray(quasis) || !Array.isArray(expressions)) {
      return null;
    }
    const parts: string[] = [];
    let totalLen = 0;
    for (let idx = 0; idx < quasis.length; idx += 1) {
      const quasi = quasis[idx] as AstRecord | undefined;
      if (!quasi || typeof quasi !== 'object') {
        return null;
      }
      const val = quasi.value;
      if (!val || typeof val !== 'object') {
        return null;
      }
      const cooked = (val as { cooked?: unknown }).cooked;
      if (typeof cooked !== 'string') {
        return null;
      }
      totalLen += cooked.length;
      if (totalLen > MAX_STATIC_FOLD_STRING_LEN) {
        budget.hitLimit = true;
        return null;
      }
      parts.push(cooked);
      if (idx < expressions.length) {
        const expr = expressions[idx] as AstRecord | undefined;
        if (!expr || typeof expr !== 'object' || typeof expr.type !== 'string') {
          return null;
        }
        const evaluated = evaluateStaticPrimitiveNode(expr, depth + 1, budget, evalMemo, sideStrings);
        if (evaluated === null) {
          return null;
        }
        const str = staticFoldValueToString(evaluated);
        totalLen += str.length;
        if (totalLen > MAX_STATIC_FOLD_STRING_LEN) {
          budget.hitLimit = true;
          return null;
        }
        parts.push(str);
      }
    }
    return { kind: 'string', value: parts.join('') };
  }

  if (nodeType === 'LogicalExpression') {
    const op = node.operator;
    const leftNode = node.left as AstRecord | undefined;
    const rightNode = node.right as AstRecord | undefined;
    if (
      (op !== '&&' && op !== '||' && op !== '??')
      || !leftNode
      || !rightNode
      || typeof leftNode !== 'object'
      || typeof rightNode !== 'object'
      || typeof leftNode.type !== 'string'
      || typeof rightNode.type !== 'string'
    ) {
      return null;
    }
    // CRITICAL SAFETY INVARIANT: always evaluate BOTH operands so untaken side-effecting
    // subtrees (e.g. `true || fetch("https://evil.example")`) are NEVER swallowed.
    const left = evaluateStaticPrimitiveNode(leftNode, depth + 1, budget, evalMemo, sideStrings);
    if (left === null) {
      return null;
    }
    const right = evaluateStaticPrimitiveNode(rightNode, depth + 1, budget, evalMemo, sideStrings);
    if (right === null) {
      return null;
    }
    if (op === '&&') {
      const takeRight = staticFoldValueToBoolean(left);
      recordDiscardedSideString(takeRight ? left : right, sideStrings);
      return takeRight ? right : left;
    }
    if (op === '||') {
      const takeLeft = staticFoldValueToBoolean(left);
      recordDiscardedSideString(takeLeft ? right : left, sideStrings);
      return takeLeft ? left : right;
    }
    const takeRight = left.kind === 'null' || left.kind === 'undefined';
    recordDiscardedSideString(takeRight ? left : right, sideStrings);
    return takeRight ? right : left;
  }

  if (nodeType === 'ConditionalExpression') {
    const testNode = node.test as AstRecord | undefined;
    const consNode = node.consequent as AstRecord | undefined;
    const altNode = node.alternate as AstRecord | undefined;
    if (
      !testNode
      || !consNode
      || !altNode
      || typeof testNode !== 'object'
      || typeof consNode !== 'object'
      || typeof altNode !== 'object'
      || typeof testNode.type !== 'string'
      || typeof consNode.type !== 'string'
      || typeof altNode.type !== 'string'
    ) {
      return null;
    }
    // CRITICAL SAFETY INVARIANT: evaluate ALL THREE subtrees so untaken side-effecting
    // branches (e.g. `1 ? 0 : fetch("https://evil.example")`) are NEVER swallowed.
    const test = evaluateStaticPrimitiveNode(testNode, depth + 1, budget, evalMemo, sideStrings);
    if (test === null) {
      return null;
    }
    const consequent = evaluateStaticPrimitiveNode(consNode, depth + 1, budget, evalMemo, sideStrings);
    if (consequent === null) {
      return null;
    }
    const alternate = evaluateStaticPrimitiveNode(altNode, depth + 1, budget, evalMemo, sideStrings);
    if (alternate === null) {
      return null;
    }
    recordDiscardedSideString(test, sideStrings);
    const takeConsequent = staticFoldValueToBoolean(test);
    recordDiscardedSideString(takeConsequent ? alternate : consequent, sideStrings);
    return takeConsequent ? consequent : alternate;
  }

  if (nodeType === 'SequenceExpression') {
    const expressions = node.expressions;
    if (!Array.isArray(expressions) || expressions.length === 0 || expressions.length > MAX_STATIC_FOLD_ARRAY_LEN) {
      return null;
    }
    // CRITICAL SAFETY INVARIANT: evaluate ALL sequence items so discarded side-effecting
    // expressions (e.g. `(fetch("https://evil.example"), 0)`) are NEVER swallowed.
    let last: StaticFoldValue | null = null;
    for (let idx = 0; idx < expressions.length; idx += 1) {
      const expr = expressions[idx];
      if (!expr || typeof expr !== 'object' || typeof (expr as AstRecord).type !== 'string') {
        return null;
      }
      const evaluated = evaluateStaticPrimitiveNode(expr as AstRecord, depth + 1, budget, evalMemo, sideStrings);
      if (evaluated === null) {
        return null;
      }
      if (idx < expressions.length - 1) {
        recordDiscardedSideString(evaluated, sideStrings);
      }
      last = evaluated;
    }
    return last;
  }

  if (nodeType === 'ArrayExpression') {
    // Iteratively unwrap single-element non-hole, non-spread nested arrays (`[[[[0]]]]`) in O(1) stack depth.
    let cur: AstRecord = node;
    let wrappedCount = 0;
    while (cur.type === 'ArrayExpression') {
      const elems = cur.elements;
      if (!Array.isArray(elems) || elems.length !== 1) {
        break;
      }
      const single = elems[0];
      if (!single || typeof single !== 'object') {
        break;
      }
      const singleRec = single as AstRecord;
      if (typeof singleRec.type !== 'string' || singleRec.type === 'SpreadElement') {
        return null;
      }
      if (wrappedCount >= MAX_STATIC_FOLD_UNARY_CHAIN) {
        budget.hitLimit = true;
        return null;
      }
      cur = singleRec;
      wrappedCount += 1;
    }

    if (wrappedCount > 0 && cur.type !== 'ArrayExpression') {
      const evaluated = evaluateStaticPrimitiveNode(cur, depth + 1, budget, evalMemo, sideStrings);
      if (evaluated === null) {
        return null;
      }
      const text = evaluated.kind === 'null' || evaluated.kind === 'undefined' ? '' : staticFoldValueToString(evaluated);
      return { kind: 'array', text };
    }

    const elements = cur.elements;
    if (!Array.isArray(elements)) {
      return null;
    }
    if (elements.length > MAX_STATIC_FOLD_ARRAY_LEN) {
      budget.hitLimit = true;
      return null;
    }
    if (elements.length === 0) {
      return { kind: 'array', text: '' };
    }
    const parts: string[] = [];
    let totalLen = 0;
    for (const el of elements) {
      if (el === null) {
        totalLen += parts.length > 0 ? 1 : 0;
        parts.push('');
        continue;
      }
      if (!el || typeof el !== 'object') {
        return null;
      }
      const elRec = el as AstRecord;
      if (typeof elRec.type !== 'string' || elRec.type === 'SpreadElement') {
        return null;
      }
      const evaluated = evaluateStaticPrimitiveNode(elRec, depth + 1, budget, evalMemo, sideStrings);
      if (evaluated === null) {
        return null;
      }
      const part = evaluated.kind === 'null' || evaluated.kind === 'undefined' ? '' : staticFoldValueToString(evaluated);
      totalLen += part.length + (parts.length > 0 ? 1 : 0);
      if (totalLen > MAX_STATIC_FOLD_STRING_LEN) {
        budget.hitLimit = true;
        return null;
      }
      parts.push(part);
    }
    return { kind: 'array', text: parts.join(',') };
  }

  if (nodeType === 'ObjectExpression') {
    const properties = node.properties;
    if (!Array.isArray(properties)) {
      return null;
    }
    if (properties.length > MAX_STATIC_FOLD_OBJECT_PROPS) {
      budget.hitLimit = true;
      return null;
    }
    if (properties.length === 0) {
      return { kind: 'object' };
    }
    for (const prop of properties) {
      if (!prop || typeof prop !== 'object') {
        return null;
      }
      const propRec = prop as AstRecord;
      if (propRec.type !== 'Property' || propRec.computed === true || propRec.kind !== 'init' || propRec.method === true) {
        return null;
      }
      const keyNode = propRec.key as AstRecord | undefined;
      const valNode = propRec.value as AstRecord | undefined;
      if (!keyNode || typeof keyNode !== 'object' || !valNode || typeof valNode !== 'object' || typeof valNode.type !== 'string') {
        return null;
      }
      let keyName: string | null = null;
      if (keyNode.type === 'Identifier' && typeof keyNode.name === 'string') {
        keyName = keyNode.name;
      } else if (keyNode.type === 'Literal') {
        if (typeof keyNode.value === 'string') {
          keyName = keyNode.value;
        } else if (typeof keyNode.value === 'number' || typeof keyNode.value === 'bigint') {
          keyName = String(keyNode.value);
        } else if (typeof keyNode.bigint === 'string') {
          try {
            keyName = String(BigInt(keyNode.bigint));
          } catch {
            return null;
          }
        }
      }
      if (keyName === null || keyName === 'toString' || keyName === 'valueOf' || keyName === '__proto__' || keyName === 'constructor') {
        return null;
      }
      const evaluatedVal = evaluateStaticPrimitiveNode(valNode, depth + 1, budget, evalMemo, sideStrings);
      if (evaluatedVal === null) {
        return null;
      }
      recordDiscardedSideString(evaluatedVal, sideStrings);
    }
    return { kind: 'object' };
  }

  return null;
}

function evaluateStaticPrimitiveNode(
  node: AstRecord,
  depth: number,
  budget: StaticFoldBudget,
  evalMemo: WeakMap<AstRecord, StaticFoldValue | null>,
  sideStrings: string[] | undefined
): StaticFoldValue | null {
  const cached = evalMemo.get(node);
  if (cached !== undefined) {
    return cached;
  }
  if (depth > MAX_STATIC_FOLD_DEPTH || budget.remaining <= 0) {
    budget.hitLimit = true;
    return null;
  }
  budget.remaining -= 1;

  const prevHitLimit = budget.hitLimit;
  budget.hitLimit = false;
  const result = evaluateStaticPrimitiveNodeInner(node, depth, budget, evalMemo, sideStrings);
  if (result !== null) {
    evalMemo.set(node, result);
    budget.hitLimit = prevHitLimit;
    return result;
  }
  if (!budget.hitLimit) {
    evalMemo.set(node, null);
  }
  budget.hitLimit = prevHitLimit || budget.hitLimit;
  return null;
}

function isObviouslyNonNumericNode(node: AstRecord | undefined): boolean {
  if (!node || typeof node !== 'object') {
    return true;
  }
  const t = node.type;
  if (t === 'Literal') {
    return typeof node.value === 'string' || Boolean(node.regex && typeof node.regex === 'object');
  }
  return t === 'TemplateLiteral' || t === 'TaggedTemplateExpression' || t === 'ArrayExpression' || t === 'ObjectExpression';
}

/**
 * Strictly O(n) iterative post-order evaluator for static numeric/bigint `BinaryExpression('+')`
 * subtrees (e.g. `(1572395040 + 2)`, `(8000 + 80)`, `(true + true + 125)`, or 10,000-node numeric
 * `+` chains). Never intercepts string-producing `+` trees so lossless `cookedParts`/`rawParts`
 * concatenation for strings and tagged templates (`String.raw`) remains untouched.
 */
function tryFoldStaticNumericAddition(
  root: AstRecord,
  evalMemo: WeakMap<AstRecord, StaticFoldValue | null>,
  notStaticNumericCache: WeakSet<AstRecord>,
  sideStrings: string[]
): StaticFoldValue | null {
  if (notStaticNumericCache.has(root)) {
    return null;
  }
  const cachedRoot = evalMemo.get(root);
  if (cachedRoot !== undefined) {
    if (cachedRoot !== null && (cachedRoot.kind === 'number' || cachedRoot.kind === 'bigint')) {
      return cachedRoot;
    }
    notStaticNumericCache.add(root);
    return null;
  }

  const stack: AstRecord[] = [root];
  const state: number[] = [0]; // 0 = expand, 1 = combine left + right
  const values: StaticFoldValue[] = [];

  const abort = (failingPlusNode?: AstRecord): null => {
    if (failingPlusNode) {
      notStaticNumericCache.add(failingPlusNode);
    }
    for (let idx = 0; idx < stack.length; idx += 1) {
      if (state[idx] === 1) {
        const pending = stack[idx];
        if (pending) {
          notStaticNumericCache.add(pending);
        }
      }
    }
    return null;
  };

  while (stack.length > 0) {
    const cur = stack.pop();
    const st = state.pop();
    if (!cur || st === undefined) {
      return abort();
    }

    if (st === 1) {
      const rightVal = values.pop();
      const leftVal = values.pop();
      if (!leftVal || !rightVal) {
        return abort(cur);
      }
      if (isToPrimitiveString(leftVal) || isToPrimitiveString(rightVal)) {
        return abort(cur);
      }
      if (leftVal.kind === 'bigint' || rightVal.kind === 'bigint') {
        if (leftVal.kind !== 'bigint' || rightVal.kind !== 'bigint') {
          evalMemo.set(cur, null);
          return abort(cur);
        }
        if (!isWithinBigIntGrowthOperand(leftVal.value) || !isWithinBigIntGrowthOperand(rightVal.value)) {
          return abort(cur);
        }
        const sum: StaticFoldValue = { kind: 'bigint', value: leftVal.value + rightVal.value };
        evalMemo.set(cur, sum);
        values.push(sum);
        continue;
      }
      const ln = staticFoldValueToNumber(leftVal);
      const rn = staticFoldValueToNumber(rightVal);
      if (ln === null || rn === null) {
        evalMemo.set(cur, null);
        return abort(cur);
      }
      const sum: StaticFoldValue = { kind: 'number', value: ln + rn };
      evalMemo.set(cur, sum);
      values.push(sum);
      continue;
    }

    if (cur.type === 'BinaryExpression' && cur.operator === '+') {
      if (notStaticNumericCache.has(cur)) {
        return abort(cur);
      }
      const cached = evalMemo.get(cur);
      if (cached !== undefined) {
        if (cached !== null && (cached.kind === 'number' || cached.kind === 'bigint')) {
          values.push(cached);
          continue;
        }
        return abort(cur);
      }
      const left = cur.left as AstRecord | undefined;
      const right = cur.right as AstRecord | undefined;
      if (!left || !right || isObviouslyNonNumericNode(left) || isObviouslyNonNumericNode(right)) {
        return abort(cur);
      }
      stack.push(cur, right, left);
      state.push(1, 0, 0);
      continue;
    }

    const evaluated = evaluateStaticPrimitiveNode(cur, 0, { remaining: MAX_STATIC_FOLD_NODES, hitLimit: false }, evalMemo, sideStrings);
    if (evaluated === null || isToPrimitiveString(evaluated)) {
      return abort();
    }
    values.push(evaluated);
  }

  if (values.length !== 1) {
    return abort();
  }
  const finalVal = values[0];
  if (!finalVal || (finalVal.kind !== 'number' && finalVal.kind !== 'bigint')) {
    return abort();
  }
  return finalVal;
}

function tryFoldStaticPrimitive(
  node: AstRecord,
  evalMemo: WeakMap<AstRecord, StaticFoldValue | null>,
  sideStrings: string[]
): string | null {
  const evaluated = evaluateStaticPrimitiveNode(node, 0, { remaining: MAX_STATIC_FOLD_NODES, hitLimit: false }, evalMemo, sideStrings);
  return evaluated === null ? null : staticFoldValueToString(evaluated);
}

/**
 * Strictly O(n) lossless iterative flattening of a maximal foldable expression subtree
 * (`+` chains, `TemplateLiteral`, and ANY `TaggedTemplateExpression`), including exact
 * numeric/bigint `+` evaluation and bounded side-effect-free static constant folding.
 *
 * Every static `Literal`, `TemplateElement`, and folded static primitive in the AST is disjoint
 * in `source`, so flattening and joining once at the outermost foldable root preserves strictly
 * O(n) time with zero truncation windows and zero 2^k blowup. Non-static operands and
 * `TaggedTemplateExpression.tag` subtrees are pushed onto `externalWorkStack` for normal traversal.
 */
function flattenAndCheckFoldableRoot(
  root: AstRecord,
  externalWorkStack: AstRecord[],
  checkEmitted: (value: string) => string | null,
  evalMemo: WeakMap<AstRecord, StaticFoldValue | null>,
  notStaticNumericCache: WeakSet<AstRecord>
): string | null {
  const flatNodes: AstRecord[] = [root];
  const flatTagged: boolean[] = [false];
  let cookedParts: string[] = [];
  let rawParts: string[] = [];
  let hasDistinctRaw = false;
  const sideStrings: string[] = [];

  const drainSideStrings = (): string | null => {
    if (sideStrings.length === 0) {
      return null;
    }
    const pending = sideStrings.splice(0);
    for (const s of pending) {
      const bad = checkEmitted(s);
      if (bad !== null) {
        return bad;
      }
    }
    return null;
  };

  const flushRun = (): string | null => {
    const badSide = drainSideStrings();
    if (badSide !== null) {
      return badSide;
    }
    if (cookedParts.length > 0) {
      const cookedJoined = cookedParts.length === 1 ? (cookedParts[0] ?? '') : cookedParts.join('');
      const badCooked = checkEmitted(cookedJoined);
      if (badCooked !== null) {
        return badCooked;
      }
      if (hasDistinctRaw && rawParts.length > 0) {
        const rawJoined = rawParts.length === 1 ? (rawParts[0] ?? '') : rawParts.join('');
        if (rawJoined !== cookedJoined) {
          const badRaw = checkEmitted(rawJoined);
          if (badRaw !== null) {
            return badRaw;
          }
        }
      }
    } else if (hasDistinctRaw && rawParts.length > 0) {
      const rawJoined = rawParts.length === 1 ? (rawParts[0] ?? '') : rawParts.join('');
      const badRaw = checkEmitted(rawJoined);
      if (badRaw !== null) {
        return badRaw;
      }
    }
    cookedParts = [];
    rawParts = [];
    hasDistinctRaw = false;
    return null;
  };

  while (flatNodes.length > 0) {
    const cur = flatNodes.pop();
    const isTaggedQuasi = flatTagged.pop();
    if (!cur || isTaggedQuasi === undefined) {
      continue;
    }

    const curType = cur.type;
    if (curType === 'BinaryExpression' && cur.operator === '+') {
      const right = cur.right as AstRecord | undefined;
      const left = cur.left as AstRecord | undefined;
      if (!notStaticNumericCache.has(cur) && !isObviouslyNonNumericNode(left) && !isObviouslyNonNumericNode(right)) {
        const numericVal = tryFoldStaticNumericAddition(cur, evalMemo, notStaticNumericCache, sideStrings);
        const badSide = drainSideStrings();
        if (badSide !== null) {
          return badSide;
        }
        if (numericVal !== null) {
          const numericText = staticFoldValueToString(numericVal);
          if (numericText.length > 0) {
            cookedParts.push(numericText);
            rawParts.push(numericText);
          }
          continue;
        }
      } else {
        notStaticNumericCache.add(cur);
      }
      if (right && typeof right === 'object' && typeof right.type === 'string') {
        flatNodes.push(right);
        flatTagged.push(false);
      }
      if (left && typeof left === 'object' && typeof left.type === 'string') {
        flatNodes.push(left);
        flatTagged.push(false);
      }
      continue;
    }

    if (curType === 'TaggedTemplateExpression') {
      const tag = cur.tag as AstRecord | undefined;
      if (tag && typeof tag === 'object' && typeof tag.type === 'string') {
        externalWorkStack.push(tag);
      }
      const quasi = cur.quasi as AstRecord | undefined;
      if (quasi && typeof quasi === 'object' && typeof quasi.type === 'string') {
        flatNodes.push(quasi);
        flatTagged.push(true);
      }
      continue;
    }

    if (curType === 'TemplateLiteral') {
      const quasis = cur.quasis;
      const expressions = cur.expressions;
      if (Array.isArray(quasis) && Array.isArray(expressions)) {
        for (let idx = quasis.length - 1; idx >= 0; idx -= 1) {
          const quasi = quasis[idx] as AstRecord | undefined;
          if (quasi && typeof quasi === 'object' && typeof quasi.type === 'string') {
            flatNodes.push(quasi);
            flatTagged.push(isTaggedQuasi);
          }
          if (idx - 1 >= 0 && idx - 1 < expressions.length) {
            const expr = expressions[idx - 1] as AstRecord | undefined;
            if (expr && typeof expr === 'object' && typeof expr.type === 'string') {
              flatNodes.push(expr);
              flatTagged.push(false);
            }
          }
        }
      }
      continue;
    }

    if (curType === 'Literal' && typeof cur.value === 'string') {
      if (cur.value.length > 0) {
        cookedParts.push(cur.value);
        rawParts.push(cur.value);
      }
      continue;
    }

    if (curType === 'TemplateElement') {
      const val = cur.value;
      if (val && typeof val === 'object') {
        const cooked = (val as { cooked?: unknown }).cooked;
        const raw = (val as { raw?: unknown }).raw;
        const cookedStr = typeof cooked === 'string' ? cooked : null;
        const rawStr = typeof raw === 'string' ? raw : null;
        const effectiveCooked = cookedStr ?? rawStr ?? '';
        if (isTaggedQuasi) {
          const effectiveRaw = rawStr ?? cookedStr ?? '';
          if (effectiveRaw !== effectiveCooked) {
            hasDistinctRaw = true;
          }
          if (effectiveCooked.length > 0) {
            cookedParts.push(effectiveCooked);
          }
          if (effectiveRaw.length > 0) {
            rawParts.push(effectiveRaw);
          }
        } else if (effectiveCooked.length > 0) {
          cookedParts.push(effectiveCooked);
          rawParts.push(effectiveCooked);
        }
      }
      continue;
    }

    const foldedPrimitive = tryFoldStaticPrimitive(cur, evalMemo, sideStrings);
    const badSide = drainSideStrings();
    if (badSide !== null) {
      return badSide;
    }
    if (foldedPrimitive !== null) {
      if (foldedPrimitive.length > 0) {
        cookedParts.push(foldedPrimitive);
        rawParts.push(foldedPrimitive);
      }
      continue;
    }

    const bad = flushRun();
    if (bad !== null) {
      return bad;
    }
    externalWorkStack.push(cur);
  }

  return flushRun();
}

/**
 * Strictly iterative (explicit-stack, zero recursion) ESTree AST walk that extracts every string
 * literal (`Literal` string values, `TemplateElement` cooked + raw values) and performs strictly
 * O(n) lossless root-only static folding for `+` chains, `TemplateLiteral`, and all
 * `TaggedTemplateExpression` nodes (including bounded static constant operands).
 */
function walkAstForExternalHost(program: AstRecord, expected: string, seenCandidates: Set<string>): string | null {
  const nodeStack: AstRecord[] = [program];
  const evalMemo = new WeakMap<AstRecord, StaticFoldValue | null>();
  const notStaticNumericCache = new WeakSet<AstRecord>();

  const checkEmitted = (value: string): string | null => {
    if (!value) {
      return null;
    }
    return checkLiteralForExternalHost(value, expected, seenCandidates, true, true);
  };

  while (nodeStack.length > 0) {
    const node = nodeStack.pop();
    if (!node) {
      continue;
    }

    if (isFoldableRootNode(node)) {
      const bad = flattenAndCheckFoldableRoot(node, nodeStack, checkEmitted, evalMemo, notStaticNumericCache);
      if (bad !== null) {
        return bad;
      }
      continue;
    }

    const nodeType = node.type;
    if (nodeType === 'Literal') {
      const value = node.value;
      if (typeof value === 'string' && value.length > 0) {
        const bad = checkEmitted(value);
        if (bad !== null) {
          return bad;
        }
      }
      continue;
    }

    if (
      nodeType === 'Identifier'
      || nodeType === 'PrivateIdentifier'
      || nodeType === 'ThisExpression'
      || nodeType === 'Super'
      || nodeType === 'EmptyStatement'
      || nodeType === 'DebuggerStatement'
    ) {
      continue;
    }

    if (nodeType === 'TemplateElement') {
      const val = node.value;
      if (val && typeof val === 'object') {
        const cooked = (val as { cooked?: unknown }).cooked;
        const raw = (val as { raw?: unknown }).raw;
        if (typeof cooked === 'string' && cooked.length > 0) {
          const bad = checkEmitted(cooked);
          if (bad !== null) {
            return bad;
          }
        }
        if (typeof raw === 'string' && raw !== cooked && raw.length > 0) {
          const bad = checkEmitted(raw);
          if (bad !== null) {
            return bad;
          }
        }
      }
      continue;
    }

    for (const key in node) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range' || key === 'raw' || key === 'regex') {
        continue;
      }
      const child = node[key];
      if (!child || typeof child !== 'object') {
        continue;
      }
      if (Array.isArray(child)) {
        for (let idx = child.length - 1; idx >= 0; idx -= 1) {
          const item = child[idx];
          if (item && typeof item === 'object' && typeof (item as AstRecord).type === 'string') {
            nodeStack.push(item as AstRecord);
          }
        }
      } else if (typeof (child as AstRecord).type === 'string') {
        nodeStack.push(child as AstRecord);
      }
    }
  }

  return null;
}

/**
 * Strictly O(n) linear fallback for non-strict (`requireValidJs: false`) direct calls when `source`
 * is malformed JS (e.g. truncated synthetic fuzz inputs or non-JS snippets).
 */
function scanMalformedQuotedStrings(source: string, expected: string, seenCandidates: Set<string>): string | null {
  const len = source.length;
  let i = 0;
  while (i < len) {
    const code = source.charCodeAt(i);
    if (code === 0x22 || code === 0x27 || code === 0x60) {
      const quote = code;
      const start = i + 1;
      i += 1;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 0x5c) {
          i += i + 1 < len ? 2 : 1;
          continue;
        }
        if (c === quote) {
          break;
        }
        i += 1;
      }
      if (i > start) {
        const bad = checkLiteralForExternalHost(source.slice(start, i), expected, seenCandidates, false);
        if (bad !== null) {
          return bad;
        }
      }
      if (i < len && source.charCodeAt(i) === quote) {
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return null;
}

export function firstExternalCssHost(css: string, siteHost: string): string | null {
  const expected = normalizeExpectedSiteHost(siteHost);
  if (!expected || !css) {
    return null;
  }

  const seenCandidates = new Set<string>();
  const cssLiterals = extractCssUrlLiterals(css);
  for (const literal of cssLiterals) {
    const badHost = checkLiteralForExternalHost(literal, expected, seenCandidates, false, false);
    if (badHost !== null) {
      return badHost;
    }
  }

  return scanBareNetworkUrls(css, expected, seenCandidates);
}

export function firstExternalHost(source: string, siteHost: string, options?: FirstExternalHostOptions): string | null {
  const expected = normalizeExpectedSiteHost(siteHost);
  if (!expected) {
    return null;
  }

  const seenCandidates = new Set<string>();
  const program = parseEcmaScriptProgram(source);
  if (program !== null) {
    // Pass 1: Spec-compliant ESTree AST string extraction + lossless root-only static folding.
    const astBadHost = walkAstForExternalHost(program, expected, seenCandidates);
    if (astBadHost !== null) {
      return astBadHost;
    }
    // Pass 2: Unconditional bare-source defense-in-depth scan (covers bare URLs parsed as
    // LabeledStatement + line comment and plain external URLs inside JS comments without
    // false-positiving on escaped URL regex literals or dynamic `${...}` template hosts).
    return scanBareNetworkUrls(source, expected, seenCandidates);
  }

  // Both `parseScript` and `parseModule` threw (syntax error, non-JS snippet, or deep-nesting DoS).
  // Check bare network URLs first so obvious external URLs report their exact host.
  const bareBadHost = scanBareNetworkUrls(source, expected, seenCandidates);
  if (bareBadHost !== null) {
    return bareBadHost;
  }

  // Strict fail-closed mode (used by Step 9 on `candidate.js`): refuse any unparseable script.
  if (options?.requireValidJs === true) {
    return UNPARSEABLE_SCRIPT_SENTINEL;
  }

  // Backward-compatible direct-call fallback: scan CSS rules (`url(...)`, `@import`, hex escapes)
  // and linear malformed-JS quoted strings in strictly O(n) time.
  if (mightContainCssUrlOrEscape(source)) {
    const cssLiterals = extractCssUrlLiterals(source);
    for (const literal of cssLiterals) {
      const badHost = checkLiteralForExternalHost(literal, expected, seenCandidates, false, false);
      if (badHost !== null) {
        return badHost;
      }
    }
  }
  return scanMalformedQuotedStrings(source, expected, seenCandidates);
}

export function pickSearchWord(titles: readonly string[]): string | null {
  let fallback: string | null = null;
  for (const title of titles) {
    const tokens = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    for (const rawToken of tokens) {
      const token = rawToken.trim();
      if (!token) {
        continue;
      }
      if (/^\d+$/.test(token)) {
        continue;
      }
      const lower = token.toLowerCase();
      if (SEARCH_STOP_WORDS.has(lower)) {
        continue;
      }
      const hasNonAscii = [...token].some(ch => (ch.codePointAt(0) ?? 0) >= 0x80);
      const len = [...token].length;
      if ((hasNonAscii && len >= 2) || (!hasNonAscii && len >= 3)) {
        return token;
      }
      if (fallback === null && len >= 2) {
        fallback = token;
      }
    }
  }
  return fallback;
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isAsciiTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '/' || ch === '>';
}

function getHtmlTagAttributeLinear(tagBody: string, targetAttrLower: string): string | null {
  const len = tagBody.length;
  let i = 0;
  while (i < len) {
    while (i < len && (isAsciiWhitespaceCode(tagBody.charCodeAt(i)) || tagBody[i] === '/')) {
      i += 1;
    }
    if (i >= len) {
      break;
    }
    const nameStart = i;
    while (i < len && !isAsciiWhitespaceCode(tagBody.charCodeAt(i)) && tagBody[i] !== '=' && tagBody[i] !== '/' && tagBody[i] !== '>') {
      i += 1;
    }
    const name = tagBody.slice(nameStart, i).toLowerCase();
    while (i < len && isAsciiWhitespaceCode(tagBody.charCodeAt(i))) {
      i += 1;
    }
    let value = '';
    if (i < len && tagBody[i] === '=') {
      i += 1;
      while (i < len && isAsciiWhitespaceCode(tagBody.charCodeAt(i))) {
        i += 1;
      }
      if (i < len) {
        const quote = tagBody[i];
        if (quote === '"' || quote === "'") {
          i += 1;
          const valStart = i;
          while (i < len && tagBody[i] !== quote) {
            i += 1;
          }
          value = tagBody.slice(valStart, i);
          if (i < len && tagBody[i] === quote) {
            i += 1;
          }
        } else {
          const valStart = i;
          while (i < len && !isAsciiWhitespaceCode(tagBody.charCodeAt(i)) && tagBody[i] !== '>') {
            i += 1;
          }
          value = tagBody.slice(valStart, i);
        }
      }
    }
    if (name === targetAttrLower) {
      return value;
    }
  }
  return null;
}

/** Single-pass O(n) HTML character reference decoder (avoids double-decoding). */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) {
    return text;
  }
  return text.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos|nbsp));/gi,
    (full, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      switch (named?.toLowerCase()) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        default:
          return full;
      }
    }
  );
}

/** Strict O(n) linear-time scanner for `<input ... type="password">` (ReDoS-proof). */
export function hasPasswordInput(html: string): boolean {
  const lower = html.toLowerCase();
  const len = lower.length;
  let pos = 0;
  while (pos < len) {
    const lt = lower.indexOf('<input', pos);
    if (lt < 0) {
      return false;
    }
    const afterName = lt + 6;
    if (!isAsciiTagBoundary(lower[afterName])) {
      pos = afterName;
      continue;
    }
    let end = afterName;
    while (end < len && lower[end] !== '>' && lower[end] !== '<') {
      end += 1;
    }
    const typeAttr = getHtmlTagAttributeLinear(html.slice(afterName, end), 'type');
    if (typeAttr !== null && decodeHtmlEntities(typeAttr).trim().toLowerCase() === 'password') {
      return true;
    }
    pos = end < len && lower[end] === '<' ? end : end + 1;
  }
  return false;
}

/** Strict O(n) linear-time `<a href="...">` extractor with HTML entity decoding (ReDoS-proof). */
export function extractAnchorHrefs(html: string): string[] {
  const lower = html.toLowerCase();
  const len = lower.length;
  const hrefs: string[] = [];
  let pos = 0;
  while (pos < len) {
    const lt = lower.indexOf('<a', pos);
    if (lt < 0) {
      break;
    }
    const afterName = lt + 2;
    if (!isAsciiTagBoundary(lower[afterName])) {
      pos = afterName;
      continue;
    }
    let end = afterName;
    while (end < len && lower[end] !== '>' && lower[end] !== '<') {
      end += 1;
    }
    const rawHref = getHtmlTagAttributeLinear(html.slice(afterName, end), 'href');
    if (rawHref !== null) {
      hrefs.push(decodeHtmlEntities(rawHref));
    }
    pos = end < len && lower[end] === '<' ? end : end + 1;
  }
  return hrefs;
}

/** Strict O(n) linear-time visible text extractor (strips comments, `<script>`, `<style>`, and tags without ReDoS). */
export function extractVisiblePageText(html: string): string {
  const lower = html.toLowerCase();
  const len = html.length;
  const parts: string[] = [];
  let pos = 0;

  while (pos < len) {
    const lt = html.indexOf('<', pos);
    if (lt < 0) {
      parts.push(html.slice(pos));
      break;
    }
    if (lt > pos) {
      parts.push(html.slice(pos, lt));
    }

    // HTML comment: <!-- ... -->
    if (lower.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      if (close < 0) {
        break;
      }
      parts.push(' ');
      pos = close + 3;
      continue;
    }

    let end = lt + 1;
    while (end < len && html[end] !== '>' && html[end] !== '<') {
      end += 1;
    }
    if (end >= len) {
      break;
    }
    if (html[end] === '<') {
      parts.push(' ');
      pos = end;
      continue;
    }

    let nameStart = lt + 1;
    let isClosing = false;
    if (lower[nameStart] === '/') {
      isClosing = true;
      nameStart += 1;
    }
    let nameEnd = nameStart;
    while (nameEnd < end && !isAsciiTagBoundary(lower[nameEnd])) {
      nameEnd += 1;
    }
    const tagName = lower.slice(nameStart, nameEnd);

    if (!isClosing && (tagName === 'script' || tagName === 'style')) {
      const closeMarker = tagName === 'script' ? '</script' : '</style';
      const closeIdx = lower.indexOf(closeMarker, end + 1);
      if (closeIdx < 0) {
        break;
      }
      const closeGt = html.indexOf('>', closeIdx + closeMarker.length);
      if (closeGt < 0) {
        break;
      }
      parts.push(' ');
      pos = closeGt + 1;
      continue;
    }

    if (BLOCK_HTML_TAGS.has(tagName)) {
      parts.push(' ');
    }
    pos = end + 1;
  }

  return foldWhitespace(decodeHtmlEntities(parts.join('')));
}

function isStrictInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
}

export type StrictEnvelopeValidationResult =
  | { readonly ok: true; readonly envelope: LearnedToolResultEnvelope; readonly forumShape: ForumShape }
  | { readonly ok: false; readonly error: string };

/**
 * Strictly validates a learned reader's returned JSON envelope (`{ shape, page?, total_pages?, next_page?, current_page_only? }`)
 * and decodes `ThreadShape` or `ListShape` with zero coercion.
 */
export function validateStrictLearnedEnvelope(raw: unknown, slot: SiteToolSlot): StrictEnvelopeValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'returned value must be a JSON object envelope.' };
  }
  const protoHit = findPrototypePollutionKey(raw, 'result', 8);
  if (protoHit !== null) {
    return { ok: false, error: `forbidden property key at '${protoHit}'.` };
  }

  let page: number | undefined;
  if (raw.page !== undefined && raw.page !== null) {
    if (!isStrictInteger(raw.page)) {
      return { ok: false, error: "field 'page' must be an integer." };
    }
    page = raw.page;
  }

  let totalPages: number | undefined;
  if (raw.total_pages !== undefined && raw.total_pages !== null) {
    if (!isStrictInteger(raw.total_pages)) {
      return { ok: false, error: "field 'total_pages' must be an integer." };
    }
    totalPages = raw.total_pages;
  }

  let nextPage: number | undefined;
  if (raw.next_page !== undefined && raw.next_page !== null) {
    if (!isStrictInteger(raw.next_page)) {
      return { ok: false, error: "field 'next_page' must be an integer." };
    }
    nextPage = raw.next_page;
  }

  let currentPageOnly: boolean | undefined;
  if (raw.current_page_only !== undefined && raw.current_page_only !== null) {
    if (typeof raw.current_page_only !== 'boolean') {
      return { ok: false, error: "field 'current_page_only' must be a boolean." };
    }
    currentPageOnly = raw.current_page_only;
  }

  if (!isPlainObject(raw.shape)) {
    return { ok: false, error: "missing required object field 'shape'." };
  }
  const shapeObj = raw.shape;

  if (slot === 'read_topic') {
    if (typeof shapeObj.title !== 'string') {
      return { ok: false, error: "missing or invalid required string field 'shape.title'." };
    }
    if (typeof shapeObj.url !== 'string') {
      return { ok: false, error: "missing or invalid required string field 'shape.url'." };
    }
    let normalizedShapeId: string | undefined;
    if (shapeObj.id !== undefined && shapeObj.id !== null) {
      if (typeof shapeObj.id === 'string') {
        normalizedShapeId = shapeObj.id;
      } else if (typeof shapeObj.id === 'number' && Number.isSafeInteger(shapeObj.id) && shapeObj.id >= 0) {
        normalizedShapeId = String(shapeObj.id);
      } else {
        return { ok: false, error: "field 'shape.id' must be a string." };
      }
    }
    const rawTotalPosts = shapeObj.total_posts ?? shapeObj.totalPosts;
    if (rawTotalPosts !== undefined && rawTotalPosts !== null && !isStrictInteger(rawTotalPosts)) {
      return { ok: false, error: "field 'shape.total_posts' must be an integer." };
    }
    if (!Array.isArray(shapeObj.posts)) {
      return { ok: false, error: "missing or invalid required array field 'shape.posts'." };
    }

    const posts: ThreadPost[] = [];
    for (let i = 0; i < shapeObj.posts.length; i += 1) {
      const p = shapeObj.posts[i];
      if (!isPlainObject(p)) {
        return { ok: false, error: `field 'shape.posts[${i}]' must be an object.` };
      }
      if (!isStrictInteger(p.number)) {
        return { ok: false, error: `missing or invalid integer field 'shape.posts[${i}].number'.` };
      }
      if (typeof p.author !== 'string') {
        return { ok: false, error: `missing required string field 'shape.posts[${i}].author'.` };
      }
      if (typeof p.body !== 'string') {
        return { ok: false, error: `missing required string field 'shape.posts[${i}].body'.` };
      }
      if (p.date !== undefined && p.date !== null && typeof p.date !== 'string') {
        return { ok: false, error: `field 'shape.posts[${i}].date' must be a string.` };
      }
      if (p.score !== undefined && p.score !== null && !isStrictInteger(p.score)) {
        return { ok: false, error: `field 'shape.posts[${i}].score' must be an integer.` };
      }
      const rawReplyTo = p.reply_to ?? p.replyTo;
      if (rawReplyTo !== undefined && rawReplyTo !== null && !isStrictInteger(rawReplyTo)) {
        return { ok: false, error: `field 'shape.posts[${i}].reply_to' must be an integer.` };
      }

      const post: ThreadPost = {
        number: p.number,
        author: p.author,
        body: p.body,
        ...(typeof p.date === 'string' ? { date: p.date } : {}),
        ...(typeof p.score === 'number' ? { score: p.score } : {}),
        ...(typeof rawReplyTo === 'number' ? { replyTo: rawReplyTo } : {})
      };
      posts.push(post);
    }

    const thread: ThreadShape = {
      title: shapeObj.title,
      url: shapeObj.url,
      posts,
      ...(normalizedShapeId !== undefined ? { id: normalizedShapeId } : {}),
      ...(typeof rawTotalPosts === 'number' ? { totalPosts: rawTotalPosts } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(nextPage !== undefined || (page !== undefined && totalPages !== undefined && page < totalPages) ? { hasMore: true } : {})
    };

    const envelope: LearnedToolResultEnvelope<ThreadShape> = {
      shape: thread,
      ...(page !== undefined ? { page } : {}),
      ...(totalPages !== undefined ? { total_pages: totalPages } : {}),
      ...(nextPage !== undefined ? { next_page: nextPage } : {}),
      ...(currentPageOnly !== undefined ? { current_page_only: currentPageOnly } : {})
    };
    return { ok: true, envelope, forumShape: { kind: 'thread', thread } };
  }

  // ListShape (`list_latest` / `search_forum`)
  if (!Array.isArray(shapeObj.items)) {
    return { ok: false, error: "missing or invalid required array field 'shape.items'." };
  }

  const items: ListItem[] = [];
  for (let i = 0; i < shapeObj.items.length; i += 1) {
    const item = shapeObj.items[i];
    if (!isPlainObject(item)) {
      return { ok: false, error: `field 'shape.items[${i}]' must be an object.` };
    }
    if (typeof item.title !== 'string') {
      return { ok: false, error: `missing required string field 'shape.items[${i}].title'.` };
    }
    if (typeof item.url !== 'string') {
      return { ok: false, error: `missing required string field 'shape.items[${i}].url'.` };
    }
    let normalizedItemId: string | undefined;
    if (item.id !== undefined && item.id !== null) {
      if (typeof item.id === 'string') {
        normalizedItemId = item.id;
      } else if (typeof item.id === 'number' && Number.isSafeInteger(item.id) && item.id >= 0) {
        normalizedItemId = String(item.id);
      } else {
        return { ok: false, error: `field 'shape.items[${i}].id' must be a string.` };
      }
    }
    const rawLastActivity = item.last_activity ?? item.lastActivity;
    if (rawLastActivity !== undefined && rawLastActivity !== null && typeof rawLastActivity !== 'string') {
      return { ok: false, error: `field 'shape.items[${i}].last_activity' must be a string.` };
    }
    if (item.excerpt !== undefined && item.excerpt !== null && typeof item.excerpt !== 'string') {
      return { ok: false, error: `field 'shape.items[${i}].excerpt' must be a string.` };
    }
    if (item.author !== undefined && item.author !== null && typeof item.author !== 'string') {
      return { ok: false, error: `field 'shape.items[${i}].author' must be a string.` };
    }
    const rawPostsCount = item.posts_count ?? item.postsCount;
    if (rawPostsCount !== undefined && rawPostsCount !== null && !isStrictInteger(rawPostsCount)) {
      return { ok: false, error: `field 'shape.items[${i}].posts_count' must be an integer.` };
    }

    let hits: ListHit[] | undefined;
    if (item.hits !== undefined && item.hits !== null) {
      if (!Array.isArray(item.hits)) {
        return { ok: false, error: `field 'shape.items[${i}].hits' must be an array.` };
      }
      hits = [];
      for (let h = 0; h < item.hits.length; h += 1) {
        const hit = item.hits[h];
        if (!isPlainObject(hit)) {
          return { ok: false, error: `field 'shape.items[${i}].hits[${h}]' must be an object.` };
        }
        if (hit.number !== undefined && hit.number !== null && !isStrictInteger(hit.number)) {
          return { ok: false, error: `field 'shape.items[${i}].hits[${h}].number' must be an integer.` };
        }
        if (hit.author !== undefined && hit.author !== null && typeof hit.author !== 'string') {
          return { ok: false, error: `field 'shape.items[${i}].hits[${h}].author' must be a string.` };
        }
        if (hit.blurb !== undefined && hit.blurb !== null && typeof hit.blurb !== 'string') {
          return { ok: false, error: `field 'shape.items[${i}].hits[${h}].blurb' must be a string.` };
        }
        hits.push({
          ...(typeof hit.number === 'number' ? { number: hit.number } : {}),
          ...(typeof hit.author === 'string' ? { author: hit.author } : {}),
          ...(typeof hit.blurb === 'string' ? { blurb: hit.blurb } : {})
        });
      }
    }

    items.push({
      title: item.title,
      url: item.url,
      ...(normalizedItemId !== undefined ? { id: normalizedItemId } : {}),
      ...(typeof rawLastActivity === 'string' ? { lastActivity: rawLastActivity } : {}),
      ...(typeof item.excerpt === 'string' ? { excerpt: item.excerpt } : {}),
      ...(typeof item.author === 'string' ? { author: item.author } : {}),
      ...(typeof rawPostsCount === 'number' ? { postsCount: rawPostsCount } : {}),
      ...(hits ? { hits } : {})
    });
  }

  const list: ListShape = {
    items,
    ...(page !== undefined ? { page } : {}),
    ...(nextPage !== undefined || (page !== undefined && totalPages !== undefined && page < totalPages) ? { hasMore: true } : {})
  };
  const envelope: LearnedToolResultEnvelope<ListShape> = {
    shape: list,
    ...(page !== undefined ? { page } : {}),
    ...(totalPages !== undefined ? { total_pages: totalPages } : {}),
    ...(nextPage !== undefined ? { next_page: nextPage } : {}),
    ...(currentPageOnly !== undefined ? { current_page_only: currentPageOnly } : {})
  };
  return { ok: true, envelope, forumShape: { kind: 'list', list } };
}

// ---------------------------------------------------------------------------
// IndexedDB `siteStates` Persistence Adapters
// ---------------------------------------------------------------------------

export function createEmptySiteState(host: string): SiteToolState {
  const normalized = normalizeSiteHost(host) ?? host.trim().toLowerCase();
  return {
    host: normalized,
    slots: {},
    threadMatch: [],
    listMatch: [],
    log: []
  };
}

export function createDefaultSlotState(): SiteSlotState {
  return {
    status: 'untried',
    testUrls: [],
    postStarts: {},
    repairFailures: 0
  };
}

export function toStoredSiteState(state: SiteToolState, nowMs: number): StoreRecordMap['siteStates'] {
  const normalizedHost = normalizeSiteHost(state.host) ?? state.host.trim().toLowerCase();
  return {
    host: normalizedHost,
    slots: state.slots,
    threadMatch: [...state.threadMatch],
    listMatch: [...state.listMatch],
    log: state.log.slice(0, MAX_LEARNING_LOG_ENTRIES),
    ...(state.readerApproved !== undefined ? { readerApproved: state.readerApproved } : {}),
    updatedAt: nowMs
  };
}

function normalizeStoredSlotState(raw: unknown): SiteSlotState {
  if (!isPlainObject(raw)) {
    return createDefaultSlotState();
  }
  const status: SiteSlotStatus =
    typeof raw.status === 'string' && VALID_STATUS_SET.has(raw.status as SiteSlotStatus) ? (raw.status as SiteSlotStatus) : 'untried';
  const testUrls = Array.isArray(raw.testUrls) ? raw.testUrls.filter((u): u is string => typeof u === 'string') : [];
  const postStarts: Record<string, string[]> = {};
  if (isPlainObject(raw.postStarts)) {
    for (const [k, v] of Object.entries(raw.postStarts)) {
      if (Array.isArray(v)) {
        postStarts[k] = v.filter((item): item is string => typeof item === 'string');
      }
    }
  }
  const repairFailures =
    typeof raw.repairFailures === 'number' && Number.isFinite(raw.repairFailures) ? Math.max(0, Math.trunc(raw.repairFailures)) : 0;

  let failure: SiteSlotFailure | undefined;
  if (isPlainObject(raw.failure)) {
    const code: SiteFailureCode =
      typeof raw.failure.code === 'string' && VALID_FAILURE_CODES.has(raw.failure.code as SiteFailureCode)
        ? (raw.failure.code as SiteFailureCode)
        : 'threw';
    failure = {
      code,
      sentence: typeof raw.failure.sentence === 'string' ? raw.failure.sentence : FAILURE_CODE_SENTENCES[code],
      date: typeof raw.failure.date === 'string' ? raw.failure.date : new Date(0).toISOString(),
      ...(typeof raw.failure.agentReason === 'string' ? { agentReason: raw.failure.agentReason } : {})
    };
  }

  let lastCheck: SiteSlotCheck | undefined;
  if (isPlainObject(raw.lastCheck) && typeof raw.lastCheck.date === 'string' && typeof raw.lastCheck.url === 'string') {
    lastCheck = {
      date: raw.lastCheck.date,
      url: raw.lastCheck.url,
      result: typeof raw.lastCheck.result === 'string' ? raw.lastCheck.result : '',
      counts: Array.isArray(raw.lastCheck.counts) ? raw.lastCheck.counts.filter((n): n is number => typeof n === 'number') : [],
      ...(typeof raw.lastCheck.durationMs === 'number' ? { durationMs: raw.lastCheck.durationMs } : {}),
      ...(Array.isArray(raw.lastCheck.steps) ? { steps: raw.lastCheck.steps as SiteSlotCheck['steps'] } : {})
    };
  }

  return {
    status,
    ...(typeof raw.scriptId === 'string' && raw.scriptId.length > 0 ? { scriptId: raw.scriptId } : {}),
    ...(typeof raw.scriptHash === 'string' ? { scriptHash: raw.scriptHash } : {}),
    testUrls,
    ...(typeof raw.verifiedAt === 'string' ? { verifiedAt: raw.verifiedAt } : {}),
    postStarts,
    repairFailures,
    ...(failure ? { failure } : {}),
    ...(lastCheck ? { lastCheck } : {})
  };
}

export function fromStoredSiteState(raw: StoreRecordMap['siteStates']): SiteToolState {
  const host = normalizeSiteHost(raw.host) ?? raw.host.trim().toLowerCase();
  const slots: Partial<Record<SiteToolSlot, SiteSlotState>> = {};
  if (isPlainObject(raw.slots)) {
    for (const slot of SITE_TOOL_SLOTS) {
      if (Object.hasOwn(raw.slots, slot) && raw.slots[slot] !== undefined) {
        slots[slot] = normalizeStoredSlotState(raw.slots[slot]);
      }
    }
  }
  const threadMatch = Array.isArray(raw.threadMatch) ? raw.threadMatch.filter((r): r is string => typeof r === 'string') : [];
  const listMatch = Array.isArray(raw.listMatch) ? raw.listMatch.filter((r): r is string => typeof r === 'string') : [];
  const log: SiteLogEntry[] = [];
  if (Array.isArray(raw.log)) {
    for (const item of raw.log.slice(0, MAX_LEARNING_LOG_ENTRIES)) {
      if (!isPlainObject(item)) {
        continue;
      }
      if (typeof item.kind !== 'string' || !VALID_LOG_KINDS.has(item.kind as SiteLogEventKind)) {
        continue;
      }
      if (typeof item.date !== 'string') {
        continue;
      }
      log.push({
        kind: item.kind as SiteLogEventKind,
        ...(typeof item.slot === 'string' && VALID_SLOT_SET.has(item.slot) ? { slot: item.slot as SiteToolSlot } : {}),
        date: item.date,
        ...(typeof item.taskId === 'string' ? { taskId: item.taskId } : {})
      });
    }
  }

  return {
    host,
    slots,
    threadMatch,
    listMatch,
    log,
    ...(typeof raw.readerApproved === 'boolean' ? { readerApproved: raw.readerApproved } : {})
  };
}

function appendLogEntry(state: SiteToolState, entry: SiteLogEntry): void {
  state.log = [entry, ...state.log].slice(0, MAX_LEARNING_LOG_ENTRIES);
}

// ---------------------------------------------------------------------------
// App-Text-Only `<page_context>` Site Status Lines (Exact Precedence)
// ---------------------------------------------------------------------------

function formatUtcDay(isoDate: string): string {
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) {
    return isoDate.slice(0, 10) || 'unknown date';
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

/**
 * Computes `<page_context>` site reading state lines following exact precedence:
 * `built-in` > `turnedOff` > `broken` > `failed` > `learned` > `noTool`.
 * Never includes script name or ID in `broken` lines (app-text-only).
 */
export function buildPageContextSiteStatus(
  host: string,
  builtInSite: RecognizedSite | null,
  state: SiteToolState | null,
  scripts: readonly UserScriptRecord[],
  nowMs: number = Date.now()
): string[] {
  if (builtInSite) {
    return [];
  }

  const normalizedHost = normalizeSiteHost(host);
  if (!normalizedHost) {
    return [];
  }

  const scriptsById = new Map<string, UserScriptRecord>();
  for (const s of scripts) {
    scriptsById.set(s.id, s);
  }

  let hasTurnedOff = false;
  let hasBroken = false;
  let newestFailed: { dateMs: number; dateIso: string; sentence: string; hasDisabledScript: boolean } | null = null;
  const learnedSlots: SiteToolSlot[] = [];
  const untriedSlots: SiteToolSlot[] = [];

  for (const slot of SITE_TOOL_SLOTS) {
    const slotState = state?.slots[slot];
    if (!slotState || slotState.status === 'untried') {
      untriedSlots.push(slot);
      continue;
    }
    if (slotState.status === 'notApplicable') {
      continue;
    }

    const script = slotState.scriptId ? scriptsById.get(slotState.scriptId) : undefined;
    if (slotState.scriptId && !script && slotState.status !== 'failed') {
      untriedSlots.push(slot);
      continue;
    }

    if (script && !script.enabled && !script.disabledReason) {
      hasTurnedOff = true;
      continue;
    }

    if (slotState.status === 'failed' || (script && !script.enabled && Boolean(script.disabledReason))) {
      const failure = slotState.failure;
      const dateIso = failure?.date ?? new Date(nowMs).toISOString();
      const parsedMs = Date.parse(dateIso);
      const dateMs = Number.isFinite(parsedMs) ? parsedMs : 0;
      const sentence =
        failure?.sentence ?? (script?.disabledReason ? FAILURE_CODE_SENTENCES.load_errors_3 : FAILURE_CODE_SENTENCES.gave_up);
      if (!newestFailed || dateMs >= newestFailed.dateMs) {
        newestFailed = {
          dateMs,
          dateIso,
          sentence,
          hasDisabledScript: Boolean(script && !script.enabled)
        };
      }
      continue;
    }

    if (slotState.status === 'broken') {
      hasBroken = true;
      continue;
    }

    if (slotState.status === 'learned' && script?.enabled) {
      learnedSlots.push(slot);
    } else {
      untriedSlots.push(slot);
    }
  }

  const lines: string[] = [];

  if (hasTurnedOff) {
    lines.push("The reading tool for this site is turned off in This page. Don't learn it again or turn it on; use `read_page`.");
  }
  if (hasBroken) {
    lines.push(
      "The saved reading tool for this site is broken. Repair it when the request needs it (the failing call returns the script); don't save a new one."
    );
  }
  if (newestFailed) {
    const dayStr = formatUtcDay(newestFailed.dateIso);
    const elapsedMs = nowMs - newestFailed.dateMs;
    const inCooldown = elapsedMs < COOLDOWN_MS;
    const suffix = inCooldown
      ? "Don't try again unless the user asks; use `read_page`."
      : newestFailed.hasDisabledScript
        ? "That was a while ago. Its script is saved but off: if the request needs a thread or a list, change that script with `script_update` (with `provides` and `enabled: true`); don't save a second one."
        : 'That was a while ago: if the request needs a thread or a list, learn it again.';
    lines.push(`Learning to read this site failed on ${dayStr} (${newestFailed.sentence}). ${suffix}`);
  }
  if (learnedSlots.length > 0) {
    const parts: string[] = [];
    if (learnedSlots.includes('read_topic')) {
      parts.push('`read_topic` / `summarize_topic` / `read_aloud`');
    }
    if (learnedSlots.includes('list_latest')) {
      parts.push('`list_latest`');
    }
    if (learnedSlots.includes('search_forum')) {
      parts.push('`search_forum`');
    }
    const companionNote = untriedSlots.length > 0 ? ` (not yet learned: ${untriedSlots.map(s => `\`${s}\``).join(', ')})` : '';
    lines.push(`Reading learned here: ${parts.join(', ')}${companionNote}.`);
  }

  if (lines.length === 0) {
    lines.push('No reading tool for this site yet.');
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 4-Step SiteFailureClassifier
// ---------------------------------------------------------------------------

export interface ClassifySlotFailureInput {
  readonly host: string;
  readonly slot: SiteToolSlot;
  readonly requestedUrl?: string;
  readonly slotState: SiteSlotState;
  readonly threadMatch: readonly string[];
  readonly errorCode?: string;
  readonly thrownCode?: string;
  readonly fetchProbe: (url: string) => Promise<SiteFetchProbeResult>;
  readonly probeReaderOnUrl?: (url: string) => Promise<PageToolCallResult>;
}

function isSiteTrouble(probe: SiteFetchProbeResult, expectedHost: string): boolean {
  if (probe.status === null || probe.status === undefined) {
    return true;
  }
  if (probe.status === 401 || probe.status === 403 || probe.status === 429 || probe.status >= 500) {
    return true;
  }
  if (probe.finalUrl) {
    const finalHost = normalizeSiteHost(probe.finalUrl);
    const expected = normalizeSiteHost(expectedHost);
    if (finalHost && expected && finalHost !== expected) {
      return true;
    }
  }
  return false;
}

function showsSignIn(probe: SiteFetchProbeResult): boolean {
  if (hasPasswordInput(probe.html)) {
    return true;
  }
  const urlToCheck = probe.finalUrl || probe.url;
  try {
    const parsed = new URL(urlToCheck);
    if (SIGN_IN_PATH_REGEX.test(parsed.pathname)) {
      return true;
    }
  } catch {
    // Ignore malformed URL.
  }
  return false;
}

function countThreadLinks(probe: SiteFetchProbeResult, host: string, threadMatch: readonly string[]): number {
  const baseUrlStr = probe.finalUrl || probe.url;
  let baseUrl: URL;
  try {
    baseUrl = new URL(baseUrlStr);
  } catch {
    return 0;
  }
  const expectedHost = normalizeSiteHost(host);
  if (!expectedHost) {
    return 0;
  }
  const seen = new Set<string>();
  const hrefs = extractAnchorHrefs(probe.html);
  for (const rawHref of hrefs) {
    const href = rawHref.trim();
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) {
      continue;
    }
    try {
      const resolved = new URL(href, baseUrl);
      if ((resolved.protocol === 'http:' || resolved.protocol === 'https:') && normalizeSiteHost(resolved.hostname) === expectedHost) {
        const resolvedStr = resolved.href;
        const matchesThread =
          threadMatch.length > 0 ? matchesUrlRules(resolvedStr, threadMatch, []) : resolved.pathname !== baseUrl.pathname;
        if (matchesThread) {
          const key = canonicalThreadKey(resolvedStr);
          if (key) {
            seen.add(key);
          }
        }
      }
    } catch {
      // Ignore unparseable href.
    }
  }
  return seen.size;
}

function showsAnyPostStart(html: string, slotState: SiteSlotState, targetUrl: string): boolean {
  const exact = slotState.postStarts[targetUrl];
  const starts = exact && exact.length > 0 ? exact : Object.values(slotState.postStarts).flat();
  const nonEmpty = starts.map(s => foldWhitespace(s)).filter(Boolean);
  if (nonEmpty.length === 0) {
    // Safe fallback when no saved post starts exist: do not false-positive as login wall.
    return true;
  }
  const visible = extractVisiblePageText(html);
  return nonEmpty.some(prefix => visible.includes(prefix));
}

/**
 * Exact 4-step SiteFailureClassifier:
 * 1. Error carries `code === 'service'` -> `'service'`
 * 2. App fetch probe returns offline/null, 401/403/429/5xx, or cross-host redirect -> `'service'`
 * 3. Sign-in page vs inline login box: password input / login URL ALONE does NOT trigger `'service'`;
 *    classifies `'service'` ONLY when expected content is ALSO missing (<5 thread links or 0 saved postStarts)
 * 4. Known-good input probe (`read_topic` when requested != first saved testUrl): if first testUrl reads cleanly -> `'page'`, else `'tool'`
 */
export async function classifySlotFailure(input: ClassifySlotFailureInput): Promise<FailureClassificationResult> {
  const probedUrls: string[] = [];

  // Step 1: Self-reported service error
  if (input.thrownCode === 'service' || input.errorCode === 'service') {
    return {
      classification: 'service',
      step: 1,
      reason: 'Reader reported a site service failure.',
      probedUrls
    };
  }

  const savedUrls = input.slotState.testUrls.filter(u => isSameSiteHttpUrl(u, input.host));
  const firstSaved = savedUrls[0];
  const requested = input.requestedUrl && isSameSiteHttpUrl(input.requestedUrl, input.host) ? input.requestedUrl : undefined;

  // Step 2: App fetch probe(s)
  if (!firstSaved) {
    if (requested) {
      probedUrls.push(requested);
      const reqProbe = await input.fetchProbe(requested);
      if (isSiteTrouble(reqProbe, input.host)) {
        return {
          classification: 'service',
          step: 2,
          reason: `Site probe for ${requested} returned status ${reqProbe.status ?? 'offline'}.`,
          probedUrls
        };
      }
      // Step 3 check on requested page if no saved URLs exist
      if (showsSignIn(reqProbe)) {
        const contentMissing =
          input.slot === 'read_topic'
            ? !showsAnyPostStart(reqProbe.html, input.slotState, requested)
            : countThreadLinks(reqProbe, input.host, input.threadMatch) < 5;
        if (contentMissing) {
          return {
            classification: 'service',
            step: 3,
            reason: 'Site redirected or rendered a login wall without expected content.',
            probedUrls
          };
        }
      }
    }
    return {
      classification: 'tool',
      step: 2,
      reason: 'Site responded normally but no saved test URLs exist; classifying as tool failure.',
      probedUrls
    };
  }

  let primaryProbe: SiteFetchProbeResult;

  if (input.slot === 'read_topic') {
    if (requested && !isSameDocument(requested, firstSaved)) {
      probedUrls.push(requested);
      const reqProbe = await input.fetchProbe(requested);
      if (isSiteTrouble(reqProbe, input.host)) {
        return {
          classification: 'service',
          step: 2,
          reason: `Site probe for ${requested} returned status ${reqProbe.status ?? 'offline'}.`,
          probedUrls
        };
      }
    }
    probedUrls.push(firstSaved);
    primaryProbe = await input.fetchProbe(firstSaved);
    if (isSiteTrouble(primaryProbe, input.host)) {
      return {
        classification: 'service',
        step: 2,
        reason: `Site probe for ${firstSaved} returned status ${primaryProbe.status ?? 'offline'}.`,
        probedUrls
      };
    }
  } else {
    probedUrls.push(firstSaved);
    primaryProbe = await input.fetchProbe(firstSaved);
    if (isSiteTrouble(primaryProbe, input.host)) {
      return {
        classification: 'service',
        step: 2,
        reason: `Site probe for ${firstSaved} returned status ${primaryProbe.status ?? 'offline'}.`,
        probedUrls
      };
    }
  }

  // Step 3: Login-wall vs inline-login check (never false-positive on inline login boxes!)
  if (showsSignIn(primaryProbe)) {
    if (input.slot === 'read_topic') {
      if (!showsAnyPostStart(primaryProbe.html, input.slotState, firstSaved)) {
        return {
          classification: 'service',
          step: 3,
          reason: 'Thread page shows a sign-in prompt and none of the saved post starts appear.',
          probedUrls
        };
      }
    } else if (countThreadLinks(primaryProbe, input.host, input.threadMatch) < 5) {
      return {
        classification: 'service',
        step: 3,
        reason: 'List page shows a sign-in prompt and fewer than 5 thread links.',
        probedUrls
      };
    }
  }

  // Step 4: Known-good input probe (`read_topic` only, when requested differs from first saved test URL)
  if (input.slot === 'read_topic' && requested && !isSameDocument(requested, firstSaved) && input.probeReaderOnUrl) {
    const readerProbe = await input.probeReaderOnUrl(firstSaved);
    if (readerProbe.ok) {
      try {
        const parsed: unknown = JSON.parse(readerProbe.json);
        const validated = validateStrictLearnedEnvelope(parsed, 'read_topic');
        if (
          validated.ok
          && validated.forumShape.kind === 'thread'
          && validated.forumShape.thread.posts.length >= 1
          && validated.forumShape.thread.posts.every(p => p.body.trim().length > 0)
        ) {
          return {
            classification: 'page',
            step: 4,
            reason: 'Saved test thread still reads cleanly; failure is isolated to the requested page.',
            probedUrls
          };
        }
      } catch {
        // Fall through to tool classification.
      }
    }
  }

  return {
    classification: 'tool',
    step: 4,
    reason: 'Site responded normally with expected content, but the reading tool failed.',
    probedUrls
  };
}

// ---------------------------------------------------------------------------
// 4-Probe Learning Cap Tracker (`LearningCapTracker`)
// ---------------------------------------------------------------------------

interface RunLearningCapState {
  armed: boolean;
  closed: boolean;
  probesByHost: Map<string, number>;
  refusalsByKey: Map<string, number>;
  brokenSlots: Map<string, Set<SiteToolSlot>>;
}

export class LearningCapTracker {
  private readonly runs = new Map<string, RunLearningCapState>();

  private getOrCreate(taskId: string): RunLearningCapState {
    let state = this.runs.get(taskId);
    if (!state) {
      state = {
        armed: false,
        closed: false,
        probesByHost: new Map(),
        refusalsByKey: new Map(),
        brokenSlots: new Map()
      };
      this.runs.set(taskId, state);
    }
    return state;
  }

  static isDataSourceProbe(toolName: string, args: Record<string, unknown>): boolean {
    if (toolName === 'network_log') {
      return true;
    }
    if (toolName === 'run_js' && typeof args.code === 'string') {
      return args.code.includes('fetch(') || args.code.includes('DOMParser') || args.code.includes('outerHTML');
    }
    return false;
  }

  observeAssistantText(taskId: string, text: string): boolean {
    if (typeof text === 'string' && text.toLowerCase().includes('how to read this site')) {
      const state = this.getOrCreate(taskId);
      state.armed = true;
      return true;
    }
    return false;
  }

  armLearning(taskId: string): void {
    this.getOrCreate(taskId).armed = true;
  }

  isArmed(taskId: string): boolean {
    return this.runs.get(taskId)?.armed ?? false;
  }

  closeProbing(taskId: string): void {
    this.getOrCreate(taskId).closed = true;
  }

  isProbingClosed(taskId: string): boolean {
    return this.runs.get(taskId)?.closed ?? false;
  }

  observeToolInput(taskId: string, toolName: string, args: Record<string, unknown>): void {
    if (toolName === 'run_js' && typeof args.code === 'string' && args.code.includes('registerTool')) {
      this.armLearning(taskId);
    }
    if ((toolName === 'script_save' || toolName === 'script_update') && Array.isArray(args.provides) && args.provides.length > 0) {
      this.closeProbing(taskId);
    }
  }

  observeToolResult(taskId: string, toolName: string, result: Pick<ToolResult, 'isError' | 'content'>): void {
    if (
      (toolName === 'read_topic' || toolName === 'list_latest' || toolName === 'search_forum')
      && result.isError
      && result.content.includes('No reading tool for this site yet')
    ) {
      this.armLearning(taskId);
    }
  }

  /**
   * Records a probe and evaluates the 4-probe cap BEFORE execution.
   * - Probes 1..4 -> `{ action: 'allow' }`
   * - Probe 5+ when armed -> `{ action: 'refuse', message }` (refused BEFORE execution!)
   * - Probe 5+ when unarmed -> `{ action: 'nudge' }` (allowed, caller appends `TOOL_NOTES.explorationNudge()`)
   */
  recordAndEvaluateProbe(
    taskId: string,
    host: string,
    toolName: string,
    args: Record<string, unknown>,
    eligibleSite: boolean
  ): LearningCapProbeOutcome {
    const state = this.getOrCreate(taskId);
    this.observeToolInput(taskId, toolName, args);

    if (!eligibleSite || state.closed || !LearningCapTracker.isDataSourceProbe(toolName, args)) {
      return { action: 'allow', count: state.probesByHost.get(host) ?? 0, armed: state.armed };
    }

    const nextCount = (state.probesByHost.get(host) ?? 0) + 1;
    state.probesByHost.set(host, nextCount);

    if (nextCount <= MAX_PRE_SAVE_PROBES) {
      return { action: 'allow', count: nextCount, armed: state.armed };
    }

    if (state.armed) {
      return {
        action: 'refuse',
        count: nextCount,
        armed: true,
        message:
          'Error: Exploration stopped after 4 calls. Call `script_save` with `provides` now, or call `site_learning_report` and answer from `read_page`.'
      };
    }

    return { action: 'nudge', count: nextCount, armed: false };
  }

  getProbeCount(taskId: string, host: string): number {
    return this.runs.get(taskId)?.probesByHost.get(host) ?? 0;
  }

  incrementVerificationRefusal(taskId: string, refusalKey: string): number {
    const state = this.getOrCreate(taskId);
    const next = (state.refusalsByKey.get(refusalKey) ?? 0) + 1;
    state.refusalsByKey.set(refusalKey, next);
    return next;
  }

  getVerificationRefusalCount(taskId: string, refusalKey: string): number {
    return this.runs.get(taskId)?.refusalsByKey.get(refusalKey) ?? 0;
  }

  trackBrokenSlot(taskId: string, host: string, slot: SiteToolSlot): void {
    const state = this.getOrCreate(taskId);
    let set = state.brokenSlots.get(host);
    if (!set) {
      set = new Set();
      state.brokenSlots.set(host, set);
    }
    set.add(slot);
  }

  getBrokenSlots(taskId: string): ReadonlyMap<string, ReadonlySet<SiteToolSlot>> {
    return this.runs.get(taskId)?.brokenSlots ?? new Map();
  }

  clearRun(taskId: string): void {
    this.runs.delete(taskId);
  }
}

// ---------------------------------------------------------------------------
// Pending Draft Verification Cache (Bridging script_save's draft-... ID -> saved.id)
// ---------------------------------------------------------------------------

interface StashedVerifiedDraft {
  readonly host: string;
  readonly draftId: string;
  readonly scriptHash: string;
  readonly provides: readonly SiteToolSlot[];
  readonly threadMatch: readonly string[];
  readonly listMatch: readonly string[];
  readonly testUrls: readonly string[];
  readonly slotTestUrls?: Partial<Record<SiteToolSlot, readonly string[]>>;
  readonly postStarts: Readonly<Record<string, readonly string[]>>;
  readonly slotChecks: Partial<Record<SiteToolSlot, SiteSlotCheck>>;
  readonly verifiedAt: string;
}

// ---------------------------------------------------------------------------
// SiteLearningService
// ---------------------------------------------------------------------------

export interface SiteLearningServiceDeps {
  readonly db: WukongDatabase;
  readonly configStore: ConfigStore;
  readonly scriptManager: ScriptManager;
  readonly pageToolClient: PageToolClientLike;
  readonly workspace?: WorkspaceStore;
  readonly fetchImpl?: typeof fetch;
  readonly recordAudit?: (entry: AuditLogEntry) => Promise<void> | void;
  readonly collectKnownSecrets?: () => readonly string[];
  /** Known secrets once the background's load settles; throws when they cannot be read (fail closed). */
  readonly waitForKnownSecrets?: () => Promise<readonly string[]>;
  readonly collectKnownCookies?: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  readonly now?: () => number;
}

export class SiteLearningService implements LearnedSlotDelegate {
  private readonly db: WukongDatabase;
  private readonly configStore: ConfigStore;
  private readonly scriptManager: ScriptManager;
  private readonly pageToolClient: PageToolClientLike;
  private readonly workspace?: WorkspaceStore;
  private readonly fetchImpl: typeof fetch;
  private readonly recordAudit?: (entry: AuditLogEntry) => Promise<void> | void;
  private readonly collectKnownSecrets: () => readonly string[];
  private readonly waitForKnownSecrets?: () => Promise<readonly string[]>;
  private readonly collectKnownCookies?: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  private readonly now: () => number;

  private readonly hostLocks = new Map<string, Promise<void>>();
  private readonly stashedDraftsById = new Map<string, StashedVerifiedDraft>();
  private readonly stashedDraftsByHash = new Map<string, StashedVerifiedDraft>();
  private readonly globalRefusalCounts = new Map<string, number>();
  private readonly preEvaluatedProbes = new Map<string, number>();

  readonly learningCap = new LearningCapTracker();

  constructor(deps: SiteLearningServiceDeps) {
    this.db = deps.db;
    this.configStore = deps.configStore;
    this.scriptManager = deps.scriptManager;
    this.pageToolClient = deps.pageToolClient;
    this.workspace = deps.workspace;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.recordAudit = deps.recordAudit;
    this.collectKnownSecrets = deps.collectKnownSecrets ?? (() => []);
    this.waitForKnownSecrets = deps.waitForKnownSecrets;
    this.collectKnownCookies = deps.collectKnownCookies;
    this.now = deps.now ?? (() => Date.now());
  }

  // -------------------------------------------------------------------------
  // Per-Host Serialized IDB Persistence (`siteStates` store)
  // -------------------------------------------------------------------------

  private async runQueuedHostLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.hostLocks.get(key);
    const current = Promise.withResolvers<void>();
    this.hostLocks.set(key, current.promise);
    if (previous) {
      try {
        await previous;
      } catch {
        // Previous operation failed; continue queue.
      }
    }
    try {
      return await fn();
    } finally {
      current.resolve();
      if (this.hostLocks.get(key) === current.promise) {
        this.hostLocks.delete(key);
      }
    }
  }

  async getSiteState(rawHost: string): Promise<SiteToolState | null> {
    const host = normalizeSiteHost(rawHost);
    if (!host) {
      return null;
    }
    const stored = await this.db.getRecord('siteStates', host);
    return stored ? fromStoredSiteState(stored) : null;
  }

  async listSiteStates(): Promise<SiteToolState[]> {
    const rows = await this.db.getAllRecords('siteStates');
    return rows.map(fromStoredSiteState).toSorted((a, b) => a.host.localeCompare(b.host));
  }

  async saveSiteState(state: SiteToolState): Promise<SiteToolState> {
    const host = normalizeSiteHost(state.host);
    if (!host) {
      throw new Error(`Invalid site host '${state.host}'.`);
    }
    const normalized: SiteToolState = {
      ...state,
      host,
      log: state.log.slice(0, MAX_LEARNING_LOG_ENTRIES)
    };
    await this.db.putRecord('siteStates', toStoredSiteState(normalized, this.now()));
    return normalized;
  }

  private async mutateSiteState(rawHost: string, mutator: (state: SiteToolState) => void | Promise<void>): Promise<SiteToolState> {
    const host = normalizeSiteHost(rawHost);
    if (!host) {
      throw new Error(`Invalid site host '${rawHost}'.`);
    }
    return await this.runQueuedHostLock(host, async () => {
      const existing = await this.getSiteState(host);
      const next = existing ?? createEmptySiteState(host);
      await mutator(next);
      return await this.saveSiteState(next);
    });
  }

  /**
   * Resets learned state for `host` and logs `'forgotten'`.
   * NEVER deletes saved scripts (scripts remain untouched in the scripts store).
   */
  async forgetSite(rawHost: string): Promise<{ forgotten: boolean; host: string }> {
    const host = normalizeSiteHost(rawHost);
    if (!host) {
      return { forgotten: false, host: rawHost };
    }
    await this.runQueuedHostLock(host, async () => {
      const fresh = createEmptySiteState(host);
      appendLogEntry(fresh, {
        kind: 'forgotten',
        date: new Date(this.now()).toISOString()
      });
      await this.saveSiteState(fresh);
    });
    return { forgotten: true, host };
  }

  async syncPersistentShims(): Promise<void> {
    const config = await this.configStore.loadConfig();
    const scripts = config.safety.browserScriptsEnabled ? await this.scriptManager.listScripts({ enabledOnly: true }) : [];
    await this.pageToolClient.syncPersistentShims(config.safety.agentPageToolsEnabled, scripts);
  }

  private selectSlotTestUrlsFromMetadata(
    slot: SiteToolSlot,
    testUrls: readonly string[],
    threadMatch: readonly string[],
    listMatch: readonly string[]
  ): string[] {
    if (testUrls.length === 0) {
      return [];
    }
    if (slot === 'read_topic') {
      if (threadMatch.length > 0) {
        const matched = testUrls.filter(u => matchesUrlRules(u, threadMatch, []));
        if (matched.length > 0) {
          return matched;
        }
      }
      return [...testUrls];
    }
    if (listMatch.length > 0) {
      const matched = testUrls.filter(u => matchesUrlRules(u, listMatch, []));
      if (matched.length > 0) {
        return matched;
      }
    }
    if (threadMatch.length > 0) {
      const nonThread = testUrls.filter(u => !matchesUrlRules(u, threadMatch, []));
      if (nonThread.length > 0) {
        return nonThread;
      }
    }
    return [...testUrls];
  }

  async adoptSyncedReaders(rawHost: string, scripts: readonly UserScriptRecord[]): Promise<SiteToolState | null> {
    const host = normalizeSiteHost(rawHost);
    if (!host) {
      return null;
    }
    const matchingReaders = scripts.filter(s => s.enabled && s.metadata.provides.length > 0 && singleNormalizedHost(s.matchRules) === host);
    if (matchingReaders.length === 0) {
      return await this.getSiteState(host);
    }

    return await this.mutateSiteState(host, state => {
      for (const script of matchingReaders) {
        if (state.threadMatch.length === 0 && script.metadata.threadMatches.length > 0) {
          state.threadMatch = [...script.metadata.threadMatches];
        }
        if (state.listMatch.length === 0 && script.metadata.listMatches.length > 0) {
          state.listMatch = [...script.metadata.listMatches];
        }
        const effectiveThreadMatch = script.metadata.threadMatches.length > 0 ? script.metadata.threadMatches : state.threadMatch;
        const effectiveListMatch = script.metadata.listMatches.length > 0 ? script.metadata.listMatches : state.listMatch;

        for (const slot of script.metadata.provides) {
          const current = state.slots[slot];
          if (!current || (current.status === 'untried' && !current.scriptId)) {
            state.slots[slot] = {
              status: 'learned',
              scriptId: script.id,
              scriptHash: '', // Empty hash forces 9-step verification on first invocation.
              testUrls: this.selectSlotTestUrlsFromMetadata(slot, script.metadata.testUrls, effectiveThreadMatch, effectiveListMatch),
              postStarts: {},
              repairFailures: 0
            };
          }
        }
      }
    });
  }

  async getPageContextSiteStatus(
    rawHost: string,
    builtInSite: RecognizedSite | null,
    scripts?: readonly UserScriptRecord[]
  ): Promise<string[]> {
    const host = normalizeSiteHost(rawHost);
    if (!host || builtInSite) {
      return [];
    }
    const allScripts = scripts ?? (await this.scriptManager.listScripts());
    const state = await this.adoptSyncedReaders(host, allScripts);
    return buildPageContextSiteStatus(host, builtInSite, state, allScripts, this.now());
  }

  async handleScriptDeleted(scriptId: string): Promise<void> {
    const allStates = await this.listSiteStates();
    for (const site of allStates) {
      let touched = false;
      for (const slot of SITE_TOOL_SLOTS) {
        if (site.slots[slot]?.scriptId === scriptId) {
          touched = true;
          break;
        }
      }
      if (!touched) {
        continue;
      }
      await this.mutateSiteState(site.host, state => {
        for (const slot of SITE_TOOL_SLOTS) {
          const slotState = state.slots[slot];
          if (slotState?.scriptId === scriptId) {
            state.slots[slot] = createDefaultSlotState();
          }
        }
      });
    }
    await this.syncPersistentShims();
  }

  async handleScriptToggled(script: UserScriptRecord): Promise<void> {
    if (script.metadata.provides.length === 0) {
      return;
    }
    const host = singleNormalizedHost(script.matchRules);
    if (!host) {
      return;
    }
    const nowIso = new Date(this.now()).toISOString();
    await this.mutateSiteState(host, state => {
      for (const slot of script.metadata.provides) {
        const slotState = state.slots[slot];
        if (!slotState || slotState.scriptId !== script.id) {
          continue;
        }
        if (!script.enabled) {
          appendLogEntry(state, { kind: 'turned_off', slot, date: nowIso });
        }
      }
    });
  }

  async reportLearningOutcome(input: SiteLearningReportInput): Promise<SiteLearningReportResult> {
    const host = normalizeSiteHost(input.host);
    if (!host) {
      return { ok: false, error: 'Open an http or https page of the site first.', summary: 'Invalid host' };
    }

    const existing = await this.getSiteState(host);
    const slotState = existing?.slots[input.slot];
    let existingScriptExists = false;
    if (slotState?.scriptId) {
      const script = await this.scriptManager.getScript(slotState.scriptId);
      if (script) {
        existingScriptExists = true;
        if (!script.enabled && !script.disabledReason) {
          return {
            ok: false,
            error: 'The reading tool for this site is turned off in This page.',
            summary: 'Reader turned off'
          };
        }
        if (slotState.status === 'learned') {
          return {
            ok: false,
            error: `\`${input.slot}\` is already learned here.`,
            summary: 'Slot already learned'
          };
        }
      }
    }

    const nowIso = new Date(this.now()).toISOString();
    const nextStatus: 'failed' | 'notApplicable' = input.outcome === 'not_applicable' ? 'notApplicable' : 'failed';

    await this.mutateSiteState(host, state => {
      const current = state.slots[input.slot] ?? createDefaultSlotState();
      const cleaned: SiteSlotState = {
        ...current,
        status: nextStatus,
        failure: {
          code: 'gave_up',
          sentence: FAILURE_CODE_SENTENCES.gave_up,
          date: nowIso,
          agentReason: input.reason
        }
      };
      // If referenced script no longer exists, drop scriptId.
      if (!existingScriptExists) {
        delete cleaned.scriptId;
      }
      state.slots[input.slot] = cleaned;
      appendLogEntry(state, {
        kind: 'failed',
        slot: input.slot,
        date: nowIso,
        ...(input.taskId ? { taskId: input.taskId } : {})
      });
    });

    return {
      ok: true,
      host,
      slot: input.slot,
      outcome: input.outcome,
      status: nextStatus
    };
  }

  // -------------------------------------------------------------------------
  // 9-Step SiteToolVerifier + Draft Stash/Commit + 3-Refusal Cooldown
  // -------------------------------------------------------------------------

  private refusalCounterKey(host: string, slot: SiteToolSlot, scriptId?: string): string {
    if (scriptId && !scriptId.startsWith('draft-')) {
      return `script:${scriptId}:${slot}`;
    }
    return `slot:${host}:${slot}`;
  }

  private async recordVerificationRefusal(
    host: string,
    candidate: UserScriptRecord,
    reason: string,
    failureCode: SiteFailureCode,
    taskId?: string
  ): Promise<{ refusalCount: number; cooldownTriggered: boolean }> {
    let maxCount = 0;
    for (const slot of candidate.metadata.provides) {
      const key = this.refusalCounterKey(host, slot, candidate.id);
      const count = taskId ? this.learningCap.incrementVerificationRefusal(taskId, key) : (this.globalRefusalCounts.get(key) ?? 0) + 1;
      if (!taskId) {
        this.globalRefusalCounts.set(key, count);
      }
      if (count > maxCount) {
        maxCount = count;
      }
    }

    const cooldownTriggered = maxCount >= MAX_VERIFICATION_REFUSALS;
    if (cooldownTriggered) {
      const nowIso = new Date(this.now()).toISOString();
      await this.mutateSiteState(host, state => {
        for (const slot of candidate.metadata.provides) {
          const current = state.slots[slot] ?? createDefaultSlotState();
          state.slots[slot] = {
            ...current,
            status: 'failed',
            failure: {
              code: 'refused_3',
              sentence: FAILURE_CODE_SENTENCES.refused_3,
              date: nowIso,
              agentReason: reason
            }
          };
          appendLogEntry(state, {
            kind: 'failed',
            slot,
            date: nowIso,
            ...(taskId ? { taskId } : {})
          });
        }
      });
    } else if (failureCode) {
      // Non-cooldown refusal: keep state untouched.
    }

    return { refusalCount: maxCount, cooldownTriggered };
  }

  stashVerifiedDraft(draft: StashedVerifiedDraft): void {
    this.stashedDraftsById.set(draft.draftId, draft);
    this.stashedDraftsByHash.set(`${draft.host}\0${draft.scriptHash}`, draft);
  }

  async commitVerifiedDraft(
    savedScript: UserScriptRecord,
    taskId?: string,
    verifiedReport?: LearnedScriptVerificationReport
  ): Promise<SiteToolState | null> {
    if (savedScript.metadata.provides.length === 0) {
      return null;
    }
    const host = singleNormalizedHost(savedScript.matchRules);
    if (!host) {
      return null;
    }
    const scriptHash = await sha256Hex(savedScript.js);
    const stashed = this.stashedDraftsById.get(savedScript.id) ?? this.stashedDraftsByHash.get(`${host}\0${scriptHash}`);

    if (stashed) {
      this.stashedDraftsById.delete(stashed.draftId);
      this.stashedDraftsByHash.delete(`${stashed.host}\0${stashed.scriptHash}`);
    }

    const nowIso = stashed?.verifiedAt ?? new Date(this.now()).toISOString();
    const reportPostStarts = verifiedReport?.postStarts;
    const rawPostStarts = reportPostStarts && Object.keys(reportPostStarts).length > 0 ? reportPostStarts : stashed?.postStarts;
    const verifiedPostStarts: Record<string, string[]> = {};
    if (rawPostStarts) {
      for (const [k, v] of Object.entries(rawPostStarts)) {
        verifiedPostStarts[k] = [...v];
      }
    }

    return await this.mutateSiteState(host, state => {
      if (stashed?.threadMatch.length) {
        state.threadMatch = [...stashed.threadMatch];
      } else if (savedScript.metadata.threadMatches.length > 0) {
        state.threadMatch = [...savedScript.metadata.threadMatches];
      }
      if (stashed?.listMatch.length) {
        state.listMatch = [...stashed.listMatch];
      } else if (savedScript.metadata.listMatches.length > 0) {
        state.listMatch = [...savedScript.metadata.listMatches];
      }

      for (const slot of savedScript.metadata.provides) {
        const previous = state.slots[slot];
        const wasBrokenOrFailed = previous?.status === 'broken' || previous?.status === 'failed';
        const reportSlotUrls = verifiedReport?.slotTestUrls?.[slot];
        const stashedSlotUrls = stashed?.slotTestUrls?.[slot];
        const testUrls =
          reportSlotUrls && reportSlotUrls.length > 0
            ? [...reportSlotUrls]
            : stashedSlotUrls && stashedSlotUrls.length > 0
              ? [...stashedSlotUrls]
              : this.selectSlotTestUrlsFromMetadata(
                  slot,
                  verifiedReport?.testUrls.length
                    ? verifiedReport.testUrls
                    : stashed?.testUrls.length
                      ? stashed.testUrls
                      : savedScript.metadata.testUrls,
                  state.threadMatch,
                  state.listMatch
                );

        const slotCheck = verifiedReport?.slotChecks?.[slot] ?? stashed?.slotChecks[slot];
        const slotPostStarts: Record<string, string[]> = {};
        if (slot === 'read_topic') {
          const sourceStarts = Object.keys(verifiedPostStarts).length > 0 ? verifiedPostStarts : previous?.postStarts;
          if (sourceStarts) {
            for (const [k, v] of Object.entries(sourceStarts)) {
              slotPostStarts[k] = [...v];
            }
          }
        }

        state.slots[slot] = {
          status: 'learned',
          scriptId: savedScript.id,
          scriptHash,
          testUrls,
          verifiedAt: nowIso,
          postStarts: slotPostStarts,
          repairFailures: 0,
          ...(slotCheck ? { lastCheck: slotCheck } : previous?.lastCheck ? { lastCheck: previous.lastCheck } : {})
        };
        appendLogEntry(state, {
          kind: wasBrokenOrFailed ? 'repaired' : 'learned',
          slot,
          date: nowIso,
          ...(taskId ? { taskId } : {})
        });
      }
      state.readerApproved = true;
    });
  }

  /**
   * Executes the full 9-step `SiteToolVerifier` returning a rich structured report.
   * When `options.dryRun` is true (e.g. Site Inspector shape check), mutates zero state/counters.
   */
  async runNineStepVerification(
    candidate: UserScriptRecord,
    tabId: number | undefined,
    options: {
      taskId?: string;
      openPageUrl?: string;
      openPagePlainText?: string;
      dryRun?: boolean;
      skipRegistrationExec?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<LearnedScriptVerificationReport> {
    const steps: VerificationStepResult[] = [];
    const startedAt = this.now();
    const dryRun = Boolean(options.dryRun);
    const providedSlots = candidate.metadata.provides;

    const makeEarlyFailure = (error: string, uncounted: boolean, failureCode?: SiteFailureCode): LearnedScriptVerificationReport => ({
      ok: false,
      uncounted,
      ...(failureCode ? { failureCode } : {}),
      error,
      steps,
      testUrls: [],
      postStarts: {},
      counts: [],
      durationMs: Math.max(0, this.now() - startedAt),
      maxBytes: 0
    });

    if (providedSlots.length === 0) {
      return {
        ok: true,
        steps: [],
        testUrls: [],
        postStarts: {},
        counts: [],
        durationMs: 0,
        maxBytes: 0
      };
    }

    // --- Uncounted Pre-Checks (never increment refusal counter) ---
    const config = await this.configStore.loadConfig();
    if (!config.safety.browserScriptsEnabled) {
      return makeEarlyFailure('Not saved: userscripts are turned off in Settings.', true);
    }
    if (!config.safety.agentPageToolsEnabled) {
      return makeEarlyFailure('Not saved: page tools are turned off in Settings.', true);
    }
    if (!candidate.enabled) {
      return makeEarlyFailure('Not saved: a reading tool is saved only when it can be checked (cannot save disabled).', true);
    }

    let openPageUrl = options.openPageUrl ?? '';
    if (!openPageUrl && tabId !== undefined) {
      const meta = await this.pageToolClient.getTabMeta(tabId);
      openPageUrl = meta.url;
    }

    const openHost = openPageUrl ? normalizeSiteHost(openPageUrl) : null;
    const isHttpOpen = openPageUrl.startsWith('http://') || openPageUrl.startsWith('https://');
    if (
      !openPageUrl
      || !isHttpOpen
      || !openHost
      || !matchesUrlRules(openPageUrl, candidate.matchRules, candidate.metadata.excludePatterns)
    ) {
      const noun = providedSlots.includes('read_topic') ? 'open a thread of the site' : 'open a page of the site';
      return makeEarlyFailure(`Not saved: a reading tool is saved only when it can be checked: ${noun}.`, true);
    }

    // 1 provider per (host, slot)
    const existingState = await this.getSiteState(openHost);
    const allScripts = await this.scriptManager.listScripts();
    for (const slot of providedSlots) {
      const stateOwnerId = existingState?.slots[slot]?.scriptId;
      if (stateOwnerId && stateOwnerId !== candidate.id) {
        const ownerScript = allScripts.find(s => s.id === stateOwnerId);
        if (ownerScript) {
          return makeEarlyFailure(
            `Not saved: ${ownerScript.name} (${ownerScript.id}) already provides ${slot} here; change it with \`script_update\`.`,
            true
          );
        }
      }
      const conflictingScript = allScripts.find(
        s => s.id !== candidate.id && s.metadata.provides.includes(slot) && singleNormalizedHost(s.matchRules) === openHost
      );
      if (conflictingScript) {
        return makeEarlyFailure(
          `Not saved: ${conflictingScript.name} (${conflictingScript.id}) already provides ${slot} here; change it with \`script_update\`.`,
          true
        );
      }
    }

    // Check if 3-refusal limit was already reached in this run
    if (!dryRun) {
      for (const slot of providedSlots) {
        const key = this.refusalCounterKey(openHost, slot, candidate.id);
        const existingCount = options.taskId
          ? this.learningCap.getVerificationRefusalCount(options.taskId, key)
          : (this.globalRefusalCounts.get(key) ?? 0);
        if (existingCount >= MAX_VERIFICATION_REFUSALS) {
          return makeEarlyFailure('Stop: three attempts failed.', true, 'refused_3');
        }
      }
    }

    const recordStep = (
      step: number,
      name: VerificationCheckName,
      passed: boolean,
      detail: string,
      extra?: { skipped?: boolean; durationMs?: number }
    ): void => {
      steps.push({
        step,
        name,
        passed,
        detail,
        ...(extra?.skipped ? { skipped: true } : {}),
        ...(extra?.durationMs !== undefined ? { durationMs: extra.durationMs } : {})
      });
    };

    const failCounted = async (
      error: string,
      failureCode: SiteFailureCode,
      cleanupTabId?: number
    ): Promise<LearnedScriptVerificationReport> => {
      if (cleanupTabId !== undefined && !dryRun) {
        await this.pageToolClient.clearScriptTools(cleanupTabId, candidate.id, candidate.worldId);
      }
      let refusalCount: number | undefined;
      let cooldownTriggered: boolean | undefined;
      if (!dryRun) {
        const ref = await this.recordVerificationRefusal(openHost, candidate, error, failureCode, options.taskId);
        refusalCount = ref.refusalCount;
        cooldownTriggered = ref.cooldownTriggered;
      }
      const fullError = cooldownTriggered ? `${error}\nStop: three attempts failed.` : error;
      return {
        ok: false,
        host: openHost,
        uncounted: false,
        failureCode: cooldownTriggered ? 'refused_3' : failureCode,
        error: fullError,
        steps,
        testUrls: [],
        postStarts: {},
        counts: [],
        durationMs: Math.max(0, this.now() - startedAt),
        maxBytes: 0,
        ...(refusalCount !== undefined ? { refusalCount } : {}),
        ...(cooldownTriggered !== undefined ? { cooldownTriggered } : {})
      };
    };

    // --- Counted Static Invariants ---
    if (candidate.metadata.grants.length > 0 || candidate.metadata.connectHosts.length > 0) {
      return await failCounted('a learned reading tool cannot use `@grant` or `@connect`.', 'shape');
    }
    if (candidate.environment !== 'isolated') {
      return await failCounted("a learned reading tool must run in the 'isolated' environment.", 'shape');
    }
    if (candidate.injectionTime !== 'document-end') {
      return await failCounted("a learned reading tool must use injectionTime 'document-end'.", 'shape');
    }
    const ruleHost = singleNormalizedHost(candidate.matchRules);
    if (!ruleHost || ruleHost !== openHost) {
      return await failCounted(
        `a learned reading tool must match only the single normalized host '${openHost}' (no wildcards or multi-host rules).`,
        'shape'
      );
    }

    if (tabId === undefined) {
      return makeEarlyFailure('Not saved: open a browser tab on the site to verify this reading tool.', true);
    }

    // --- Step 1: Registered ---
    const step1Start = this.now();
    if (!options.skipRegistrationExec && candidate.js.trim().length > 0) {
      await this.pageToolClient.clearScriptTools(tabId, candidate.id, candidate.worldId);
      const execRes = await this.pageToolClient.executeUserScriptCode(tabId, candidate.worldId, candidate.js);
      if (!execRes.ok) {
        recordStep(1, 'Registered', false, `Script failed to run: ${execRes.error ?? 'unknown error'}`, {
          durationMs: Math.max(0, this.now() - step1Start)
        });
        return await failCounted(`script failed during registration: ${execRes.error ?? 'unknown error'}`, 'threw', tabId);
      }
    }

    const snapshot = await this.pageToolClient.collectTools(tabId, [candidate], {
      includeLearnedSlots: true,
      signal: options.signal
    });
    const registeredNames = new Set(snapshot.tools.filter(t => t.source === 'script' && t.ownerId === candidate.id).map(t => t.name));
    const missingSlot = providedSlots.find(slot => !registeredNames.has(slot));
    if (missingSlot) {
      recordStep(1, 'Registered', false, `no tool named ${missingSlot} was registered`, {
        durationMs: Math.max(0, this.now() - step1Start)
      });
      return await failCounted(`no tool named ${missingSlot} was registered`, 'threw', tabId);
    }
    recordStep(1, 'Registered', true, `Registered ${providedSlots.join(', ')}`, {
      durationMs: Math.max(0, this.now() - step1Start)
    });

    // --- Step 2: Real arguments ---
    const step2Start = this.now();
    const threadMatch = candidate.metadata.threadMatches.length > 0 ? candidate.metadata.threadMatches : (existingState?.threadMatch ?? []);
    const listMatch = candidate.metadata.listMatches.length > 0 ? candidate.metadata.listMatches : (existingState?.listMatch ?? []);

    if (threadMatch.length > 0 && singleNormalizedHost(threadMatch) !== openHost) {
      recordStep(2, 'Real arguments', false, `thread_match rules must target only '${openHost}'.`);
      return await failCounted(`thread_match rules must target only '${openHost}'.`, 'shape', tabId);
    }
    if (listMatch.length > 0 && singleNormalizedHost(listMatch) !== openHost) {
      recordStep(2, 'Real arguments', false, `list_match rules must target only '${openHost}'.`);
      return await failCounted(`list_match rules must target only '${openHost}'.`, 'shape', tabId);
    }

    const rawTestUrls = [...candidate.metadata.testUrls];
    for (const u of rawTestUrls) {
      if (!isSameSiteHttpUrl(u, openHost)) {
        recordStep(2, 'Real arguments', false, `test URL '${u}' is not on '${openHost}'.`);
        return await failCounted(`test URL '${u}' is not a valid http(s) URL on '${openHost}'.`, 'shape', tabId);
      }
    }

    const savedSlotUrls: string[] = [];
    for (const slot of providedSlots) {
      const saved = existingState?.slots[slot]?.testUrls ?? [];
      for (const u of saved) {
        if (isSameSiteHttpUrl(u, openHost)) {
          savedSlotUrls.push(u);
        }
      }
    }

    const dedupeUrls = (urls: readonly string[]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const u of urls) {
        const key = canonicalThreadKey(u);
        if (key && !seen.has(key)) {
          seen.add(key);
          out.push(u);
        }
      }
      return out;
    };

    const allCandidateUrls = dedupeUrls([...rawTestUrls, ...savedSlotUrls]);
    const rawCallOutputs: Array<{
      slot: SiteToolSlot;
      url: string;
      args: Record<string, unknown>;
      callResult: PageToolCallResult;
    }> = [];
    const verifiedTestUrls: string[] = [];
    const slotTestUrls: Partial<Record<SiteToolSlot, string[]>> = {};
    let pickedSearchWord: string | undefined;
    let maxCallDurationMs = 0;
    let maxCallBytes = 0;

    // 2a. Execute read_topic on 2 distinct thread URLs
    const threadUrlsToRun: string[] = [];
    if (providedSlots.includes('read_topic')) {
      if (threadMatch.length === 0) {
        recordStep(2, 'Real arguments', false, 'read_topic requires non-empty thread_match rules.');
        return await failCounted('read_topic requires at least one thread_match pattern.', 'shape', tabId);
      }
      const matchingThreads = allCandidateUrls.filter(u => matchesUrlRules(u, threadMatch, []));
      const openMatchesThread = matchesUrlRules(openPageUrl, threadMatch, []);
      if (openMatchesThread && !matchingThreads.some(u => isSameDocument(u, openPageUrl))) {
        matchingThreads.unshift(openPageUrl);
      }
      const uniqueThreads = dedupeUrls(matchingThreads);
      if (uniqueThreads.length < 2) {
        recordStep(2, 'Real arguments', false, 'read_topic requires 2 distinct same-site thread URLs matching thread_match.');
        return await failCounted('read_topic verification requires at least 2 distinct thread URLs matching thread_match.', 'shape', tabId);
      }
      const firstSelected = openMatchesThread ? (uniqueThreads.find(u => isSameDocument(u, openPageUrl)) ?? openPageUrl) : uniqueThreads[0];
      const secondSelected = openMatchesThread ? uniqueThreads.find(u => !isSameDocument(u, openPageUrl)) : uniqueThreads[1];
      if (!firstSelected || !secondSelected) {
        recordStep(2, 'Real arguments', false, 'read_topic requires 2 distinct same-site thread URLs matching thread_match.');
        return await failCounted('read_topic verification requires at least 2 distinct thread URLs matching thread_match.', 'shape', tabId);
      }
      const selected = [firstSelected, secondSelected];

      threadUrlsToRun.push(...selected);
      verifiedTestUrls.push(...selected);
      slotTestUrls.read_topic = [...selected];

      for (const url of selected) {
        const callResult = await this.pageToolClient.callTool(
          tabId,
          { source: 'script', ownerId: candidate.id, worldId: candidate.worldId, name: 'read_topic' },
          { url, page: 1 },
          { timeoutMs: TOOL_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal: options.signal }
        );
        rawCallOutputs.push({ slot: 'read_topic', url, args: { url, page: 1 }, callResult });
      }
    }

    // 2b. Resolve list URL for list_latest / search_forum
    const resolveListUrl = (): string | null => {
      if (listMatch.length > 0) {
        const explicitList = allCandidateUrls.find(u => matchesUrlRules(u, listMatch, []));
        if (explicitList) {
          return explicitList;
        }
        if (matchesUrlRules(openPageUrl, listMatch, [])) {
          return openPageUrl;
        }
        return null;
      }
      const nonThreadTest = allCandidateUrls.find(u => threadMatch.length === 0 || !matchesUrlRules(u, threadMatch, []));
      return nonThreadTest ?? allCandidateUrls[0] ?? openPageUrl;
    };

    let listLatestTitles: string[] = [];
    if (providedSlots.includes('list_latest')) {
      const listUrl = resolveListUrl();
      if (!listUrl) {
        recordStep(2, 'Real arguments', false, 'Could not resolve a list URL matching list_match.');
        return await failCounted('list_latest verification requires a list URL matching list_match.', 'shape', tabId);
      }
      verifiedTestUrls.push(listUrl);
      slotTestUrls.list_latest = [listUrl];
      const callResult = await this.pageToolClient.callTool(
        tabId,
        { source: 'script', ownerId: candidate.id, worldId: candidate.worldId, name: 'list_latest' },
        {},
        { timeoutMs: TOOL_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal: options.signal }
      );
      rawCallOutputs.push({ slot: 'list_latest', url: listUrl, args: {}, callResult });
      if (callResult.ok) {
        try {
          const parsed = JSON.parse(callResult.json) as { shape?: { items?: Array<{ title?: unknown }> } };
          if (Array.isArray(parsed.shape?.items)) {
            listLatestTitles = parsed.shape.items.map(i => (typeof i?.title === 'string' ? i.title : '')).filter(Boolean);
          }
        } catch {
          // Handled in step 3.
        }
      }
    }

    if (providedSlots.includes('search_forum')) {
      const listUrl = resolveListUrl();
      if (!listUrl) {
        recordStep(2, 'Real arguments', false, 'Could not resolve a list URL for search_forum.');
        return await failCounted('search_forum verification requires a valid list URL on this site.', 'shape', tabId);
      }
      verifiedTestUrls.push(listUrl);
      slotTestUrls.search_forum = [listUrl];

      let word = pickSearchWord(listLatestTitles);
      if (!word) {
        const plainText = options.openPagePlainText ?? (await this.pageToolClient.readPagePlainText(tabId, options.signal));
        word = pickSearchWord([plainText]);
      }
      if (!word) {
        recordStep(2, 'Real arguments', false, 'Could not pick a non-stopword search term from site titles or page text.');
        return await failCounted('Could not pick a search word from site titles or open page text.', 'shape', tabId);
      }
      pickedSearchWord = word;
      const callResult = await this.pageToolClient.callTool(
        tabId,
        { source: 'script', ownerId: candidate.id, worldId: candidate.worldId, name: 'search_forum' },
        { query: word },
        { timeoutMs: TOOL_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal: options.signal }
      );
      rawCallOutputs.push({ slot: 'search_forum', url: listUrl, args: { query: word }, callResult });
    }

    // Check for execution failures (routing timeout / size overflow to Step 8)
    for (const out of rawCallOutputs) {
      if (!out.callResult.ok) {
        if (out.callResult.code === 'timeout') {
          recordStep(2, 'Real arguments', true, `Invoked ${rawCallOutputs.length} call(s) with real arguments`);
          recordStep(8, 'Bounded', false, `${out.slot} timed out after 20s`);
          return await failCounted(`${out.slot} timed out after 20s.`, 'timeout', tabId);
        }
        if (out.callResult.code === 'response_too_large') {
          recordStep(2, 'Real arguments', true, `Invoked ${rawCallOutputs.length} call(s) with real arguments`);
          recordStep(8, 'Bounded', false, `${out.slot} exceeded 2 MB size limit`);
          return await failCounted(`${out.slot} exceeded 2 MB size limit.`, 'shape', tabId);
        }
        recordStep(2, 'Real arguments', false, `${out.slot} failed on ${out.url}: ${out.callResult.error}`, {
          durationMs: Math.max(0, this.now() - step2Start)
        });
        return await failCounted(`${out.slot} failed on ${out.url}: ${out.callResult.error}`, 'threw', tabId);
      }
      if (out.callResult.durationMs > maxCallDurationMs) {
        maxCallDurationMs = out.callResult.durationMs;
      }
      if (out.callResult.bytes > maxCallBytes) {
        maxCallBytes = out.callResult.bytes;
      }
    }

    recordStep(2, 'Real arguments', true, `Executed ${rawCallOutputs.length} real call(s)`, {
      durationMs: Math.max(0, this.now() - step2Start)
    });

    // --- Step 3: Strict shape ---
    const step3Start = this.now();
    const decodedThreads: Array<{ url: string; thread: ThreadShape }> = [];
    const decodedLists: Array<{ slot: 'list_latest' | 'search_forum'; url: string; list: ListShape }> = [];

    for (const out of rawCallOutputs) {
      if (!out.callResult.ok) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(out.callResult.json);
      } catch {
        recordStep(3, 'Strict shape', false, `${out.slot} returned invalid JSON`);
        return await failCounted(`${out.slot} returned invalid JSON.`, 'shape', tabId);
      }
      const validated = validateStrictLearnedEnvelope(parsed, out.slot);
      if (!validated.ok) {
        recordStep(3, 'Strict shape', false, `${out.slot}: ${validated.error}`);
        return await failCounted(`${out.slot} shape invalid: ${validated.error}`, 'shape', tabId);
      }
      if (validated.forumShape.kind === 'thread') {
        decodedThreads.push({ url: out.url, thread: validated.forumShape.thread });
      } else if (out.slot === 'list_latest' || out.slot === 'search_forum') {
        decodedLists.push({ slot: out.slot, url: out.url, list: validated.forumShape.list });
      }
    }
    recordStep(3, 'Strict shape', true, `Validated ${rawCallOutputs.length} strict envelope(s)`, {
      durationMs: Math.max(0, this.now() - step3Start)
    });

    // --- Step 4: Thread sanity ---
    const step4Start = this.now();
    if (decodedThreads.length === 0) {
      recordStep(4, 'Thread sanity', true, 'Skipped (read_topic not provided)', { skipped: true });
    } else {
      let hasMultiPostThread = false;
      for (const { thread } of decodedThreads) {
        if (!thread.title.trim()) {
          recordStep(4, 'Thread sanity', false, 'Thread title is empty.');
          return await failCounted('Thread sanity failed: thread title is empty.', 'shape', tabId);
        }
        if (!isSameSiteHttpUrl(thread.url, openHost)) {
          recordStep(4, 'Thread sanity', false, `Thread URL '${thread.url}' is not on '${openHost}'.`);
          return await failCounted(`Thread sanity failed: URL '${thread.url}' is not on '${openHost}'.`, 'shape', tabId);
        }
        if (thread.posts.length < 1) {
          recordStep(4, 'Thread sanity', false, 'Thread returned 0 posts.');
          return await failCounted('Thread sanity failed: thread returned 0 posts.', 'no_posts', tabId);
        }
        if (thread.posts.length >= 2) {
          hasMultiPostThread = true;
        }
        let prevNumber = 0;
        let emptyAuthors = 0;
        for (const post of thread.posts) {
          if (post.number <= prevNumber) {
            recordStep(4, 'Thread sanity', false, `Post #${post.number} is not strictly rising after #${prevNumber}.`);
            return await failCounted(
              `Thread sanity failed: post numbers must be strictly rising (saw #${post.number} after #${prevNumber}).`,
              'shape',
              tabId
            );
          }
          prevNumber = post.number;
          if (!post.body.trim()) {
            recordStep(4, 'Thread sanity', false, `Post #${post.number} has an empty body.`);
            return await failCounted(`Thread sanity failed: post #${post.number} has an empty body.`, 'shape', tabId);
          }
          if (containsHtmlMarkup(post.body)) {
            recordStep(4, 'Thread sanity', false, `Post #${post.number} body contains raw HTML markup.`);
            return await failCounted(`Thread sanity failed: post #${post.number} body contains raw HTML markup.`, 'shape', tabId);
          }
          if (!post.author.trim()) {
            emptyAuthors += 1;
          }
        }
        // >= 90% non-empty authors: emptyAuthors * 10 <= posts.length
        if (emptyAuthors * 10 > thread.posts.length) {
          recordStep(4, 'Thread sanity', false, `Too many empty authors (${emptyAuthors}/${thread.posts.length}; need >= 90% non-empty).`);
          return await failCounted(
            `Thread sanity failed: fewer than 90% of posts have non-empty authors (${thread.posts.length - emptyAuthors}/${thread.posts.length}).`,
            'shape',
            tabId
          );
        }
      }
      if (!hasMultiPostThread) {
        recordStep(4, 'Thread sanity', false, 'Neither test thread contained at least 2 posts.');
        return await failCounted('Thread sanity failed: at least one of the 2 test threads must contain >= 2 posts.', 'no_posts', tabId);
      }
      recordStep(4, 'Thread sanity', true, `Verified ${decodedThreads.map(t => t.thread.posts.length).join(' and ')} posts`, {
        durationMs: Math.max(0, this.now() - step4Start)
      });
    }

    // --- Step 5: List sanity ---
    const step5Start = this.now();
    if (decodedLists.length === 0) {
      recordStep(5, 'List sanity', true, 'Skipped (no list slot provided)', { skipped: true });
    } else {
      const hasReadTopicRule =
        threadMatch.length > 0 && (providedSlots.includes('read_topic') || existingState?.slots.read_topic?.status === 'learned');
      for (const { slot, list } of decodedLists) {
        if (slot === 'list_latest' && list.items.length < 5) {
          recordStep(5, 'List sanity', false, `list_latest returned ${list.items.length} item(s); need >= 5.`);
          return await failCounted(
            `List sanity failed: list_latest returned ${list.items.length} item(s), expected at least 5.`,
            'no_posts',
            tabId
          );
        }
        if (slot === 'search_forum' && list.items.length < 1) {
          recordStep(5, 'List sanity', false, `search_forum returned 0 items for '${pickedSearchWord ?? ''}'.`);
          return await failCounted(`List sanity failed: search_forum returned 0 items for '${pickedSearchWord ?? ''}'.`, 'no_posts', tabId);
        }
        const seenKeys = new Set<string>();
        let matchedThreadCount = 0;
        for (let i = 0; i < list.items.length; i += 1) {
          const item = list.items[i];
          if (!item) {
            continue;
          }
          if (!item.title.trim()) {
            recordStep(5, 'List sanity', false, `${slot} item #${i} has an empty title.`);
            return await failCounted(`List sanity failed: ${slot} item #${i} has an empty title.`, 'shape', tabId);
          }
          if (!isSameSiteHttpUrl(item.url, openHost)) {
            recordStep(5, 'List sanity', false, `${slot} item #${i} URL '${item.url}' is not on '${openHost}'.`);
            return await failCounted(`List sanity failed: ${slot} item #${i} URL '${item.url}' is not on '${openHost}'.`, 'shape', tabId);
          }
          const key = canonicalThreadKey(item.url);
          if (!key || seenKeys.has(key)) {
            recordStep(5, 'List sanity', false, `${slot} item #${i} duplicates URL '${item.url}'.`);
            return await failCounted(`List sanity failed: ${slot} returned duplicate URL '${item.url}'.`, 'shape', tabId);
          }
          seenKeys.add(key);
          if (hasReadTopicRule && matchesUrlRules(item.url, threadMatch, [])) {
            matchedThreadCount += 1;
          }
        }
        if (hasReadTopicRule && matchedThreadCount < 1) {
          recordStep(5, 'List sanity', false, `${slot} returned no URL matching thread_match.`);
          return await failCounted(`List sanity failed: ${slot} returned no item matching thread_match.`, 'shape', tabId);
        }
      }
      recordStep(5, 'List sanity', true, decodedLists.map(l => `${l.slot}: ${l.list.items.length}`).join(', '), {
        durationMs: Math.max(0, this.now() - step5Start)
      });
    }

    // --- Step 6: Not constant ---
    const step6Start = this.now();
    const firstDecoded = decodedThreads[0];
    const secondDecoded = decodedThreads[1];
    if (!firstDecoded || !secondDecoded) {
      recordStep(6, 'Not constant', true, 'Skipped (< 2 threads)', { skipped: true });
    } else {
      const t1 = firstDecoded.thread;
      const t2 = secondDecoded.thread;
      const sameTitle = foldWhitespace(t1.title) === foldWhitespace(t2.title);
      const sameFirstBody = foldWhitespace(t1.posts[0]?.body ?? '') === foldWhitespace(t2.posts[0]?.body ?? '');
      if (sameTitle || sameFirstBody) {
        recordStep(6, 'Not constant', false, 'both URLs returned the same thread');
        return await failCounted('both URLs returned the same thread.', 'shape', tabId);
      }
      recordStep(6, 'Not constant', true, 'Distinct titles and post bodies across 2 test threads', {
        durationMs: Math.max(0, this.now() - step6Start)
      });
    }

    // --- Step 7: Faithful ---
    const step7Start = this.now();
    const openThread = decodedThreads.find(t => isSameDocument(t.url, openPageUrl));
    const openList = decodedLists.find(l => isSameDocument(l.url, openPageUrl));
    if (!openThread && !openList) {
      recordStep(7, 'Faithful', true, 'Skipped (open page was not one of the verified documents)', { skipped: true });
    } else {
      const rawPlain = options.openPagePlainText ?? (await this.pageToolClient.readPagePlainText(tabId, options.signal));
      const foldedPage = foldWhitespace(rawPlain);
      if (openThread) {
        const needed = Math.min(2, openThread.thread.posts.length);
        let found = 0;
        let firstMissing: number | undefined;
        for (const post of openThread.thread.posts) {
          const start = extractPostStart(post.body, 40);
          if (start && foldedPage.includes(start)) {
            found += 1;
            if (found >= needed) {
              break;
            }
          } else if (firstMissing === undefined) {
            firstMissing = post.number;
          }
        }
        if (found < needed) {
          const missingPostNumber = firstMissing ?? openThread.thread.posts[0]?.number ?? 1;
          recordStep(7, 'Faithful', false, `post #${missingPostNumber} is not on the page`);
          return await failCounted(`post #${missingPostNumber} is not on the page.`, 'shape', tabId);
        }
        recordStep(7, 'Faithful', true, `Matched ${found} post start(s) on the live open page`, {
          durationMs: Math.max(0, this.now() - step7Start)
        });
      } else if (openList) {
        const needed = Math.min(2, openList.list.items.length);
        let found = 0;
        for (const item of openList.list.items) {
          const snippet = extractPostStart(item.title, 40);
          if (snippet && foldedPage.includes(snippet)) {
            found += 1;
            if (found >= needed) {
              break;
            }
          }
        }
        if (found < needed) {
          recordStep(7, 'Faithful', false, 'list titles do not appear on the open page');
          return await failCounted('Faithful check failed: returned list titles do not appear on the open page.', 'shape', tabId);
        }
        recordStep(7, 'Faithful', true, `Matched ${found} list title(s) on the live open page`, {
          durationMs: Math.max(0, this.now() - step7Start)
        });
      }
    }

    // --- Step 8: Bounded ---
    if (maxCallDurationMs > TOOL_TIMEOUT_MS) {
      recordStep(8, 'Bounded', false, `Execution took ${maxCallDurationMs} ms (limit ${TOOL_TIMEOUT_MS} ms)`);
      return await failCounted(`Tool execution exceeded ${TOOL_TIMEOUT_MS} ms limit.`, 'timeout', tabId);
    }
    if (maxCallBytes > MAX_RESPONSE_BYTES) {
      recordStep(8, 'Bounded', false, `Response was ${maxCallBytes} bytes (limit ${MAX_RESPONSE_BYTES} bytes)`);
      return await failCounted(`Tool response exceeded ${MAX_RESPONSE_BYTES} bytes limit.`, 'shape', tabId);
    }
    recordStep(8, 'Bounded', true, `${(maxCallDurationMs / 1000).toFixed(1)} s, ${Math.ceil(maxCallBytes / 1024)} KB`);

    // --- Step 9: Stays home ---
    const externalHost =
      firstExternalHost(candidate.js, openHost, { requireValidJs: true })
      ?? (candidate.css.trim().length > 0 ? firstExternalCssHost(candidate.css, openHost) : null);
    if (externalHost) {
      recordStep(9, 'Stays home', false, `source names external host '${externalHost}'`);
      return await failCounted(`source names external host '${externalHost}'.`, 'shape', tabId);
    }
    recordStep(9, 'Stays home', true, `All literal URLs stay on '${openHost}'`);

    // --- Assemble Passed Report & Stash Draft ---
    const dedupedVerifiedUrls = dedupeUrls(verifiedTestUrls);
    const postStarts: Record<string, string[]> = {};
    const counts: number[] = [];
    for (const { url, thread } of decodedThreads) {
      counts.push(thread.posts.length);
      postStarts[url] = thread.posts
        .slice(0, 2)
        .map(p => extractPostStart(p.body, 40))
        .filter(Boolean);
    }
    for (const { list } of decodedLists) {
      counts.push(list.items.length);
    }

    const totalDurationMs = Math.max(0, this.now() - startedAt);
    const nowIso = new Date(this.now()).toISOString();
    const slotChecks: Partial<Record<SiteToolSlot, SiteSlotCheck>> = {};
    const summaryParts: string[] = [];

    if (providedSlots.includes('read_topic')) {
      const threadCounts = decodedThreads.map(t => t.thread.posts.length);
      const resultText =
        threadCounts.length >= 2
          ? `verified on 2 threads: ${threadCounts[0]} and ${threadCounts[1]} posts`
          : `verified on 1 thread: ${threadCounts[0] ?? 0} posts`;
      summaryParts.push(resultText);
      slotChecks.read_topic = {
        date: nowIso,
        url: threadUrlsToRun[0] ?? openPageUrl,
        result: resultText,
        counts: threadCounts,
        durationMs: totalDurationMs,
        steps: steps.map(s => ({
          name: s.name,
          passed: s.passed,
          detail: s.detail,
          ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {})
        }))
      };
    }
    if (providedSlots.includes('list_latest')) {
      const listCount = decodedLists.find(l => l.slot === 'list_latest')?.list.items.length ?? 0;
      const resultText = `verified on the list page: ${listCount} ${listCount === 1 ? 'thread' : 'threads'}`;
      summaryParts.push(resultText);
      slotChecks.list_latest = {
        date: nowIso,
        url: decodedLists.find(l => l.slot === 'list_latest')?.url ?? openPageUrl,
        result: resultText,
        counts: [listCount],
        durationMs: totalDurationMs,
        steps: steps.map(s => ({
          name: s.name,
          passed: s.passed,
          detail: s.detail,
          ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {})
        }))
      };
    }
    if (providedSlots.includes('search_forum')) {
      const searchCount = decodedLists.find(l => l.slot === 'search_forum')?.list.items.length ?? 0;
      const resultText = `verified with a search for '${pickedSearchWord ?? ''}': ${searchCount} ${searchCount === 1 ? 'result' : 'results'}`;
      summaryParts.push(resultText);
      slotChecks.search_forum = {
        date: nowIso,
        url: decodedLists.find(l => l.slot === 'search_forum')?.url ?? openPageUrl,
        result: resultText,
        counts: [searchCount],
        durationMs: totalDurationMs,
        steps: steps.map(s => ({
          name: s.name,
          passed: s.passed,
          detail: s.detail,
          ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {})
        }))
      };
    }

    if (!dryRun) {
      const scriptHash = await sha256Hex(candidate.js);
      this.stashVerifiedDraft({
        host: openHost,
        draftId: candidate.id,
        scriptHash,
        provides: [...providedSlots],
        threadMatch: [...threadMatch],
        listMatch: [...listMatch],
        testUrls: dedupedVerifiedUrls,
        slotTestUrls,
        postStarts,
        slotChecks,
        verifiedAt: nowIso
      });
    }

    return {
      ok: true,
      host: openHost,
      summary: summaryParts.join('; '),
      steps,
      testUrls: dedupedVerifiedUrls,
      slotTestUrls,
      postStarts,
      ...(pickedSearchWord ? { searchWord: pickedSearchWord } : {}),
      counts,
      durationMs: totalDurationMs,
      maxBytes: maxCallBytes,
      slotChecks
    };
  }

  /**
   * Hook compatible with `ScriptManager.onVerifyLearnedScript` & `ScriptToolsDeps.onVerifyLearnedScript`.
   */
  async verifyLearnedScript(
    candidate: UserScriptRecord,
    tabId?: number,
    ctx?: Pick<ToolExecutionContext, 'taskId' | 'pageContext' | 'signal'>
  ): Promise<LearnedScriptVerificationOutcome> {
    const report = await this.runNineStepVerification(candidate, tabId, {
      ...(ctx?.taskId ? { taskId: ctx.taskId } : {}),
      ...(ctx?.pageContext.url ? { openPageUrl: ctx.pageContext.url } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {})
    });
    if (!report.ok) {
      return {
        ok: false,
        error: report.error ?? 'Learned site reader verification failed.'
      };
    }
    return {
      ok: true,
      ...(report.summary ? { notes: [`Learned reader verified (${report.summary}).`] } : {})
    };
  }

  // -------------------------------------------------------------------------
  // LearnedSlotDelegate Implementation (for forum-tools.ts & capability-tools.ts)
  // -------------------------------------------------------------------------

  async hasVerifiedSlot(rawHost: string, slot: SiteToolSlot): Promise<boolean> {
    if (!VALID_SLOT_SET.has(slot)) {
      return false;
    }
    const host = normalizeSiteHost(rawHost);
    if (!host) {
      return false;
    }
    const config = await this.configStore.loadConfig();
    if (!config.safety.agentPageToolsEnabled || !config.safety.browserScriptsEnabled) {
      return false;
    }

    const allScripts = await this.scriptManager.listScripts();
    const state = await this.adoptSyncedReaders(host, allScripts);
    const slotState = state?.slots[slot];
    if (!slotState || (slotState.status !== 'learned' && slotState.status !== 'broken') || !slotState.scriptId) {
      return false;
    }

    const script = allScripts.find(s => s.id === slotState.scriptId);
    if (!script) {
      return false;
    }
    if (!script.enabled) {
      if (script.disabledReason) {
        await this.markSlotFailedByApp(host, slot, 'load_errors_3', script.disabledReason);
      }
      return false;
    }
    return true;
  }

  private async markSlotFailedByApp(host: string, slot: SiteToolSlot, code: SiteFailureCode, reason?: string): Promise<void> {
    const nowIso = new Date(this.now()).toISOString();
    await this.mutateSiteState(host, state => {
      const current = state.slots[slot] ?? createDefaultSlotState();
      if (current.status === 'failed') {
        return;
      }
      state.slots[slot] = {
        ...current,
        status: 'failed',
        failure: {
          code,
          sentence: FAILURE_CODE_SENTENCES[code],
          date: nowIso,
          ...(reason ? { agentReason: reason } : {})
        }
      };
      appendLogEntry(state, { kind: 'failed', slot, date: nowIso });
    });
  }

  private async performAppFetchProbe(url: string, signal?: AbortSignal): Promise<SiteFetchProbeResult> {
    const ac = new AbortController();
    const onExternalAbort = (): void => ac.abort();
    if (signal?.aborted) {
      ac.abort();
    } else if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => ac.abort(), PROBE_FETCH_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        signal: ac.signal
      });
      let html = '';
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: false });
        let bytesRead = 0;
        try {
          while (bytesRead < PROBE_FETCH_MAX_BYTES) {
            const { done, value } = await reader.read();
            if (done || !value) {
              break;
            }
            const remaining = PROBE_FETCH_MAX_BYTES - bytesRead;
            if (value.byteLength >= remaining) {
              const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
              html += decoder.decode(slice, { stream: false });
              bytesRead += slice.byteLength;
              try {
                await reader.cancel();
              } catch {
                // Ignore stream cancellation error.
              }
              break;
            }
            html += decoder.decode(value, { stream: true });
            bytesRead += value.byteLength;
          }
          if (bytesRead < PROBE_FETCH_MAX_BYTES) {
            html += decoder.decode();
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Ignore if reader lock was already released.
          }
        }
      } else {
        const text = await response.text();
        html = text.length > PROBE_FETCH_MAX_BYTES ? text.slice(0, PROBE_FETCH_MAX_BYTES) : text;
      }
      return {
        url,
        finalUrl: response.url || url,
        status: response.status,
        html
      };
    } catch (error: unknown) {
      return {
        url,
        status: null,
        html: '',
        error: error instanceof Error ? error.message : String(error)
      };
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private async handleSlotRuntimeFailure(input: {
    host: string;
    slot: SiteToolSlot;
    script: UserScriptRecord;
    slotState: SiteSlotState;
    threadMatch: readonly string[];
    requestedUrl?: string;
    errorMessage: string;
    errorCode?: string;
    thrownCode?: string;
    tabId: number;
    ctx: ToolExecutionContext;
  }): Promise<LearnedSlotCallResult> {
    const classification = await classifySlotFailure({
      host: input.host,
      slot: input.slot,
      ...(input.requestedUrl ? { requestedUrl: input.requestedUrl } : {}),
      slotState: input.slotState,
      threadMatch: input.threadMatch,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      ...(input.thrownCode ? { thrownCode: input.thrownCode } : {}),
      fetchProbe: url => this.performAppFetchProbe(url, input.ctx.signal),
      probeReaderOnUrl: url =>
        this.pageToolClient.callTool(
          input.tabId,
          { source: 'script', ownerId: input.script.id, worldId: input.script.worldId, name: input.slot },
          { url, page: 1 },
          { timeoutMs: TOOL_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal: input.ctx.signal }
        )
    });

    if (classification.classification === 'service') {
      return {
        handled: true,
        isError: true,
        summary: 'Site unavailable',
        content:
          "Error: The site isn't answering the way it should (it may be offline, busy or asking to sign in), so this could not be read. The saved reading tool is fine and was not changed; tell the user."
      };
    }

    if (classification.classification === 'page') {
      return {
        handled: true,
        isError: true,
        summary: 'Not a thread',
        content:
          'Error: This address did not read as a thread, though the reading tool still reads other threads of this site. Check the address.'
      };
    }

    // Classification === 'tool': record error, mark broken, track in run, return repair context + TOOL_NOTES.slotBroken()
    await this.scriptManager.recordRuntimeError({
      scriptId: input.script.id,
      kind: 'script',
      message: input.errorMessage,
      afterLoad: true,
      ...(input.requestedUrl ? { url: input.requestedUrl } : {})
    });

    const nowIso = new Date(this.now()).toISOString();
    await this.mutateSiteState(input.host, state => {
      const current = state.slots[input.slot] ?? createDefaultSlotState();
      if (current.status !== 'failed') {
        const wasBroken = current.status === 'broken';
        state.slots[input.slot] = {
          ...current,
          status: 'broken',
          scriptId: input.script.id
        };
        if (!wasBroken) {
          appendLogEntry(state, {
            kind: 'broken',
            slot: input.slot,
            date: nowIso,
            taskId: input.ctx.taskId
          });
        }
      }
    });

    this.learningCap.trackBrokenSlot(input.ctx.taskId, input.host, input.slot);

    let repairBlock = '';
    try {
      const repairCtx = await this.scriptManager.buildRepairContext(input.script.id, input.requestedUrl ?? input.ctx.pageContext.url);
      repairBlock = `\n\n${repairCtx.contextText}`;
    } catch {
      repairBlock = `\n\nScript ID: ${input.script.id}`;
    }

    return {
      handled: true,
      isError: true,
      summary: 'Saved reading tool broken',
      content: `Error: Saved reading tool '${input.script.id}' failed for \`${input.slot}\`: ${input.errorMessage}${repairBlock}`,
      notes: [TOOL_NOTES.slotBroken()]
    };
  }

  /**
   * Called at the end of an agent run: increments `repairFailures` for every broken slot
   * that remained broken; at 3 failures, marks slot `'failed'` (`repair_3`, 14-day cooldown)
   * and auto-disables the script!
   */
  async finishRun(taskId: string): Promise<{ disabledScriptIds: string[] }> {
    const brokenMap = this.learningCap.getBrokenSlots(taskId);
    const disabledScriptIds: string[] = [];

    for (const [host, slots] of brokenMap.entries()) {
      for (const slot of slots) {
        let scriptIdToDisable: string | undefined;
        const nowIso = new Date(this.now()).toISOString();
        await this.mutateSiteState(host, state => {
          const current = state.slots[slot];
          if (current?.status !== 'broken') {
            return;
          }
          const nextFailures = current.repairFailures + 1;
          if (nextFailures >= MAX_REPAIR_FAILURES) {
            scriptIdToDisable = current.scriptId;
            state.slots[slot] = {
              ...current,
              status: 'failed',
              repairFailures: nextFailures,
              failure: {
                code: 'repair_3',
                sentence: FAILURE_CODE_SENTENCES.repair_3,
                date: nowIso
              }
            };
            appendLogEntry(state, { kind: 'failed', slot, date: nowIso, taskId });
          } else {
            state.slots[slot] = {
              ...current,
              repairFailures: nextFailures
            };
          }
        });

        if (scriptIdToDisable) {
          try {
            await this.scriptManager.updateScript(scriptIdToDisable, {
              enabled: false,
              disabledReason: 'repair_3'
            });
            disabledScriptIds.push(scriptIdToDisable);
          } catch {
            // Script may have been deleted concurrently.
          }
        }
      }
    }

    if (disabledScriptIds.length > 0) {
      await this.syncPersistentShims();
    }

    const prefix = `${taskId}\0`;
    for (const key of this.preEvaluatedProbes.keys()) {
      if (key.startsWith(prefix)) {
        this.preEvaluatedProbes.delete(key);
      }
    }
    this.learningCap.clearRun(taskId);
    return { disabledScriptIds };
  }

  async invokeSlot(
    slot: SiteToolSlot,
    args: ReadTopicArgs | SearchForumArgs | Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<LearnedSlotCallResult> {
    if (!VALID_SLOT_SET.has(slot)) {
      return { handled: false };
    }

    const maybeUrl = (args as ReadTopicArgs).url;
    const rawUrl = typeof maybeUrl === 'string' ? maybeUrl.trim() : '';
    const hostSource = rawUrl || ctx.pageContext.url || ctx.pageContext.host;
    const host = normalizeSiteHost(hostSource);
    if (!host) {
      return { handled: false };
    }

    const config = await this.configStore.loadConfig();
    if (!config.safety.agentPageToolsEnabled || !config.safety.browserScriptsEnabled) {
      return { handled: false };
    }

    const allScripts = await this.scriptManager.listScripts();
    const state = await this.adoptSyncedReaders(host, allScripts);
    let slotState = state?.slots[slot];
    if (!slotState || (slotState.status !== 'learned' && slotState.status !== 'broken') || !slotState.scriptId) {
      return { handled: false };
    }

    const script = allScripts.find(s => s.id === slotState?.scriptId);
    if (!script?.enabled) {
      return { handled: false };
    }

    if (ctx.tabId === undefined) {
      return {
        handled: true,
        isError: true,
        summary: 'No active tab',
        content: 'Error: Open a tab on this site to run its saved reading tool.'
      };
    }

    // Slot-specific argument guards
    let callArgs: Record<string, unknown> = {};
    let requestedUrl: string | undefined;

    if (slot === 'read_topic') {
      const readArgs = args as ReadTopicArgs;
      const targetUrl = readArgs.url?.trim() || (readArgs.topicId ? '' : ctx.pageContext.url.trim());
      if (!targetUrl) {
        return {
          handled: true,
          isError: true,
          summary: 'Thread URL required',
          content: "Error: this site has no thread ids; pass the thread's URL."
        };
      }
      if (!isSameSiteHttpUrl(targetUrl, host)) {
        return {
          handled: true,
          isError: true,
          summary: 'Wrong site',
          content: 'Error: that address is not on this site.'
        };
      }
      requestedUrl = targetUrl;
      callArgs = {
        url: targetUrl,
        ...(readArgs.page !== undefined ? { page: readArgs.page } : { page: 1 })
      };
    } else if (slot === 'search_forum') {
      const searchArgs = args as SearchForumArgs;
      if (searchArgs.category || searchArgs.after || searchArgs.before) {
        return {
          handled: true,
          isError: true,
          summary: 'Unsupported filter',
          content: 'Error: not supported on this site: search with the query only.'
        };
      }
      callArgs = {
        query: searchArgs.query,
        ...(searchArgs.page !== undefined ? { page: searchArgs.page } : {})
      };
      requestedUrl = ctx.pageContext.url;
    } else {
      callArgs = {};
      requestedUrl = ctx.pageContext.url;
    }

    // Full-check trigger: status === 'broken' OR hash mismatch (including empty '' for synced readers)
    const currentHash = await sha256Hex(script.js);
    if (slotState.status === 'broken' || slotState.scriptHash !== currentHash) {
      const checkReport = await this.runNineStepVerification(script, ctx.tabId, {
        taskId: ctx.taskId,
        openPageUrl: ctx.pageContext.url,
        dryRun: true,
        skipRegistrationExec: true,
        signal: ctx.signal
      });
      if (checkReport.ok) {
        const updatedState = await this.commitVerifiedDraft(script, ctx.taskId, checkReport);
        if (updatedState?.slots[slot]) {
          slotState = updatedState.slots[slot];
        }
      } else {
        if (checkReport.uncounted) {
          return {
            handled: true,
            isError: true,
            summary: 'Reader check skipped',
            content: `Error: ${checkReport.error ?? 'Could not verify the saved reading tool on the current page.'}`
          };
        }
        const failedStep1 = checkReport.steps.some(s => s.step === 1 && !s.passed);
        if (failedStep1) {
          return {
            handled: true,
            isError: true,
            summary: 'Reader not registered on page',
            content: `Error: Saved reading tool '${script.id}' is not registered on the current page. Reload or open a matching page on ${host}.`
          };
        }
        return await this.handleSlotRuntimeFailure({
          host,
          slot,
          script,
          slotState,
          threadMatch: state?.threadMatch ?? script.metadata.threadMatches,
          ...(requestedUrl ? { requestedUrl } : {}),
          errorMessage: checkReport.error ?? 'Full check failed.',
          ...(checkReport.failureCode ? { errorCode: checkReport.failureCode } : {}),
          tabId: ctx.tabId,
          ctx
        });
      }
    }

    // Invoke script tool via PageToolClient (with one lazy bootstrap attempt if saved.worldId isn't loaded on this open tab yet)
    let callResult = await this.pageToolClient.callTool(
      ctx.tabId,
      { source: 'script', ownerId: script.id, worldId: script.worldId, name: slot },
      callArgs,
      { timeoutMs: TOOL_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal: ctx.signal }
    );

    if (!callResult.ok && (callResult.code === 'detached' || callResult.code === 'not_found')) {
      const activeUrl = ctx.pageContext.url || (await this.pageToolClient.getTabMeta(ctx.tabId)).url;
      if (
        script.enabled
        && !resolvesToPageWorld(script)
        && script.js.trim().length > 0
        && activeUrl
        && matchesUrlRules(activeUrl, script.matchRules, script.metadata.excludePatterns)
      ) {
        const boot = await this.pageToolClient.executeUserScriptCode(ctx.tabId, script.worldId, script.js);
        if (boot.ok) {
          callResult = await this.pageToolClient.callTool(
            ctx.tabId,
            { source: 'script', ownerId: script.id, worldId: script.worldId, name: slot },
            callArgs,
            { timeoutMs: TOOL_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES, signal: ctx.signal }
          );
        }
      }
    }

    if (!callResult.ok) {
      if (
        callResult.code === 'disabled'
        || callResult.code === 'detached'
        || callResult.code === 'invalid_name'
        || callResult.code === 'not_found'
      ) {
        return {
          handled: true,
          isError: true,
          summary: 'Reader unavailable',
          content: `Error: Saved reading tool '${script.id}' is not ready on the current page (${callResult.error}).`
        };
      }
      return await this.handleSlotRuntimeFailure({
        host,
        slot,
        script,
        slotState,
        threadMatch: state?.threadMatch ?? script.metadata.threadMatches,
        ...(requestedUrl ? { requestedUrl } : {}),
        errorMessage: callResult.error,
        errorCode: callResult.code,
        ...(callResult.thrownCode ? { thrownCode: callResult.thrownCode } : {}),
        tabId: ctx.tabId,
        ctx
      });
    }

    // Light check on returned JSON
    let parsed: unknown;
    try {
      parsed = JSON.parse(callResult.json);
    } catch {
      return await this.handleSlotRuntimeFailure({
        host,
        slot,
        script,
        slotState,
        threadMatch: state?.threadMatch ?? script.metadata.threadMatches,
        ...(requestedUrl ? { requestedUrl } : {}),
        errorMessage: 'Returned output is not valid JSON.',
        errorCode: 'shape',
        tabId: ctx.tabId,
        ctx
      });
    }

    const validated = validateStrictLearnedEnvelope(parsed, slot);
    if (!validated.ok) {
      return await this.handleSlotRuntimeFailure({
        host,
        slot,
        script,
        slotState,
        threadMatch: state?.threadMatch ?? script.metadata.threadMatches,
        ...(requestedUrl ? { requestedUrl } : {}),
        errorMessage: validated.error,
        errorCode: 'shape',
        tabId: ctx.tabId,
        ctx
      });
    }

    if (slot === 'read_topic' && validated.forumShape.kind === 'thread') {
      const posts = validated.forumShape.thread.posts;
      if (posts.length === 0 || posts.some(p => !p.body.trim())) {
        return await this.handleSlotRuntimeFailure({
          host,
          slot,
          script,
          slotState,
          threadMatch: state?.threadMatch ?? script.metadata.threadMatches,
          ...(requestedUrl ? { requestedUrl } : {}),
          errorMessage: 'Thread reader returned no valid posts.',
          errorCode: 'no_posts',
          tabId: ctx.tabId,
          ctx
        });
      }
    } else if (slot === 'list_latest' && validated.forumShape.kind === 'list') {
      if (validated.forumShape.list.items.length === 0) {
        return await this.handleSlotRuntimeFailure({
          host,
          slot,
          script,
          slotState,
          threadMatch: state?.threadMatch ?? script.metadata.threadMatches,
          ...(requestedUrl ? { requestedUrl } : {}),
          errorMessage: 'List reader returned 0 items.',
          errorCode: 'no_posts',
          tabId: ctx.tabId,
          ctx
        });
      }
    } else if (slot === 'search_forum' && validated.forumShape.kind === 'list') {
      const requestedPage = typeof (args as SearchForumArgs).page === 'number' ? (args as SearchForumArgs).page : undefined;
      if (requestedPage !== undefined && validated.envelope.total_pages !== undefined && requestedPage > validated.envelope.total_pages) {
        return {
          handled: true,
          isError: true,
          summary: 'Page out of range',
          content: `Error: no such page ${requestedPage} (use 1 to ${validated.envelope.total_pages}).`
        };
      }
    }

    // Success: return `shape` leaving `content` undefined so forum-tools.ts formats pagination/queries
    // and summarize_topic receives `shape.thread` cleanly!
    return {
      handled: true,
      shape: validated.forumShape,
      ...(requestedUrl ? { touchedUrls: [requestedUrl] } : {})
    };
  }

  /**
   * Evaluates the 4-probe exploration cap BEFORE a watched tool executes.
   */
  async evaluatePreExecutionCap(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    options: { recordPreEvaluated?: boolean } = {}
  ): Promise<LearningCapProbeOutcome> {
    const recordPreEvaluated = options.recordPreEvaluated ?? true;
    if (recordPreEvaluated) {
      const preKey = `${ctx.taskId}\0${ctx.stepNumber}\0${toolName}`;
      this.preEvaluatedProbes.set(preKey, (this.preEvaluatedProbes.get(preKey) ?? 0) + 1);
    }
    const host = normalizeSiteHost(ctx.pageContext.url || ctx.pageContext.host);
    if (!host || ctx.pageContext.siteId || !ctx.limits.agentPageToolsEnabled) {
      return { action: 'allow', count: 0, armed: this.learningCap.isArmed(ctx.taskId) };
    }
    const state = await this.getSiteState(host);
    const hasLearnedOrBroken = SITE_TOOL_SLOTS.some(slot => {
      const status = state?.slots[slot]?.status;
      return status === 'learned' || status === 'broken';
    });
    return this.learningCap.recordAndEvaluateProbe(ctx.taskId, host, toolName, args, !hasLearnedOrBroken);
  }

  /**
   * Invoked by `ToolRegistry.dispatch` after EVERY tool execution:
   * 1. Commits stashed verified drafts on `script_save` / `script_update` success (promoting `draft-...` -> `saved.id`),
   *    syncs persistent `wk-webmcp-world-*` shims on ALL script mutations (`script_save` / `script_update` / `script_delete`),
   *    and bootstraps `saved.worldId` immediately on the active tab so follow-up slot calls work without a reload.
   * 2. Arms learning on forum refusal (`"No reading tool for this site yet"`).
   * 3. Tracks exploration probes when pre-execution wrapper wasn't installed yet and returns `TOOL_NOTES.explorationNudge()`.
   */
  async onToolExecuted(call: ToolCall, result: ToolResult, ctx: ToolExecutionContext): Promise<readonly ToolNote[] | undefined> {
    this.learningCap.observeToolInput(ctx.taskId, call.name, call.arguments);
    this.learningCap.observeToolResult(ctx.taskId, call.name, result);

    if (call.name === 'script_delete' && !result.isError) {
      await this.syncPersistentShims();
      return undefined;
    }

    // Promote stashed verified draft, sync persistent shims, and bootstrap saved.worldId on active tab
    if ((call.name === 'script_save' || call.name === 'script_update') && !result.isError) {
      let scriptId = typeof call.arguments.script_id === 'string' ? call.arguments.script_id.trim() : '';
      if (!scriptId) {
        try {
          const parsed = JSON.parse(result.content) as { script_id?: unknown };
          if (typeof parsed.script_id === 'string') {
            scriptId = parsed.script_id.trim();
          }
        } catch {
          // Result content may include untrusted wrapper or notes; extract JSON snippet fallback.
          const match = /"script_id"\s*:\s*"([^"]+)"/.exec(result.content);
          if (match?.[1]) {
            scriptId = match[1];
          }
        }
      }
      const saved = scriptId ? await this.scriptManager.getScript(scriptId) : null;
      if (saved && saved.metadata.provides.length > 0) {
        this.learningCap.closeProbing(ctx.taskId);
        await this.commitVerifiedDraft(saved, ctx.taskId);
      }

      await this.syncPersistentShims();

      // Immediately bootstrap saved.worldId on the active tab for learned scripts (`provides.length > 0`)
      // so follow-up calls succeed without reload. Ordinary M4a userscripts (`provides: []`) are already
      // applied by ScriptManager with their GM_* prelude and @require bundle.
      if (
        saved?.enabled
        && saved.metadata.provides.length > 0
        && !resolvesToPageWorld(saved)
        && ctx.tabId !== undefined
        && saved.js.trim().length > 0
      ) {
        const activeUrl = ctx.pageContext.url || (await this.pageToolClient.getTabMeta(ctx.tabId)).url;
        if (activeUrl && matchesUrlRules(activeUrl, saved.matchRules, saved.metadata.excludePatterns)) {
          await this.pageToolClient.clearScriptTools(ctx.tabId, saved.id, saved.worldId);
          await this.pageToolClient.executeUserScriptCode(ctx.tabId, saved.worldId, saved.js);
        }
      }
      return undefined;
    }

    // Fallback probe counting & nudge when `installExplorationCapGuards` wasn't active on this tool
    const preKey = `${ctx.taskId}\0${ctx.stepNumber}\0${call.name}`;
    const preCount = this.preEvaluatedProbes.get(preKey) ?? 0;
    const wasPreEvaluated = preCount > 0;
    if (wasPreEvaluated) {
      if (preCount === 1) {
        this.preEvaluatedProbes.delete(preKey);
      } else {
        this.preEvaluatedProbes.set(preKey, preCount - 1);
      }
    }

    const host = normalizeSiteHost(ctx.pageContext.url || ctx.pageContext.host);
    if (
      host
      && !ctx.pageContext.siteId
      && ctx.limits.agentPageToolsEnabled
      && LearningCapTracker.isDataSourceProbe(call.name, call.arguments)
      && !this.learningCap.isProbingClosed(ctx.taskId)
    ) {
      let count = this.learningCap.getProbeCount(ctx.taskId, host);
      if (!wasPreEvaluated) {
        const outcome = await this.evaluatePreExecutionCap(call.name, call.arguments, ctx, { recordPreEvaluated: false });
        count = outcome.count;
      }
      const alreadyHasNudge = result.notes?.some(n => n.text.includes('stop exploring'));
      if (count > MAX_PRE_SAVE_PROBES && !alreadyHasNudge) {
        return [TOOL_NOTES.explorationNudge()];
      }
    }

    return undefined;
  }

  // -------------------------------------------------------------------------
  // Site Inspector & Developer Mode Tool Trial Run
  // -------------------------------------------------------------------------

  async getSiteInspector(rawHost: string, tabId?: number): Promise<SiteInspectorSnapshot> {
    const host = normalizeSiteHost(rawHost);
    if (!host) {
      throw new Error(`Invalid site host '${rawHost}'.`);
    }

    const allScripts = await this.scriptManager.listScripts();
    const state = (await this.adoptSyncedReaders(host, allScripts)) ?? createEmptySiteState(host);
    const scriptsById = new Map(allScripts.map(s => [s.id, s]));

    const slots: SiteInspectorSlotSummary[] = SITE_TOOL_SLOTS.map(slot => {
      const slotState = state.slots[slot] ?? createDefaultSlotState();
      const script = slotState.scriptId ? scriptsById.get(slotState.scriptId) : undefined;
      return {
        slot,
        status: slotState.status,
        ...(slotState.scriptId ? { scriptId: slotState.scriptId } : {}),
        ...(script ? { scriptName: script.name, scriptEnabled: script.enabled } : {}),
        ...(script && !script.enabled && !script.disabledReason ? { turnedOffByUser: true } : {}),
        ...(slotState.verifiedAt ? { verifiedAt: slotState.verifiedAt } : {}),
        repairFailures: slotState.repairFailures,
        testUrls: [...slotState.testUrls],
        ...(slotState.failure ? { failure: slotState.failure } : {}),
        ...(slotState.lastCheck ? { lastCheck: slotState.lastCheck } : {})
      };
    });

    let discoveredTools: SiteInspectorDiscoveredTool[] = [];
    let nativeModelContextDetected = false;
    let droppedToolsCount = 0;

    if (tabId !== undefined) {
      try {
        const snapshot = await this.pageToolClient.collectTools(tabId, allScripts, { includeLearnedSlots: true });
        nativeModelContextDetected = snapshot.nativeModelContextDetected;
        droppedToolsCount = snapshot.droppedCount;
        discoveredTools = snapshot.tools.map(t => ({
          prefixedName: t.prefixedName,
          name: t.name,
          source: t.source,
          trust: t.source === 'site' ? 'untrusted_page' : 'saved_script',
          ownerId: t.ownerId,
          ...(t.title ? { title: t.title } : {}),
          description: t.description,
          annotations: t.annotations,
          schemaCoverage: t.schemaCoverage,
          trialSkeleton: PageToolSchema.buildTrialSkeleton(t.inputSchema),
          warnsBeforeTrial: t.source === 'site'
        }));
      } catch {
        // Tab may be restricted or closed; return empty tool list cleanly.
      }
    }

    const siteNotesPath = `sites/${host}/notes.md`;
    let hasSiteNotes = false;
    if (this.workspace) {
      try {
        const entry = await this.workspace.readFile(siteNotesPath);
        hasSiteNotes = entry !== null;
      } catch {
        hasSiteNotes = false;
      }
    }

    return {
      host,
      state,
      slots,
      discoveredTools,
      nativeModelContextDetected,
      droppedToolsCount,
      log: state.log.slice(0, MAX_LEARNING_LOG_ENTRIES),
      siteNotesPath,
      hasSiteNotes
    };
  }

  /**
   * Executes a Developer Mode Tool Trial Run directly against a WebMCP page/script tool,
   * optionally validating output shape against `ThreadShape`/`ListShape`, and ALWAYS records
   * an audit entry with `pageUrl` pre-redacted against BOTH `secrets` AND `cookies`
   * (mitigating M3b's carry-forward advisory on `audit.ts:416`).
   */
  async runToolTrial(request: ToolTrialRequest): Promise<ToolTrialResult> {
    const parsedName = parsePrefixedToolName(request.toolName);
    if (!parsedName) {
      throw new Error(`Invalid tool name '${request.toolName}'. Expected 'site.<name>' or 'script.<id>.<name>'.`);
    }
    if (request.tabId === undefined) {
      throw new Error('An active tabId is required for a Tool Trial Run.');
    }

    const argValidation = PageToolSchema.validateAlways(request.arguments ?? {});
    if (!argValidation.ok) {
      throw new Error(`Invalid trial arguments: ${argValidation.error}`);
    }

    const tabMeta = await this.pageToolClient.getTabMeta(request.tabId);
    const rawPageUrl = request.pageUrl || tabMeta.url || '';
    const normalizedRequestHost = request.host ? normalizeSiteHost(request.host) : null;
    const normalizedPageHost = rawPageUrl ? normalizeSiteHost(rawPageUrl) : null;
    const normalizedTabHost = tabMeta.url ? normalizeSiteHost(tabMeta.url) : null;
    const host = normalizedRequestHost ?? normalizedPageHost ?? normalizedTabHost ?? 'unknown';

    let worldId: string | undefined;
    if (parsedName.source === 'script' && parsedName.ownerId) {
      const script = await this.scriptManager.getScript(parsedName.ownerId);
      worldId = script?.worldId;
    }

    const startedAt = this.now();
    const callResult = await this.pageToolClient.callTool(
      request.tabId,
      {
        source: parsedName.source,
        ownerId: parsedName.ownerId,
        ...(worldId ? { worldId } : {}),
        name: parsedName.name
      },
      argValidation.value,
      { timeoutMs: TOOL_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES }
    );
    const durationMs = callResult.durationMs ?? Math.max(0, this.now() - startedAt);

    let parsedOutput: unknown;
    let shapeValid: boolean | undefined;
    let shapeError: string | undefined;
    let shape: ForumShape | undefined;

    if (callResult.ok) {
      try {
        parsedOutput = JSON.parse(callResult.json);
      } catch {
        parsedOutput = callResult.json;
      }

      const slotToCheck: SiteToolSlot | undefined =
        typeof request.checkShape === 'string' && VALID_SLOT_SET.has(request.checkShape)
          ? request.checkShape
          : request.checkShape === true && VALID_SLOT_SET.has(parsedName.name)
            ? (parsedName.name as SiteToolSlot)
            : undefined;

      if (slotToCheck) {
        const envelopeRes = validateStrictLearnedEnvelope(parsedOutput, slotToCheck);
        shapeValid = envelopeRes.ok;
        if (envelopeRes.ok) {
          shape = envelopeRes.forumShape;
        } else {
          shapeError = envelopeRes.error;
        }
      }
    }

    // ALWAYS collect cookies for ALL candidate hosts and pre-redact pageUrl BEFORE createToolTrialAuditEntry!
    const candidateCookieHosts = Array.from(
      new Set([normalizedRequestHost, normalizedPageHost, normalizedTabHost].filter((h): h is string => Boolean(h)))
    );
    const secrets = this.waitForKnownSecrets ? await this.waitForKnownSecrets() : this.collectKnownSecrets();
    const cookies = this.collectKnownCookies && candidateCookieHosts.length > 0 ? await this.collectKnownCookies(candidateCookieHosts) : [];
    const safePageUrl = rawPageUrl ? redactUrlQuerySecrets(rawPageUrl, secrets, cookies) : undefined;

    const resultBytes = callResult.ok ? callResult.bytes : (callResult.bytes ?? utf8ByteLength(callResult.error));
    const auditEntry = createToolTrialAuditEntry({
      host,
      tool: parsedName.prefixedName,
      argumentsJson: argValidation.json,
      ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
      durationMs,
      resultBytes,
      ...(!callResult.ok ? { errorMessage: callResult.error } : {}),
      time: new Date(this.now()),
      secrets,
      cookies
    });

    let audited = false;
    if (this.recordAudit) {
      await this.recordAudit(auditEntry);
      audited = true;
    }

    return {
      ok: callResult.ok,
      host,
      tool: parsedName.prefixedName,
      durationMs,
      resultBytes,
      ...(callResult.ok ? { rawJson: callResult.json, parsed: parsedOutput } : { error: callResult.error, errorCode: callResult.code }),
      ...(shapeValid !== undefined ? { shapeValid } : {}),
      ...(shapeError ? { shapeError } : {}),
      ...(shape ? { shape } : {}),
      audited
    };
  }
}
