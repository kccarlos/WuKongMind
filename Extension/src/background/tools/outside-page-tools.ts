// F12 Outside-Page Agent Tools: navigate, reload_page, tabs, http_request, cookies_get.
// Layer: background (zero DOM globals, zero .then() chains).

import { isRestrictedBrowserUrl } from '@/shared/permissions';
import { cleanLabelText } from '@/shared/tools/clean-label-text';
import { blockedSiteOf, isSharedSuffix, siteBlockedReason, siteRuleKey } from '@/shared/tools/action-class';
import { createFetchAuditEntry } from '@/shared/safety/audit';
import { getBuiltInToolDefinition, stableSerializeToolValue } from '@/shared/tools/tool-definitions';
import { type KnownCookie, redactCookieValues, redactSecrets } from '@/shared/tools/untrusted-content';
import type { ReadPageMode, ReadPageResult, ToolDefinition } from '@/shared/types';
import {
  formatSavedOutputNotice,
  SAVE_TO_PREVIEW_LENGTH,
  TOOL_DECLINED_MESSAGE,
  type ToolExecutionContext,
  type ToolGroupRegistration,
  type ToolHandler
} from '../tool-registry';
import {
  AgentHttpClient,
  cookieDomainMatches,
  DEFAULT_HTTP_TIMEOUT_SECONDS,
  isUserScriptUrl,
  sameSite,
  validateHttpUrl,
  validateNavigableUrl,
  validateRequestHeaders
} from './http-client';
import {
  beginTabLoadWait,
  type ChromeCookieLike,
  type ChromeTabLike,
  type ChromeToolsApi,
  DEFAULT_NAV_TIMEOUT_MS,
  resolveChromeToolsApi,
  sendPageBridgeMessage,
  waitForTabLoad
} from './page-bridge-client';

export const MAX_OPEN_TABS = 30;
export const MAX_COOKIES_RETURNED = 200;
/** A URL the model built from a redacted tool result: following it would send the placeholder, not the value. */
export const HIDDEN_VALUE_URL_MESSAGE =
  "That URL contains a value hidden from you ([REDACTED]). Click the link by its ref from read_page mode 'interactive' instead.";
const HIDDEN_VALUE = /\[REDACTED\]|%5BREDACTED%5D/i;

export const SCRIPT_IMPORT_INTERCEPT_MESSAGE = 'The import review is open; the person decides';
const HTTP_REQUEST_MAX_ARG_BYTES = 5 * 1024 * 1024;

function hasInvalidDomainChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
    const ch = value[i];
    if (ch === '/' || ch === '\\' || ch === '*') {
      return true;
    }
  }
  return false;
}

export interface OutsidePageToolsDeps {
  chrome?: ChromeToolsApi;
  httpClient?: AgentHttpClient;
  countMatchingScripts?: (url: string) => Promise<number>;
  navigationTimeoutMs?: number;
}

function requireBuiltInDefinition(name: string): ToolDefinition {
  const def = getBuiltInToolDefinition(name);
  if (!def) {
    throw new Error(`Missing built-in tool definition for '${name}'.`);
  }
  return def;
}

function parseTabId(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function serializeTabsList(tabs: readonly ChromeTabLike[], openedTabId?: number): string {
  const rows = tabs
    .filter((t): t is ChromeTabLike & { id: number } => typeof t.id === 'number')
    .map(t => ({
      active: t.active === true,
      loading: t.status === 'loading',
      ...(openedTabId !== undefined && t.id === openedTabId ? { opened: true } : {}),
      tab_id: String(t.id),
      title: t.title ?? '',
      url: t.url ?? t.pendingUrl ?? ''
    }));
  return stableSerializeToolValue(rows);
}

function mapSameSite(raw?: string): 'lax' | 'strict' | 'none' | null {
  if (raw === 'lax') {
    return 'lax';
  }
  if (raw === 'strict') {
    return 'strict';
  }
  if (raw === 'no_restriction') {
    return 'none';
  }
  return null;
}

function formatCookieRow(cookie: ChromeCookieLike, includeValues: boolean): Record<string, unknown> {
  const expires =
    typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate)
      ? new Date(Math.round(cookie.expirationDate * 1000)).toISOString()
      : null;
  return {
    domain: cookie.domain,
    expires,
    http_only: cookie.httpOnly === true,
    name: cookie.name,
    path: cookie.path,
    same_site: mapSameSite(cookie.sameSite),
    secure: cookie.secure === true,
    ...(includeValues ? { value: cookie.value } : {})
  };
}

