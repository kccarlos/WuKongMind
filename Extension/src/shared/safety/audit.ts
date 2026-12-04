// Audit log redaction, clipping, and 9-kind entry factories.

import type { KnownCookie } from '../tools/untrusted-content';
import { redactCookieValues, redactSecrets } from '../tools/untrusted-content';
import type { AuditEventKind, AuditLogEntry } from '../types/safety';
import { AUDIT_EVENT_KINDS } from '../types/safety';

export { AUDIT_EVENT_KINDS };
export type { AuditEventKind, AuditLogEntry };

export const AUDIT_LIMITS = Object.freeze({
  maxArgumentChars: 4_000,
  maxSummaryChars: 500,
  maxPromptChars: 500,
  retentionDays: 30,
  retentionBytes: 20 * 1024 * 1024
} as const);

const SENSITIVE_QUERY_KEY_LIST = [
  'key',
  'api_key',
  'apikey',
  'access_token',
  'id_token',
  'refresh_token',
  'token',
  'auth',
  'secret',
  'client_secret',
  'code',
  'state',
  'otp',
  'password',
  'passwd',
  'passcode',
  'pass',
  'pwd',
  'pw',
  'pin',
  'session',
  'sid',
  'sig',
  'signature',
  'email'
];
const SENSITIVE_QUERY_KEYS = new Set(SENSITIVE_QUERY_KEY_LIST);
const PARTIAL_URL_SECRET_PARAM = new RegExp(`([?&#](?:${SENSITIVE_QUERY_KEY_LIST.join('|')})=)(?!\\[REDACTED)([^&#\\s"'<>]+)`, 'gi');
const PARTIAL_URL_USERINFO = /((?:https?|wss?):\/\/)(?:([^/\s:@]*):(?!\[REDACTED)([^/\s@]+)|(?!\[REDACTED)([^/\s:@]+))@/gi;
const EMBEDDED_URL_PATTERN = /(https?:\/\/[^\s"'<>]+|wss?:\/\/[^\s"'<>]+)/gi;
const COOKIE_HEADER_PATTERN = /\b((?:set-)?cookie\s*:\s*)([^\r\n]+)/gi;
// Words that make any key sensitive wherever they appear in it (j_password, otp_code, access-token, newPasswd).
const SENSITIVE_KEY_STEMS = /password|passwd|pwd|passcode|otp|token|secret/;

function decodeKey(key: string): string {
  try {
    return decodeURIComponent(key.replace(/\+/g, ' '));
  } catch {
    return key;
  }
}

/**
 * Whether a query or fragment key names a secret: decoded and lower-cased, it holds a sensitive stem, or one of its
 * parts split on `_ - . [ ]` is a sensitive key (user[password], verification_code, session.id). Short words count
 * only as whole parts, so `spinner` and `compass` stay.
 */
export function isSensitiveQueryKey(rawKey: string): boolean {
  const key = decodeKey(rawKey).toLowerCase().trim();
  if (SENSITIVE_QUERY_KEYS.has(key) || SENSITIVE_KEY_STEMS.test(key)) {
    return true;
  }
  return key.split(/[_\-.[\]\s]+/).some(part => part !== '' && SENSITIVE_QUERY_KEYS.has(part));
}

// A fragment written as key=value pairs (OAuth implicit returns): each sensitive value is redacted.
function redactHashParams(hash: string): string {
  if (!hash.includes('=')) {
    return hash;
  }
  const body = hash
    .slice(1)
    .replace(/(^|[&?])([^&=?]+)=([^&]*)/g, (whole, sep: string, key: string) =>
      isSensitiveQueryKey(key) ? `${sep}${key}=[REDACTED]` : whole
    );
  return `#${body}`;
}

let fallbackIdCounter = 0;

function nextAuditId(now: Date): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  fallbackIdCounter += 1;
  return `audit_${now.getTime()}_${fallbackIdCounter}`;
}

export function isToolCallAuditKind(kind: AuditEventKind): boolean {
  return kind === 'step' || kind === 'scriptRequest' || kind === 'scriptAI' || kind === 'toolTrial';
}

export function formatAuditDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function clipAuditText(text: string, limit: number): string {
  if (limit <= 0) {
    return '';
  }
  return text.length <= limit ? text : text.slice(0, limit);
}

export function redactUrlQuerySecrets(rawUrl: string, secrets?: readonly string[], cookies?: readonly KnownCookie[]): string {
  if (!rawUrl) {
    return rawUrl;
  }

  let output = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      let mutated = false;
      let userinfo = '';
      if (parsed.password) {
        mutated = true;
        userinfo = parsed.username ? `${parsed.username}:[REDACTED]@` : '[REDACTED]@';
      } else if (parsed.username) {
        mutated = true;
        userinfo = '[REDACTED]@';
      }

      const rewrittenParams: string[] = [];
      for (const [k, v] of parsed.searchParams.entries()) {
        if (isSensitiveQueryKey(k)) {
          mutated = true;
          rewrittenParams.push(`${encodeURIComponent(k)}=[REDACTED]`);
        } else {
          rewrittenParams.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
        }
      }

      const redactedHash = parsed.hash ? redactHashParams(parsed.hash).replace(PARTIAL_URL_SECRET_PARAM, '$1[REDACTED]') : '';
      if (redactedHash !== parsed.hash) {
        mutated = true;
      }

      if (mutated) {
        const searchPart = rewrittenParams.length > 0 ? `?${rewrittenParams.join('&')}` : '';
        output = `${parsed.protocol}//${userinfo}${parsed.host}${parsed.pathname}${searchPart}${redactedHash}`;
      }
    }
  } catch {
    output = output.replace(PARTIAL_URL_USERINFO, (_, proto: string, user?: string) =>
      user ? `${proto}${user}:[REDACTED]@` : `${proto}[REDACTED]@`
    );
    output = output.replace(PARTIAL_URL_SECRET_PARAM, '$1[REDACTED]');
  }

  output = output.replace(PARTIAL_URL_SECRET_PARAM, '$1[REDACTED]');
  output = redactSecrets(output, secrets, { scrubPatterns: true });
  if (cookies && cookies.length > 0) {
    output = redactCookieValues(output, cookies, false);
  }
  return output;
}

/**
 * Redacts sensitive query and fragment values (codes, tokens, passwords, emails) in every URL in a tool result, as the
 * page context does for the page URL: read_page's URL header, receipts, navigate and tabs JSON, summaries. A sign-in form
 * sent with GET, a magic link or an OAuth return puts them there. Page text outside URLs is left alone.
 */
export function redactEmbeddedUrls(text: string, secrets?: readonly string[], cookies?: readonly KnownCookie[]): string {
  return text.replace(EMBEDDED_URL_PATTERN, url => redactUrlQuerySecrets(url, secrets, cookies));
}

export function redactAuditText(text: string, options?: { secrets?: readonly string[]; cookies?: readonly KnownCookie[] }): string {
  if (!text) {
    return text;
  }

  let output = text.replace(EMBEDDED_URL_PATTERN, url => redactUrlQuerySecrets(url, options?.secrets));
  output = output.replace(PARTIAL_URL_SECRET_PARAM, '$1[REDACTED]');
  output = redactSecrets(output, options?.secrets, { scrubPatterns: true });
  output = output.replace(COOKIE_HEADER_PATTERN, '$1[cookie]');
  if (options?.cookies && options.cookies.length > 0) {
    output = redactCookieValues(output, options.cookies, false);
  }
  return output;
}

function tryExtractHttpRequestMeta(
  argumentsJson: string,
  secrets?: readonly string[],
  cookies?: readonly KnownCookie[]
): { url?: string; method?: string } {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    const rawUrl = typeof record.url === 'string' ? record.url.trim() : '';
    const rawMethod = typeof record.method === 'string' ? record.method.trim() : '';
    return {
      ...(rawUrl ? { url: redactUrlQuerySecrets(rawUrl, secrets, cookies) } : {}),
      method: (rawMethod || 'GET').toUpperCase()
    };
  } catch {
    return {};
  }
}

