// Per-call nonce RPC bridge and safe async IIFE wrapper for `run_js` (`chrome.userScripts.execute`).
// Layer: background (zero DOM globals, zero .then() chains).

import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { createFetchAuditEntry } from '@/shared/safety/audit';
import type { KnownCookie } from '@/shared/tools/untrusted-content';
import { redactCookieValues, redactSecrets } from '@/shared/tools/untrusted-content';
import type { AuditLogEntry, SiteRule } from '@/shared/types';
import type { AgentHttpClient } from './http-client';

/**
 * Prefix of the isolated run_js USER_SCRIPT worlds (non-underscore worldId per Chrome 138+ `chrome.userScripts`).
 * Each page origin gets its own world, `wk-agent-runjs-<hash of origin>`, so a world's CSP never changes.
 */
export const RUN_JS_WORLD_ID_PREFIX = 'wk-agent-runjs';
/** World for pages without an http(s) origin (file:, data:, about:blank …): no network connections at all. */
export const RUN_JS_OPAQUE_WORLD_ID = `${RUN_JS_WORLD_ID_PREFIX}-opaque`;
/**
 * Most run_js worlds kept configured at once. Chrome allows 100 configured worlds per extension, shared with saved
 * user scripts (one world each), so idle run_js worlds are reset beyond this.
 */
export const RUN_JS_MAX_ORIGIN_WORLDS = 8;
export const RUN_JS_RPC_TYPE = 'wukong_runjs_rpc';

const RUN_JS_WORLD_CSP_BASE = "script-src 'self' 'unsafe-inline' 'unsafe-eval'; object-src 'none'";

/**
 * CSP for the isolated run_js USER_SCRIPT world of a page. `connect-src <page origin>` lets code there call the
 * site's own APIs (learning a site reader probes them), while connections anywhere else (fetch, XHR, WebSocket,
 * EventSource, sendBeacon) are refused, so page-injected instructions can't turn run_js into a silent exfiltration
 * channel to another server; cross-origin requests go through `wukong.fetch`, which is relayed over extension
 * messaging to the service worker and keeps its same-site / Confirm-before-writes rules.
 * Chromium behavior this relies on (checked in Chromium with chrome.userScripts):
 * - `'self'` in a USER_SCRIPT world CSP is not the page origin (same-origin fetches are refused), so the origin is
 *   spelled out.
 * - Changing an existing world's CSP does not reliably reach documents that already used that world, hence one
 *   world per origin whose CSP never changes.
 * - No `default-src`: in this world it also blocks images and style attributes the code adds to the page.
 * Images, frames, form posts, navigation and the page's own origin can still carry data out, so run_js also asks
 * first when a task has read another site (see the run_js gate in in-page-tools).
 */
export function buildRunJsWorldCsp(pageUrl: string): string {
  const origin = httpOriginOf(pageUrl);
  return `${RUN_JS_WORLD_CSP_BASE}; connect-src ${origin ?? "'none'"}`;
}

/** The run_js world for a page: one per http(s) origin, one shared world (no connections) for everything else. */
export async function runJsWorldIdFor(pageUrl: string): Promise<string> {
  const origin = httpOriginOf(pageUrl);
  if (!origin) {
    return RUN_JS_OPAQUE_WORLD_ID;
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(origin)));
  const hex = Array.from(digest.slice(0, 12), byte => byte.toString(16).padStart(2, '0')).join('');
  return `${RUN_JS_WORLD_ID_PREFIX}-${hex}`;
}

function httpOriginOf(pageUrl: string): string | null {
  try {
    const parsed = new URL(pageUrl);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
      return null;
    }
    // URL.origin is scheme://host[:port] with a punycode host: no spaces, quotes or semicolons to escape.
    return parsed.origin;
  } catch {
    return null;
  }
}

export interface RunJsWorldUserScriptsApi {
  configureWorld?: (properties: { worldId?: string; messaging?: boolean; csp?: string }) => Promise<void>;
  getWorldConfigurations?: () => Promise<Array<{ worldId?: string }>>;
  resetWorldConfiguration?: (worldId?: string) => Promise<void>;
}

const CSP_ERROR_PATTERN = /EvalError|Load failed|Content Security Policy|unsafe-eval|CSP/i;

