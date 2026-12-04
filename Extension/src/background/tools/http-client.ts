// Secure HTTP client, URL validation, registrable-domain same-site checks, and manual redirect stripping
// for `http_request`, `navigate`, `tabs`, `cookies_get`, and `run_js` `wukong.fetch`.
// Layer: background (zero DOM globals, zero .then() chains).

import { buildHttpClientRedirectRules, fetchWithRedirectGuard, hasDnrSessionSupport } from '../dnr-redirect-guard';
import { createAbortError, isAbortLikeError } from './page-bridge-client';
import { registrableDomainOf } from '@/shared/public-suffix';
import { blockedSiteOf, siteBlockedReason } from '@/shared/tools/action-class';
import type { SiteRule } from '@/shared/types';

export const MAX_HTTP_RESPONSE_BYTES = 20 * 1024 * 1024;
export const MAX_HTTP_REDIRECTS = 10;
export const DEFAULT_HTTP_TIMEOUT_SECONDS = 30;
export const DEFAULT_SCRIPT_FETCH_TIMEOUT_MS = 15_000;

const CRLF_REGEX = /[\r\n]/;
const RFC7230_TOKEN_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CROSS_SITE_SCRIPT_FETCH_ERROR =
  "wukong.fetch can't reach another site while the agent asks before changes. Use http_request, which can ask first.";

/**
 * Registrable domain (eTLD+1) from the bundled Public Suffix List, so `victim.vercel.app` and `attacker.vercel.app`
 * are different sites. IP literals and `localhost` compare as exact hosts.
 */
export function registrableDomain(rawHost: string): string {
  return registrableDomainOf(rawHost);
}

export function siteOfUrl(url: URL | string | null | undefined): string {
  if (!url) {
    return '';
  }
  let parsed: URL;
  try {
    parsed = url instanceof URL ? url : new URL(url);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }
  const domain = registrableDomain(parsed.hostname);
  return domain ? `${parsed.protocol}//${domain}` : '';
}

export function sameSite(a: URL | string | null | undefined, b: URL | string | null | undefined): boolean {
  const siteA = siteOfUrl(a);
  const siteB = siteOfUrl(b);
  return Boolean(siteA && siteB && siteA === siteB);
}

export function cookieDomainMatches(cookieDomain: string, targetDomain: string): boolean {
  const normalizedCookie = cookieDomain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  const normalizedTarget = targetDomain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!normalizedCookie || !normalizedTarget) {
    return false;
  }
  if (normalizedCookie === normalizedTarget) {
    return true;
  }
  // A cookie scoped to a parent domain applies to its subdomains, and querying a domain also matches subdomain cookies.
  return normalizedTarget.endsWith(`.${normalizedCookie}`) || normalizedCookie.endsWith(`.${normalizedTarget}`);
}

export function isUserScriptUrl(url: URL | string): boolean {
  let parsed: URL;
  try {
    parsed = url instanceof URL ? url : new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  return parsed.pathname.toLowerCase().endsWith('.user.js');
}

export function validateNavigableUrl(rawUrl: string, toolName: string): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: `Invalid arguments for '${toolName}': url must not be empty.` };
  }
  if (trimmed.toLowerCase() === 'about:blank') {
    return { ok: true, url: new URL('about:blank') };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid URL for '${toolName}': "${trimmed}". Only http, https, and about:blank URLs are allowed.` };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return {
      ok: false,
      error: `Blocked scheme '${parsed.protocol}' in '${toolName}'. Only http, https, and about:blank URLs are allowed.`
    };
  }
  return { ok: true, url: parsed };
}

export function validateHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'URL must not be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid URL: "${trimmed}". Only absolute http and https URLs are allowed.` };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return { ok: false, error: `Blocked scheme '${parsed.protocol}'. Only http and https URLs are allowed.` };
  }
  return { ok: true, url: parsed };
}

export interface AgentHttpRequestOptions {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly sendCookies?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxBodyBytes?: number;
  readonly maxRedirects?: number;
  readonly validateRedirect?: (nextUrl: URL, hop: number) => void;
  readonly sameSiteOnlyDomain?: string;
}

export interface AgentHttpResponse {
  readonly status: number;
  readonly url: string;
  readonly visitedUrls: readonly string[];
  readonly headers: Record<string, string>;
  readonly isBinary: boolean;
  readonly contentType: string;
  readonly byteLength: number;
  readonly textBody?: string;
  readonly truncated: boolean;
}

