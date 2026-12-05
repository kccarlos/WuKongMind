// Classic service-worker scripts loaded on demand, synchronously, with importScripts().
// Chrome forbids import() in service workers, and importScripts() of a URL the worker did not import while it was
// first evaluated fails. So the entry imports every on-demand script once while the worker is installed or updated
// (its own state is then 'parsed'); Chrome keeps them with the installed worker, and later wakes import each one from
// that cache only when a handler first needs it. A wake that needs none of them parses only the small entry.
// installed-scripts.json is the one list of these scripts: vite.config.ts builds each `source`, and
// tools/package-zip.mjs requires each `url` in the package. A script missing at install would fail the worker.
// Layer: background (zero DOM, zero .then() chains).

import INSTALLED_SCRIPT_LIST from './installed-scripts.json';

export interface InstalledScript {
  /** Source entry vite.config.ts builds as a classic IIFE. */
  readonly source: string;
  /** Path inside the extension package. */
  readonly url: string;
  /** The global the script assigns its API to when it runs. */
  readonly global: string;
}

export const INSTALLED_SCRIPTS: readonly InstalledScript[] = INSTALLED_SCRIPT_LIST;

function installedScript(global: string): InstalledScript {
  const script = INSTALLED_SCRIPTS.find(entry => entry.global === global);
  if (!script) {
    throw new Error(`WukongMind: installed-scripts.json lists no ${global}.`);
  }
  return script;
}

export const BACKGROUND_CORE_SCRIPT = installedScript('wukongBackgroundCore');
export const JS_PARSER_SCRIPT = installedScript('wukongJsParser');

export interface WorkerScopeLike {
  readonly serviceWorker?: { readonly state?: string };
  readonly importScripts?: (...urls: string[]) => void;
}

const scope = (): WorkerScopeLike & Record<string, unknown> => globalThis as unknown as WorkerScopeLike & Record<string, unknown>;

/** True while the worker is evaluated for an install or update: the only time a new script may be imported. */
export function isFirstEvaluation(workerScope: WorkerScopeLike = scope()): boolean {
  return workerScope.serviceWorker?.state !== 'activated';
}

/**
 * Call at the entry's top level: on install and update, imports every on-demand script so later wakes may. Never
 * throws, so the listeners still register; a script that failed here fails its own loads later (per event).
 */
export function installScripts(workerScope: WorkerScopeLike = scope()): void {
  if (!isFirstEvaluation(workerScope) || typeof workerScope.importScripts !== 'function') {
    return;
  }
  for (const script of INSTALLED_SCRIPTS) {
    try {
      if ((workerScope as Record<string, unknown>)[script.global] === undefined) {
        workerScope.importScripts(script.url);
      }
    } catch (error: unknown) {
      console.error(`WukongMind: could not install ${script.url}`, error);
    }
  }
}

/** Runs the script on first use (synchronously) and returns its API. Throws when the script cannot be loaded. */
export function loadInstalledScript<T>(script: InstalledScript): T {
  const workerScope = scope();
  if (workerScope[script.global] === undefined) {
    if (typeof workerScope.importScripts !== 'function') {
      throw new Error(`WukongMind: ${script.url} can only be loaded in the service worker.`);
    }
    workerScope.importScripts(script.url);
  }
  const api = workerScope[script.global];
  if (api === undefined) {
    throw new Error(`WukongMind: ${script.url} did not define ${script.global}.`);
  }
  return api as T;
}