export function createTaskStartAuditEntry(input: {
  taskId: string;
  prompt: string;
  model?: string;
  provider?: string;
  pageUrl?: string;
  time?: Date;
  secrets?: readonly string[];
}): AuditLogEntry {
  const now = input.time ?? new Date();
  return {
    id: nextAuditId(now),
    kind: 'task',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey: formatAuditDayKey(now),
    taskId: input.taskId,
    prompt: clipAuditText(redactAuditText(input.prompt, { secrets: input.secrets }), AUDIT_LIMITS.maxPromptChars),
    ...(input.model ? { model: input.model } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.pageUrl ? { pageUrl: redactUrlQuerySecrets(input.pageUrl, input.secrets) } : {})
  };
}

export function createStepAuditEntry(input: {
  taskId: string;
  step: number;
  tool: string;
  argumentsJson: string;
  resultSummary: string;
  isError: boolean;
  truncated?: boolean;
  durationMs?: number;
  savedPath?: string;
  warning?: string;
  pageUrl?: string;
  time?: Date;
  secrets?: readonly string[];
  cookies?: readonly KnownCookie[];
}): AuditLogEntry {
  const now = input.time ?? new Date();
  const httpMeta = input.tool === 'http_request' ? tryExtractHttpRequestMeta(input.argumentsJson, input.secrets, input.cookies) : {};
  return {
    id: nextAuditId(now),
    kind: 'step',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey: formatAuditDayKey(now),
    taskId: input.taskId,
    step: input.step,
    tool: input.tool,
    arguments: clipAuditText(
      redactAuditText(input.argumentsJson, { secrets: input.secrets, cookies: input.cookies }),
      AUDIT_LIMITS.maxArgumentChars
    ),
    resultSummary: clipAuditText(
      redactAuditText(input.resultSummary, { secrets: input.secrets, cookies: input.cookies }),
      AUDIT_LIMITS.maxSummaryChars
    ),
    isError: input.isError,
    ...(input.truncated !== undefined ? { truncated: input.truncated } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    ...(input.savedPath ? { savedPath: input.savedPath } : {}),
    ...(input.warning
      ? {
          warning: clipAuditText(
            redactAuditText(input.warning, { secrets: input.secrets, cookies: input.cookies }),
            AUDIT_LIMITS.maxSummaryChars
          )
        }
      : {}),
    ...(input.pageUrl ? { pageUrl: redactUrlQuerySecrets(input.pageUrl, input.secrets, input.cookies) } : {}),
    ...(httpMeta.url ? { url: httpMeta.url } : {}),
    ...(httpMeta.method ? { method: httpMeta.method } : {})
  };
}

export function createFetchAuditEntry(input: {
  taskId: string;
  url: string;
  tool?: string;
  method?: string;
  status?: number;
  isError?: boolean;
  summary?: string;
  pageUrl?: string;
  time?: Date;
  secrets?: readonly string[];
  cookies?: readonly KnownCookie[];
}): AuditLogEntry {
  const now = input.time ?? new Date();
  return {
    id: nextAuditId(now),
    kind: 'fetch',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey: formatAuditDayKey(now),
    taskId: input.taskId,
    tool: input.tool ?? 'wukong.fetch',
    method: (input.method ?? 'GET').trim().toUpperCase() || 'GET',
    url: redactUrlQuerySecrets(input.url, input.secrets, input.cookies),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.isError !== undefined ? { isError: input.isError } : {}),
    ...(input.summary
      ? {
          resultSummary: clipAuditText(
            redactAuditText(input.summary, { secrets: input.secrets, cookies: input.cookies }),
            AUDIT_LIMITS.maxSummaryChars
          )
        }
      : {}),
    ...(input.pageUrl ? { pageUrl: redactUrlQuerySecrets(input.pageUrl, input.secrets, input.cookies) } : {})
  };
}

