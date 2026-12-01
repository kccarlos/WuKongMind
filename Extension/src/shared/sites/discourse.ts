// Pure Discourse site recognizer and URL parser (zero DOM / network side effects).

import type { PageFactKeys, PageFacts, RecognizedSite } from '../types/sites';
import { decodeURIComponentSafe, hasBasePathPrefix, normalizeBasePath } from './shapes';

const POSITIVE_ID_PATTERN = /^[1-9]\d{0,11}$/;
const LIST_SEGMENTS = new Set(['latest', 'top', 'new', 'unread', 'categories', 'hot', 'tag', 'tags']);

export const DISCOURSE_FACT_KEYS: PageFactKeys = {
  meta: ['generator', 'discourse-base-uri', 'og:site_name', 'discourse_theme_id', 'discourse_current_homepage'],
  links: ['canonical'],
  elements: {
    'data-discourse-setup': ['baseUri'],
    'discourse-meta': [],
    'data-preloaded': ['preloaded:currentUser.username']
  },
  selectors: [
    '#data-discourse-setup',
    '#discourse-meta',
    '[data-discourse-setup]',
    '[data-discourse-theme]',
    '.current-user',
    '[data-current-user]'
  ]
};

export type ParsedDiscourseRoute =
  | { kind: 'topic'; topicId: string; slug?: string; postNumber?: number }
  | { kind: 'category'; categoryPath: string }
  | { kind: 'list'; listKind: string }
  | { kind: 'search'; query?: string }
  | { kind: 'other' };

function isPositiveIntegerToken(value: string | undefined): value is string {
  return value !== undefined && POSITIVE_ID_PATTERN.test(value);
}

export function buildDiscourseTopicUrl(siteUrl: string, topicId: string, slug?: string): string {
  const base = siteUrl.replace(/\/+$/, '');
  const cleanSlug = slug?.trim();
  if (cleanSlug) {
    return `${base}/t/${encodeURIComponent(cleanSlug)}/${topicId}`;
  }
  return `${base}/t/${topicId}`;
}

export function parseDiscourseUrl(url: URL, basePath = ''): ParsedDiscourseRoute {
  const normalizedBase = normalizeBasePath(basePath);
  if (!hasBasePathPrefix(url.pathname, normalizedBase)) {
    return { kind: 'other' };
  }
  const relativePath = normalizedBase ? url.pathname.slice(normalizedBase.length) : url.pathname;
  const segments = relativePath.split('/').filter(Boolean);

  if (segments.length === 0) {
    return { kind: 'list', listKind: 'latest' };
  }

  const head = segments[0]?.toLowerCase() ?? '';
  if (head === 't' && segments.length >= 2) {
    const second = segments[1];
    const third = segments[2];
    const fourth = segments[3];

    // Case A: /t/{id}[/{postNumber}]
    if (isPositiveIntegerToken(second)) {
      const postNumber = isPositiveIntegerToken(third) ? Number.parseInt(third, 10) : undefined;
      return {
        kind: 'topic',
        topicId: second,
        ...(postNumber !== undefined ? { postNumber } : {})
      };
    }

    // Case B: /t/{slug}/{id}[/{postNumber}]
    if (second && isPositiveIntegerToken(third)) {
      const postNumber = isPositiveIntegerToken(fourth) ? Number.parseInt(fourth, 10) : undefined;
      return {
        kind: 'topic',
        topicId: third,
        slug: decodeURIComponentSafe(second),
        ...(postNumber !== undefined ? { postNumber } : {})
      };
    }

    return { kind: 'other' };
  }

  if (head === 'c') {
    return { kind: 'category', categoryPath: segments.slice(1).join('/') };
  }

  if (LIST_SEGMENTS.has(head)) {
    return { kind: 'list', listKind: head };
  }

  if (head === 'search') {
    const query = url.searchParams.get('q')?.trim();
    return { kind: 'search', ...(query ? { query } : {}) };
  }

  return { kind: 'other' };
}

