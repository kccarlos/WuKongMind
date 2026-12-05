import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import webExtension from 'vite-plugin-web-extension';
import installedScripts from './src/background/installed-scripts.json' with { type: 'json' };

// The background core gets `meriyah` through js-parser-on-demand.ts, which loads the parser (built separately as
// js-parser.js) on first use; see src/background/installed-scripts.ts. Only js-parser.ts bundles the real package.
function jsParserOnDemand(): Plugin {
  return {
    name: 'wukong-js-parser-on-demand',
    apply: 'build',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === 'meriyah' && importer && !importer.endsWith('/src/background/js-parser.ts')) {
        return resolve(import.meta.dirname, 'src/background/js-parser-on-demand.ts');
      }
      return null;
    }
  };
}

export default defineConfig(({ mode }) => ({
  define: {
    'import.meta.env.DEV': JSON.stringify(mode === 'development')
  },
  plugins: [
    jsParserOnDemand(),
    webExtension({
      manifest: './manifest.json',
      // manifest.json declares src/background/service-worker.ts, src/sidepanel/sidepanel.html,
      // and src/settings/settings.html. additionalInputs covers non-manifest pages and
      // standalone scripts (AudioWorklet emits as a single-file IIFE under MV3 CSP). Each script builds as its own
      // classic IIFE; the service worker imports background-core.js and js-parser.js on demand (installed-scripts.ts).
      // Dynamic content scripts (src/content/*.ts) are appended here in M2/M4.
      additionalInputs: [
        'src/onboarding/onboarding.html',
        'src/permissions/mic-permission.html',
        ...installedScripts.map(script => script.source),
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
    // Production builds are minified (plain Oxc minification: whitespace, syntax and local-name
    // mangling, no obfuscation) so the service worker parses fast on every MV3 cold start.
    // `pnpm dev` (development mode) stays unminified for debugging.
    minify: mode !== 'development',
    // CSS stays unminified: it is small, and minifiers rewrite design-token values (`180ms` -> `.18s`)
    // that pages and tests read back through getComputedStyle.
    cssMinify: false,
    sourcemap: false
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src')
    }
  }
}));