export function createConfirmAuditEntry(input: {
  taskId: string;
  tool: string;
  question: string;
  answer: string;
  time?: Date;
  secrets?: readonly string[];
  cookies?: readonly KnownCookie[];
}): AuditLogEntry {
  const now = input.time ?? new Date();
  return {
    id: nextAuditId(now),
    kind: 'confirm',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey: formatAuditDayKey(now),
    taskId: input.taskId,
    tool: redactAuditText(input.tool, { secrets: input.secrets, cookies: input.cookies }),
    question: clipAuditText(
      redactAuditText(input.question, { secrets: input.secrets, cookies: input.cookies }),
      AUDIT_LIMITS.maxSummaryChars
    ),
    answer: clipAuditText(redactAuditText(input.answer, { secrets: input.secrets, cookies: input.cookies }), AUDIT_LIMITS.maxSummaryChars)
  };
}

export function createStateAuditEntry(input: { taskId: string; stateDigest: string; time?: Date }): AuditLogEntry {
  const now = input.time ?? new Date();
  return {
    id: nextAuditId(now),
    kind: 'state',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey: formatAuditDayKey(now),
    taskId: input.taskId,
    stateDigest: clipAuditText(input.stateDigest, AUDIT_LIMITS.maxSummaryChars)
  };
}

