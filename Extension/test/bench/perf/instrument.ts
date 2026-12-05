// Perf bench (test-only): a copy of dist/ whose service-worker script (manifest background.service_worker) counts
// what reaches the service worker. Production code in src/ is untouched; only the bench's temporary copy gets the
// counters.
//
// The prelude runs before the worker script (one classic IIFE, no imports; it loads the background core later with
// importScripts, inside the same global scope), so it can:
// - wrap addListener on every chrome.* event (two levels deep, e.g. tabs.onUpdated, storage.local.onChanged), counting
//   each call of an extension listener by event name;
// - add its own runtime.onMessage listener first, counting each message once by sender (content script, side panel,
//   other extension page) and action, and returning nothing, so replies are unaffected;
// - note when the script started (performance.now() is measured from the worker's start, so this covers starting the
//   worker, fetching and compiling the script), and the epilogue notes how long the top-level evaluation took.
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The worker script Chrome evaluates on every wake, as dist/manifest.json names it. */
export function workerScriptPath(distDir: string): string {
  const manifest = JSON.parse(readFileSync(join(distDir, 'manifest.json'), 'utf8')) as { background?: { service_worker?: unknown } };
  const path = manifest.background?.service_worker;
  if (typeof path !== 'string' || path === '') {
    throw new Error(`${join(distDir, 'manifest.json')} names no background.service_worker.`);
  }
  return path;
}

/** What the instrumented worker exposes as globalThis.__wkPerf.snapshot(). */
export interface WorkerCounters {
  readonly scriptStartMs: number;
  readonly topLevelEvalMs: number | null;
  readonly listenerCalls: Readonly<Record<string, number>>;
  readonly messages: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

const PRELUDE = `;(() => {
  const g = globalThis;
  const state = { scriptStartMs: performance.now(), topLevelEvalMs: null, listenerCalls: {}, messages: {} };
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const isEvent = v => v && typeof v === 'object' && typeof v.addListener === 'function' && typeof v.removeListener === 'function';
  const wrap = (name, ev) => {
    const add = ev.addListener, remove = ev.removeListener, has = ev.hasListener;
    const wrapped = new WeakMap();
    ev.addListener = function (fn, ...rest) {
      if (typeof fn !== 'function') return add.call(this, fn, ...rest);
      let w = wrapped.get(fn);
      if (!w) {
        w = function (...args) { bump(state.listenerCalls, name); return fn.apply(this, args); };
        wrapped.set(fn, w);
      }
      return add.call(this, w, ...rest);
    };
    ev.removeListener = function (fn, ...rest) { return remove.call(this, wrapped.get(fn) || fn, ...rest); };
    if (typeof has === 'function') ev.hasListener = function (fn) { return has.call(this, wrapped.get(fn) || fn); };
  };
  const visit = (prefix, obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 2) return;
    for (const key of Object.keys(obj)) {
      let v;
      try { v = obj[key]; } catch { continue; }
      if (isEvent(v)) wrap(prefix + key, v);
      else if (v && typeof v === 'object' && depth < 2) visit(prefix + key + '.', v, depth + 1);
    }
  };
  if (typeof chrome === 'object' && chrome) {
    try {
      chrome.runtime.onMessage.addListener((message, sender) => {
        const url = (sender && sender.url) || '';
        const from = url.startsWith('chrome-extension://') ? (url.includes('/sidepanel/') ? 'sidepanel' : 'extension') : sender && sender.tab ? 'content' : 'other';
        const action = message && typeof message === 'object' && typeof message.action === 'string' ? message.action : message && typeof message === 'object' && typeof message.type === 'string' ? 'type:' + message.type : '(other)';
        state.messages[from] = state.messages[from] || {};
        bump(state.messages[from], action);
        return undefined;
      });
    } catch {}
    visit('', chrome, 1);
  }
  g.__wkPerf = {
    snapshot: () => JSON.parse(JSON.stringify(state)),
    markEvalEnd: now => { state.topLevelEvalMs = Math.round((now - state.scriptStartMs) * 100) / 100; },
    reset: () => { state.listenerCalls = {}; state.messages = {}; }
  };
})();
`;

// Runs after the bundle's top level (a classic script: synchronous), marking the end of its evaluation.
const EPILOGUE = `
;(() => { const p = globalThis.__wkPerf; if (p) p.markEvalEnd(performance.now()); })();
`;

export interface InstrumentedDist {
  readonly dir: string;
  readonly backgroundBytes: number;
  cleanup(): void;
}

export function instrumentDist(sourceDist: string): InstrumentedDist {
  const worker = workerScriptPath(sourceDist);
  const backgroundBytes = statSync(join(sourceDist, worker)).size;
  const dir = mkdtempSync(join(tmpdir(), 'wk-perf-dist-'));
  cpSync(sourceDist, dir, { recursive: true });
  const code = readFileSync(join(dir, worker), 'utf8');
  writeFileSync(join(dir, worker), `${PRELUDE}${code}${EPILOGUE}`, 'utf8');
  return {
    dir,
    backgroundBytes,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}
