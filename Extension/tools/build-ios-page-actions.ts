#!/usr/bin/env node
// Builds src/content/ios-page-actions.ts into WukongMind/PageActions/page-actions.js, the script the iPhone app ships.
// The file is committed, so building the app needs no Node; test/unit/ios-page-actions.test.ts fails when it is older
// than its sources. Not minified: a reviewer can read what the app runs in pages.
//
// Usage: pnpm build:ios-page-actions

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { build, type Rolldown } from 'vite';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..');
export const OUTPUT = resolve(EXTENSION_ROOT, '../WukongMind/PageActions/page-actions.js');
const ENTRY = '\0ios-page-actions';

/** The built script as text. */
export async function buildPageActions(): Promise<string> {
  const result = (await build({
    configFile: false,
    root: EXTENSION_ROOT,
    logLevel: 'error',
    resolve: { alias: { '@': resolve(EXTENSION_ROOT, 'src') } },
    plugins: [
      {
        name: 'ios-page-actions-entry',
        resolveId: id => (id === ENTRY ? ENTRY : null),
        load: id =>
          id === ENTRY
            ? `import { install } from ${JSON.stringify(resolve(EXTENSION_ROOT, 'src/content/ios-page-actions.ts'))};\ninstall();`
            : null
      }
    ],
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      // The app's oldest iOS is 17.0.
      target: 'safari17.0',
      rollupOptions: { input: ENTRY, output: { format: 'iife', entryFileNames: 'page-actions.js' } }
    }
  })) as Rolldown.RolldownOutput;
  return `// Built from Extension/src/content/ios-page-actions.ts by \`pnpm build:ios-page-actions\`. Do not edit.\n${result.output[0].code}`;
}

if (process.argv[1] === import.meta.filename) {
  mkdirSync(dirname(OUTPUT), { recursive: true });
  writeFileSync(OUTPUT, await buildPageActions());
}
