// Pure Reddit site recognizer, base36 ID helpers, and URL parser (zero DOM / network side effects).

import type { PageFactKeys, PageFacts, RecognizedSite } from '../types/sites';

export const REDDIT_SITE_URL = 'https://www.reddit.com';
export const REDDIT_ID_PATTERN = /^[a-z0-9]{1,10}$/;
export const REDDIT_SUBREDDIT_PATTERN = /^[A-Za-z0-9_]{2,21}$/;

const REDDIT_WEB_HOSTS = new Set([
  'reddit.com',
  'www.reddit.com',
  'old.reddit.com',
  'new.reddit.com',
  'm.reddit.com',
  'np.reddit.com',
  'sh.reddit.com'
]);

const REDDIT_SHORT_HOSTS = new Set(['redd.it', 'www.redd.it']);

const REDDIT_EXCLUDED_SUBDOMAINS = new Set(['i', 'v', 'preview', 'out', 'oauth', 'gateway', 'gql', 'styles', 'ads', 'events']);

const REDDIT_LIST_SORTS = new Set(['hot', 'new', 'top', 'rising', 'controversial', 'best']);

export const REDDIT_FACT_KEYS: PageFactKeys = {
  meta: ['og:site_name'],
  links: ['canonical'],
  elements: {},
  selectors: ['shreddit-app', 'shreddit-post', 'shreddit-comment', '#siteTable']
};

export function isValidRedditId(raw: string | null | undefined): boolean {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!REDDIT_ID_PATTERN.test(cleaned)) {
    return false;
  }
  const parsed = Number.parseInt(cleaned, 36);
  return Number.isSafeInteger(parsed) && parsed > 0;
}

export function stripRedditFullname(raw: string | null | undefined, expectedPrefix?: 't1_' | 't3_'): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return '';
  }
  if (expectedPrefix) {
    if (trimmed.toLowerCase().startsWith(expectedPrefix)) {
      return trimmed.slice(expectedPrefix.length);
    }
    return trimmed;
  }
  return trimmed.replace(/^t[13]_/i, '');
}

export function normalizeRedditId(raw: string | null | undefined): string | null {
  const stripped = stripRedditFullname(raw).trim().toLowerCase();
  return isValidRedditId(stripped) ? stripped : null;
}

export function normalizeRedditPostId(raw: string | null | undefined): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || /^t1_/i.test(trimmed)) {
    return null;
  }
  const stripped = stripRedditFullname(trimmed, 't3_').trim().toLowerCase();
  return isValidRedditId(stripped) ? stripped : null;
}

export function topicIdFromRedditId(redditId: string): string | null {
  const normalized = normalizeRedditId(redditId);
  if (!normalized) {
    return null;
  }
  const value = Number.parseInt(normalized, 36);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  return String(value);
}

export function redditIdFromTopicId(decimalTopicId: string): string | null {
  const trimmed = String(decimalTopicId ?? '').trim();
  if (!/^[1-9]\d{0,15}$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  const encoded = value.toString(36);
  return isValidRedditId(encoded) ? encoded : null;
}

export function isRedditShortHostname(hostname: string): boolean {
  return REDDIT_SHORT_HOSTS.has(hostname.trim().toLowerCase());
}

export function isRedditHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (REDDIT_WEB_HOSTS.has(host) || REDDIT_SHORT_HOSTS.has(host)) {
    return true;
  }
  if (host.endsWith('.reddit.com')) {
    const prefix = host.slice(0, -'.reddit.com'.length);
    if (!prefix || prefix.includes('.')) {
      return false;
    }
    return !REDDIT_EXCLUDED_SUBDOMAINS.has(prefix);
  }
  return false;
}

export type ParsedRedditRoute =
  | { kind: 'post'; postId: string; subreddit?: string; slug?: string; commentId?: string; canonicalUrl: string }
  | { kind: 'listing'; subreddit?: string; sort: string; canonicalUrl: string }
  | { kind: 'search'; subreddit?: string; query?: string; canonicalUrl: string }
  | { kind: 'other'; subreddit?: string };

