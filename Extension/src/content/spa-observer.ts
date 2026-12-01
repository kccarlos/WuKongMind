// Thin ISOLATED-world entrypoint (ZERO runtime exports so Vite emits pure anonymous IIFE with no window._ clobber).

import { installSpaObserver } from './spa-observer-core';

if (typeof window !== 'undefined' && typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
  installSpaObserver(window);
}
