// Voice bench: the diagnosis tools on the command line. Free and local: no key, no network, no model.
// Start with GUIDE.md. `pnpm voice-bench:diagnose` prints the commands.
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Node strips types by itself, but it wants file endings, which the bench's imports leave out, and it does not know the
// extension's "@/" for src/. This fills in both, for this process only.
const SRC = resolve(import.meta.dirname, '../../../../src');
registerHooks({
  resolve(specifier, context, next) {
    const base = specifier.startsWith('@/')
      ? resolve(SRC, specifier.slice(2))
      : /^\.{1,2}\//.test(specifier) && context.parentURL?.startsWith('file:')
        ? resolve(dirname(fileURLToPath(context.parentURL)), specifier)
        : undefined;
    const file = base ? [`${base}.ts`, `${base}/index.ts`].find(path => existsSync(path)) : undefined;
    return next(file ? pathToFileURL(file).href : specifier, context);
  }
});

const { main } = await import('./commands.ts');
process.exitCode = await main(process.argv.slice(2), {
  print: text => process.stdout.write(text),
  env: process.env,
  now: () => new Date()
});