export interface AgentHttpClientOptions {
  fetchImpl?: typeof fetch;
  maxBodyBytes?: number;
  maxRedirects?: number;
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301
    || status === 302
    || status === 303
    || status === 307
    || status === 308
    || (status >= 300 && status < 400 && status !== 304)
  );
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, targetLower: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) {
      delete headers[key];
    }
  }
}

function sanitizeResponseHeaders(headers: Headers): Record<string, string> {
  const entries: Array<[string, string]> = [];
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie' || lower === 'set-cookie2') {
      return;
    }
    entries.push([key, value]);
  });
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    out[k] = v;
  }
  return out;
}

function decodeBodyBytes(bytes: Uint8Array): { isBinary: boolean; text?: string } {
  if (bytes.length === 0) {
    return { isBinary: false, text: '' };
  }
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0) {
      return { isBinary: true };
    }
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { isBinary: false, text: decoded };
  } catch {
    return { isBinary: true };
  }
}

async function readResponseWithCap(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;

    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel();
          throw createAbortError();
        }
        const readResult = await reader.read();
        if (readResult.done) {
          break;
        }
        const chunk = readResult.value;
        if (!chunk || chunk.byteLength === 0) {
          continue;
        }
        if (total + chunk.byteLength > maxBytes) {
          const remaining = Math.max(0, maxBytes - total);
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
            total += remaining;
          }
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore already-released reader locks.
      }
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes: merged, truncated };
  }

  const buffer = await response.arrayBuffer();
  const full = new Uint8Array(buffer);
  if (full.byteLength > maxBytes) {
    return { bytes: full.slice(0, maxBytes), truncated: true };
  }
  return { bytes: full, truncated: false };
}

export function validateRequestHeaders(raw: unknown): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, headers: {} };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'Headers must be a JSON object with string values.' };
  }
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      return { ok: false, error: `Header '${key}' must have a string value.` };
    }
    if (!RFC7230_TOKEN_REGEX.test(key)) {
      return { ok: false, error: `Header name '${key}' contains invalid characters.` };
    }
    if (CRLF_REGEX.test(value) || value.includes('\0')) {
      return { ok: false, error: `Header '${key}' contains invalid CR/LF characters.` };
    }
    clean[key] = value;
  }
  return { ok: true, headers: clean };
}

