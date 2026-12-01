// Barrel exports, merged PageFactKeys, and pure site recognition across all 4 built-in forums.

import type { PageFactKeys, PageFacts, RecognizedSite } from '../types/sites';
import { DISCOURSE_FACT_KEYS, recognizeDiscourse } from './discourse';
import { HACKERNEWS_FACT_KEYS, recognizeHackerNews } from './hackernews';
import { REDDIT_FACT_KEYS, recognizeReddit } from './reddit';
import { createEmptyPageFacts } from './shapes';
import { WORDPRESS_FACT_KEYS, recognizeWordPress } from './wordpress';

export {
  buildDiscourseTopicUrl,
  DISCOURSE_FACT_KEYS,
  discoursePostNumber,
  looseDiscourseTopicId,
  parseDiscourseUrl,
  recognizeDiscourse
} from './discourse';
export type { ParsedDiscourseRoute } from './discourse';

export {
  HACKERNEWS_FACT_KEYS,
  HACKERNEWS_HOST,
  HACKERNEWS_SITE_URL,
  HN_ID_PATTERN,
  isHackerNewsUrl,
  isValidHackerNewsId,
  parseHackerNewsUrl,
  recognizeHackerNews
} from './hackernews';
export type { ParsedHackerNewsRoute } from './hackernews';

export {
  isRedditHostname,
  isRedditShortHostname,
  isValidRedditId,
  normalizeRedditId,
  normalizeRedditPostId,
  parseRedditUrl,
  REDDIT_FACT_KEYS,
  REDDIT_ID_PATTERN,
  REDDIT_SITE_URL,
  REDDIT_SUBREDDIT_PATTERN,
  recognizeReddit,
  redditIdFromTopicId,
  stripRedditFullname,
  topicIdFromRedditId
} from './reddit';
export type { ParsedRedditRoute } from './reddit';

export {
  BLOCK_SEPARATOR,
  clampFiniteInt,
  createEmptyPageFacts,
  DEFAULT_THREAD_PAGE_SIZE,
  decodeEntities,
  decodeURIComponentSafe,
  filterThreadPosts,
  ForumAdapterError,
  formatAuthorToken,
  formatListShape,
  formatPostBlock,
  formatThreadShape,
  formatUtcTimestamp,
  hasBasePathPrefix,
  htmlToText,
  isAllowedSiteProtocol,
  isLoopbackHost,
  isSameForumUrl,
  normalizeBasePath,
  normalizeSiteUrl,
  oneLineHtml,
  oneLineText,
  parseSiteUrl,
  resolveRelativeUrl,
  SITE_IDS,
  sanitizeBody,
  siteUrlFromPageUrl,
  unixSecondsToIso,
  wpGmtToIso
} from './shapes';
export type {
  FormatListOptions,
  FormatThreadOptions,
  ForumAdapterErrorCode,
  ForumAdapterErrorOptions,
  ForumShape,
  HtmlToTextOptions,
  ListHit,
  ListItem,
  ListShape,
  PageFactKeys,
  PageFacts,
  PageFeedLink,
  PostItem,
  ReadTopicArgs,
  RecognizedSite,
  SearchCommentsArgs,
  SearchForumArgs,
  SiteAdapter,
  SiteId,
  ThreadPost,
  ThreadShape
} from './shapes';

export { parseWordPressUrl, recognizeWordPress, WORDPRESS_FACT_KEYS } from './wordpress';
export type { ParsedWordPressRoute } from './wordpress';

export function mergePageFactKeys(keySets: readonly PageFactKeys[]): PageFactKeys {
  const meta = new Set<string>(['og:title', 'og:site_name', 'generator', 'application-name']);
  const links = new Set<string>(['canonical', 'alternate']);
  const elements: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  const selectors = new Set<string>();

  for (const keys of keySets) {
    for (const m of keys.meta) {
      meta.add(m);
    }
    for (const l of keys.links) {
      links.add(l);
    }
    for (const [elId, attrs] of Object.entries(keys.elements)) {
      const existing = Object.hasOwn(elements, elId) ? elements[elId] : undefined;
      const merged = new Set<string>(existing ?? []);
      for (const attr of attrs) {
        merged.add(attr);
      }
      elements[elId] = [...merged];
    }
    for (const selector of keys.selectors) {
      selectors.add(selector);
    }
  }

  return {
    meta: [...meta],
    links: [...links],
    elements: { ...elements },
    selectors: [...selectors]
  };
}

export const BUILTIN_PAGE_FACT_KEYS: PageFactKeys = mergePageFactKeys([
  DISCOURSE_FACT_KEYS,
  WORDPRESS_FACT_KEYS,
  HACKERNEWS_FACT_KEYS,
  REDDIT_FACT_KEYS
]);

export function recognizeBuiltInSite(url: URL | string, facts?: Partial<PageFacts>): RecognizedSite | null {
  let parsed: URL;
  try {
    parsed = url instanceof URL ? url : new URL(url);
  } catch {
    return null;
  }
  const fullFacts = createEmptyPageFacts(parsed.href, facts);
  return (
    recognizeDiscourse(parsed, fullFacts)
    ?? recognizeWordPress(parsed, fullFacts)
    ?? recognizeHackerNews(parsed, fullFacts)
    ?? recognizeReddit(parsed, fullFacts)
  );
}