export function parseRedditUrl(url: URL): ParsedRedditRoute | null {
  if (url.protocol !== 'https:' || url.username || url.password) {
    return null;
  }
  if (url.port && url.port !== '443') {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!isRedditHostname(host)) {
    return null;
  }

  const segments = url.pathname.split('/').filter(Boolean);

  // Case 1: Short URL (https://redd.it/{id})
  if (isRedditShortHostname(host)) {
    if (segments.length === 1) {
      const postId = normalizeRedditPostId(segments[0]);
      if (postId) {
        return {
          kind: 'post',
          postId,
          canonicalUrl: `${REDDIT_SITE_URL}/comments/${postId}`
        };
      }
    }
    return { kind: 'other' };
  }

  const seg0 = segments[0]?.toLowerCase() ?? '';
  const seg1 = segments[1] ?? '';
  const seg2 = segments[2]?.toLowerCase() ?? '';

  // Case 2: Post or comment permalink (positional check handles /r/comments/comments/{id}!).
  const commentsIndex = seg0 === 'comments' ? 0 : (seg0 === 'r' || seg0 === 'u' || seg0 === 'user') && seg2 === 'comments' ? 2 : -1;
  if (commentsIndex >= 0) {
    const postId = normalizeRedditPostId(segments[commentsIndex + 1]);
    if (postId) {
      const subreddit = commentsIndex === 2 && seg0 === 'r' && REDDIT_SUBREDDIT_PATTERN.test(seg1) ? seg1 : undefined;
      const rawSlug = segments[commentsIndex + 2];
      const slug = rawSlug && rawSlug !== '_' ? rawSlug : undefined;
      const rawCommentId = segments[commentsIndex + 3];
      const commentId = rawCommentId ? (normalizeRedditId(rawCommentId) ?? undefined) : undefined;
      const canonicalUrl = subreddit
        ? `${REDDIT_SITE_URL}/r/${subreddit}/comments/${postId}${slug ? `/${slug}` : ''}`
        : `${REDDIT_SITE_URL}/comments/${postId}`;

      return {
        kind: 'post',
        postId,
        ...(subreddit ? { subreddit } : {}),
        ...(slug ? { slug } : {}),
        ...(commentId ? { commentId } : {}),
        canonicalUrl
      };
    }
  }

  // Case 3: Subreddit listing or search.
  if (seg0 === 'r' && REDDIT_SUBREDDIT_PATTERN.test(seg1)) {
    if (segments.length === 2) {
      return {
        kind: 'listing',
        subreddit: seg1,
        sort: 'hot',
        canonicalUrl: `${REDDIT_SITE_URL}/r/${seg1}`
      };
    }
    if (segments.length === 3 && REDDIT_LIST_SORTS.has(seg2)) {
      return {
        kind: 'listing',
        subreddit: seg1,
        sort: seg2,
        canonicalUrl: `${REDDIT_SITE_URL}/r/${seg1}/${seg2}`
      };
    }
    if (seg2 === 'search') {
      const query = url.searchParams.get('q')?.trim();
      return {
        kind: 'search',
        subreddit: seg1,
        ...(query ? { query } : {}),
        canonicalUrl: `${REDDIT_SITE_URL}/r/${seg1}/search`
      };
    }
    return { kind: 'other', subreddit: seg1 };
  }

  // Case 4: Front page listing or global search.
  if (segments.length === 0) {
    return {
      kind: 'listing',
      sort: 'hot',
      canonicalUrl: REDDIT_SITE_URL
    };
  }
  if (segments.length === 1 && REDDIT_LIST_SORTS.has(seg0)) {
    return {
      kind: 'listing',
      sort: seg0,
      canonicalUrl: `${REDDIT_SITE_URL}/${seg0}`
    };
  }
  if (seg0 === 'search') {
    const query = url.searchParams.get('q')?.trim();
    return {
      kind: 'search',
      ...(query ? { query } : {}),
      canonicalUrl: `${REDDIT_SITE_URL}/search`
    };
  }

  // Case 5: Profiles and other pages.
  return { kind: 'other' };
}

export function recognizeReddit(url: URL, _facts: PageFacts): RecognizedSite | null {
  const parsed = parseRedditUrl(url);
  if (!parsed) {
    return null;
  }

  const site: RecognizedSite = {
    siteId: 'reddit',
    siteUrl: REDDIT_SITE_URL,
    host: 'www.reddit.com',
    basePath: '',
    name: parsed.subreddit ? `r/${parsed.subreddit}` : 'Reddit',
    isThread: parsed.kind === 'post',
    isList: parsed.kind === 'listing' || parsed.kind === 'search'
  };

  if (parsed.subreddit) {
    site.subreddit = parsed.subreddit;
  }

  if (parsed.kind === 'post') {
    site.topicId = parsed.postId;
    if (parsed.slug) {
      site.slug = parsed.slug;
    }
    if (parsed.commentId) {
      site.commentId = parsed.commentId;
    }
    site.canonicalUrl = parsed.canonicalUrl;
  } else if (parsed.kind === 'listing') {
    site.listKind = parsed.sort;
    site.canonicalUrl = parsed.canonicalUrl;
  } else if (parsed.kind === 'search') {
    site.listKind = 'search';
    site.canonicalUrl = parsed.canonicalUrl;
  }

  return site;
}
