// Per-host forum request governor with FIFO concurrency, interval pacing, Retry-After backoff, and response classification.

import { ForumAdapterError, hasBasePathPrefix, parseSiteUrl } from '../../shared/sites/shapes';
import type { ForumRequestPace } from '../../shared/types/config';

export const PACE_PRESETS: Readonly<Record<ForumRequestPace, { readonly maxConcurrency: number; readonly minIntervalMs: number }>> =
  Object.freeze({
    gentle: Object.freeze({ maxConcurrency: 1, minIntervalMs: 1_000 }),
    balanced: Object.freeze({ maxConcurrency: 2, minIntervalMs: 500 }),
    fast: Object.freeze({ maxConcurrency: 4, minIntervalMs: 0 })
  });

export interface ForumRetryEvent {
  url: string;
  status: number;
  attempt: number;
  maxRetries: number;
  delayMs: number;
}

export interface ForumRequestGovernorOptions {
  pace?: ForumRequestPace;
  enabled?: boolean;
  maxConcurrency?: number;
  minIntervalMs?: number;
  maxRateLimitRetries?: number;
  maxServerRetries?: number;
  baseDelayMs?: number;
  baseServerDelayMs?: number;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => number;
  onRetry?: (event: ForumRetryEvent) => void | Promise<void>;
}

interface HostWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface HostState {
  inFlight: number;
  nextStartAt: number;
  waiters: HostWaiter[];
}

export type ForumResponseClassification = 'ok' | 'empty' | 'login_required' | 'challenge' | 'not_found' | 'rate_limited' | 'http_error';

export interface ForumResponseSnapshot {
  status: number;
  ok: boolean;
  url: string;
  redirected: boolean;
  contentType: string;
  body: string;
}

export interface ClassifyForumResponseOptions {
  expect?: 'json' | 'text' | 'html';
  htmlMarker?: RegExp;
}

const LOGIN_PATHS = ['/login', '/session/sso', '/auth/', '/signup'];

export function createAbortError(message = 'The operation was aborted.'): DOMException {
  return new DOMException(message, 'AbortError');
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return error.name === 'AbortError';
  }
  if (error instanceof Error) {
    return error.name === 'AbortError' || (error instanceof ForumAdapterError && error.code === 'ABORTED');
  }
  return false;
}

export const MAX_PARSED_RETRY_AFTER_MS = 86_400_000;

const DELTA_SECONDS_PATTERN = /^\d+(?:\.\d+)?$/;
// RFC 9110 §5.6.7 HTTP-date formats: IMF-fixdate, obsolete RFC 850, and ANSI C asctime().
const IMF_FIXDATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE_PATTERN =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs: number, maxMs = MAX_PARSED_RETRY_AFTER_MS): number | null {
  if (typeof headerValue !== 'string') {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }

  const cap = typeof maxMs === 'number' && Number.isFinite(maxMs) && maxMs >= 0 ? maxMs : MAX_PARSED_RETRY_AFTER_MS;

  // Delta-seconds (non-negative finite integer/decimal only; clamp overflow instead of returning Infinity)
  if (DELTA_SECONDS_PATTERN.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return cap;
    }
    const ms = Math.round(seconds * 1_000);
    if (!Number.isFinite(ms)) {
      return cap;
    }
    return Math.min(cap, Math.max(0, ms));
  }

  // Strict RFC 9110 HTTP-date validation before Date.parse so V8 never misparses garbage strings.
  let dateInput: string | null = null;
  if (IMF_FIXDATE_PATTERN.test(trimmed) || RFC850_DATE_PATTERN.test(trimmed)) {
    dateInput = trimmed;
  } else if (ASCTIME_DATE_PATTERN.test(trimmed)) {
    dateInput = `${trimmed} GMT`;
  }

  if (dateInput !== null) {
    const targetMs = Date.parse(dateInput);
    if (Number.isFinite(targetMs)) {
      const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
      return Math.min(cap, Math.max(0, targetMs - effectiveNow));
    }
  }

  return null;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isChallengeBody(body: string): boolean {
  const lower = body.slice(0, 8_192).toLowerCase();
  return (
    lower.includes('cf-chl-')
    || lower.includes('checking your browser')
    || lower.includes('just a moment')
    || (lower.includes('cloudflare') && (lower.includes('challenge') || lower.includes('ray id')))
  );
}

export function looksLikeHtml(body: string, contentType: string): boolean {
  if (/\btext\/html\b/i.test(contentType)) {
    return true;
  }
  return /^\s*<(!doctype\s+html|html[\s>])/i.test(body);
}

