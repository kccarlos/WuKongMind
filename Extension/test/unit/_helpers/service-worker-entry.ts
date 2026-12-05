import * as meriyah from 'meriyah';
import { vi } from 'vitest';
import { BACKGROUND_CORE_SCRIPT, JS_PARSER_SCRIPT } from '@/background/installed-scripts';

/**
 * Evaluates src/background/service-worker.ts the way Chrome does: `chrome`, the worker's own `serviceWorker.state`
 * and `importScripts` are globals, and importScripts runs the real background core / parser modules. Call
 * vi.unstubAllGlobals() and vi.resetModules() afterwards.
 */
export async function bootServiceWorkerEntry(fakeChrome: unknown, state: 'parsed' | 'activated' = 'activated') {
  vi.resetModules();
  const { initBackground } = await import('@/background/background');
  const imported: string[] = [];
  vi.stubGlobal('chrome', fakeChrome);
  vi.stubGlobal('serviceWorker', { state });
  vi.stubGlobal('importScripts', (...urls: string[]) => {
    for (const url of urls) {
      imported.push(url);
      if (url === BACKGROUND_CORE_SCRIPT.url) {
        vi.stubGlobal(BACKGROUND_CORE_SCRIPT.global, { initBackground });
      } else if (url === JS_PARSER_SCRIPT.url) {
        vi.stubGlobal(JS_PARSER_SCRIPT.global, { parseModule: meriyah.parseModule, parseScript: meriyah.parseScript });
      } else {
        throw new Error(`Failed to execute 'importScripts': ${url} failed to load.`);
      }
    }
  });
  await import('@/background/service-worker');
  return { imported };
}
