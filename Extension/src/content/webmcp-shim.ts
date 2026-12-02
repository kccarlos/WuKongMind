// Thin MAIN & USER_SCRIPT document_start entrypoint (ZERO runtime exports so Vite emits a pure anonymous IIFE with zero window._ clobber).

import { installWebMcpShim } from './webmcp-shim-core';

if (typeof globalThis !== 'undefined') {
  installWebMcpShim(globalThis as unknown as Parameters<typeof installWebMcpShim>[0]);
}
