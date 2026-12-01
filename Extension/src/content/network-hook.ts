// Thin MAIN-world document_start entrypoint (ZERO runtime exports so Vite emits pure anonymous IIFE with no window._ clobber).

import { installNetworkHook } from './network-hook-core';

if (typeof window !== 'undefined') {
  installNetworkHook(window);
}
