// On-demand service-worker script (see installed-scripts.ts): everything behind the event listeners.
// service-worker.ts loads it the first time an event needs a handler.
// Layer: background (zero DOM, zero .then() chains).

import { type BackgroundController, type BackgroundDeps, initBackground } from './background';
import { BACKGROUND_CORE_SCRIPT } from './installed-scripts';

export interface BackgroundCoreApi {
  readonly initBackground: (deps?: BackgroundDeps) => BackgroundController;
}

(globalThis as Record<string, unknown>)[BACKGROUND_CORE_SCRIPT.global] = { initBackground } satisfies BackgroundCoreApi;
