// Pure HTTP, fetch, stream, and abort error classification into typed AIProviderError instances.

import { redactAuditText } from '@/shared/safety/audit';
import type { AIProviderErrorCode, ProviderId } from '@/shared/types';
import { AIProviderError, PROVIDER_DEFAULTS } from '@/shared/types';
import { EXTENDED_URL_SECRET_PARAM, expandKnownSecretsForUrl } from './wire';

const CONTEXT_LENGTH_PATTERN =
  /context[_\s-]?length|maximum context|max(?:imum)?\s+(?:input\s+)?tokens|prompt(?:\s+is)?\s+too\s+long|input(?:\s+is)?\s+too\s+long|too\s+many\s+tokens|exceeds?\s+(?:the\s+)?(?:model(?:'s)?\s+)?(?:context|token)\s+limit|request\s+too\s+large/i;

const NON_CONTEXT_LIMIT_PATTERN =
  /max_tokens|max_completion_tokens|maxOutputTokens|rate[_\s-]?limit|tokens\s+per\s+minute|\btpm\b|quota|credits?|insufficient|billing/i;

const MODEL_NOT_FOUND_PATTERN = /model[_\s-]?not[_\s-]?found|does\s+not\s+exist|unknown\s+model|invalid\s+model|no\s+such\s+model/i;

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

export function parseRetryAfterMs(headerValue?: string | null, nowMs: number = Date.now()): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return undefined;
}

export function parseDurationToMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const match = /^(\d+(?:\.\d+)?)s$/i.exec(raw.trim());
  if (!match || match[1] === undefined) {
    return undefined;
  }
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export interface ParsedProviderErrorInfo {
  message: string;
  errorCode?: string;
  errorType?: string;
  param?: string;
  retryAfterMs?: number;
}

function extractRetryDelayFromDetails(details: unknown): number | undefined {
  if (!Array.isArray(details)) {
    return undefined;
  }
  for (const item of details) {
    if (!isRecord(item)) {
      continue;
    }
    const ms = parseDurationToMs(item.retryDelay);
    if (ms !== undefined) {
      return ms;
    }
  }
  return undefined;
}

export function extractProviderErrorInfo(rawBody: string, secrets: readonly string[] = []): ParsedProviderErrorInfo {
  const parsed = tryParseJson(rawBody);
  if (isRecord(parsed)) {
    // Unwrap error object across OpenAI, OpenRouter, Anthropic, Gemini, Vertex, and Ollama formats.
    const errField = parsed.error;
    if (typeof errField === 'string' && errField.trim().length > 0) {
      return { message: errField.trim() };
    }
    if (isRecord(errField)) {
      let message = typeof errField.message === 'string' ? errField.message.trim() : '';
      let errorCode = typeof errField.code === 'string' || typeof errField.code === 'number' ? String(errField.code) : undefined;
      const errorType =
        typeof errField.type === 'string' ? errField.type : typeof errField.status === 'string' ? errField.status : undefined;
      const param = typeof errField.param === 'string' ? errField.param : undefined;
      const retryAfterMs = extractRetryDelayFromDetails(errField.details);

      // OpenRouter wraps upstream provider error payloads inside error.metadata.raw.
      const metadata = isRecord(errField.metadata) ? errField.metadata : undefined;
      if (metadata && typeof metadata.raw === 'string' && metadata.raw.trim().length > 0) {
        const inner = extractProviderErrorInfo(metadata.raw, secrets);
        if (inner.message) {
          message = message && !inner.message.includes(message) ? `${message}: ${inner.message}` : inner.message;
        }
        if (!errorCode && inner.errorCode) {
          errorCode = inner.errorCode;
        }
      }

      if (message) {
        return { message, errorCode, errorType, param, retryAfterMs };
      }
    }

    if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
      return { message: parsed.message.trim() };
    }
  }

  // Sanitize full body BEFORE slicing to 400 chars so secrets straddling the cutoff never leak.
  const safeTrimmed = sanitizeErrorMessage(rawBody.trim(), secrets);
  return {
    message: safeTrimmed.length > 400 ? `${safeTrimmed.slice(0, 400)}...` : safeTrimmed
  };
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof AIProviderError) {
    return error.code === 'ABORTED';
  }
  if (error instanceof Error) {
    return error.name === 'AbortError' || /\baborted\b/i.test(error.message);
  }
  return false;
}

export function isTimeoutError(error: unknown): boolean {
  if (error instanceof AIProviderError) {
    return error.code === 'TIMEOUT';
  }
  if (error instanceof Error) {
    return error.name === 'TimeoutError' || /\btimed?\s*out\b/i.test(error.message);
  }
  return false;
}

export function sanitizeErrorMessage(message: string, secrets: readonly string[] = []): string {
  if (!message) {
    return message;
  }
  const expandedSecrets = expandKnownSecretsForUrl(secrets);
  let scrubbed = redactAuditText(message, { secrets: expandedSecrets });
  scrubbed = scrubbed.replace(EXTENDED_URL_SECRET_PARAM, '$1[REDACTED]');
  return scrubbed.replace(/\bya29\.[A-Za-z0-9._-]{12,}/g, '[REDACTED_API_KEY]');
}