export interface RunJsBridgeSession {
  readonly token: string;
  readonly tabId: number;
  readonly taskId: string;
  readonly pageUrl: string;
  readonly confirmBeforeWrites: boolean;
  readonly siteRules?: Readonly<Record<string, SiteRule>>;
  readonly shareCookieValues: boolean;
  readonly workspace: WorkspaceStore;
  readonly httpClient: AgentHttpClient;
  readonly recordAudit: (entry: AuditLogEntry) => Promise<void>;
  readonly collectKnownSecrets: () => readonly string[];
  readonly collectKnownCookies: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  readonly signal: AbortSignal;
  readonly touchedUrls: string[];
}

interface RunJsRpcMessage {
  type: typeof RUN_JS_RPC_TYPE;
  token: string;
  method: 'files.write' | 'files.append' | 'fetch';
  args: unknown[];
}

export function isPageWorldCspError(message: string, environment: 'isolated' | 'page'): boolean {
  return environment === 'page' && CSP_ERROR_PATTERN.test(message);
}

export function hasInvalidUtf8Content(text: string): boolean {
  if (text.includes('\0')) {
    return true;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps agent-supplied JS body in an async IIFE with console capture, safe JSON serialization,
 * and optional per-call nonce RPC `wukong.files` / `wukong.fetch` bridge (isolated world only).
 * Always places a newline after `${code}` so trailing `//` comments cannot comment out the closing brace.
 */
export function buildRunJsWrapper(code: string, options: { token?: string } = {}): string {
  const tokenLiteral = options.token ? JSON.stringify(options.token) : 'null';
  const rpcTypeLiteral = JSON.stringify(RUN_JS_RPC_TYPE);

  return `(async () => {
  const __wkLogs = [];
  const __wkMaxLogs = 200;
  const __wkMaxLine = 2000;
  const __wkFmt = (arg) => {
    try {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return arg.stack || arg.message || String(arg);
      return JSON.stringify(arg);
    } catch {
      try { return String(arg); } catch { return '[Unserializable]'; }
    }
  };
  const __wkOrigConsole = typeof console === 'object' && console ? {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug
  } : null;
  const __wkPush = (level, args) => {
    if (__wkLogs.length >= __wkMaxLogs) return;
    const line = '[' + level + '] ' + Array.prototype.map.call(args, __wkFmt).join(' ');
    __wkLogs.push(line.length > __wkMaxLine ? line.slice(0, __wkMaxLine) + '…' : line);
  };
  if (__wkOrigConsole) {
    for (const __wkLv of ['log', 'info', 'warn', 'error', 'debug']) {
      try {
        console[__wkLv] = function(...args) {
          __wkPush(__wkLv, args);
          if (typeof __wkOrigConsole[__wkLv] === 'function') {
            return __wkOrigConsole[__wkLv].apply(console, args);
          }
        };
      } catch {
        // Ignore non-writable console properties.
      }
    }
  }
  const __wkToken = ${tokenLiteral};
  const __wkCallRpc = async (method, args) => {
    if (!__wkToken || typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
      throw new Error('wukong bridge is unavailable in this execution environment.');
    }
    const resp = await chrome.runtime.sendMessage({ type: ${rpcTypeLiteral}, token: __wkToken, method, args });
    if (!resp || resp.ok !== true) {
      throw new Error((resp && resp.error) || 'wukong bridge call failed.');
    }
    return resp.data;
  };
  const wukong = __wkToken ? Object.freeze({
    files: Object.freeze({
      write: (path, text) => __wkCallRpc('files.write', [path, text]),
      append: (path, text) => __wkCallRpc('files.append', [path, text])
    }),
    fetch: (url) => __wkCallRpc('fetch', [url])
  }) : undefined;
  try {
    const __wkValue = await (async (wukong) => {
${code}
    })(wukong);
    const __wkIsString = typeof __wkValue === 'string';
    let __wkValueJson = 'undefined';
    if (__wkValue !== undefined) {
      try {
        const serialized = JSON.stringify(__wkValue);
        __wkValueJson = serialized === undefined ? String(__wkValue) : serialized;
      } catch {
        __wkValueJson = String(__wkValue);
      }
    }
    return { ok: true, isString: __wkIsString, valueJson: __wkValueJson, consoleLines: __wkLogs };
  } catch (err) {
    const msg = err instanceof Error ? (err.name ? err.name + ': ' + err.message : err.message) : String(err);
    return { ok: false, error: msg, consoleLines: __wkLogs };
  } finally {
    if (__wkOrigConsole) {
      for (const __wkLv of ['log', 'info', 'warn', 'error', 'debug']) {
        try {
          console[__wkLv] = __wkOrigConsole[__wkLv];
        } catch {
          // Ignore restore errors.
        }
      }
    }
  }
})();`;
}

function isRunJsRpcMessage(value: unknown): value is RunJsRpcMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    rec.type === RUN_JS_RPC_TYPE
    && typeof rec.token === 'string'
    && rec.token.length > 0
    && (rec.method === 'files.write' || rec.method === 'files.append' || rec.method === 'fetch')
    && Array.isArray(rec.args)
  );
}

