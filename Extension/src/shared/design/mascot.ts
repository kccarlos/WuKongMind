// Pure WukongMind Logo and Mascot helpers (zero DOM or chrome.* calls at import time).

export const MASCOT_POSES = ['wave', 'think', 'run', 'search', 'cheer'] as const;
export type MascotPose = (typeof MASCOT_POSES)[number];

export const LOGO_VARIANTS = ['mark', 'mono-ink', 'mono-paper'] as const;
export type LogoVariant = (typeof LOGO_VARIANTS)[number];

export type MascotSizeContext = 'status' | 'empty-state';

export const MASCOT_ALLOWED_SURFACES = ['empty-state', 'status-line', 'onboarding'] as const;
export const MASCOT_FORBIDDEN_SURFACES = ['toolbar', 'button', 'list-row', 'message-row', 'error', 'destructive-confirmation'] as const;

export type MascotAllowedSurface = (typeof MASCOT_ALLOWED_SURFACES)[number];
export type MascotForbiddenSurface = (typeof MASCOT_FORBIDDEN_SURFACES)[number];
export type MascotSurface = MascotAllowedSurface | MascotForbiddenSurface;

export const MASCOT_RULES = {
  minPx: 40,
  maxPerScreen: 1,
  status: { min: 40, default: 48, max: 56 },
  emptyState: { min: 96, default: 120, max: 160 }
} as const;

export const LOGO_RULES = {
  minPx: 24,
  clearSpaceRatio: 0.25
} as const;

export const MASCOT_ASSET_PATHS: Readonly<Record<MascotPose, string>> = {
  wave: 'brand/wave.svg',
  think: 'brand/think.svg',
  run: 'brand/run.svg',
  search: 'brand/search.svg',
  cheer: 'brand/cheer.svg'
};

export const LOGO_ASSET_PATHS: Readonly<Record<LogoVariant, string>> = {
  mark: 'brand/mark.svg',
  'mono-ink': 'brand/mark-mono-ink.svg',
  'mono-paper': 'brand/mark-mono-paper.svg'
};

export interface MascotPoseMeta {
  readonly pose: MascotPose;
  readonly assetPath: string;
  readonly defaultContext: MascotSizeContext;
  readonly usage: string;
  readonly i18nAltKey: string;
}

export const MASCOT_POSE_META: Readonly<Record<MascotPose, MascotPoseMeta>> = {
  wave: {
    pose: 'wave',
    assetPath: MASCOT_ASSET_PATHS.wave,
    defaultContext: 'empty-state',
    usage: 'First launch, empty panel, "ask anything" state.',
    i18nAltKey: 'mascot.alt.wave'
  },
  think: {
    pose: 'think',
    assetPath: MASCOT_ASSET_PATHS.think,
    defaultContext: 'status',
    usage: 'The Agent is planning or waiting on the model.',
    i18nAltKey: 'mascot.alt.think'
  },
  run: {
    pose: 'run',
    assetPath: MASCOT_ASSET_PATHS.run,
    defaultContext: 'status',
    usage: 'The Agent is running tools or a script.',
    i18nAltKey: 'mascot.alt.run'
  },
  search: {
    pose: 'search',
    assetPath: MASCOT_ASSET_PATHS.search,
    defaultContext: 'status',
    usage: 'Reading the page, searching a site, learning a new site.',
    i18nAltKey: 'mascot.alt.search'
  },
  cheer: {
    pose: 'cheer',
    assetPath: MASCOT_ASSET_PATHS.cheer,
    defaultContext: 'empty-state',
    usage: 'A task finished, or a script was saved.',
    i18nAltKey: 'mascot.alt.cheer'
  }
};

export function clampMascotSize(sizePx: number, context: MascotSizeContext = 'empty-state'): number {
  const bounds = context === 'status' ? MASCOT_RULES.status : MASCOT_RULES.emptyState;
  if (!Number.isFinite(sizePx)) {
    return bounds.default;
  }
  return Math.min(bounds.max, Math.max(bounds.min, sizePx));
}

export function shouldUseMarkInstead(sizePx: number): boolean {
  return !Number.isFinite(sizePx) || sizePx < MASCOT_RULES.minPx;
}

const ALLOWED_SURFACE_SET: ReadonlySet<string> = new Set(MASCOT_ALLOWED_SURFACES);

export function isMascotAllowedOnSurface(surface: MascotSurface): surface is MascotAllowedSurface {
  return ALLOWED_SURFACE_SET.has(surface);
}

export function resolveBrandAssetUrl(relativePath: string, getUrl?: (path: string) => string): string {
  if (getUrl) {
    return getUrl(relativePath);
  }
  const runtimeGetUrl = (globalThis as { chrome?: { runtime?: { getURL?: (path: string) => string } } }).chrome?.runtime?.getURL;
  if (typeof runtimeGetUrl === 'function') {
    return runtimeGetUrl(relativePath);
  }
  return `/${relativePath}`;
}

export function resolveMascotUrl(pose: MascotPose, getUrl?: (path: string) => string): string {
  if (typeof pose !== 'string' || !Object.hasOwn(MASCOT_ASSET_PATHS, pose)) {
    throw new RangeError(`Unknown mascot pose: ${String(pose)}`);
  }
  return resolveBrandAssetUrl(MASCOT_ASSET_PATHS[pose], getUrl);
}

export function resolveLogoUrl(variant: LogoVariant, getUrl?: (path: string) => string): string {
  if (typeof variant !== 'string' || !Object.hasOwn(LOGO_ASSET_PATHS, variant)) {
    throw new RangeError(`Unknown logo variant: ${String(variant)}`);
  }
  return resolveBrandAssetUrl(LOGO_ASSET_PATHS[variant], getUrl);
}