export function createTaskEndAuditEntry(input: {
  taskId: string;
  outcome: string;
  steps: number;
  tokens: number;
  durationMs: number;
  time?: Date;
}): AuditLogEntry {
  const now = input.time ?? new Date();
  return {
    id: nextAuditId(now),
    kind: 'end',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey: formatAuditDayKey(now),
    taskId: input.taskId,
    outcome: input.outcome,
    steps: input.steps,
    tokens: input.tokens,
    durationMs: input.durationMs
  };
}

export function createScriptRequestAuditEntry(input: {
  scriptId: string;
  scriptName: string;
  method: string;
  url: string;
  status?: number;
  pageUrl?: string;
  durationMs?: number;
  isError?: boolean;
  summary?: string;
  time?: Date;
  secrets?: readonly string[];
}): AuditLogEntry {
  const now = input.time ?? new Date();
  const dayKey = formatAuditDayKey(now);
  return {
    id: nextAuditId(now),
    kind: 'scriptRequest',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey,
    taskId: `script:${dayKey}:${input.scriptId}`,
    tool: 'GM_xmlhttpRequest',
    scriptId: input.scriptId,
    scriptName: input.scriptName,
    method: input.method.trim().toUpperCase() || 'GET',
    url: redactUrlQuerySecrets(input.url, input.secrets),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.pageUrl ? { pageUrl: redactUrlQuerySecrets(input.pageUrl, input.secrets) } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    ...(input.isError !== undefined ? { isError: input.isError } : {}),
    ...(input.summary
      ? { resultSummary: clipAuditText(redactAuditText(input.summary, { secrets: input.secrets }), AUDIT_LIMITS.maxSummaryChars) }
      : {})
  };
}

export function createScriptAIAuditEntry(input: {
  scriptId: string;
  scriptName: string;
  isMap: boolean;
  pageUrl?: string;
  provider?: string;
  model?: string;
  itemsAsked: number;
  itemsFromCache: number;
  tokensIn?: number;
  tokensOut?: number;
  durationMs: number;
  resultCode: string;
  time?: Date;
}): AuditLogEntry {
  const now = input.time ?? new Date();
  const dayKey = formatAuditDayKey(now);
  return {
    id: nextAuditId(now),
    kind: 'scriptAI',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey,
    taskId: `script:${dayKey}:${input.scriptId}`,
    tool: input.isMap ? 'GM_ai.map' : 'GM_ai',
    scriptId: input.scriptId,
    scriptName: input.scriptName,
    itemsAsked: input.itemsAsked,
    itemsFromCache: input.itemsFromCache,
    durationMs: input.durationMs,
    outcome: input.resultCode,
    isError: input.resultCode !== 'ok',
    ...(input.pageUrl ? { pageUrl: redactUrlQuerySecrets(input.pageUrl) } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.tokensIn !== undefined ? { tokensIn: input.tokensIn } : {}),
    ...(input.tokensOut !== undefined ? { tokensOut: input.tokensOut } : {})
  };
}

export function createToolTrialAuditEntry(input: {
  host: string;
  tool: string;
  argumentsJson: string;
  pageUrl?: string;
  durationMs: number;
  resultBytes?: number;
  errorMessage?: string;
  summary?: string;
  time?: Date;
  secrets?: readonly string[];
  cookies?: readonly KnownCookie[];
}): AuditLogEntry {
  const now = input.time ?? new Date();
  const dayKey = formatAuditDayKey(now);
  const rawSummary =
    input.summary
    ?? (input.errorMessage ? `Error: ${input.errorMessage}` : input.resultBytes !== undefined ? `${input.resultBytes} bytes` : 'ok');
  return {
    id: nextAuditId(now),
    kind: 'toolTrial',
    timestamp: now.getTime(),
    time: now.toISOString(),
    dayKey,
    taskId: `trial:${dayKey}:${input.host}`,
    tool: input.tool,
    arguments: clipAuditText(
      redactAuditText(input.argumentsJson, { secrets: input.secrets, cookies: input.cookies }),
      AUDIT_LIMITS.maxArgumentChars
    ),
    resultSummary: clipAuditText(
      redactAuditText(rawSummary, { secrets: input.secrets, cookies: input.cookies }),
      AUDIT_LIMITS.maxSummaryChars
    ),
    durationMs: input.durationMs,
    isError: Boolean(input.errorMessage),
    ...(input.pageUrl ? { pageUrl: redactUrlQuerySecrets(input.pageUrl, input.secrets) } : {})
  };
}