export function classifyHttpStatus(
  providerId: ProviderId,
  status: number,
  rawBody: string,
  headers?: Headers | Record<string, string>,
  secrets: readonly string[] = [],
  nowMs: number = Date.now()
): AIProviderError {
  const info = extractProviderErrorInfo(rawBody, secrets);
  const displayName = PROVIDER_DEFAULTS[providerId].displayName;
  const headerRetryAfter =
    headers instanceof Headers
      ? headers.get('retry-after')
      : headers
        ? (Object.entries(headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1] ?? null)
        : null;
  const retryAfterMs = parseRetryAfterMs(headerRetryAfter, nowMs) ?? info.retryAfterMs;

  const combinedText = `${info.errorCode ?? ''} ${info.errorType ?? ''} ${info.message}`;
  const safeDetail = sanitizeErrorMessage(info.message || `HTTP ${status}`, secrets);
  // Sanitize full rawBody BEFORE slicing to 2_000 chars so secrets straddling the cutoff never leak.
  const safeRawBody = rawBody ? sanitizeErrorMessage(rawBody, secrets).slice(0, 2_000) : undefined;

  let code: AIProviderErrorCode;
  let retryable = isRetryableStatus(status);
  let message = `${displayName} error (${status}): ${safeDetail}`;

  if (status === 401) {
    code = 'AUTH_ERROR';
    retryable = false;
  } else if (status === 402) {
    code = 'PAYMENT_REQUIRED';
    retryable = false;
  } else if (status === 403) {
    code = 'FORBIDDEN';
    retryable = false;
    if (providerId === 'ollama') {
      message = `${displayName} rejected the request (403). Check local host permissions or OLLAMA_ORIGINS configuration: ${safeDetail}`;
    }
  } else if (status === 404) {
    code = MODEL_NOT_FOUND_PATTERN.test(combinedText) ? 'MODEL_NOT_FOUND' : 'NOT_FOUND';
    retryable = false;
  } else if (status === 408) {
    code = 'TIMEOUT';
    retryable = true;
  } else if (status === 429) {
    code = 'RATE_LIMITED';
    retryable = true;
  } else if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    code = 'SERVER_ERROR';
    retryable = true;
  } else if (status === 400 || status === 422) {
    if (CONTEXT_LENGTH_PATTERN.test(combinedText) && !NON_CONTEXT_LIMIT_PATTERN.test(combinedText)) {
      code = 'CONTEXT_LENGTH_EXCEEDED';
    } else if (info.errorCode === 'model_not_found' || info.param === 'model' || MODEL_NOT_FOUND_PATTERN.test(combinedText)) {
      code = 'MODEL_NOT_FOUND';
    } else {
      code = 'INVALID_REQUEST';
    }
    retryable = false;
  } else {
    code = 'HTTP_ERROR';
  }

  return new AIProviderError(message, {
    code,
    providerId,
    retryable,
    status,
    retryAfterMs,
    rawBody: safeRawBody
  });
}

export function classifyFetchError(
  providerId: ProviderId,
  error: unknown,
  signal?: AbortSignal,
  secrets: readonly string[] = []
): AIProviderError {
  if (error instanceof AIProviderError) {
    const safeMsg = sanitizeErrorMessage(error.message, secrets);
    const safeRawBody = error.rawBody !== undefined ? sanitizeErrorMessage(error.rawBody, secrets) : undefined;
    if (safeMsg === error.message && safeRawBody === error.rawBody) {
      return error;
    }
    return new AIProviderError(safeMsg, {
      code: error.code,
      providerId: error.providerId,
      retryable: error.retryable,
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      rawBody: safeRawBody,
      cause: error.cause ?? error
    });
  }

  if (signal?.aborted || isAbortError(error)) {
    return new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} request aborted.`, {
      code: 'ABORTED',
      providerId,
      retryable: false,
      cause: error
    });
  }

  if (isTimeoutError(error)) {
    return new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} request timed out.`, {
      code: 'TIMEOUT',
      providerId,
      retryable: true,
      cause: error
    });
  }

  const rawMsg = error instanceof Error ? error.message : String(error ?? 'Network request failed');
  const safeMsg = sanitizeErrorMessage(rawMsg, secrets);
  return new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} network error: ${safeMsg}`, {
    code: 'NETWORK_ERROR',
    providerId,
    retryable: true,
    cause: error
  });
}

export function stripDataUriPrefix(data: string): string {
  const trimmed = data.trim();
  const match = /^data:[^,]*;base64,([\s\S]*)$/i.exec(trimmed);
  return match && match[1] !== undefined ? match[1] : trimmed;
}

export function toDataUri(mediaType: string, data: string): string {
  const trimmed = data.trim();
  if (/^data:[^,]*;base64,/i.test(trimmed)) {
    return trimmed;
  }
  const mime = mediaType.trim() || 'image/png';
  return `data:${mime};base64,${trimmed}`;
}

export function createCombinedAbortSignal(
  signal?: AbortSignal,
  timeoutMs?: number
): { signal?: AbortSignal; cleanup: () => void; isTimedOut: () => boolean } {
  if (!timeoutMs || timeoutMs <= 0) {
    return { signal, cleanup: () => {}, isTimedOut: () => false };
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    controller.abort(signal?.reason);
  };

  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return { signal: controller.signal, cleanup: () => {}, isTimedOut: () => false };
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms.`);
    timeoutErr.name = 'TimeoutError';
    controller.abort(timeoutErr);
  }, timeoutMs);

  const cleanup = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  };

  return {
    signal: controller.signal,
    cleanup,
    isTimedOut: () => timedOut
  };
}