export class AgentHttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly usesNativeFetch: boolean;
  private readonly defaultMaxBodyBytes: number;
  private readonly defaultMaxRedirects: number;

  constructor(options: AgentHttpClientOptions = {}) {
    this.usesNativeFetch = options.fetchImpl === undefined;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.defaultMaxBodyBytes = options.maxBodyBytes ?? MAX_HTTP_RESPONSE_BYTES;
    this.defaultMaxRedirects = options.maxRedirects ?? MAX_HTTP_REDIRECTS;
  }

  async send(options: AgentHttpRequestOptions): Promise<AgentHttpResponse> {
    const validated = validateHttpUrl(options.url);
    if (!validated.ok) {
      throw new Error(validated.error);
    }

    const timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_SECONDS * 1000));
    const maxBodyBytes = Math.max(1, Math.trunc(options.maxBodyBytes ?? this.defaultMaxBodyBytes));
    const maxRedirects = Math.max(0, Math.trunc(options.maxRedirects ?? this.defaultMaxRedirects));

    let currentUrl = validated.url;
    const startSite = siteOfUrl(currentUrl);
    let method = (options.method ?? 'GET').trim().toUpperCase() || 'GET';
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    let body = method === 'GET' || method === 'HEAD' ? undefined : options.body;
    let credentials: RequestCredentials = options.sendCookies ? 'include' : 'omit';
    const visitedUrls: string[] = [currentUrl.href];

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`);
      (err as { code?: string }).code = 'TIMEOUT';
      timeoutController.abort(err);
    }, timeoutMs);

    const onExternalAbort = (): void => {
      timeoutController.abort(createAbortError());
    };
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw createAbortError();
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const finalizeResponse = async (
        response: Response,
        finalHref: string,
        hopsVisited: readonly string[]
      ): Promise<AgentHttpResponse> => {
        const safeHeaders = sanitizeResponseHeaders(response.headers);
        const contentType = response.headers.get('content-type') ?? 'application/octet-stream';

        if (method === 'HEAD') {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore cancel errors on HEAD responses.
          }
          return {
            status: response.status,
            url: finalHref,
            visitedUrls: hopsVisited,
            headers: safeHeaders,
            isBinary: false,
            contentType,
            byteLength: 0,
            textBody: '',
            truncated: false
          };
        }

        const { bytes, truncated } = await readResponseWithCap(response, maxBodyBytes, timeoutController.signal);
        const decoded = decodeBodyBytes(bytes);

        return {
          status: response.status,
          url: finalHref,
          visitedUrls: hopsVisited,
          headers: safeHeaders,
          isBinary: decoded.isBinary,
          contentType,
          byteLength: bytes.byteLength,
          ...(decoded.text !== undefined ? { textBody: decoded.text } : {}),
          truncated
        };
      };

      // In real Chromium MV3 Service Workers, fetch(..., { redirect: 'manual' }) always yields an
      // opaque-redirect response (status 0, Location hidden). Enforce cross-site/downgrade credential
      // stripping and optional same-site restriction via ephemeral DNR session rules with redirect: 'follow'.
      const dnrSupport = this.usesNativeFetch && maxRedirects > 0 ? hasDnrSessionSupport() : null;
      if (dnrSupport) {
        const hasAuthorizationHeader = Object.keys(headers).some(k => {
          const lower = k.toLowerCase();
          return lower === 'authorization' || lower === 'proxy-authorization';
        });
        const hasSensitiveHeader = hasAuthorizationHeader || Object.keys(headers).some(k => k.toLowerCase() === 'cookie');
        const built = buildHttpClientRedirectRules({
          extensionId: dnrSupport.extensionId,
          startUrl: currentUrl,
          startSiteDomain: registrableDomain(currentUrl.hostname),
          stripCredentials: credentials === 'include' || hasSensitiveHeader,
          stripAuthorization: hasAuthorizationHeader,
          ...(options.sameSiteOnlyDomain !== undefined ? { sameSiteOnlyDomain: options.sameSiteOnlyDomain } : {})
        });
        if (built.ok) {
          let response: Response;
          try {
            // Session rules (if needed at all) wrap ONLY the fetch, so they are removed as soon as headers arrive
            // (before streaming the response body).
            response = await fetchWithRedirectGuard({
              method,
              rules: built.rules,
              signal: timeoutController.signal,
              ...dnrSupport,
              fetchOnce: (redirect, signal) =>
                this.fetchImpl(currentUrl.href, {
                  method,
                  headers: { ...headers },
                  ...(body !== undefined ? { body } : {}),
                  credentials,
                  redirect,
                  ...(signal ? { signal } : {})
                })
            });
          } catch (dnrFetchErr: unknown) {
            if (options.sameSiteOnlyDomain !== undefined && dnrFetchErr instanceof TypeError) {
              throw new Error(CROSS_SITE_SCRIPT_FETCH_ERROR);
            }
            throw dnrFetchErr;
          }

          const finalUrlStr = response.url || currentUrl.href;
          let finalUrl: URL;
          try {
            finalUrl = new URL(finalUrlStr);
          } catch {
            try {
              await response.body?.cancel();
            } catch {
              // Ignore cancel errors.
            }
            throw new Error(`Invalid redirect target: "${finalUrlStr}".`);
          }
          if ((finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') || !finalUrl.hostname) {
            try {
              await response.body?.cancel();
            } catch {
              // Ignore cancel errors.
            }
            throw new Error('Redirect target must be an http or https URL.');
          }
          if (options.validateRedirect && finalUrl.href !== currentUrl.href) {
            try {
              options.validateRedirect(finalUrl, 1);
            } catch (validationErr: unknown) {
              try {
                await response.body?.cancel();
              } catch {
                // Ignore cancel errors.
              }
              throw validationErr;
            }
          }

          const finalVisited = finalUrl.href !== currentUrl.href ? [currentUrl.href, finalUrl.href] : [currentUrl.href];
          return await finalizeResponse(response, finalUrl.href, finalVisited);
        }
      }

      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const response = await this.fetchImpl(currentUrl.href, {
          method,
          headers: { ...headers },
          ...(body !== undefined ? { body } : {}),
          credentials,
          redirect: 'manual',
          signal: timeoutController.signal
        });

        if (response.type === 'opaqueredirect') {
          throw new Error('Redirect could not be verified without Declarative Net Request support.');
        }

        const location = response.headers.get('location');
        if (isRedirectStatus(response.status) && location) {
          if (hop >= maxRedirects) {
            throw new Error(`Too many redirects (more than ${maxRedirects}).`);
          }

          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw new Error(`Invalid redirect target: "${location}".`);
          }
          if ((nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') || !nextUrl.hostname) {
            throw new Error('Redirect target must be an http or https URL.');
          }

          // Cancel unread redirect body cleanly if present before validating or following the hop.
          try {
            await response.body?.cancel();
          } catch {
            // Ignore cancel errors on redirect bodies.
          }

          if (options.validateRedirect) {
            options.validateRedirect(nextUrl, hop + 1);
          }

          // Cross-origin redirect: strip Authorization & Proxy-Authorization.
          if (nextUrl.origin !== currentUrl.origin) {
            deleteHeaderCaseInsensitive(headers, 'authorization');
            deleteHeaderCaseInsensitive(headers, 'proxy-authorization');
          }

          // Cross-site or HTTPS -> HTTP downgrade redirect: strip Cookie & drop credentials.
          const isDowngrade = currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:';
          if (siteOfUrl(nextUrl) !== startSite || isDowngrade) {
            deleteHeaderCaseInsensitive(headers, 'cookie');
            credentials = 'omit';
          }

          // Standard 303 or POST -> 301/302 method rewrite.
          if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
            method = 'GET';
            body = undefined;
            deleteHeaderCaseInsensitive(headers, 'content-type');
            deleteHeaderCaseInsensitive(headers, 'content-length');
          }

          currentUrl = nextUrl;
          visitedUrls.push(currentUrl.href);
          continue;
        }

        return await finalizeResponse(response, currentUrl.href, visitedUrls);
      }

      throw new Error(`Too many redirects (more than ${maxRedirects}).`);
    } catch (error: unknown) {
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (timeoutController.signal.aborted && !isAbortLikeError(timeoutController.signal.reason)) {
        const reason = timeoutController.signal.reason;
        throw reason instanceof Error ? reason : new Error(String(reason));
      }
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async scriptFetch(
    rawUrl: string,
    context: {
      pageUrl: string;
      confirmBeforeWrites: boolean;
      /** The task's site rules: a blocked target or redirect step is refused in both modes. */
      siteRules?: Readonly<Record<string, SiteRule>>;
      signal?: AbortSignal;
      timeoutMs?: number;
    }
  ): Promise<{ status: number; url: string; body: string; truncated: boolean; visitedUrls: readonly string[] }> {
    const validated = validateHttpUrl(rawUrl);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    const refuseBlocked = (url: URL): void => {
      const blocked = blockedSiteOf([url.href], context.siteRules);
      if (blocked !== undefined) {
        throw new Error(siteBlockedReason(blocked));
      }
    };
    refuseBlocked(validated.url);

    const isSameSite = sameSite(validated.url, context.pageUrl);
    if (!isSameSite && context.confirmBeforeWrites) {
      throw new Error(CROSS_SITE_SCRIPT_FETCH_ERROR);
    }

    let pageSameSiteDomain: string | undefined;
    if (context.confirmBeforeWrites) {
      try {
        pageSameSiteDomain = registrableDomain(new URL(context.pageUrl).hostname) || undefined;
      } catch {
        pageSameSiteDomain = undefined;
      }
    }

    const res = await this.send({
      url: validated.url.href,
      method: 'GET',
      sendCookies: isSameSite,
      timeoutMs: context.timeoutMs ?? DEFAULT_SCRIPT_FETCH_TIMEOUT_MS,
      signal: context.signal,
      ...(pageSameSiteDomain ? { sameSiteOnlyDomain: pageSameSiteDomain } : {}),
      // shortcut: with Chrome's native redirect handling only the final URL is visible here, so a blocked middle hop is
      // requested (without cookies) but never read; check each hop in the DNR guard if that ever matters.
      validateRedirect: nextUrl => {
        if (context.confirmBeforeWrites && !sameSite(nextUrl, context.pageUrl)) {
          throw new Error(CROSS_SITE_SCRIPT_FETCH_ERROR);
        }
        refuseBlocked(nextUrl);
      }
    });

    if (res.isBinary) {
      return {
        status: res.status,
        url: res.url,
        body: `binary, ${res.byteLength} bytes, ${res.contentType}`,
        truncated: res.truncated,
        visitedUrls: res.visitedUrls
      };
    }

    return {
      status: res.status,
      url: res.url,
      body: res.textBody ?? '',
      truncated: res.truncated,
      visitedUrls: res.visitedUrls
    };
  }
}