export function isLoginRedirect(snapshot: Pick<ForumResponseSnapshot, 'url' | 'redirected'>, siteUrl?: string): boolean {
  if (!snapshot.redirected || !snapshot.url) {
    return false;
  }
  let finalUrl: URL;
  try {
    finalUrl = new URL(snapshot.url);
  } catch {
    return false;
  }

  if (siteUrl) {
    const site = parseSiteUrl(siteUrl);
    if (site) {
      let sameOriginOrTlsUpgrade = finalUrl.origin === site.origin;
      if (!sameOriginOrTlsUpgrade) {
        try {
          const siteParsed = new URL(site.origin);
          sameOriginOrTlsUpgrade =
            siteParsed.protocol === 'http:'
            && finalUrl.protocol === 'https:'
            && finalUrl.hostname.toLowerCase() === siteParsed.hostname.toLowerCase()
            && finalUrl.port === siteParsed.port;
        } catch {
          sameOriginOrTlsUpgrade = false;
        }
      }
      if (!sameOriginOrTlsUpgrade) {
        return true;
      }
      const relPath = hasBasePathPrefix(finalUrl.pathname, site.basePath)
        ? finalUrl.pathname.slice(site.basePath.length) || '/'
        : finalUrl.pathname;
      const lowerRel = relPath.toLowerCase();
      return LOGIN_PATHS.some(prefix => lowerRel === prefix || lowerRel.startsWith(`${prefix}/`) || lowerRel.startsWith(prefix));
    }
  }

  const lowerPath = finalUrl.pathname.toLowerCase();
  return LOGIN_PATHS.some(prefix => lowerPath === prefix || lowerPath.startsWith(`${prefix}/`) || lowerPath.startsWith(prefix));
}

function isNotLoggedInJson(body: string): boolean {
  if (!body.trim().startsWith('{')) {
    return false;
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    return record.error_type === 'not_logged_in' || record.code === 'rest_forbidden' || record.code === 'rest_cannot_read';
  } catch {
    return false;
  }
}

export function classifyForumResponse(
  snapshot: ForumResponseSnapshot,
  siteUrl?: string,
  options: ClassifyForumResponseOptions = {}
): ForumResponseClassification {
  const expect = options.expect ?? 'json';

  if (snapshot.status === 429) {
    return 'rate_limited';
  }

  if (snapshot.status < 200 || snapshot.status >= 300) {
    if (isChallengeBody(snapshot.body)) {
      return 'challenge';
    }
    if (snapshot.status === 401 || snapshot.status === 403 || isNotLoggedInJson(snapshot.body)) {
      return 'login_required';
    }
    if (snapshot.status === 404) {
      return 'not_found';
    }
    return 'http_error';
  }

  if (isLoginRedirect(snapshot, siteUrl)) {
    return 'login_required';
  }

  const trimmed = snapshot.body.trim();
  if (!trimmed) {
    return 'empty';
  }

  if (expect !== 'html' && looksLikeHtml(trimmed, snapshot.contentType)) {
    return isChallengeBody(trimmed) ? 'challenge' : 'login_required';
  }

  if (expect === 'html' && options.htmlMarker && !options.htmlMarker.test(trimmed)) {
    return isChallengeBody(trimmed) ? 'challenge' : 'login_required';
  }

  return 'ok';
}

function hostKeyFromUrl(url: URL): string {
  const hostname = url.hostname.toLowerCase();
  return url.port ? `${hostname}:${url.port}` : hostname;
}

export interface FetchJsonResult<T> {
  data: T;
  status: number;
  headers: Headers;
  url: string;
}

export class ForumRequestGovernor {
  private readonly hosts = new Map<string, HostState>();
  private readonly enabled: boolean;
  private readonly maxConcurrency: number;
  private readonly minIntervalMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly maxServerRetries: number;
  private readonly baseDelayMs: number;
  private readonly baseServerDelayMs: number;
  private readonly minRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nowImpl: () => number;
  private readonly onRetry?: (event: ForumRetryEvent) => void | Promise<void>;

