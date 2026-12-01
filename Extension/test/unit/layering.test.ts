import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..');
const SRC_DIR = join(EXTENSION_ROOT, 'src');

// Exact 9-layer unidirectional matrix from PROJECT.md.
const ALLOWED_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  shared: ['shared'],
  services: ['services', 'shared'],
  content: ['content', 'shared'],
  background: ['background', 'services', 'shared'],
  sidepanel: ['sidepanel', 'services', 'shared'],
  settings: ['settings', 'services', 'shared'],
  onboarding: ['onboarding', 'services', 'shared'],
  permissions: ['permissions', 'shared'],
  worklets: ['worklets']
};

const SOURCE_FILE = /\.(m?[jt]s)$/;

function extractImportSpecifiers(filePath: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      specifiers.push(node.expression.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      specifiers.push(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const firstArg = node.arguments[0];
      if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
        specifiers.push(firstArg.text);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function layerOf(filePath: string): string | null {
  const rel = relative(SRC_DIR, filePath);
  if (rel.startsWith('..')) {
    return null;
  }
  const top = rel.split(sep)[0];
  return top ?? null;
}

function resolveTargetLayer(fromFile: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) {
    const resolved = join(SRC_DIR, specifier.slice(2));
    return layerOf(resolved);
  }
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const resolved = resolve(dirname(fromFile), specifier);
    return layerOf(resolved);
  }
  return null;
}

function findLayerViolations(fromFile: string, source: string): string[] {
  const fromLayer = layerOf(fromFile);
  if (!fromLayer || !Object.hasOwn(ALLOWED_IMPORTS, fromLayer)) {
    return [`Unknown source layer "${fromLayer ?? '<outside src>'}" for ${fromFile}`];
  }
  const allowed = ALLOWED_IMPORTS[fromLayer] ?? [];
  const violations: string[] = [];
  for (const specifier of extractImportSpecifiers(fromFile, source)) {
    const targetLayer = resolveTargetLayer(fromFile, specifier);
    if (fromLayer === 'worklets') {
      // Standalone AudioWorklet modules must not import external packages, Node builtins,
      // or any layer outside `worklets` (MV3 CSP single-file bundle purity).
      if (targetLayer !== 'worklets') {
        violations.push(`${relative(SRC_DIR, fromFile)} (${fromLayer}) -> ${specifier} (${targetLayer ?? 'external'})`);
      }
      continue;
    }
    if (targetLayer !== null && !allowed.includes(targetLayer)) {
      violations.push(`${relative(SRC_DIR, fromFile)} (${fromLayer}) -> ${specifier} (${targetLayer})`);
    }
  }
  return violations;
}

function walkSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkSourceFiles(full));
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('Unidirectional 9-layer architecture', () => {
  it('defines all 9 canonical layers and rejects undocumented top-level src/ directories', () => {
    expect(Object.keys(ALLOWED_IMPORTS).sort()).toEqual([
      'background',
      'content',
      'onboarding',
      'permissions',
      'services',
      'settings',
      'shared',
      'sidepanel',
      'worklets'
    ]);

    const actualFolders = readdirSync(SRC_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);

    const undocumented = actualFolders.filter(dir => !Object.hasOwn(ALLOWED_IMPORTS, dir));
    expect(undocumented).toEqual([]);
  });

  it('has zero cross-layer import violations across all src/ modules', () => {
    const files = walkSourceFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      violations.push(...findLayerViolations(file, source));
    }

    expect(violations).toEqual([]);
  });

  it('detects synthetic cross-layer violations and worklet purity across all ESM/TS AST forms', () => {
    const cases: Array<{ name: string; from: string; code: string; shouldViolate: boolean }> = [
      {
        name: 'background importing sidepanel',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `import { initSidePanel } from '../sidepanel/sidepanel';`,
        shouldViolate: true
      },
      {
        name: 'shared type-importing services via @/ alias',
        from: join(SRC_DIR, 'shared', 'design', 'ring-state.ts'),
        code: `import type { Store } from '@/services/storage/config-store';`,
        shouldViolate: true
      },
      {
        name: 'worklets side-effect importing shared',
        from: join(SRC_DIR, 'worklets', 'pcm-capture-worklet.ts'),
        code: `import '../shared/design/ring-state';`,
        shouldViolate: true
      },
      {
        name: 'worklets importing bare npm package',
        from: join(SRC_DIR, 'worklets', 'pcm-capture-worklet.ts'),
        code: `import { marked } from 'marked';`,
        shouldViolate: true
      },
      {
        name: 'worklets importing Node builtin',
        from: join(SRC_DIR, 'worklets', 'pcm-capture-worklet.ts'),
        code: `import 'node:fs';`,
        shouldViolate: true
      },
      {
        name: 'worklets escaping outside src/',
        from: join(SRC_DIR, 'worklets', 'pcm-capture-worklet.ts'),
        code: `import pkg from '../../package.json' with { type: 'json' };`,
        shouldViolate: true
      },
      {
        name: 'worklets importing sibling inside worklets',
        from: join(SRC_DIR, 'worklets', 'pcm-capture-worklet.ts'),
        code: `import { downsample } from './pcm-math';`,
        shouldViolate: false
      },
      {
        name: 'permissions re-exporting from services',
        from: join(SRC_DIR, 'permissions', 'mic-permission.ts'),
        code: `export { foo } from '../services/storage/config-store';`,
        shouldViolate: true
      },
      {
        name: 'sidepanel dynamic-importing settings',
        from: join(SRC_DIR, 'sidepanel', 'sidepanel.ts'),
        code: `const mod = await import('../settings/settings');`,
        shouldViolate: true
      },
      {
        name: 'dynamic import with trailing comma',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `const mod = await import('../sidepanel/sidepanel',);`,
        shouldViolate: true
      },
      {
        name: 'dynamic import with import attributes options object',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `const mod = await import('../sidepanel/data.json', { with: { type: 'json' } });`,
        shouldViolate: true
      },
      {
        name: 'dynamic import with no-substitution template literal',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: 'const mod = await import(`../sidepanel/sidepanel`);',
        shouldViolate: true
      },
      {
        name: 'ES2022 string-named import',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `import { 'foo' as bar } from '../sidepanel/sidepanel';`,
        shouldViolate: true
      },
      {
        name: 'static import with import attributes',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `import data from '../sidepanel/data.json' with { type: 'json' };`,
        shouldViolate: true
      },
      {
        name: 'TypeScript import() type node',
        from: join(SRC_DIR, 'shared', 'design', 'ring-state.ts'),
        code: `export type Leak = import('../../services/storage/config-store').Config;`,
        shouldViolate: true
      },
      {
        name: 'real import between string literals containing /* and */',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `const start = "/*";\nimport { x } from '../sidepanel/sidepanel';\nconst end = "*/";`,
        shouldViolate: true
      },
      {
        name: 'multiline import in content from services',
        from: join(SRC_DIR, 'content', 'page-bridge.ts'),
        code: `import {\n  helper\n} from '@/services/sites/governor';`,
        shouldViolate: true
      },
      {
        name: 'string literal containing fake import syntax (no false positive)',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `const doc = "use import foo from '../sidepanel/sidepanel' in docs";`,
        shouldViolate: false
      },
      {
        name: 'sidepanel importing shared css and ts',
        from: join(SRC_DIR, 'sidepanel', 'sidepanel.ts'),
        code: `import '../shared/design/tokens.css';\nimport { resolveAgentRingState } from '@/shared/design/ring-state';`,
        shouldViolate: false
      },
      {
        name: 'comments containing cross-layer import text (no false positive)',
        from: join(SRC_DIR, 'background', 'background.ts'),
        code: `// import '../sidepanel/sidepanel';\n/* import '../settings/settings'; */\nimport { resolveAgentRingState } from '@/shared/design/ring-state';`,
        shouldViolate: false
      }
    ];

    for (const row of cases) {
      const violations = findLayerViolations(row.from, row.code);
      expect(violations.length > 0, `Unexpected result for [${row.name}]: ${row.code}`).toBe(row.shouldViolate);
    }
  });
});
