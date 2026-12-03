// Per-call nonce RPC bridge and safe async IIFE wrapper for `run_js` (`chrome.userScripts.execute`).
// Layer: background (zero DOM globals, zero .then() chains).

import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { createFetchAuditEntry } from '@/shared/safety/audit';
import type { KnownCookie } from '@/shared/tools/untrusted-content';
import { redactCookieValues, redactSecrets } from '@/shared/tools/untrusted-content';
import type { AuditLogEntry } from '@/shared/types';
import type { AgentHttpClient } from './http-client';

/** Non-underscore worldId per Chrome 138+ `chrome.userScripts` constraint. */
export const RUN_JS_WORLD_ID = 'wk-agent-runjs';
export const RUN_JS_RPC_TYPE = 'wukong_runjs_rpc';

/**
 * CSP for the isolated run_js USER_SCRIPT world. `connect-src 'none'` stops code there from opening network
 * connections of its own (fetch, XHR, WebSocket, EventSource, sendBeacon), so page-injected instructions can't turn
 * run_js into a silent exfiltration channel; network access goes through `wukong.fetch`, which is relayed over
 * extension messaging to the service worker and keeps its same-site / Confirm-before-writes rules.
 * Deliberately no `default-src`: in this world it also blocks images and style attributes the code adds to the page
 * (verified in Chromium), which breaks ordinary page edits. Images, frames, form posts and navigation can still carry
 * data out, so run_js also asks first when a task has read another site (see the agent loop's run_js gate).
 */
export const RUN_JS_WORLD_CSP = "script-src 'self' 'unsafe-inline' 'unsafe-eval'; object-src 'none'; connect-src 'none'";

const CSP_ERROR_PATTERN = /EvalError|Load failed|Content Security Policy|unsafe-eval|CSP/i;

export interface RunJsBridgeSession {
  readonly token: string;
  readonly tabId: number;
  readonly taskId: string;
  readonly pageUrl: string;
  readonly confirmBeforeWrites: boolean;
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