  constructor(options: ForumRequestGovernorOptions = {}) {
    const preset = options.pace && Object.hasOwn(PACE_PRESETS, options.pace) ? PACE_PRESETS[options.pace] : PACE_PRESETS.balanced;
    const finiteInt = (value: number | undefined, fallback: number, min: number): number => {
      const candidate = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
      return Math.max(min, candidate);
    };
    this.enabled = options.enabled ?? true;
    this.maxConcurrency = finiteInt(options.maxConcurrency, preset.maxConcurrency, 1);
    this.minIntervalMs = finiteInt(options.minIntervalMs, preset.minIntervalMs, 0);
    this.maxRateLimitRetries = finiteInt(options.maxRateLimitRetries, 5, 0);
    this.maxServerRetries = finiteInt(options.maxServerRetries, 3, 0);
    this.baseDelayMs = finiteInt(options.baseDelayMs, 2_000, 0);
    this.baseServerDelayMs = finiteInt(options.baseServerDelayMs, 1_000, 0);
    this.minRetryDelayMs = finiteInt(options.minRetryDelayMs, 1_000, 0);
    this.maxRetryDelayMs = finiteInt(options.maxRetryDelayMs, 60_000, this.minRetryDelayMs);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.nowImpl = options.nowImpl ?? (() => Date.now());
    this.onRetry = options.onRetry;
  }

  getHostInFlightCount(hostOrUrl: string): number {
    let key = hostOrUrl.trim().toLowerCase();
    if (key.includes('://')) {
      try {
        key = hostKeyFromUrl(new URL(key));
      } catch {
        return 0;
      }
    }
    return this.hosts.get(key)?.inFlight ?? 0;
  }

  private getOrCreateHostState(host: string): HostState {
    let state = this.hosts.get(host);
    if (!state) {
      state = { inFlight: 0, nextStartAt: Number.NEGATIVE_INFINITY, waiters: [] };
      this.hosts.set(host, state);
    }
    return state;
  }

  private async acquire(host: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const state = this.getOrCreateHostState(host);
    if (state.inFlight < this.maxConcurrency && state.waiters.length === 0) {
      state.inFlight += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: HostWaiter = {
          resolve,
          reject,
          cleanup: () => {
            signal?.removeEventListener('abort', onAbort);
          }
        };
        const onAbort = (): void => {
          const idx = state.waiters.indexOf(waiter);
          if (idx >= 0) {
            state.waiters.splice(idx, 1);
          }
          waiter.cleanup();
          reject(createAbortError());
        };
        state.waiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }

    const previousNextStartAt = state.nextStartAt;
    let reservedNextStartAt: number | undefined;

    try {
      if (this.enabled && this.minIntervalMs > 0) {
        const now = this.nowImpl();
        const startAt = Math.max(now, state.nextStartAt);
        const waitMs = startAt - now;
        reservedNextStartAt = startAt + this.minIntervalMs;
        state.nextStartAt = reservedNextStartAt;
        if (waitMs > 0) {
          await this.sleepImpl(waitMs, signal);
        }
        if (signal?.aborted) {
          throw createAbortError();
        }
      } else if (this.enabled) {
        // Still honor any host backoff pushed by a previous 429/5xx even when minIntervalMs === 0.
        const now = this.nowImpl();
        const waitMs = state.nextStartAt - now;
        if (waitMs > 0) {
          await this.sleepImpl(waitMs, signal);
        }
        if (signal?.aborted) {
          throw createAbortError();
        }
      }
    } catch (error) {
      // Do not poison nextStartAt if an aborted waiter never started a request.
      if (reservedNextStartAt !== undefined && state.nextStartAt === reservedNextStartAt) {
        state.nextStartAt = previousNextStartAt;
      }
      this.release(host);
      throw error;
    }
  }

  private release(host: string, backoffMs?: number): void {
    const state = this.hosts.get(host);
    if (!state) {
      return;
    }

    // Update host nextStartAt atomically BEFORE waking the next waiter so queued calls respect backoff.
    if (backoffMs !== undefined && backoffMs > 0) {
      state.nextStartAt = Math.max(state.nextStartAt, this.nowImpl() + backoffMs);
    }

    const nextWaiter = state.waiters.shift();
    if (nextWaiter) {
      nextWaiter.cleanup();
      nextWaiter.resolve();
      return;
    }

    state.inFlight = Math.max(0, state.inFlight - 1);
    if (state.inFlight === 0 && state.nextStartAt <= this.nowImpl()) {
      this.hosts.delete(host);
    }
  }

  private calculate429Delay(retryAfterHeader: string | null, attempt: number): number {
    const serverMs = parseRetryAfterMs(retryAfterHeader, this.nowImpl(), this.maxRetryDelayMs);
    const fallbackMs = this.baseDelayMs * 2 ** (attempt - 1);
    const chosen = serverMs ?? fallbackMs;
    return Math.min(this.maxRetryDelayMs, Math.max(this.minRetryDelayMs, chosen));
  }

