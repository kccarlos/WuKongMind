// MV3 Option A host permission patterns, URL normalization, restricted URL detection,
// and Chrome 138+ chrome.userScripts availability checks.
// Pure shared module: zero top-level chrome.* calls or DOM access.

export const LOCAL_HOST_PATTERNS = Object.freeze(['http://localhost/*', 'http://127.0.0.1/*'] as const);

export const REQUIRED_HOST_PATTERNS = Object.freeze([
  'https://openrouter.ai/*',
  'https://api.openai.com/*',
  'https://api.anthropic.com/*',
  'https://generativelanguage.googleapis.com/*',
  'https://aiplatform.googleapis.com/*',
  'https://*-aiplatform.googleapis.com/*',
  'https://api.groq.com/*',
  'https://api.x.ai/*',
  'https://api.deepseek.com/*',
  'https://integrate.api.nvidia.com/*',
  'http://localhost/*',
  'http://127.0.0.1/*'
] as const);

export const OPTIONAL_HOST_PATTERNS = Object.freeze(['https://*/*', 'http://*/*'] as const);

export const OPTIONAL_PERMISSIONS = Object.freeze(['cookies', 'tabGroups'] as const);

const REQUIRED_HOST_PATTERN_SET: ReadonlySet<string> = new Set(REQUIRED_HOST_PATTERNS);
const VERTEX_REGIONAL_PATTERN = /^https:\/\/[a-z0-9-]+-aiplatform\.googleapis\.com\/\*$/i;
const ORIGIN_PATTERN_REGEX = /^(https?):\/\/([^/*:\s]+|\[[0-9a-fA-F:]+\])\/\*$/;
const CHROME_WEBSTORE_PATH = /^\/(?:[^/]+\/)?webstore(?:\/|$)/i;
const EDGE_ADDONS_PATH = /^\/addons(?:\/|$)/i;

export interface ChromePermissionsLike {
  contains: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
  request: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
  remove: (permissions: chrome.permissions.Permissions) => Promise<boolean>;
  getAll?: () => Promise<chrome.permissions.Permissions>;
}

export interface ChromeUserScriptsLike {
  userScripts?: {
    getScripts?: () => Promise<unknown[]>;
  };
}

function getDefaultPermissionsApi(): ChromePermissionsLike | undefined {
  return (globalThis as { chrome?: { permissions?: ChromePermissionsLike } }).chrome?.permissions;
}

export function isRestrictedBrowserUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') {
    return true;
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return true;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return true;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return true;
  }

  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (!host) {
    return true;
  }

  if (host === 'chromewebstore.google.com') {
    return true;
  }
  if (host === 'chrome.google.com' && CHROME_WEBSTORE_PATH.test(parsed.pathname)) {
    return true;
  }
  if (host === 'microsoftedge.microsoft.com' && EDGE_ADDONS_PATH.test(parsed.pathname)) {
    return true;
  }

  return false;
}

export function normalizeOriginPattern(urlOrOrigin: string): string | null {
  if (typeof urlOrOrigin !== 'string') {
    return null;
  }
  const trimmed = urlOrOrigin.trim();
  if (!trimmed || trimmed === '<all_urls>') {
    return null;
  }

  const candidate = trimmed.endsWith('/*') ? trimmed.slice(0, -2) : trimmed;
  if (candidate.includes('*')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const normalizedHost = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (!normalizedHost || normalizedHost.includes('*')) {
    return null;
  }
  if (isRestrictedBrowserUrl(parsed.href)) {
    return null;
  }

  return `${parsed.protocol}//${normalizedHost}/*`;
}

export function hostPatternForUrl(url: string): string {
  return normalizeOriginPattern(url) ?? '';
}

export function originFromPattern(pattern: string): string | null {
  if (typeof pattern !== 'string') {
    return null;
  }
  const match = ORIGIN_PATTERN_REGEX.exec(pattern.trim());
  if (!match) {
    return null;
  }
  const scheme = match[1]?.toLowerCase();
  const host = match[2]?.toLowerCase();
  if (!scheme || !host) {
    return null;
  }
  return `${scheme}://${host}`;
}

export function extractHost(url: string): string | null {
  if (typeof url !== 'string') {
    return null;
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return null;
  }
  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  return host || null;
}

function hasInvalidHostChar(value: string): boolean {
  return /[/\\\s]/.test(value) || value.includes('\0');
}

export function normalizeSiteHost(rawHostOrUrl: string): string | null {
  if (typeof rawHostOrUrl !== 'string') {
    return null;
  }
  const trimmed = rawHostOrUrl.trim();
  if (!trimmed) {
    return null;
  }

  let host: string;
  if (trimmed.includes('://')) {
    const extracted = extractHost(trimmed);
    if (!extracted) {
      return null;
    }
    host = extracted;
  } else {
    if (hasInvalidHostChar(trimmed)) {
      return null;
    }
    host = trimmed
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '')
      .toLowerCase();
  }

  if (!host || host === '.' || host === '..' || host.includes('..') || hasInvalidHostChar(host)) {
    return null;
  }

  if (host.startsWith('www.') && host.length > 4) {
    host = host.slice(4);
  }

  return host;
}

export function isRequiredHostPattern(pattern: string): boolean {
  if (typeof pattern !== 'string') {
    return false;
  }
  const trimmed = pattern.trim();
  if (REQUIRED_HOST_PATTERN_SET.has(trimmed)) {
    return true;
  }
  return VERTEX_REGIONAL_PATTERN.test(trimmed);
}

export async function isUserScriptsAvailable(chromeApi?: ChromeUserScriptsLike): Promise<boolean> {
  try {
    const api = chromeApi ?? (globalThis as { chrome?: ChromeUserScriptsLike }).chrome;
    // Chrome 138+ throws synchronously on property access when "Allow User Scripts" is off.
    const userScripts = api?.userScripts;
    if (!userScripts || typeof userScripts.getScripts !== 'function') {
      return false;
    }
    await userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
}

/** Tool summary when Chrome's Allow User Scripts is off; the side panel shows its notice under such steps. */
export const USER_SCRIPTS_REQUIRED_SUMMARY = 'Allow User Scripts required';

export function buildExtensionsSettingsUrl(extensionId?: string | null): string {
  if (typeof extensionId === 'string') {
    const trimmed = extensionId.trim();
    if (trimmed) {
      return `chrome://extensions/?id=${encodeURIComponent(trimmed)}`;
    }
  }
  return 'chrome://extensions/';
}

export async function hasHostPermission(urlOrOrigin: string, permissionsApi?: ChromePermissionsLike): Promise<boolean> {
  const pattern = normalizeOriginPattern(urlOrOrigin);
  if (!pattern) {
    return false;
  }
  const api = permissionsApi ?? getDefaultPermissionsApi();
  if (!api || typeof api.contains !== 'function') {
    return false;
  }
  try {
    return await api.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

/**
 * Requests optional host permission for the given URL or origin pattern.
 * IMPORTANT (chrome-extensions Rule 20): invokes `permissions.request()` synchronously
 * before any `await` so the user gesture is preserved.
 */
export function requestHostPermission(urlOrOrigin: string, permissionsApi?: ChromePermissionsLike): Promise<boolean> {
  const pattern = normalizeOriginPattern(urlOrOrigin);
  if (!pattern) {
    return Promise.resolve(false);
  }
  const api = permissionsApi ?? getDefaultPermissionsApi();
  if (!api || typeof api.request !== 'function') {
    return Promise.resolve(false);
  }
  try {
    return api.request({ origins: [pattern] });
  } catch {
    return Promise.resolve(false);
  }
}

export async function revokeHostPermission(urlOrOrigin: string, permissionsApi?: ChromePermissionsLike): Promise<boolean> {
  const pattern = normalizeOriginPattern(urlOrOrigin);
  if (!pattern || isRequiredHostPattern(pattern)) {
    return false;
  }
  const api = permissionsApi ?? getDefaultPermissionsApi();
  if (!api || typeof api.remove !== 'function') {
    return false;
  }
  try {
    return await api.remove({ origins: [pattern] });
  } catch {
    return false;
  }
}

export async function listGrantedSiteOrigins(
  permissionsApi?: ChromePermissionsLike,
  options?: { exclude?: readonly string[] }
): Promise<string[]> {
  const api = permissionsApi ?? getDefaultPermissionsApi();
  if (!api || typeof api.getAll !== 'function') {
    return [];
  }
  const excludeSet = new Set(options?.exclude ?? []);
  try {
    const all = await api.getAll();
    const origins = Array.isArray(all?.origins) ? all.origins : [];
    const results = new Set<string>();
    for (const pattern of origins) {
      if (typeof pattern !== 'string') {
        continue;
      }
      if (isRequiredHostPattern(pattern) || excludeSet.has(pattern)) {
        continue;
      }
      const origin = originFromPattern(pattern);
      if (origin && !excludeSet.has(origin)) {
        results.add(origin);
      }
    }
    return [...results].sort();
  } catch {
    return [];
  }
}