export class RunJsBridge {
  private readonly sessions = new Map<string, RunJsBridgeSession>();
  /** run_js worlds with an execution in flight (worldId → count); never reset while in use. */
  private readonly worldsInUse = new Map<string, number>();

  /**
   * Configures the page's run_js world (its own origin as the only connect-src) and marks it in use until `release`.
   * Resets other idle run_js worlds once more than RUN_JS_MAX_ORIGIN_WORLDS would be configured.
   */
  async acquireWorld(userScripts: RunJsWorldUserScriptsApi, pageUrl: string): Promise<{ worldId: string; release: () => void }> {
    const worldId = await runJsWorldIdFor(pageUrl);
    this.worldsInUse.set(worldId, (this.worldsInUse.get(worldId) ?? 0) + 1);
    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      const count = (this.worldsInUse.get(worldId) ?? 1) - 1;
      if (count <= 0) {
        this.worldsInUse.delete(worldId);
      } else {
        this.worldsInUse.set(worldId, count);
      }
    };
    try {
      await this.pruneIdleWorlds(userScripts, worldId);
      if (typeof userScripts.configureWorld === 'function') {
        await userScripts.configureWorld({ worldId, messaging: true, csp: buildRunJsWorldCsp(pageUrl) });
      }
    } catch (error: unknown) {
      release();
      throw error;
    }
    return { worldId, release };
  }

  private async pruneIdleWorlds(userScripts: RunJsWorldUserScriptsApi, keepWorldId: string): Promise<void> {
    if (typeof userScripts.getWorldConfigurations !== 'function' || typeof userScripts.resetWorldConfiguration !== 'function') {
      return;
    }
    let configured: Array<{ worldId?: string }>;
    try {
      configured = await userScripts.getWorldConfigurations();
    } catch {
      return;
    }
    const others = configured
      .map(world => world.worldId ?? '')
      .filter(id => (id === RUN_JS_WORLD_ID_PREFIX || id.startsWith(`${RUN_JS_WORLD_ID_PREFIX}-`)) && id !== keepWorldId);
    // Leave room for keepWorldId itself.
    let excess = others.length + 1 - RUN_JS_MAX_ORIGIN_WORLDS;
    for (const id of others) {
      if (excess <= 0) {
        break;
      }
      if (this.worldsInUse.has(id)) {
        continue;
      }
      try {
        await userScripts.resetWorldConfiguration(id);
        excess -= 1;
      } catch {
        // A world that can't be reset keeps its slot.
      }
    }
  }

  createSession(input: Omit<RunJsBridgeSession, 'token' | 'touchedUrls'>): RunJsBridgeSession {
    const token = crypto.randomUUID();
    const session: RunJsBridgeSession = {
      ...input,
      token,
      touchedUrls: []
    };
    this.sessions.set(token, session);
    return session;
  }

  disposeSession(token: string): void {
    this.sessions.delete(token);
  }

  hasSession(token: string): boolean {
    return this.sessions.has(token);
  }

  async dispatchRpc(message: RunJsRpcMessage, senderTabId?: number): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
    const session = this.sessions.get(message.token);
    if (!session) {
      return { ok: false, error: 'Invalid or expired run_js bridge session.' };
    }
    if (senderTabId === undefined || senderTabId !== session.tabId) {
      return { ok: false, error: 'Bridge call rejected: tab mismatch.' };
    }
    if (session.signal.aborted) {
      return { ok: false, error: 'Run was stopped.' };
    }

    try {
      if (message.method === 'files.write' || message.method === 'files.append') {
        const rawPath = message.args[0];
        const rawText = message.args[1];
        if (typeof rawPath !== 'string' || typeof rawText !== 'string') {
          return { ok: false, error: `${message.method} requires (path: string, text: string).` };
        }
        if (hasInvalidUtf8Content(rawText)) {
          return { ok: false, error: 'Workspace files must contain valid UTF-8 text without NUL bytes.' };
        }
        const secrets = session.collectKnownSecrets();
        let scrubbed = redactSecrets(rawText, secrets, { scrubPatterns: true });
        if (!session.shareCookieValues) {
          const hosts = new Set<string>();
          for (const candidateUrl of [session.pageUrl, ...session.touchedUrls]) {
            if (!candidateUrl) {
              continue;
            }
            try {
              const parsed = new URL(candidateUrl);
              if (parsed.hostname) {
                hosts.add(parsed.hostname.toLowerCase());
              }
            } catch {
              // Ignore invalid URL.
            }
          }
          const cookies = await session.collectKnownCookies([...hosts]);
          if (cookies.length > 0) {
            scrubbed = redactCookieValues(scrubbed, cookies, false);
          }
        }
        const written = await session.workspace.writeFile(rawPath, scrubbed, {
          mode: message.method === 'files.append' ? 'append' : 'overwrite'
        });
        return {
          ok: true,
          data: {
            path: written.path,
            bytesWritten: written.bytesWritten,
            size: written.size
          }
        };
      }

      if (message.method === 'fetch') {
        const rawUrl = message.args[0];
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
          return { ok: false, error: 'wukong.fetch requires a non-empty http or https URL.' };
        }
        const result = await session.httpClient.scriptFetch(rawUrl, {
          pageUrl: session.pageUrl,
          confirmBeforeWrites: session.confirmBeforeWrites,
          siteRules: session.siteRules,
          signal: session.signal
        });
        for (const visited of result.visitedUrls) {
          if (!session.touchedUrls.includes(visited)) {
            session.touchedUrls.push(visited);
          }
        }
        try {
          const auditHosts = new Set<string>();
          for (const candidateUrl of [session.pageUrl, result.url, ...result.visitedUrls]) {
            if (!candidateUrl) {
              continue;
            }
            try {
              const parsed = new URL(candidateUrl);
              if (parsed.hostname) {
                auditHosts.add(parsed.hostname.toLowerCase());
              }
            } catch {
              // Ignore invalid URL.
            }
          }
          let auditCookies: readonly KnownCookie[] = [];
          try {
            auditCookies = await session.collectKnownCookies([...auditHosts]);
          } catch {
            auditCookies = [];
          }
          await session.recordAudit(
            createFetchAuditEntry({
              taskId: session.taskId,
              url: result.url,
              pageUrl: session.pageUrl || undefined,
              secrets: session.collectKnownSecrets(),
              cookies: auditCookies.length > 0 ? auditCookies : undefined
            })
          );
        } catch {
          // Audit failure must never break wukong.fetch.
        }
        return {
          ok: true,
          data: {
            status: result.status,
            url: result.url,
            body: result.body,
            truncated: result.truncated
          }
        };
      }

      return { ok: false, error: `Unsupported bridge method '${String(message.method)}'.` };
    } catch (error: unknown) {
      const secrets = session.collectKnownSecrets();
      const rawMessage = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: redactSecrets(rawMessage, secrets, { scrubPatterns: true })
      };
    }
  }

  /**
   * Synchronous `chrome.runtime.onUserScriptMessage` listener adapter.
   * Returns `false` synchronously for non-`run_js` messages (leaving `gm_rpc` untouched for M4).
   */
  handleUserScriptMessage = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ): boolean | undefined => {
    if (!isRunJsRpcMessage(message)) {
      return false;
    }
    const senderTabId = sender?.tab?.id;
    void (async () => {
      const response = await this.dispatchRpc(message, senderTabId);
      sendResponse(response);
    })();
    return true;
  };
}