  private calculate5xxDelay(retryAfterHeader: string | null, attempt: number): number {
    const serverMs = parseRetryAfterMs(retryAfterHeader, this.nowImpl(), this.maxRetryDelayMs);
    const fallbackMs = this.baseServerDelayMs * 2 ** (attempt - 1);
    const chosen = serverMs ?? fallbackMs;
    return Math.min(this.maxRetryDelayMs, Math.max(0, chosen));
  }

  private async cancelResponseBody(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore stream cancellation failures on retryable responses.
    }
  }

  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    let url: URL;
    try {
      url = input instanceof URL ? input : new URL(input);
    } catch (error) {
      throw new ForumAdapterError('INVALID_URL', `Invalid forum request URL: ${String(input)}`, { cause: error });
    }

    const host = hostKeyFromUrl(url);
    const signal = init.signal ?? undefined;
    let rateLimitAttempts = 0;
    let serverAttempts = 0;

    while (true) {
      if (signal?.aborted) {
        throw createAbortError();
      }

      await this.acquire(host, signal);
      if (signal?.aborted) {
        this.release(host);
        throw createAbortError();
      }

      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), { ...init, signal });
      } catch (error) {
        this.release(host);
        throw error;
      }

      if (response.status === 429 && rateLimitAttempts < this.maxRateLimitRetries) {
        rateLimitAttempts += 1;
        const delayMs = this.calculate429Delay(response.headers.get('retry-after'), rateLimitAttempts);
        await this.cancelResponseBody(response);
        this.release(host, delayMs);
        await this.onRetry?.({
          url: url.toString(),
          status: 429,
          attempt: rateLimitAttempts,
          maxRetries: this.maxRateLimitRetries,
          delayMs
        });
        await this.sleepImpl(delayMs, signal);
        continue;
      }

      if (response.status >= 500 && response.status < 600 && serverAttempts < this.maxServerRetries) {
        serverAttempts += 1;
        const delayMs = this.calculate5xxDelay(response.headers.get('retry-after'), serverAttempts);
        await this.cancelResponseBody(response);
        this.release(host, delayMs);
        await this.onRetry?.({
          url: url.toString(),
          status: response.status,
          attempt: serverAttempts,
          maxRetries: this.maxServerRetries,
          delayMs
        });
        await this.sleepImpl(delayMs, signal);
        continue;
      }

      this.release(host);
      return response;
    }
  }

  async fetchJson<T>(url: string | URL, siteUrl?: string, init: RequestInit = {}): Promise<FetchJsonResult<T>> {
    const response = await this.fetch(url, init);
    const body = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    const classification = classifyForumResponse(
      {
        status: response.status,
        ok: response.ok,
        url: response.url || String(url),
        redirected: response.redirected,
        contentType,
        body
      },
      siteUrl,
      { expect: 'json' }
    );

    if (classification === 'rate_limited') {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), this.nowImpl(), this.maxRetryDelayMs) ?? 0;
      throw new ForumAdapterError('RATE_LIMITED', 'Forum rate limit reached (HTTP 429).', {
        status: 429,
        retryable: true,
        retryAfterMs
      });
    }
    if (classification === 'login_required') {
      throw new ForumAdapterError('LOGIN_REQUIRED', 'Sign in to this site to access this content.', {
        status: response.status,
        retryable: false,
        needsUserAction: true
      });
    }
    if (classification === 'challenge') {
      throw new ForumAdapterError('CHALLENGE', 'Site returned a bot protection challenge page.', {
        status: response.status,
        retryable: false,
        needsUserAction: true
      });
    }
    if (classification === 'not_found') {
      throw new ForumAdapterError('NOT_FOUND', `Requested forum resource was not found (HTTP ${response.status}).`, {
        status: response.status,
        retryable: false
      });
    }
    if (classification === 'http_error') {
      throw new ForumAdapterError('HTTP_ERROR', `Forum request failed with HTTP ${response.status}.`, {
        status: response.status,
        retryable: response.status >= 500
      });
    }
    if (classification === 'empty') {
      throw new ForumAdapterError('INVALID_RESPONSE', 'Forum endpoint returned an empty response.', {
        status: response.status,
        retryable: false
      });
    }

    try {
      const data = JSON.parse(body) as T;
      return {
        data,
        status: response.status,
        headers: response.headers,
        url: response.url || String(url)
      };
    } catch (error) {
      throw new ForumAdapterError('INVALID_RESPONSE', 'Forum endpoint returned malformed JSON.', {
        status: response.status,
        retryable: false,
        cause: error
      });
    }
  }
}