async function collectAuditCookiesForUrls(urls: readonly string[], ctx: ToolExecutionContext): Promise<readonly KnownCookie[]> {
  const hosts = new Set<string>();
  if (ctx.pageContext.host) {
    hosts.add(ctx.pageContext.host.toLowerCase());
  }
  for (const rawUrl of urls) {
    if (!rawUrl) {
      continue;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname) {
        hosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Ignore invalid URLs.
    }
  }
  if (hosts.size === 0) {
    return [];
  }
  try {
    return await ctx.collectKnownCookies([...hosts]);
  } catch {
    return [];
  }
}

const SEND_PREVIEW_LIMIT = 120;

/** What an Ask card shows of an outgoing request: the method and the first words of the body, with secrets and cookie values masked. */
async function sendPreview(method: string, body: string | undefined, urls: readonly string[], ctx: ToolExecutionContext): Promise<string> {
  const cookies = await collectAuditCookiesForUrls(urls, ctx);
  const redacted = redactCookieValues(
    redactSecrets(body ?? '', ctx.collectKnownSecrets(), { scrubPatterns: true }),
    cookies,
    ctx.limits.agentShareCookieValues
  );
  const text = cleanLabelText(redacted, SEND_PREVIEW_LIMIT);
  return text ? `${method}\n${text}` : method;
}

async function scrubForWorkspaceSave(text: string, urls: readonly string[], ctx: ToolExecutionContext): Promise<string> {
  const secrets = ctx.collectKnownSecrets();
  let scrubbed = redactSecrets(text, secrets, { scrubPatterns: true });
  if (!ctx.limits.agentShareCookieValues) {
    const hosts = new Set<string>();
    if (ctx.pageContext.host) {
      hosts.add(ctx.pageContext.host.toLowerCase());
    }
    for (const rawUrl of urls) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.hostname) {
          hosts.add(parsed.hostname.toLowerCase());
        }
      } catch {
        // Ignore invalid URLs.
      }
    }
    if (hosts.size > 0) {
      try {
        const cookies = await ctx.collectKnownCookies([...hosts]);
        if (cookies.length > 0) {
          scrubbed = redactCookieValues(scrubbed, cookies, false);
        }
      } catch {
        // Proceed with secret-redacted text.
      }
    }
  }
  return scrubbed;
}

const REDIRECT_OFF_SITE_ERROR =
  'The request was redirected to another site without asking the user. Call http_request with that URL directly so the user can be asked';

