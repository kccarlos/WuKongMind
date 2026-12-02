import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import webExtension from 'vite-plugin-web-extension';

export default defineConfig(({ mode }) => ({
  define: {
    'import.meta.env.DEV': JSON.stringify(mode === 'development')
  },
  plugins: [
    webExtension({
      manifest: './manifest.json',
      // manifest.json declares src/background/background.ts, src/sidepanel/sidepanel.html,
      // and src/settings/settings.html. additionalInputs covers non-manifest pages and
      // standalone scripts (AudioWorklet emits as a single-file IIFE under MV3 CSP).
      // Dynamic content scripts (src/content/*.ts) are appended here in M2/M4.
      additionalInputs: [
        'src/onboarding/onboarding.html',
        'src/permissions/mic-permission.html',
        'src/worklets/pcm-capture-worklet.ts',
        'src/content/page-bridge.ts',
        'src/content/network-hook.ts',
        'src/content/spa-observer.ts',
        'src/content/webmcp-shim.ts'
      ],
      // web-ext-run is stubbed (tools/stubs/web-ext-run); never launch a browser.
      disableAutoLaunch: true,
      // Keep builds offline/deterministic; test/unit/manifest-contract.test.ts enforces MV3 rules.
      skipManifestValidation: true
    })
  ],
  build: {
    outDir: 'dist',
    target: 'esnext',
    // Unminified output for Chrome Web Store review transparency.
    minify: false,
    sourcemap: false
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src')
    }
  }
}));
