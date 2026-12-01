// Pure WordPress site recognizer and URL parser (zero DOM / network side effects).

import type { PageFactKeys, PageFacts, RecognizedSite } from '../types/sites';
import { decodeURIComponentSafe, hasBasePathPrefix, normalizeBasePath } from './shapes';

const WP_ID_PATTERN = /^[1-9]\d{0,11}$/;
const BODY_CLASS_TRUNCATION_LIMIT = 2_000;
const WP_BODY_MARKER_PATTERN = /(?:^|\s)(?:wp-singular|wp-theme-|postid-[1-9]\d{0,11}|page-id-[1-9]\d{0,11})(?:\s|$)/;
const WP_SINGLE_BODY_PATTERN = /(?:^|\s)(?:single|single-post|single-format-[\w-]+|page-template-[\w-]+|wp-singular)(?:\s|$)/;
const WP_DATE_POST_PATTERN = /^\/(\d{4})\/(\d{2})(?:\/(\d{2}))?\/([^/?#]+)\/?$/;
const WP_DATE_ARCHIVE_PATTERN = /^\/\d{4}(?:\/\d{2}(?:\/\d{2})?)?\/?$/;
const WP_RESERVED_ROOT_SEGMENTS = new Set(['wp-admin', 'wp-login.php', 'wp-json', 'feed', 'search', 'index.php', 'page']);
const WP_ARCHIVE_HEADS = new Set(['category', 'tag', 'author', 'page']);

export const WORDPRESS_FACT_KEYS: PageFactKeys = {
  meta: ['generator', 'og:site_name'],
  links: ['https://api.w.org/', 'shortlink', 'canonical'],
  elements: {},
  selectors: [
    'link[rel="https://api.w.org/"]',
    'link[href*="/wp-json"]',
    'link[href*="/wp-content/"]',
    'script[src*="/wp-content/"]',
    'script[src*="/wp-includes/"]',
    'link[href*="/wp-includes/"]'
  ]
};

export interface ParsedWordPressRoute {
  topicId?: string;
  slug?: string;
  isThread: boolean;
  isList: boolean;
  listKind?: string;
}

function extractRestBasePath(url: URL, rawApiLink: string): string | null {
  let root: URL;
  try {
    root = new URL(rawApiLink, url);
  } catch {
    return null;
  }
  // Must be http(s), without userinfo, same-origin, and have no query/hash (?rest_route= plain permalinks are unsupported).
  if (
    (root.protocol !== 'http:' && root.protocol !== 'https:')
    || root.username
    || root.password
    || root.origin !== url.origin
    || root.search
    || root.hash
  ) {
    return null;
  }
  const stripped = root.pathname.replace(/\/+$/, '');
  if (!stripped.endsWith('/wp-json')) {
    return null;
  }
  const candidate = stripped.slice(0, -'/wp-json'.length);
  const normalized = normalizeBasePath(candidate);
  if (candidate !== normalized) {
    return null;
  }
  if (!hasBasePathPrefix(url.pathname, normalized)) {
    return null;
  }
  return normalized;
}

function extractBodyClassTokens(bodyClass: string): string[] {
  if (!bodyClass) {
    return [];
  }
  const tokens = bodyClass.split(/\s+/).filter(Boolean);
  // Guard against 2,000-char bodyClass probe truncation cutting a postid-123 token mid-number.
  if (bodyClass.length >= BODY_CLASS_TRUNCATION_LIMIT && !/\s$/.test(bodyClass) && tokens.length > 0) {
    tokens.pop();
  }
  return tokens;
}

function extractWordPressPostId(url: URL, facts: PageFacts, basePath: string): string | undefined {
  // 1. Shortlink ?p=<id> (same-origin and within basePath only)
  const shortlink = Object.hasOwn(facts.links, 'shortlink') ? facts.links.shortlink?.trim() : '';
  if (shortlink) {
    try {
      const parsed = new URL(shortlink, url);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:')
        && !parsed.username
        && !parsed.password
        && parsed.origin === url.origin
        && hasBasePathPrefix(parsed.pathname, basePath)
      ) {
        const p = parsed.searchParams.get('p')?.trim();
        if (p && WP_ID_PATTERN.test(p)) {
          return p;
        }
      }
    } catch {
      // Ignore malformed shortlink.
    }
  }

  // 2. bodyClass postid-<id> / page-id-<id> (with 2000-char truncation guard)
  for (const token of extractBodyClassTokens(facts.bodyClass)) {
    if (token.startsWith('postid-')) {
      const id = token.slice('postid-'.length);
      if (WP_ID_PATTERN.test(id)) {
        return id;
      }
    } else if (token.startsWith('page-id-')) {
      const id = token.slice('page-id-'.length);
      if (WP_ID_PATTERN.test(id)) {
        return id;
      }
    }
  }

  // 3. Current URL query ?p=<id> or ?page_id=<id>
  if (hasBasePathPrefix(url.pathname, basePath)) {
    const queryId = (url.searchParams.get('p') ?? url.searchParams.get('page_id') ?? '').trim();
    if (queryId && WP_ID_PATTERN.test(queryId)) {
      return queryId;
    }
  }

  return undefined;
}

export function parseWordPressUrl(url: URL, facts: PageFacts, basePath = ''): ParsedWordPressRoute {
  const normalizedBase = normalizeBasePath(basePath);
  const relativePath =
    normalizedBase && hasBasePathPrefix(url.pathname, normalizedBase)
      ? url.pathname.slice(normalizedBase.length) || '/'
      : url.pathname || '/';
  const segments = relativePath.split('/').filter(Boolean);
  const topicId = extractWordPressPostId(url, facts, normalizedBase);

  // Explicit search query ?s=...
  if (url.searchParams.has('s')) {
    return { isThread: false, isList: true, listKind: 'search' };
  }

  // Root or paginated index.
  if (
    segments.length === 0
    || (segments.length === 1 && segments[0] === 'index.php')
    || (segments[0] === 'page' && segments.length === 2)
  ) {
    if (topicId) {
      return { topicId, isThread: true, isList: false };
    }
    return { isThread: false, isList: true, listKind: 'latest' };
  }

  const head = segments[0]?.toLowerCase() ?? '';

  // Taxonomy / author archives.
  if (WP_ARCHIVE_HEADS.has(head)) {
    return { isThread: false, isList: true, listKind: head };
  }

  // Date-based archive (e.g., /2026/, /2026/05/, /2026/05/14/).
  if (WP_DATE_ARCHIVE_PATTERN.test(relativePath)) {
    return { isThread: false, isList: true, listKind: 'archive' };
  }

  // Date-based post permalink (/YYYY/MM/slug/ or /YYYY/MM/DD/slug/).
  const datePostMatch = WP_DATE_POST_PATTERN.exec(relativePath);
  if (datePostMatch?.[4]) {
    return {
      ...(topicId ? { topicId } : {}),
      slug: decodeURIComponentSafe(datePostMatch[4]),
      isThread: true,
      isList: false
    };
  }

  const lastSegment = segments[segments.length - 1];
  const candidateSlug =
    lastSegment && !/^\d+$/.test(lastSegment) && !WP_RESERVED_ROOT_SEGMENTS.has(head) ? decodeURIComponentSafe(lastSegment) : undefined;

  // Identified via postId or single-post body class.
  if (topicId || WP_SINGLE_BODY_PATTERN.test(facts.bodyClass)) {
    return {
      ...(topicId ? { topicId } : {}),
      ...(candidateSlug ? { slug: candidateSlug } : {}),
      isThread: true,
      isList: false
    };
  }

  // Single-segment slug fallback when page looks like a thread.
  if (segments.length === 1 && candidateSlug && facts.looksLikeThread) {
    return {
      slug: candidateSlug,
      isThread: true,
      isList: false
    };
  }

  return {
    ...(candidateSlug ? { slug: candidateSlug } : {}),
    isThread: false,
    isList: false
  };
}

function hasFallbackWordPressMarkers(facts: PageFacts): boolean {
  const generator = Object.hasOwn(facts.meta, 'generator') ? facts.meta.generator : undefined;
  if (typeof generator === 'string' && /\bWordPress\b/i.test(generator)) {
    return true;
  }
  for (const selector of facts.matches) {
    const lower = selector.toLowerCase();
    if (lower.includes('wp-content') || lower.includes('wp-includes') || lower.includes('wp-json')) {
      return true;
    }
  }
  if (WP_BODY_MARKER_PATTERN.test(facts.bodyClass)) {
    return true;
  }
  return false;
}

export function recognizeWordPress(url: URL, facts: PageFacts): RecognizedSite | null {
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname) {
    return null;
  }

  const apiLink =
    (Object.hasOwn(facts.links, 'https://api.w.org/') ? facts.links['https://api.w.org/'] : undefined)
    ?? (Object.hasOwn(facts.links, 'wp-json') ? facts.links['wp-json'] : undefined);

  let basePath = '';
  if (apiLink !== undefined && apiLink.trim().length > 0) {
    const extracted = extractRestBasePath(url, apiLink.trim());
    if (extracted === null) {
      // Explicit api.w.org link uses ?rest_route= or cross-origin: REST /wp-json/wp/v2 unavailable.
      return null;
    }
    basePath = extracted;
  } else if (!hasFallbackWordPressMarkers(facts)) {
    return null;
  }

  const siteUrl = `${url.origin}${basePath}`;
  const parsed = parseWordPressUrl(url, facts, basePath);
  const ogSiteName = Object.hasOwn(facts.meta, 'og:site_name') ? facts.meta['og:site_name']?.trim() : '';
  const canonicalLink = Object.hasOwn(facts.links, 'canonical') ? facts.links.canonical?.trim() : '';
  let safeCanonicalUrl: string | undefined;
  if (canonicalLink) {
    try {
      const parsedCanonical = new URL(canonicalLink, url);
      if (
        (parsedCanonical.protocol === 'http:' || parsedCanonical.protocol === 'https:')
        && !parsedCanonical.username
        && !parsedCanonical.password
      ) {
        safeCanonicalUrl = parsedCanonical.href;
      }
    } catch {
      // Reject malformed canonical URLs.
    }
  }

  const site: RecognizedSite = {
    siteId: 'wordpress',
    siteUrl,
    host: url.host.toLowerCase(),
    basePath,
    name: ogSiteName || url.hostname,
    isThread: parsed.isThread,
    isList: parsed.isList
  };

  if (parsed.topicId) {
    site.topicId = parsed.topicId;
  }
  if (parsed.slug) {
    site.slug = parsed.slug;
  }
  if (parsed.listKind) {
    site.listKind = parsed.listKind;
  }
  if (safeCanonicalUrl) {
    site.canonicalUrl = safeCanonicalUrl;
  } else if (parsed.topicId) {
    site.canonicalUrl = `${siteUrl}/?p=${parsed.topicId}`;
  }

  return site;
}
