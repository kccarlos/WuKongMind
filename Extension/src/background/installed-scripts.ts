// Classic service-worker scripts loaded on demand, synchronously, with importScripts().
// Chrome forbids import() in service workers, and importScripts() of a URL the worker did not import while it was
// first evaluated fails. So the entry imports every on-demand script once while the worker is installed or updated
// (its own state is then 'parsed'); Chrome keeps them with the installed worker, and later wakes import each one from
// that cache only when a handler first needs it. A wake that needs none of them parses only the small entry.
// Layer: background (zero DOM, zero .then() chains).

export interface InstalledScript {
  /** Path inside the extension package, as built by vite.config.ts. */
  readonly url: string;
  /** The global the script assigns its API to when it runs. */
  readonly global: string;
}

export const BACKGROUND_CORE_SCRIPT: InstalledScript = { url: '/src/background/background-core.js', global: 'wukongBackgroundCore' };
export const JS_PARSER_SCRIPT: InstalledScript = { url: '/src/background/js-parser.js', global: 'wukongJsParser' };
export const INSTALLED_SCRIPTS: readonly InstalledScript[] = [BACKGROUND_CORE_SCRIPT, JS_PARSER_SCRIPT];

export interface WorkerScopeLike {
  readonly serviceWorker?: { readonly state?: string };
  readonly importScripts?: (...urls: string[]) => void;
}

const scope = (): WorkerScopeLike & Record<string, unknown> => globalThis as unknown as WorkerScopeLike & Record<string, unknown>;

/** True while the worker is evaluated for an install or update: the only time a new script may be imported. */
export function isFirstEvaluation(workerScope: WorkerScopeLike = scope()): boolean {
  return workerScope.serviceWorker?.state !== 'activated';
}

/** Call at the entry's top level: on install and update, imports every on-demand script so later wakes may. */
export function installScripts(workerScope: WorkerScopeLike = scope()): void {
  if (!isFirstEvaluation(workerScope) || typeof workerScope.importScripts !== 'function') {
    return;
  }
  for (const script of INSTALLED_SCRIPTS) {
    if ((workerScope as Record<string, unknown>)[script.global] === undefined) {
      workerScope.importScripts(script.url);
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