export function createOutsidePageToolGroup(deps: OutsidePageToolsDeps = {}): ToolGroupRegistration {
  const httpClient = deps.httpClient ?? new AgentHttpClient();
  const navTimeoutMs = deps.navigationTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;

  const navigateHandler: ToolHandler = {
    name: 'navigate',
    group: 'outside_page',
    surface: 'text',
    definition: requireBuiltInDefinition('navigate'),
    async execute(args, ctx) {
      const rawUrl = typeof args.url === 'string' ? args.url : '';
      if (HIDDEN_VALUE.test(rawUrl)) {
        return { content: `Error: ${HIDDEN_VALUE_URL_MESSAGE}`, summary: 'URL holds a hidden value', isError: true };
      }
      const validated = validateNavigableUrl(rawUrl, 'navigate');
      if (!validated.ok) {
        return { content: `Error: ${validated.error}`, summary: 'Invalid URL', isError: true };
      }

      // Intercept *.user.js URLs: open the review sheet instead of navigating.
      if (isUserScriptUrl(validated.url)) {
        await ctx.broadcast({ action: 'scriptImportRequested', url: validated.url.href });
        return {
          content: SCRIPT_IMPORT_INTERCEPT_MESSAGE,
          summary: SCRIPT_IMPORT_INTERCEPT_MESSAGE,
          touchedUrls: [validated.url.href]
        };
      }

      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }

      const api = resolveChromeToolsApi(deps.chrome);
      if (!api?.tabs?.update) {
        return { content: 'Error: Browser tabs API is unavailable.', summary: 'Tabs API unavailable', isError: true };
      }

      const waitMode = args.wait === 'none' ? 'none' : 'load';
      const startedAt = Date.now();
      const loadWaiter =
        waitMode !== 'none'
          ? beginTabLoadWait(ctx.tabId, api, {
              timeoutMs: navTimeoutMs,
              signal: ctx.signal,
              targetUrl: validated.url.href
            })
          : null;

      let timedOut = false;
      let elapsedMs = 0;
      try {
        await api.tabs.update(ctx.tabId, { url: validated.url.href });
        elapsedMs = Math.max(0, Date.now() - startedAt);
        if (loadWaiter) {
          const waited = await loadWaiter.wait();
          timedOut = waited.timedOut;
          elapsedMs = Math.max(elapsedMs, waited.elapsedMs);
        }
      } catch (error: unknown) {
        loadWaiter?.cancel();
        throw error;
      }

      let finalUrl = validated.url.href;
      let finalTitle = '';
      if (api.tabs.get) {
        try {
          const updated = await api.tabs.get(ctx.tabId);
          finalUrl = updated.url ?? updated.pendingUrl ?? finalUrl;
          finalTitle = updated.title ?? '';
        } catch {
          // Keep requested URL if tab metadata cannot be read.
        }
      }

      // The page's own load status, asked of the page itself (no webRequest permission); null when it cannot say.
      let status: number | null = null;
      if (waitMode !== 'none' && !timedOut) {
        try {
          // A page whose main thread is blocked never answers; after about a second the status is unknown.
          const asked = sendPageBridgeMessage<unknown>(ctx.tabId, { action: 'pageBridge.navStatus' }, api, ctx.signal);
          asked.catch(() => undefined);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const reported = await Promise.race([asked, new Promise(resolve => (timer = setTimeout(resolve, 1_000, null)))]);
          clearTimeout(timer);
          status = typeof reported === 'number' ? reported : null;
        } catch (error: unknown) {
          if (ctx.signal.aborted) {
            throw error;
          }
        }
      }

      const payload = {
        load_ms: elapsedMs,
        status,
        ...(timedOut ? { timed_out: true } : {}),
        title: finalTitle,
        url: finalUrl
      };

      return {
        content: stableSerializeToolValue(payload),
        summary: `Navigated to ${finalUrl}`,
        touchedUrls: [finalUrl]
      };
    }
  };

  const reloadPageHandler: ToolHandler = {
    name: 'reload_page',
    group: 'outside_page',
    surface: 'text',
    definition: requireBuiltInDefinition('reload_page'),
    async execute(_args, ctx) {
      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }

      const api = resolveChromeToolsApi(deps.chrome);
      if (!api?.tabs?.reload) {
        return { content: 'Error: Browser tabs reload API is unavailable.', summary: 'Reload unavailable', isError: true };
      }

      const startedAt = Date.now();
      const loadWaiter = beginTabLoadWait(ctx.tabId, api, {
        timeoutMs: navTimeoutMs,
        signal: ctx.signal,
        requireEvent: true
      });
      let waited: { timedOut: boolean; removed: boolean; elapsedMs: number };
      try {
        await api.tabs.reload(ctx.tabId);
        waited = await loadWaiter.wait();
      } catch (error: unknown) {
        loadWaiter.cancel();
        throw error;
      }
      const elapsedMs = Math.max(Date.now() - startedAt, waited.elapsedMs);

      let finalUrl = ctx.pageContext.url;
      let finalTitle = ctx.pageContext.title;
      if (api.tabs.get) {
        try {
          const tab = await api.tabs.get(ctx.tabId);
          finalUrl = tab.url ?? finalUrl;
          finalTitle = tab.title ?? finalTitle;
        } catch {
          // Keep existing pageContext metadata on read failure.
        }
      }

      let matchingScriptsCount = 0;
      if (ctx.config.safety.browserScriptsEnabled && deps.countMatchingScripts && finalUrl) {
        try {
          matchingScriptsCount = Math.max(0, Math.trunc(await deps.countMatchingScripts(finalUrl)));
        } catch {
          matchingScriptsCount = 0;
        }
      }

      const payload = {
        load_ms: elapsedMs,
        status: null,
        ...(waited.timedOut ? { timed_out: true } : {}),
        title: finalTitle,
        url: finalUrl
      };
      const scriptNoun = matchingScriptsCount === 1 ? 'script' : 'scripts';
      const note = `Unsaved changes from this conversation were dropped; ${matchingScriptsCount} saved ${scriptNoun} were injected again.`;

      return {
        content: `${stableSerializeToolValue(payload)}\n\n${note}`,
        summary: `Reloaded ${finalUrl || 'page'}`,
        touchedUrls: finalUrl ? [finalUrl] : []
      };
    }
  };

  const tabsHandler: ToolHandler = {
    name: 'tabs',
    group: 'outside_page',
    surface: 'text',
    definition: requireBuiltInDefinition('tabs'),
    async execute(args, ctx) {
      const api = resolveChromeToolsApi(deps.chrome);
      if (!api?.tabs?.query) {
        return { content: 'Error: Browser tabs API is unavailable.', summary: 'Tabs API unavailable', isError: true };
      }

      const action = typeof args.action === 'string' ? args.action : '';

      if (action === 'list') {
        // shortcut: the list still shows titles and URLs of tabs on blocked sites (Block refuses reading or acting on them);
        // hide those rows when a title alone is shown to leak something.
        const all = await api.tabs.query({});
        return {
          content: serializeTabsList(all),
          summary: `${all.length} ${all.length === 1 ? 'tab' : 'tabs'}`
        };
      }

      if (action === 'open') {
        const rawUrl = typeof args.url === 'string' ? args.url : '';
        if (HIDDEN_VALUE.test(rawUrl)) {
          return { content: `Error: ${HIDDEN_VALUE_URL_MESSAGE}`, summary: 'URL holds a hidden value', isError: true };
        }
        const validated = validateNavigableUrl(rawUrl, 'tabs');
        if (!validated.ok) {
          return { content: `Error: ${validated.error}`, summary: 'Invalid URL', isError: true };
        }

        // Intercept *.user.js without opening a tab.
        if (isUserScriptUrl(validated.url)) {
          await ctx.broadcast({ action: 'scriptImportRequested', url: validated.url.href });
          return {
            content: SCRIPT_IMPORT_INTERCEPT_MESSAGE,
            summary: SCRIPT_IMPORT_INTERCEPT_MESSAGE,
            touchedUrls: [validated.url.href]
          };
        }

        const existingTabs = await api.tabs.query({});
        if (existingTabs.length >= MAX_OPEN_TABS) {
          return {
            content: `Error: Tab limit reached: ${MAX_OPEN_TABS} open`,
            summary: `Tab limit reached: ${MAX_OPEN_TABS} open`,
            isError: true
          };
        }

        if (!api.tabs.create) {
          return { content: 'Error: Browser tabs.create API is unavailable.', summary: 'Cannot open tab', isError: true };
        }

        const background = args.background !== false;
        const waitMode = args.wait === 'none' ? 'none' : 'load';
        let sourceTab: ChromeTabLike | undefined;
        if (ctx.tabId !== undefined && api.tabs.get) {
          try {
            sourceTab = await api.tabs.get(ctx.tabId);
          } catch {
            sourceTab = undefined;
          }
        }

        const created = await api.tabs.create({
          url: validated.url.href,
          active: !background,
          ...(sourceTab?.windowId !== undefined ? { windowId: sourceTab.windowId } : {}),
          ...(typeof sourceTab?.index === 'number' ? { index: sourceTab.index + 1 } : {})
        });

        const createdId = created.id;
        if (createdId !== undefined && waitMode !== 'none') {
          await waitForTabLoad(createdId, api, navTimeoutMs, ctx.signal);
        }

        const updatedTabs = await api.tabs.query({});
        const openedRecord = createdId !== undefined ? updatedTabs.find(t => t.id === createdId) : undefined;
        const finalUrl = openedRecord?.url ?? created.url ?? validated.url.href;

        return {
          content: serializeTabsList(updatedTabs, createdId),
          summary: `Opened ${URL.parse(finalUrl)?.hostname || 'tab'}`,
          ...(createdId !== undefined ? { openedTabId: createdId } : {}),
          touchedUrls: [finalUrl]
        };
      }

      if (action === 'close') {
        const targetId = parseTabId(args.tab_id);
        if (targetId === null) {
          return {
            content: "Error: Invalid arguments for 'tabs': action='close' requires a valid numeric 'tab_id'.",
            summary: 'Invalid tab_id',
            isError: true
          };
        }

        const allTabs = await api.tabs.query({});
        const target = allTabs.find(t => t.id === targetId);
        if (!target) {
          return { content: `Error: Tab '${targetId}' was not found.`, summary: 'Tab not found', isError: true };
        }
        if (allTabs.length <= 1) {
          return { content: "Error: Can't close the last open tab.", summary: "Can't close last tab", isError: true };
        }
        if (target.active === true || (ctx.tabId !== undefined && target.id === ctx.tabId)) {
          return {
            content: "Error: Can't close the active tab or the tab used by this run.",
            summary: "Can't close active tab",
            isError: true
          };
        }
        if (!api.tabs.remove) {
          return { content: 'Error: Browser tabs.remove API is unavailable.', summary: 'Cannot close tab', isError: true };
        }

        await api.tabs.remove(targetId);
        const remaining = await api.tabs.query({});
        return {
          content: serializeTabsList(remaining),
          summary: `Closed tab ${targetId}`
        };
      }

      if (action === 'switch') {
        const targetId = parseTabId(args.tab_id);
        if (targetId === null) {
          return {
            content: "Error: Invalid arguments for 'tabs': action='switch' requires a valid numeric 'tab_id'.",
            summary: 'Invalid tab_id',
            isError: true
          };
        }

        const allTabs = await api.tabs.query({});
        const target = allTabs.find(t => t.id === targetId);
        if (!target) {
          return { content: `Error: Tab '${targetId}' was not found.`, summary: 'Tab not found', isError: true };
        }
        if (!api.tabs.update) {
          return { content: 'Error: Browser tabs.update API is unavailable.', summary: 'Cannot switch tab', isError: true };
        }

        await api.tabs.update(targetId, { active: true });
        if (target.windowId !== undefined && api.windows?.update) {
          try {
            await api.windows.update(target.windowId, { focused: true });
          } catch {
            // Ignore window focus errors.
          }
        }

        const updatedTabs = await api.tabs.query({});
        const switchedTab = updatedTabs.find(t => t.id === targetId);
        const switchedUrl = switchedTab?.url ?? switchedTab?.pendingUrl ?? target.url ?? target.pendingUrl;
        return {
          content: serializeTabsList(updatedTabs),
          summary: `Switched to tab ${targetId}`,
          touchedUrls: switchedUrl ? [switchedUrl] : []
        };
      }

      if (action === 'read') {
        const targetId = parseTabId(args.tab_id);
        if (targetId === null) {
          return {
            content: "Error: Invalid arguments for 'tabs': action='read' requires a valid numeric 'tab_id'.",
            summary: 'Invalid tab_id',
            isError: true
          };
        }

        const allTabs = await api.tabs.query({});
        const target = allTabs.find(t => t.id === targetId);
        if (!target) {
          return { content: `Error: Tab '${targetId}' was not found.`, summary: 'Tab not found', isError: true };
        }
        const targetUrl = target.url ?? target.pendingUrl ?? '';
        if (isRestrictedBrowserUrl(targetUrl)) {
          return {
            content: `Error: Cannot read restricted browser tab (${targetUrl || 'unknown URL'}).`,
            summary: 'Restricted tab',
            isError: true
          };
        }

        const mode = (typeof args.mode === 'string' ? args.mode : 'structure') as ReadPageMode;
        const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined;
        const maxChars = typeof args.max_length === 'number' ? Math.trunc(args.max_length) : undefined;

        const readResult = await sendPageBridgeMessage<ReadPageResult>(
          targetId,
          {
            action: 'pageBridge.readPage',
            payload: {
              mode,
              ...(selector ? { selector } : {}),
              ...(maxChars !== undefined ? { maxChars } : {})
            }
          },
          api,
          ctx.signal
        );

        return {
          content: readResult.content,
          summary: `Read tab ${targetId} (${readResult.content.length} chars)`,
          touchedUrls: readResult.url ? [readResult.url] : targetUrl ? [targetUrl] : []
        };
      }

      return {
        content: `Error: Unsupported tabs action '${action}'.`,
        summary: 'Invalid tabs action',
        isError: true
      };
    }
  };

  const httpRequestHandler: ToolHandler = {
    name: 'http_request',
    group: 'outside_page',
    surface: 'text',
    definition: requireBuiltInDefinition('http_request'),
    maxArgumentBytes: HTTP_REQUEST_MAX_ARG_BYTES,
    ownsWriteConfirmation: true,
    async execute(args, ctx) {
      const rawUrl = typeof args.url === 'string' ? args.url : '';
      if (HIDDEN_VALUE.test(rawUrl)) {
        return { content: `Error: ${HIDDEN_VALUE_URL_MESSAGE}`, summary: 'URL holds a hidden value', isError: true };
      }
      const validatedUrl = validateHttpUrl(rawUrl);
      if (!validatedUrl.ok) {
        return { content: `Error: ${validatedUrl.error}`, summary: 'Invalid URL', isError: true };
      }

      const headersValidation = validateRequestHeaders(args.headers);
      if (!headersValidation.ok) {
        return { content: `Error: ${headersValidation.error}`, summary: 'Invalid headers', isError: true };
      }

      const method = (typeof args.method === 'string' ? args.method : 'GET').trim().toUpperCase() || 'GET';
      const body = typeof args.body === 'string' ? args.body : undefined;
      const sendCookies = args.send_cookies === true;
      const timeoutSeconds =
        typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? Math.trunc(args.timeout) : DEFAULT_HTTP_TIMEOUT_SECONDS;
      const saveTo = typeof args.save_to === 'string' && args.save_to.trim() ? args.save_to.trim() : undefined;

      const hasCookieHeader = Object.keys(headersValidation.headers).some(k => k.toLowerCase() === 'cookie');
      const usesCookies = sendCookies || hasCookieHeader;
      const isSameSiteWithPage = sameSite(validatedUrl.url, ctx.pageContext.url);

      // Cross-site cookie requests ALWAYS require confirmation, in both modes.
      if (usesCookies && !isSameSiteWithPage) {
        const allowed = await ctx.askConfirmation({
          kind: 'cookie_cross_site',
          toolName: 'http_request',
          title: `Send ${method === 'GET' ? 'a request' : `a ${method}`} to ${validatedUrl.url.host} using your login there?`,
          detail: '', // the card's "Target URL" line already shows the address once
          pageUrl: ctx.pageContext.url || undefined,
          targetUrl: validatedUrl.url.href
        });
        if (!allowed) {
          return {
            content: TOOL_DECLINED_MESSAGE,
            summary: TOOL_DECLINED_MESSAGE,
            isError: true,
            declined: true,
            touchedUrls: [validatedUrl.url.href]
          };
        }
      } else if (ctx.writeDecision !== 'go') {
        const pathPart = validatedUrl.url.pathname === '/' ? '' : validatedUrl.url.pathname;
        // Another site gets its own card: it says data goes there and shows what, with the address only once.
        const card = isSameSiteWithPage
          ? { kind: 'write' as const, detail: validatedUrl.url.href }
          : {
              kind: 'send_cross_site' as const,
              detail: '',
              argumentsPreview: await sendPreview(method, body, [ctx.pageContext.url, validatedUrl.url.href], ctx)
            };
        const allowed = await ctx.askConfirmation({
          ...card,
          toolName: 'http_request',
          title: `Send a ${method} request to ${validatedUrl.url.host}${pathPart}?`,
          pageUrl: ctx.pageContext.url || undefined,
          targetUrl: validatedUrl.url.href
        });
        if (!allowed) {
          return {
            content: TOOL_DECLINED_MESSAGE,
            summary: TOOL_DECLINED_MESSAGE,
            isError: true,
            declined: true,
            touchedUrls: [validatedUrl.url.href]
          };
        }
      }

      const knownSecrets = ctx.collectKnownSecrets();
      let response: Awaited<ReturnType<AgentHttpClient['send']>>;
      await ctx.noteStarted?.();
      try {
        response = await httpClient.send({
          url: validatedUrl.url.href,
          method,
          headers: headersValidation.headers,
          body,
          sendCookies,
          timeoutMs: timeoutSeconds * 1000,
          signal: ctx.signal,
          validateRedirect: nextUrl => {
            const blocked = blockedSiteOf([nextUrl.href], ctx.limits.siteRules);
            if (blocked !== undefined) {
              throw new Error(siteBlockedReason(blocked));
            }
            // A request that went ahead unasked as same-site must not be carried to another site (eval finding 3).
            // One that went ahead on a task grant stays on the granted site, and on https when granted over https.
            const offSite = ctx.grantedSite
              ? siteRuleKey(nextUrl.href) !== ctx.grantedSite || (ctx.grantedPlaintext === false && nextUrl.protocol !== 'https:')
              : isSameSiteWithPage && !sameSite(nextUrl, ctx.pageContext.url);
            if (ctx.writeDecision === 'go' && offSite) {
              throw new Error(`${REDIRECT_OFF_SITE_ERROR} (${nextUrl.host})`);
            }
          }
        });
      } catch (error: unknown) {
        try {
          const auditCookies = await collectAuditCookiesForUrls([ctx.pageContext.url, validatedUrl.url.href], ctx);
          await ctx.recordAudit(
            createFetchAuditEntry({
              taskId: ctx.taskId,
              tool: 'http_request',
              method,
              url: validatedUrl.url.href,
              isError: true,
              summary: error instanceof Error ? error.message : String(error),
              pageUrl: ctx.pageContext.url || undefined,
              secrets: knownSecrets,
              cookies: auditCookies.length > 0 ? auditCookies : undefined
            })
          );
        } catch {
          // Best-effort audit persistence must not obscure HTTP errors.
        }
        throw error;
      }

      try {
        const auditCookies = await collectAuditCookiesForUrls(
          [ctx.pageContext.url, validatedUrl.url.href, response.url, ...response.visitedUrls],
          ctx
        );
        await ctx.recordAudit(
          createFetchAuditEntry({
            taskId: ctx.taskId,
            tool: 'http_request',
            method,
            url: response.url || validatedUrl.url.href,
            status: response.status,
            isError: response.status >= 400,
            pageUrl: ctx.pageContext.url || undefined,
            secrets: knownSecrets,
            cookies: auditCookies.length > 0 ? auditCookies : undefined
          })
        );
      } catch {
        // Best-effort audit persistence must not fail completed HTTP requests.
      }

      if (response.isBinary) {
        const binaryDesc = `binary, ${response.byteLength} bytes, ${response.contentType}`;
        const resultObj: Record<string, unknown> = {
          body: binaryDesc,
          headers: response.headers,
          status: response.status,
          ...(response.truncated ? { truncated: true } : {}),
          ...(saveTo ? { note: 'Not saved: the workspace holds text files only.' } : {}),
          url: response.url
        };
        return {
          content: stableSerializeToolValue(resultObj),
          summary: `${response.status} ${method} ${validatedUrl.url.host} (binary)`,
          touchedUrls: response.visitedUrls
        };
      }

      const textBody = response.textBody ?? '';

      if (saveTo) {
        const scrubbedBody = await scrubForWorkspaceSave(textBody, response.visitedUrls, ctx);
        const written = await ctx.workspace.writeFile(saveTo, scrubbedBody, { mode: 'overwrite' });
        const headObj: Record<string, unknown> = {
          body_saved_to: written.path,
          headers: response.headers,
          status: response.status,
          ...(response.truncated ? { truncated: true } : {}),
          url: response.url
        };
        const notice = formatSavedOutputNotice(written.path, scrubbedBody, SAVE_TO_PREVIEW_LENGTH);
        return {
          content: `${stableSerializeToolValue(headObj)}\n\n${notice}`,
          summary: `${response.status} ${method} ${validatedUrl.url.host} (saved to ${written.path})`,
          savedPath: written.path,
          touchedUrls: response.visitedUrls
        };
      }

      const resultObj: Record<string, unknown> = {
        body: textBody,
        headers: response.headers,
        status: response.status,
        ...(response.truncated ? { truncated: true } : {}),
        url: response.url
      };

      return {
        content: stableSerializeToolValue(resultObj),
        summary: `${response.status} ${method} ${validatedUrl.url.host}`,
        touchedUrls: response.visitedUrls
      };
    }
  };

  const cookiesGetHandler: ToolHandler = {
    name: 'cookies_get',
    group: 'outside_page',
    surface: 'text',
    definition: requireBuiltInDefinition('cookies_get'),
    async execute(args, ctx) {
      const rawDomain = typeof args.domain === 'string' ? args.domain : '';
      const domain = rawDomain
        .trim()
        .toLowerCase()
        .replace(/^[./]+|[./]+$/g, '');
      if (!domain || hasInvalidDomainChar(domain) || domain.includes('..') || isSharedSuffix(domain)) {
        return {
          content:
            "Error: Invalid arguments for 'cookies_get': provide a valid domain name of one site, not a shared suffix such as co.uk.",
          summary: 'Invalid domain',
          isError: true
        };
      }
      const nameFilter = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined;

      const api = resolveChromeToolsApi(deps.chrome);
      let hasPermission = false;
      if (api?.permissions?.contains && typeof api.cookies?.getAll === 'function') {
        try {
          hasPermission = await api.permissions.contains({ permissions: ['cookies'] });
        } catch {
          hasPermission = false;
        }
      }
      if (!hasPermission || !api?.cookies?.getAll) {
        return {
          content:
            'Error: Browser cookie permission is not enabled. Turn on cookie access in Settings › Safety to grant the optional cookies permission.',
          summary: 'Cookie permission required',
          isError: true
        };
      }

      const allCookies = await api.cookies.getAll({ domain });
      const matching = allCookies.filter(
        c =>
          cookieDomainMatches(c.domain, domain)
          && (nameFilter === undefined || c.name === nameFilter)
          && blockedSiteOf([c.domain], ctx.limits.siteRules) === undefined
      );

      // Register observed cookie values immediately for task-wide redaction & TaskExport fail-closed scrubbing.
      if (matching.length > 0) {
        ctx.registerKnownCookies?.(matching.map(c => ({ name: c.name, value: c.value })));
      }

      const touchedUrls = [`https://${domain}/`];

      // ALWAYS confirm cookies_get, in both modes.
      const countWord = matching.length === 1 ? 'cookie' : 'cookies';
      const allowed = await ctx.askConfirmation({
        kind: 'cookies_get',
        toolName: 'cookies_get',
        title: `Read ${matching.length} ${countWord} for ${domain}?`,
        detail: nameFilter ? `${domain} (name: ${nameFilter})` : domain,
        pageUrl: ctx.pageContext.url || undefined
      });
      if (!allowed) {
        return {
          content: TOOL_DECLINED_MESSAGE,
          summary: TOOL_DECLINED_MESSAGE,
          isError: true,
          declined: true,
          touchedUrls
        };
      }

      const includeValues = ctx.limits.agentShareCookieValues === true;
      const shown = matching.slice(0, MAX_COOKIES_RETURNED).map(c => formatCookieRow(c, includeValues));
      const lines: string[] = [stableSerializeToolValue(shown)];
      if (matching.length > MAX_COOKIES_RETURNED) {
        lines.push(`${matching.length - MAX_COOKIES_RETURNED} more cookies not shown (limit ${MAX_COOKIES_RETURNED}).`);
      }
      if (!includeValues && matching.length > 0) {
        lines.push('Cookie values are hidden (Settings › Agent › Give cookie values to the model is off).');
      }

      return {
        content: lines.join('\n'),
        summary: `${shown.length} ${shown.length === 1 ? 'cookie' : 'cookies'} for ${domain}`,
        touchedUrls
      };
    }
  };

  return {
    id: 'outside_page',
    handlers: [navigateHandler, reloadPageHandler, tabsHandler, httpRequestHandler, cookiesGetHandler]
  };
}
