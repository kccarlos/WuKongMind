import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clampMascotSize,
  isMascotAllowedOnSurface,
  LOGO_ASSET_PATHS,
  LOGO_VARIANTS,
  MASCOT_ALLOWED_SURFACES,
  MASCOT_ASSET_PATHS,
  MASCOT_FORBIDDEN_SURFACES,
  MASCOT_POSE_META,
  MASCOT_POSES,
  MASCOT_RULES,
  resolveLogoUrl,
  resolveMascotUrl,
  shouldUseMarkInstead
} from '@/shared/design/mascot';
import {
  AGENT_RING_STATES,
  type AgentRingMotion,
  type AgentRingState,
  type AgentRunStatus,
  getRingAccessibilityValue,
  RING_DONE_CHECK_FADE_MS,
  RING_DONE_CLOSE_DURATION_MS,
  RING_STATE_META,
  RING_TURN_PERIOD_MS,
  resolveAgentRingMotion,
  resolveAgentRingState
} from '@/shared/design/ring-state';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..');
const REPO_ROOT = resolve(EXTENSION_ROOT, '..');
const DESIGN_SYSTEM_DIR = resolve(REPO_ROOT, 'docs', 'wukongmind', 'design', 'design-system');
const TOKENS_JSON_PATH = resolve(DESIGN_SYSTEM_DIR, 'tokens.json');
const TOKENS_CSS_PATH = resolve(EXTENSION_ROOT, 'src', 'shared', 'design', 'tokens.css');
const BASE_CSS_PATH = resolve(EXTENSION_ROOT, 'src', 'shared', 'design', 'base.css');

interface TokensJson {
  color: {
    tokens: Array<{ name: string; value: { light: string; dark: string } }>;
  };
  type: {
    families: { sans: string; mono: string };
    groups: Array<{
      name: string;
      family: string;
      styles: Array<{ name: string; fontSize: string; lineHeight: string; fontWeight: number }>;
    }>;
  };
  spacing: { tokens: Array<{ name: string; value: string }> };
  radius: { tokens: Array<{ name: string; value: string }> };
  shadow: { tokens: Array<{ name: string; value: string }> };
  border: { tokens: Array<{ name: string; value: string }> };
}

const tokensJson = JSON.parse(readFileSync(TOKENS_JSON_PATH, 'utf8')) as TokensJson;
const tokensCss = readFileSync(TOKENS_CSS_PATH, 'utf8');
const baseCss = readFileSync(BASE_CSS_PATH, 'utf8');

function normalizeCssValue(val: string): string {
  return val
    .trim()
    .replace(/\{([a-z0-9-]+)\}/gi, 'var(--$1)')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function extractBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  expect(match, `Missing CSS block matching ${headerPattern}`).not.toBeNull();
  const startIdx = (match?.index ?? 0) + (match?.[0].length ?? 0);
  let depth = 1;
  let i = startIdx;
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
    i++;
  }
  return css.slice(startIdx, i - 1);
}

function parseCustomProps(block: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match = re.exec(block);
  while (match !== null) {
    const key = match[1];
    const value = match[2];
    if (key && value) {
      map.set(key, normalizeCssValue(value));
    }
    match = re.exec(block);
  }
  return map;
}

function collectFilesByExt(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesByExt(full, ext));
    } else if (entry.isFile() && ext.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function parseDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.endsWith('ms')) {
    return Number.parseFloat(trimmed.slice(0, -2));
  }
  if (trimmed.endsWith('s')) {
    return Number.parseFloat(trimmed.slice(0, -1)) * 1000;
  }
  return Number.NaN;
}