export function looseDiscourseTopicId(url: URL): string | null {
  const segments = url.pathname.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]?.toLowerCase() !== 't') {
      continue;
    }
    const next = segments[i + 1];
    const afterNext = segments[i + 2];
    if (isPositiveIntegerToken(next)) {
      return next;
    }
    if (next && isPositiveIntegerToken(afterNext)) {
      return afterNext;
    }
  }
  return null;
}

export function discoursePostNumber(url: URL): number | null {
  const segments = url.pathname.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]?.toLowerCase() !== 't') {
      continue;
    }
    const next = segments[i + 1];
    const afterNext = segments[i + 2];
    const third = segments[i + 3];
    if (isPositiveIntegerToken(next)) {
      return isPositiveIntegerToken(afterNext) ? Number.parseInt(afterNext, 10) : null;
    }
    if (next && isPositiveIntegerToken(afterNext)) {
      return isPositiveIntegerToken(third) ? Number.parseInt(third, 10) : null;
    }
  }
  return null;
}

function hasDiscourseMarkers(facts: PageFacts): boolean {
  const generator = Object.hasOwn(facts.meta, 'generator') ? facts.meta.generator : undefined;
  if (typeof generator === 'string' && /\bDiscourse\b/i.test(generator)) {
    return true;
  }

  if (Object.hasOwn(facts.meta, 'discourse-base-uri')) {
    return true;
  }

  for (const key of Object.keys(facts.meta)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('discourse_') || lower.startsWith('discourse-')) {
      return true;
    }
  }

  if (Object.hasOwn(facts.elements, 'data-discourse-setup') || Object.hasOwn(facts.elements, 'discourse-meta')) {
    return true;
  }

  for (const selector of facts.matches) {
    if (selector.toLowerCase().includes('discourse')) {
      return true;
    }
  }

  return false;
}

export function recognizeDiscourse(url: URL, facts: PageFacts): RecognizedSite | null {
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname) {
    return null;
  }
  if (!hasDiscourseMarkers(facts)) {
    return null;
  }

  const setupEl = Object.hasOwn(facts.elements, 'data-discourse-setup') ? facts.elements['data-discourse-setup'] : undefined;
  const setupBaseUri = setupEl && Object.hasOwn(setupEl, 'baseUri') ? setupEl.baseUri : undefined;
  const rawBaseUri = setupBaseUri ?? (Object.hasOwn(facts.meta, 'discourse-base-uri') ? facts.meta['discourse-base-uri'] : '') ?? '';
  const basePath = normalizeBasePath(rawBaseUri);
  if (!hasBasePathPrefix(url.pathname, basePath)) {
    return null;
  }

  const siteUrl = `${url.origin}${basePath}`;
  const parsed = parseDiscourseUrl(url, basePath);
  const ogSiteName = Object.hasOwn(facts.meta, 'og:site_name') ? facts.meta['og:site_name']?.trim() : '';

  const site: RecognizedSite = {
    siteId: 'discourse',
    siteUrl,
    host: url.host.toLowerCase(),
    basePath,
    name: ogSiteName || url.hostname,
    isThread: parsed.kind === 'topic',
    isList: parsed.kind === 'list' || parsed.kind === 'category' || parsed.kind === 'search'
  };

  if (parsed.kind === 'topic') {
    site.topicId = parsed.topicId;
    if (parsed.slug) {
      site.slug = parsed.slug;
    }
    if (parsed.postNumber !== undefined) {
      site.postNumber = parsed.postNumber;
    }
    site.canonicalUrl = buildDiscourseTopicUrl(siteUrl, parsed.topicId, parsed.slug);
  } else if (parsed.kind === 'category') {
    site.listKind = 'category';
    if (parsed.categoryPath) {
      site.category = parsed.categoryPath;
    }
  } else if (parsed.kind === 'list') {
    site.listKind = parsed.listKind;
  } else if (parsed.kind === 'search') {
    site.listKind = 'search';
  }

  return site;
}
