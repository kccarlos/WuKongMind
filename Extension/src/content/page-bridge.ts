// Thin ISOLATED-world entrypoint (ZERO runtime exports so Vite emits pure anonymous IIFE with no window._ clobber).

import { installPageBridge } from './page-bridge-core';

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && typeof chrome.runtime?.onMessage?.addListener === 'function') {
  installPageBridge(document);
}