describe('WukongMind Design System token parity', () => {
  const rootLightBlock = extractBlock(tokensCss, /:root\s*\{/);
  const rootLightExplicitBlock = extractBlock(tokensCss, /:root\[data-theme="light"\]\s*\{/);
  const mediaDarkOuter = extractBlock(tokensCss, /@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)\s*\{/);
  const mediaDarkInner = extractBlock(mediaDarkOuter, /:root:not\(\[data-theme="light"\]\)\s*\{/);
  const explicitDarkBlock = extractBlock(tokensCss, /:root\[data-theme="dark"\]\s*\{/);
  const highContrastBlock = extractBlock(tokensCss, /@media\s*\(\s*prefers-contrast:\s*more\s*\)\s*\{/);

  const lightProps = parseCustomProps(rootLightBlock);
  const mediaDarkProps = parseCustomProps(mediaDarkInner);
  const explicitDarkProps = parseCustomProps(explicitDarkBlock);

  it('declares light/dark color-scheme on :root and explicit light/dark theme overrides', () => {
    expect(rootLightBlock).toMatch(/color-scheme:\s*light dark;/);
    expect(rootLightExplicitBlock).toMatch(/color-scheme:\s*light;/);
    expect(explicitDarkBlock).toMatch(/color-scheme:\s*dark;/);
    expect(highContrastBlock).toMatch(/--hairline:\s*var\(--border-strong\);/);
  });

  it('ensures @media (prefers-contrast: more) overrides --hairline with >= specificity in all 4 theme modes', () => {
    const darkMediaIdx = tokensCss.indexOf('@media (prefers-color-scheme: dark)');
    const explicitDarkIdx = tokensCss.indexOf(':root[data-theme="dark"]');
    const contrastMediaIdx = tokensCss.indexOf('@media (prefers-contrast: more)');
    expect(darkMediaIdx).toBeGreaterThan(-1);
    expect(explicitDarkIdx).toBeGreaterThan(-1);
    expect(contrastMediaIdx).toBeGreaterThan(darkMediaIdx);
    expect(contrastMediaIdx).toBeGreaterThan(explicitDarkIdx);

    // Parse selector list preceding the opening brace inside a media block.
    const extractRuleSelectors = (block: string): string[] => {
      const braceIdx = block.indexOf('{');
      expect(braceIdx).toBeGreaterThan(-1);
      return block
        .slice(0, braceIdx)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    };

    // Compute (ids, classes/attrs/pseudo-classes, elements) specificity for :root selectors,
    // respecting zero-specificity :where(...) and argument specificity of :not(...).
    const specificityOf = (selector: string): [number, number, number] => {
      const strippedWhere = selector.replace(/:where\([^)]*\)/g, '');
      const unwrappedNot = strippedWhere.replace(/:not\(([^)]*)\)/g, '$1');
      const ids = (unwrappedNot.match(/#[a-z_-][a-z0-9_-]*/gi) ?? []).length;
      const attrs = (unwrappedNot.match(/\[[^\]]+\]/g) ?? []).length;
      const classes = (unwrappedNot.match(/\.[a-z_-][a-z0-9_-]*/gi) ?? []).length;
      const pseudoClasses = (unwrappedNot.match(/:[a-z-]+/gi) ?? []).length;
      return [ids, attrs + classes + pseudoClasses, 0];
    };

    const compareSpec = (a: [number, number, number], b: [number, number, number]): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

    const matchesRootTheme = (selector: string, themeAttr: 'light' | 'dark' | null): boolean => {
      const normalized = selector.replace(/\s+/g, '');
      if (normalized === ':root') return true;
      if (normalized === ':root[data-theme="light"]') return themeAttr === 'light';
      if (normalized === ':root[data-theme="dark"]') return themeAttr === 'dark';
      if (normalized === ':root:not([data-theme="light"])' || normalized === ':root:where(:not([data-theme="light"]))') {
        return themeAttr !== 'light';
      }
      return false;
    };

    const maxMatchingSpec = (selectors: string[], themeAttr: 'light' | 'dark' | null): [number, number, number] | null => {
      let best: [number, number, number] | null = null;
      for (const sel of selectors) {
        if (!matchesRootTheme(sel, themeAttr)) continue;
        const spec = specificityOf(sel);
        if (best === null || compareSpec(spec, best) > 0) {
          best = spec;
        }
      }
      return best;
    };

    const darkMediaSelectors = extractRuleSelectors(mediaDarkOuter);
    const contrastSelectors = extractRuleSelectors(highContrastBlock);
    expect(highContrastBlock).toMatch(/--hairline:\s*var\(--border-strong\);/);

    const modes: Array<{ name: string; colorScheme: 'light' | 'dark'; themeAttr: 'light' | 'dark' | null }> = [
      { name: 'system light (no data-theme)', colorScheme: 'light', themeAttr: null },
      { name: 'system dark (no data-theme)', colorScheme: 'dark', themeAttr: null },
      { name: 'explicit data-theme="light"', colorScheme: 'dark', themeAttr: 'light' },
      { name: 'explicit data-theme="dark"', colorScheme: 'light', themeAttr: 'dark' }
    ];

    for (const mode of modes) {
      const earlierSelectors = [':root'];
      if (mode.colorScheme === 'dark') {
        earlierSelectors.push(...darkMediaSelectors);
      }
      if (mode.themeAttr === 'dark') {
        earlierSelectors.push(':root[data-theme="dark"]');
      }

      const earlierBest = maxMatchingSpec(earlierSelectors, mode.themeAttr);
      const contrastBest = maxMatchingSpec(contrastSelectors, mode.themeAttr);
      expect(earlierBest, `Expected earlier hairline rule in ${mode.name}`).not.toBeNull();
      expect(contrastBest, `Expected prefers-contrast: more rule to match in ${mode.name}`).not.toBeNull();
      if (earlierBest && contrastBest) {
        expect(
          compareSpec(contrastBest, earlierBest),
          `prefers-contrast: more specificity ${JSON.stringify(contrastBest)} must be >= ${JSON.stringify(earlierBest)} in ${mode.name}`
        ).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('matches all 21 color tokens in tokens.json for light, prefers-color-scheme: dark, and data-theme="dark"', () => {
    expect(tokensJson.color.tokens).toHaveLength(21);
    for (const token of tokensJson.color.tokens) {
      const cssVar = `--${token.name}`;
      const expectedLight = normalizeCssValue(token.value.light);
      const expectedDark = normalizeCssValue(token.value.dark);

      expect(lightProps.get(cssVar), `Light token mismatch for ${cssVar}`).toBe(expectedLight);
      expect(mediaDarkProps.get(cssVar), `prefers-color-scheme: dark mismatch for ${cssVar}`).toBe(expectedDark);
      expect(explicitDarkProps.get(cssVar), `[data-theme="dark"] mismatch for ${cssVar}`).toBe(expectedDark);
    }
    // Critical contrast invariant: on-gold is ALWAYS #1a1612 in both themes (never white).
    expect(lightProps.get('--on-gold')).toBe('#1a1612');
    expect(explicitDarkProps.get('--on-gold')).toBe('#1a1612');
    // danger aliases cinnabar rather than duplicating hex.
    expect(lightProps.get('--danger')).toBe('var(--cinnabar)');
    expect(explicitDarkProps.get('--danger')).toBe('var(--cinnabar)');
  });

  it('matches all typography families, 8 type styles, 6 spacing, 5 radius, 2 shadow, and 2 border tokens verbatim', () => {
    expect(lightProps.get('--font-sans')).toBe(normalizeCssValue(tokensJson.type.families.sans));
    expect(lightProps.get('--font-mono')).toBe(normalizeCssValue(tokensJson.type.families.mono));

    const allStyles = tokensJson.type.groups.flatMap(g => g.styles);
    expect(allStyles).toHaveLength(8);
    for (const style of allStyles) {
      expect(lightProps.get(`--type-${style.name}-size`)).toBe(normalizeCssValue(style.fontSize));
      expect(lightProps.get(`--type-${style.name}-line-height`)).toBe(normalizeCssValue(style.lineHeight));
      expect(lightProps.get(`--type-${style.name}-weight`)).toBe(String(style.fontWeight));
    }

    for (const group of [tokensJson.spacing.tokens, tokensJson.radius.tokens, tokensJson.shadow.tokens, tokensJson.border.tokens]) {
      for (const token of group) {
        expect(lightProps.get(`--${token.name}`), `Mismatch for --${token.name}`).toBe(normalizeCssValue(token.value));
      }
    }
  });
});

describe('Global CSS & modern-web-guidance invariants', () => {
  const cssFiles = collectFilesByExt(join(EXTENSION_ROOT, 'src'), /\.css$/);
  const htmlFiles = collectFilesByExt(join(EXTENSION_ROOT, 'src'), /\.html$/);
  const pkgRaw = readFileSync(join(EXTENSION_ROOT, 'package.json'), 'utf8');

  it('bans all CSS gradients and pico.min.css across the entire extension', () => {
    expect(cssFiles.length).toBeGreaterThanOrEqual(2);
    const gradientRe = /(repeating-)?(linear|radial|conic)-gradient\s*\(/i;
    for (const file of cssFiles) {
      const css = readFileSync(file, 'utf8');
      expect(css, `Forbidden CSS gradient in ${file}`).not.toMatch(gradientRe);
      expect(css, `Forbidden pico reference in ${file}`).not.toMatch(/pico(\.min)?\.css/i);
    }
    for (const file of htmlFiles) {
      const html = readFileSync(file, 'utf8');
      expect(html, `Forbidden pico reference in ${file}`).not.toMatch(/pico(\.min)?\.css/i);
    }
    expect(pkgRaw).not.toMatch(/picocss|pico\.css/i);
  });

  it('enforces <= 250ms functional motion, zero overshoot bezier curves, and proper reduced-motion rules', () => {
    // Allowlist strictly for continuous live-signal animations documented in design-motion.md.
    const liveSignalAnimations = new Set(['wk-ring-spin', 'wk-progress-pulse']);

    for (const file of cssFiles) {
      const css = readFileSync(file, 'utf8');

      // Check cubic-bezier y control points stay in [0, 1] (no bounce/overshoot).
      const bezierRe = /cubic-bezier\(\s*([-0-9.]+)\s*,\s*([-0-9.]+)\s*,\s*([-0-9.]+)\s*,\s*([-0-9.]+)\s*\)/gi;
      let bezierMatch = bezierRe.exec(css);
      while (bezierMatch !== null) {
        const y1 = Number.parseFloat(bezierMatch[2] ?? '0');
        const y2 = Number.parseFloat(bezierMatch[4] ?? '0');
        expect(y1, `Overshoot bezier y1 in ${file}`).toBeGreaterThanOrEqual(0);
        expect(y1, `Overshoot bezier y1 in ${file}`).toBeLessThanOrEqual(1);
        expect(y2, `Overshoot bezier y2 in ${file}`).toBeGreaterThanOrEqual(0);
        expect(y2, `Overshoot bezier y2 in ${file}`).toBeLessThanOrEqual(1);
        bezierMatch = bezierRe.exec(css);
      }

      // Check transition durations <= 250ms.
      const transitionRe = /transition(?:-duration)?\s*:\s*([^;]+);/gi;
      let transMatch = transitionRe.exec(css);
      while (transMatch !== null) {
        const durations = (transMatch[1] ?? '').match(/\b\d+(?:\.\d+)?m?s\b/gi) ?? [];
        for (const dur of durations) {
          expect(parseDurationMs(dur), `Transition duration > 250ms (${dur}) in ${file}`).toBeLessThanOrEqual(250);
        }
        transMatch = transitionRe.exec(css);
      }

      // Check animation durations <= 250ms except allowlisted live-signal animations.
      const animRe = /animation(?:-duration)?\s*:\s*([^;]+);/gi;
      let animMatch = animRe.exec(css);
      while (animMatch !== null) {
        const value = animMatch[1] ?? '';
        const isAllowlisted = [...liveSignalAnimations].some(name => value.includes(name));
        if (!isAllowlisted) {
          const durations = value.match(/\b\d+(?:\.\d+)?m?s\b/gi) ?? [];
          for (const dur of durations) {
            expect(parseDurationMs(dur), `Non-live animation duration > 250ms (${dur}) in ${file}`).toBeLessThanOrEqual(250);
          }
        }
        animMatch = animRe.exec(css);
      }
    }

    // base.css required modern-web-guidance patterns
    expect(baseCss).toMatch(/@media\s*\(\s*prefers-reduced-motion:\s*no-preference\s*\)/);
    expect(baseCss).toMatch(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
    expect(baseCss).not.toMatch(/animation-duration:\s*0\.01ms/i);
    expect(baseCss).toMatch(/:focus-visible[\s\S]*outline:\s*var\(--ring-width\)\s+solid\s+var\(--gold-ink\)/);
    expect(baseCss).toMatch(/dialog:modal[\s\S]*overscroll-behavior:\s*contain/);
    expect(baseCss).toMatch(/dialog::backdrop[\s\S]*overflow:\s*hidden[\s\S]*overscroll-behavior:\s*contain/);
    // Ensure bare `dialog { display: ... }` is never declared unconditionally.
    expect(baseCss).not.toMatch(/(?:^|\n)\s*dialog\s*\{[^}]*\bdisplay\s*:/);
    // Ensure no global `* { ... }` reset exists in base.css.
    expect(baseCss).not.toMatch(/(?:^|\n)\s*\*\s*[,{]/);
  });
});

describe('Brand PNG & SVG asset parity', () => {
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('has all 4 real PNG icons with exact IHDR dimensions', () => {
    for (const size of [16, 32, 48, 128] as const) {
      const iconPath = resolve(EXTENSION_ROOT, 'public', 'icons', `icon-${size}.png`);
      expect(existsSync(iconPath), `Missing ${iconPath}`).toBe(true);
      const buf = readFileSync(iconPath);
      expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
      expect(buf.readUInt32BE(16)).toBe(size);
      expect(buf.readUInt32BE(20)).toBe(size);
    }
  });

  it('matches all 8 brand Logo & Mascot SVGs byte-for-byte with design-system/assets/', () => {
    const pairs: Array<[string, string]> = [
      ['Logo/mark.svg', 'brand/mark.svg'],
      ['Logo/mark-mono-ink.svg', 'brand/mark-mono-ink.svg'],
      ['Logo/mark-mono-paper.svg', 'brand/mark-mono-paper.svg'],
      ['Mascot/wave.svg', 'brand/wave.svg'],
      ['Mascot/think.svg', 'brand/think.svg'],
      ['Mascot/run.svg', 'brand/run.svg'],
      ['Mascot/search.svg', 'brand/search.svg'],
      ['Mascot/cheer.svg', 'brand/cheer.svg']
    ];
    for (const [srcRel, destRel] of pairs) {
      const expected = readFileSync(resolve(DESIGN_SYSTEM_DIR, 'assets', srcRel));
      const actual = readFileSync(resolve(EXTENSION_ROOT, 'public', destRel));
      expect(actual.equals(expected), `SVG mismatch for ${destRel}`).toBe(true);
    }
  });
});

describe('Six-state Gold Ring (ring-state.ts)', () => {
  it('matches all 16 state-mapping precedence cases from AgentRingStateTests.swift', () => {
    const runA = 'run-a';
    const runB = 'run-b';

    const cases: Array<{
      name: string;
      isAvailable: boolean;
      hasPendingConfirmation: boolean;
      runStatus: AgentRunStatus;
      lastRunId: string | null;
      seenRunId: string | null;
      hasActiveResearch: boolean;
      hasReadyAnswer: boolean;
      expected: AgentRingState;
    }> = [
      {
        name: 'unavailable overrides idle',
        isAvailable: false,
        hasPendingConfirmation: false,
        runStatus: 'idle',
        lastRunId: null,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'unavailable'
      },
      {
        name: 'unavailable overrides running and pending confirmation',
        isAvailable: false,
        hasPendingConfirmation: true,
        runStatus: 'running',
        lastRunId: runA,
        seenRunId: null,
        hasActiveResearch: true,
        hasReadyAnswer: true,
        expected: 'unavailable'
      },
      {
        name: 'idle with no runs',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'idle',
        lastRunId: null,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'idle'
      },
      {
        name: 'stopped unseen returns to idle (never failed/cinnabar)',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'stopped',
        lastRunId: runA,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'idle'
      },
      {
        name: 'stopped seen returns to idle',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'stopped',
        lastRunId: runA,
        seenRunId: runA,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'idle'
      },
      {
        name: 'running run maps to working',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'running',
        lastRunId: runA,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'working'
      },
      {
        name: 'active research maps to working',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'idle',
        lastRunId: null,
        seenRunId: null,
        hasActiveResearch: true,
        hasReadyAnswer: false,
        expected: 'working'
      },
      {
        name: 'pending confirmation during running maps to needsYou',
        isAvailable: true,
        hasPendingConfirmation: true,
        runStatus: 'running',
        lastRunId: runA,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'needsYou'
      },
      {
        name: 'completed unseen maps to done',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'completed',
        lastRunId: runA,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'done'
      },
      {
        name: 'completed with older seenRunId maps to done',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'completed',
        lastRunId: runB,
        seenRunId: runA,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'done'
      },
      {
        name: 'completed seen maps to idle',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'completed',
        lastRunId: runA,
        seenRunId: runA,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'idle'
      },
      {
        name: 'failed unseen maps to failed',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'failed',
        lastRunId: runA,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'failed'
      },
      {
        name: 'failed seen maps to idle',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'failed',
        lastRunId: runA,
        seenRunId: runA,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'idle'
      },
      {
        name: 'stepLimitReached unseen maps to failed',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'stepLimitReached',
        lastRunId: runA,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'failed'
      },
      {
        name: 'stepLimitReached seen maps to idle',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'stepLimitReached',
        lastRunId: runA,
        seenRunId: runA,
        hasActiveResearch: false,
        hasReadyAnswer: false,
        expected: 'idle'
      },
      {
        name: 'readyAnswer maps to done',
        isAvailable: true,
        hasPendingConfirmation: false,
        runStatus: 'idle',
        lastRunId: null,
        seenRunId: null,
        hasActiveResearch: false,
        hasReadyAnswer: true,
        expected: 'done'
      }
    ];

    for (const row of cases) {
      expect(resolveAgentRingState(row), row.name).toBe(row.expected);
    }
  });

  it('satisfies the exhaustive 24-cell motion matrix (6 states x 2 panelVisible x 2 reduceMotion)', () => {
    for (const state of AGENT_RING_STATES) {
      for (const panelVisible of [false, true]) {
        for (const reduceMotion of [false, true]) {
          let expected: AgentRingMotion = 'still';
          if (!panelVisible && !reduceMotion) {
            if (state === 'working') expected = 'turning';
            else if (state === 'done') expected = 'closeGap';
          }
          expect(
            resolveAgentRingMotion(state, { panelVisible, reduceMotion }),
            `${state} panelVisible=${panelVisible} reduceMotion=${reduceMotion}`
          ).toBe(expected);
        }
      }
    }
    expect(RING_TURN_PERIOD_MS).toBe(1100);
    expect(RING_DONE_CLOSE_DURATION_MS).toBeLessThanOrEqual(250);
    expect(RING_DONE_CHECK_FADE_MS).toBeLessThanOrEqual(250);
  });

  it('matches ring metadata and accessibility values without using cinnabar on the ring', () => {
    expect(getRingAccessibilityValue('idle')).toBeNull();
    expect(getRingAccessibilityValue('working')).toBe('Working');
    expect(getRingAccessibilityValue('needsYou')).toBe('Needs your answer');
    expect(getRingAccessibilityValue('done')).toBe('Answer ready');
    expect(getRingAccessibilityValue('failed')).toBe('Stopped with a problem');
    expect(getRingAccessibilityValue('unavailable')).toBeNull();

    expect(getRingAccessibilityValue('done', key => `translated:${key}`)).toBe('translated:ring.state.done');
    expect(RING_STATE_META.unavailable.isInteractive).toBe(false);
    expect(RING_STATE_META.failed.strokeToken).toBe('--warning');
    expect(RING_STATE_META.failed.glyphToken).toBe('--warning');
  });

  it('safely returns null for unknown or Object.prototype ring state keys at runtime', () => {
    const invalidKeys = ['bogus', '', 'toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf'] as const;
    let translateCalled = false;
    const translate = (key: string): string => {
      translateCalled = true;
      return key;
    };

    for (const key of invalidKeys) {
      expect(getRingAccessibilityValue(key as AgentRingState), `Invalid key "${key}" should return null`).toBeNull();
      expect(getRingAccessibilityValue(key as AgentRingState, translate), `Invalid key "${key}" with translate`).toBeNull();
    }
    expect(getRingAccessibilityValue(undefined as unknown as AgentRingState)).toBeNull();
    expect(getRingAccessibilityValue(null as unknown as AgentRingState)).toBeNull();
    expect(translateCalled).toBe(false);
  });
});

describe('Mascot & Logo helpers (mascot.ts)', () => {
  it('maps all 5 mascot poses and 3 logo variants to real files in public/brand/', () => {
    expect(MASCOT_POSES).toEqual(['wave', 'think', 'run', 'search', 'cheer']);
    expect(LOGO_VARIANTS).toEqual(['mark', 'mono-ink', 'mono-paper']);

    for (const pose of MASCOT_POSES) {
      const rel = MASCOT_ASSET_PATHS[pose];
      expect(existsSync(resolve(EXTENSION_ROOT, 'public', rel)), `Missing ${rel}`).toBe(true);
      expect(MASCOT_POSE_META[pose].assetPath).toBe(rel);
      expect(resolveMascotUrl(pose)).toBe(`/${rel}`);
      expect(resolveMascotUrl(pose, p => `chrome-extension://id/${p}`)).toBe(`chrome-extension://id/${rel}`);
    }

    for (const variant of LOGO_VARIANTS) {
      const rel = LOGO_ASSET_PATHS[variant];
      expect(existsSync(resolve(EXTENSION_ROOT, 'public', rel)), `Missing ${rel}`).toBe(true);
      expect(resolveLogoUrl(variant)).toBe(`/${rel}`);
      expect(resolveLogoUrl(variant, p => `chrome-extension://id/${p}`)).toBe(`chrome-extension://id/${rel}`);
    }
  });

  it('clamps mascot sizes and enforces mark fallback below 40px and surface allowlist', () => {
    expect(clampMascotSize(20, 'status')).toBe(40);
    expect(clampMascotSize(48, 'status')).toBe(48);
    expect(clampMascotSize(80, 'status')).toBe(56);
    expect(clampMascotSize(Number.NaN, 'status')).toBe(MASCOT_RULES.status.default);

    expect(clampMascotSize(40, 'empty-state')).toBe(96);
    expect(clampMascotSize(120, 'empty-state')).toBe(120);
    expect(clampMascotSize(240, 'empty-state')).toBe(160);
    expect(clampMascotSize(Number.POSITIVE_INFINITY, 'empty-state')).toBe(MASCOT_RULES.emptyState.default);

    expect(shouldUseMarkInstead(39)).toBe(true);
    expect(shouldUseMarkInstead(40)).toBe(false);
    expect(shouldUseMarkInstead(Number.NaN)).toBe(true);

    for (const surface of MASCOT_ALLOWED_SURFACES) {
      expect(isMascotAllowedOnSurface(surface), `${surface} should be allowed`).toBe(true);
    }
    for (const surface of MASCOT_FORBIDDEN_SURFACES) {
      expect(isMascotAllowedOnSurface(surface), `${surface} should be forbidden`).toBe(false);
    }
  });

  it('throws RangeError for unknown or Object.prototype mascot poses and logo variants', () => {
    const invalidKeys = ['invalid_pose', 'bogus', '', 'toString', 'constructor', '__proto__', 'hasOwnProperty'] as const;

    for (const key of invalidKeys) {
      expect(() => resolveMascotUrl(key as never), `resolveMascotUrl("${key}") must throw RangeError`).toThrow(RangeError);
      expect(() => resolveLogoUrl(key as never), `resolveLogoUrl("${key}") must throw RangeError`).toThrow(RangeError);
    }
    expect(() => resolveMascotUrl(undefined as never)).toThrow(RangeError);
    expect(() => resolveLogoUrl(null as never)).toThrow(RangeError);
  });
});
