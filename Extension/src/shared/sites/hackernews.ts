// Pure Hacker News site recognizer and URL parser (zero DOM / network side effects).

import type { PageFactKeys, PageFacts, RecognizedSite } from '../types/sites';

export const HACKERNEWS_HOST = 'news.ycombinator.com';
export const HACKERNEWS_SITE_URL = 'https://news.ycombinator.com';
export const HN_ID_PATTERN = /^[1-9]\d{0,11}$/;

export const HACKERNEWS_FACT_KEYS: PageFactKeys = {
  meta: [],
  links: [],
  elements: { hnmain: [] },
  selectors: ['#hnmain', 'tr.athing.submission']
};

export type ParsedHackerNewsRoute = { kind: 'item'; topicId: string } | { kind: 'list'; listKind: string } | { kind: 'other' };

const LIST_ROUTE_MAP = new Map<string, string>([
  ['', 'top'],
  ['/', 'top'],
  ['/news', 'top'],
  ['/front', 'front'],
  ['/newest', 'newest'],
  ['/ask', 'ask'],
  ['/show', 'show'],
  ['/shownew', 'show'],
  ['/jobs', 'jobs'],
  ['/best', 'best'],
  ['/active', 'top'],
  ['/classic', 'top']
]);

export function isValidHackerNewsId(raw: string | null | undefined): raw is string {
  const trimmed = String(raw ?? '').trim();
  return HN_ID_PATTERN.test(trimmed);
}

function hasExplicitNonDefaultPort(url: URL): boolean {
  if (!url.port) {
    return false;
  }
  if (url.protocol === 'https:') {
    return url.port !== '443';
  }
  if (url.protocol === 'http:') {
    return url.port !== '80';
  }
  return false;
}

export function isHackerNewsUrl(url: URL): boolean {
  if (url.hostname.toLowerCase() !== HACKERNEWS_HOST) {
    return false;
  }
  if (url.username || url.password) {
    return false;
  }
  return url.protocol === 'https:' || url.protocol === 'http:';
}

export function parseHackerNewsUrl(url: URL): ParsedHackerNewsRoute {
  if (!isHackerNewsUrl(url)) {
    return { kind: 'other' };
  }
  const normalizedPath = url.pathname.replace(/\/+$/, '') || '/';
  if (normalizedPath === '/item') {
    const id = url.searchParams.get('id')?.trim();
    if (id && HN_ID_PATTERN.test(id)) {
      return { kind: 'item', topicId: id };
    }
    return { kind: 'other' };
  }

  const listKind = LIST_ROUTE_MAP.get(normalizedPath);
  if (listKind) {
    return { kind: 'list', listKind };
  }

  return { kind: 'other' };
}

export function recognizeHackerNews(url: URL, _facts: PageFacts): RecognizedSite | null {
  if (!isHackerNewsUrl(url)) {
    return null;
  }

  const parsed = parseHackerNewsUrl(url);
  const siteUrl = hasExplicitNonDefaultPort(url) ? url.origin : HACKERNEWS_SITE_URL;
  const site: RecognizedSite = {
    siteId: 'hackernews',
    siteUrl,
    host: HACKERNEWS_HOST,
    basePath: '',
    name: 'Hacker News',
    isThread: parsed.kind === 'item',
    isList: parsed.kind === 'list',
    canonicalUrl:
      parsed.kind === 'item' ? `${HACKERNEWS_SITE_URL}/item?id=${parsed.topicId}` : `${HACKERNEWS_SITE_URL}${url.pathname || '/'}`
  };

  if (parsed.kind === 'item') {
    site.topicId = parsed.topicId;
  } else if (parsed.kind === 'list') {
    site.listKind = parsed.listKind;
  }

  return site;
}
