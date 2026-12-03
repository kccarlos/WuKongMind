// Hacker News Firebase (v0) + Algolia (v1) adapter (SW-safe, zero DOM).

import {
  HACKERNEWS_SITE_URL,
  HN_ID_PATTERN,
  isHackerNewsUrl,
  parseHackerNewsUrl,
  recognizeHackerNews
} from '../../shared/sites/hackernews';
import { ForumAdapterError, clampFiniteInt, htmlToText, oneLineHtml, unixSecondsToIso } from '../../shared/sites/shapes';
import type {
  ListHit,
  ListItem,
  ListShape,
  PageFacts,
  ReadTopicArgs,
  RecognizedSite,
  SearchCommentsArgs,
  SearchForumArgs,
  SiteAdapter,
  ThreadPost,
  ThreadShape
} from '../../shared/types/sites';
import { ForumRequestGovernor } from './governor';

export const HN_FIREBASE_BASE = 'https://hacker-news.firebaseio.com/v0';
export const HN_ALGOLIA_BASE = 'https://hn.algolia.com/api/v1';

const HN_MAX_LATEST = 30;
const HN_DEFAULT_MAX_DEPTH = 8;
const HN_HARD_MAX_DEPTH = 15;
const HN_DEFAULT_MAX_COMMENTS = 150;
const HN_HARD_MAX_COMMENTS = 500;
const HN_MAX_SEARCH_PAGE = 3;
const HN_MAX_QUERY_CHARS = 240;

const PUBLIC_JSON_INIT: RequestInit = {
  credentials: 'omit',
  headers: {
    Accept: 'application/json'
  }
};

interface AlgoliaHNItem {
  id: number;
  type?: 'story' | 'comment' | 'job' | 'poll' | 'pollopt';
  author?: string | null;
  created_at?: string;
  created_at_i?: number;
  text?: string | null;
  url?: string | null;
  points?: number | null;
  title?: string | null;
  parent_id?: number | null;
  story_id?: number | null;
  deleted?: boolean;
  dead?: boolean;
  children?: AlgoliaHNItem[];
}

interface AlgoliaHit {
  objectID?: string;
  title?: string;
  story_title?: string;
  story_id?: number;
  url?: string;
  story_text?: string;
  comment_text?: string;
  author?: string;
  points?: number;
  num_comments?: number;
  created_at?: string;
  created_at_i?: number;
}

interface AlgoliaSearchResponse {
  hits?: AlgoliaHit[];
  nbPages?: number;
}

export interface HackerNewsAdapterOptions {
  governor?: ForumRequestGovernor;
  fetchImpl?: typeof fetch;
  firebaseBaseUrl?: string;
  algoliaBaseUrl?: string;
  itemConcurrency?: number;
}

function resolveAlgoliaListTags(listKind?: string): string {
  switch (listKind) {
    case 'ask':
      return 'ask_hn';
    case 'show':
      return 'show_hn';
    case 'jobs':
      return 'job';
    default:
      return 'story';
  }
}

function resolveAlgoliaBaseForSite(site: RecognizedSite, explicitBase: string | undefined, defaultBase: string): string {
  if (explicitBase) {
    return explicitBase;
  }
  try {
    const parsed = new URL(site.siteUrl);
    const hasExplicitPort =
      parsed.port !== ''
      && ((parsed.protocol === 'https:' && parsed.port !== '443') || (parsed.protocol === 'http:' && parsed.port !== '80'));
    if (hasExplicitPort) {
      return `${parsed.protocol}//hn.algolia.com:${parsed.port}/api/v1`;
    }
  } catch {
    // Fall back to default production Algolia base URL.
  }
  return defaultBase;
}

function resolveItemId(site: RecognizedSite, args: ReadTopicArgs): string {
  const rawUrl = args.url?.trim();
  let urlItemId: string | undefined;
  if (rawUrl) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch (error) {
      throw new ForumAdapterError('INVALID_URL', `Invalid Hacker News item URL: ${rawUrl}`, { cause: error });
    }
    if (!isHackerNewsUrl(parsedUrl)) {
      throw new ForumAdapterError('INVALID_URL', `URL is not on Hacker News: ${parsedUrl.href}`);
    }
    const parsed = parseHackerNewsUrl(parsedUrl);
    if (parsed.kind !== 'item') {
      throw new ForumAdapterError('INVALID_URL', `Hacker News URL does not refer to an item: ${parsedUrl.href}`);
    }
    urlItemId = parsed.topicId;
  }

  const argId = args.topicId?.trim();
  if (argId) {
    if (!HN_ID_PATTERN.test(argId)) {
      throw new ForumAdapterError('INVALID_ARGUMENT', `Invalid Hacker News item ID: ${argId}`);
    }
    return argId;
  }
  if (urlItemId) {
    return urlItemId;
  }
  if (site.topicId && HN_ID_PATTERN.test(site.topicId)) {
    return site.topicId;
  }
  throw new ForumAdapterError('INVALID_ARGUMENT', 'A valid positive numeric Hacker News item ID or URL is required.');
}

function dateFilterToEpochSeconds(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00Z` : trimmed;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) {
    return null;
  }
  return Math.floor(ms / 1_000);
}

function isAlgoliaItemUnavailable(item: AlgoliaHNItem): boolean {
  return Boolean(item.deleted || item.dead || (!item.author && !item.text));
}

function hasLiveAlgoliaDescendant(item: AlgoliaHNItem, visited: Set<number>): boolean {
  if (!Array.isArray(item.children)) {
    return false;
  }
  for (const child of item.children) {
    if (!child || typeof child.id !== 'number' || visited.has(child.id)) {
      continue;
    }
    visited.add(child.id);
    const unavailable = isAlgoliaItemUnavailable(child);
    const text = unavailable ? '' : htmlToText(child.text ?? undefined);
    if (!unavailable && text.length > 0) {
      return true;
    }
    if (hasLiveAlgoliaDescendant(child, visited)) {
      return true;
    }
  }
  return false;
}

function countAlgoliaComments(item: AlgoliaHNItem, seen: Set<number>): number {
  if (!Array.isArray(item.children)) {
    return 0;
  }
  let count = 0;
  for (const child of item.children) {
    if (!child || typeof child.id !== 'number' || seen.has(child.id)) {
      continue;
    }
    seen.add(child.id);
    const unavailable = isAlgoliaItemUnavailable(child);
    if (!unavailable || hasLiveAlgoliaDescendant(child, new Set([child.id]))) {
      count += 1;
    }
    count += countAlgoliaComments(child, seen);
  }
  return count;
}

function mapAlgoliaStoryHit(hit: AlgoliaHit): ListItem | null {
  const objectId = hit.objectID?.trim();
  if (!objectId || !HN_ID_PATTERN.test(objectId)) {
    return null;
  }
  const excerptParts = [
    typeof hit.points === 'number' ? `${hit.points} points` : '',
    hit.url?.trim() || '',
    hit.story_text ? oneLineHtml(hit.story_text, 200) : ''
  ].filter(Boolean);
  const excerpt = excerptParts.join(' \u00b7 ').slice(0, 300) || undefined;
  const lastActivity = hit.created_at || unixSecondsToIso(hit.created_at_i);

  return {
    id: objectId,
    title: oneLineHtml(hit.title || hit.story_title) || `Item ${objectId}`,
    url: `${HACKERNEWS_SITE_URL}/item?id=${objectId}`,
    ...(typeof hit.num_comments === 'number' && Number.isInteger(hit.num_comments) ? { postsCount: hit.num_comments + 1 } : {}),
    ...(lastActivity ? { lastActivity } : {}),
    ...(hit.author ? { author: hit.author } : {}),
    ...(typeof hit.points === 'number' ? { score: hit.points } : {}),
    ...(excerpt ? { excerpt } : {})
  };
}

export function createHackerNewsAdapter(options: HackerNewsAdapterOptions = {}): SiteAdapter {
  const governor = options.governor ?? new ForumRequestGovernor({ fetchImpl: options.fetchImpl });
  const explicitAlgoliaBase = options.algoliaBaseUrl ? options.algoliaBaseUrl.replace(/\/+$/, '') : undefined;
  const defaultAlgoliaBase = HN_ALGOLIA_BASE.replace(/\/+$/, '');

  return {
    id: 'hackernews',

    recognize(url: URL, facts: PageFacts): RecognizedSite | null {
      return recognizeHackerNews(url, facts);
    },

    async listLatest(site: RecognizedSite, signal?: AbortSignal): Promise<ListShape> {
      const algoliaBase = resolveAlgoliaBaseForSite(site, explicitAlgoliaBase, defaultAlgoliaBase);
      const params = new URLSearchParams({
        tags: resolveAlgoliaListTags(site.listKind),
        hitsPerPage: String(HN_MAX_LATEST)
      });
      const endpoint = `${algoliaBase}/search_by_date?${params.toString()}`;
      const { data } = await governor.fetchJson<AlgoliaSearchResponse>(endpoint, undefined, {
        ...PUBLIC_JSON_INIT,
        signal
      });

      const items: ListItem[] = [];
      if (Array.isArray(data.hits)) {
        for (const hit of data.hits) {
          const mapped = mapAlgoliaStoryHit(hit);
          if (mapped) {
            items.push(mapped);
          }
        }
      }

      return { items };
    },

    async readTopic(site: RecognizedSite, args: ReadTopicArgs, signal?: AbortSignal): Promise<ThreadShape> {
      const itemId = resolveItemId(site, args);
      const algoliaBase = resolveAlgoliaBaseForSite(site, explicitAlgoliaBase, defaultAlgoliaBase);
      const endpoint = `${algoliaBase}/items/${itemId}`;
      const { data: root } = await governor.fetchJson<AlgoliaHNItem | null>(endpoint, undefined, {
        ...PUBLIC_JSON_INIT,
        signal
      });
      if (!root || typeof root !== 'object' || typeof root.id !== 'number' || root.deleted || root.dead) {
        throw new ForumAdapterError('NOT_FOUND', `Hacker News item ${itemId} was not found.`, { status: 404 });
      }

      const maxDepth = clampFiniteInt(args.maxDepth, HN_DEFAULT_MAX_DEPTH, 0, HN_HARD_MAX_DEPTH);
      const maxComments = clampFiniteInt(args.maxComments ?? args.maxPosts, HN_DEFAULT_MAX_COMMENTS, 0, HN_HARD_MAX_COMMENTS);

      const rootBodyParts: string[] = [];
      if (root.url?.trim()) {
        rootBodyParts.push(`Link: ${root.url.trim()}`);
      }
      const rootText = htmlToText(root.text ?? undefined);
      if (rootText) {
        rootBodyParts.push(rootText);
      }

      const posts: ThreadPost[] = [
        {
          number: 1,
          postId: String(root.id),
          author: root.author?.trim() || '[deleted]',
          date: unixSecondsToIso(root.created_at_i) || root.created_at || '',
          body: rootBodyParts.join('\n\n') || '(no text)',
          ...(typeof root.points === 'number' ? { score: root.points } : {}),
          depth: 0
        }
      ];

      let nextPostNumber = 2;
      let remainingBudget = maxComments;
      const emitted = new Set<number>([root.id]);

      function flattenChildren(parentItem: AlgoliaHNItem, parentNumber: number, commentDepth: number): void {
        if (commentDepth >= maxDepth || remainingBudget <= 0 || !Array.isArray(parentItem.children)) {
          return;
        }
        for (const item of parentItem.children) {
          if (remainingBudget <= 0) {
            break;
          }
          if (!item || typeof item.id !== 'number' || emitted.has(item.id)) {
            continue;
          }
          emitted.add(item.id);
          const isUnavailable = isAlgoliaItemUnavailable(item);
          const text = isUnavailable ? '' : htmlToText(item.text ?? undefined);
          if (isUnavailable && !hasLiveAlgoliaDescendant(item, new Set([item.id]))) {
            continue;
          }

          const postNumber = nextPostNumber;
          nextPostNumber += 1;
          remainingBudget -= 1;

          const parentId = typeof item.parent_id === 'number' ? String(item.parent_id) : String(parentItem.id);
          posts.push({
            number: postNumber,
            postId: String(item.id),
            author: isUnavailable ? '[deleted]' : item.author?.trim() || '[deleted]',
            date: unixSecondsToIso(item.created_at_i) || item.created_at || '',
            body: isUnavailable ? (item.dead ? '[dead]' : '[deleted]') : text || '(no text)',
            replyTo: parentNumber,
            parentId,
            depth: commentDepth
          });

          flattenChildren(item, postNumber, commentDepth + 1);
        }
      }

      flattenChildren(root, 1, 0);

      const totalCommentCount = countAlgoliaComments(root, new Set([root.id]));
      const totalPosts = Math.max(posts.length, totalCommentCount + 1);

      return {
        id: String(root.id),
        siteId: 'hackernews',
        title: oneLineHtml(root.title ?? undefined) || `Item ${root.id}`,
        url: `${HACKERNEWS_SITE_URL}/item?id=${root.id}`,
        posts,
        totalPosts,
        hasMore: totalPosts > posts.length
      };
    },

    async searchForum(site: RecognizedSite, args: SearchForumArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, HN_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
      const algoliaBase = resolveAlgoliaBaseForSite(site, explicitAlgoliaBase, defaultAlgoliaBase);
      const page = clampFiniteInt(args.page, 1, 1, HN_MAX_SEARCH_PAGE);
      const endpointPath = args.sort === 'new' ? 'search_by_date' : 'search';
      const params = new URLSearchParams({
        query,
        tags: 'story',
        page: String(page - 1),
        hitsPerPage: '20'
      });

      const numericFilters: string[] = [];
      const afterEpoch = dateFilterToEpochSeconds(args.after);
      const beforeEpoch = dateFilterToEpochSeconds(args.before);
      if (afterEpoch !== null) {
        numericFilters.push(`created_at_i>${afterEpoch}`);
      }
      if (beforeEpoch !== null) {
        numericFilters.push(`created_at_i<${beforeEpoch}`);
      }
      if (numericFilters.length > 0) {
        params.set('numericFilters', numericFilters.join(','));
      }

      const endpoint = `${algoliaBase}/${endpointPath}?${params.toString()}`;
      const { data } = await governor.fetchJson<AlgoliaSearchResponse>(endpoint, undefined, {
        ...PUBLIC_JSON_INIT,
        signal
      });

      const items: ListItem[] = [];
      if (Array.isArray(data.hits)) {
        for (const hit of data.hits) {
          const mapped = mapAlgoliaStoryHit(hit);
          if (mapped) {
            items.push(mapped);
          }
        }
      }

      return {
        items,
        page,
        ...(typeof data.nbPages === 'number' ? { hasMore: page < data.nbPages } : {})
      };
    },

    async searchComments(site: RecognizedSite, args: SearchCommentsArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, HN_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
      const algoliaBase = resolveAlgoliaBaseForSite(site, explicitAlgoliaBase, defaultAlgoliaBase);
      const page = clampFiniteInt(args.page, 1, 1, HN_MAX_SEARCH_PAGE);
      const endpointPath = args.sort === 'new' ? 'search_by_date' : 'search';
      const params = new URLSearchParams({
        query,
        tags: 'comment',
        page: String(page - 1),
        hitsPerPage: '10'
      });

      const numericFilters: string[] = [];
      const afterEpoch = dateFilterToEpochSeconds(args.after);
      const beforeEpoch = dateFilterToEpochSeconds(args.before);
      if (afterEpoch !== null) {
        numericFilters.push(`created_at_i>${afterEpoch}`);
      }
      if (beforeEpoch !== null) {
        numericFilters.push(`created_at_i<${beforeEpoch}`);
      }
      if (numericFilters.length > 0) {
        params.set('numericFilters', numericFilters.join(','));
      }

      const endpoint = `${algoliaBase}/${endpointPath}?${params.toString()}`;
      const { data } = await governor.fetchJson<AlgoliaSearchResponse>(endpoint, undefined, {
        ...PUBLIC_JSON_INIT,
        signal
      });

      const grouped = new Map<string, { title: string; lastActivity?: string; hits: ListHit[] }>();
      if (Array.isArray(data.hits)) {
        for (const hit of data.hits) {
          if (typeof hit.story_id !== 'number' || !Number.isInteger(hit.story_id) || hit.story_id <= 0) {
            continue;
          }
          const storyId = String(hit.story_id);
          const listHit: ListHit = {
            author: hit.author?.trim() || '[deleted]',
            blurb: oneLineHtml(hit.comment_text, 500) || '(no text)'
          };
          const existing = grouped.get(storyId);
          if (existing) {
            existing.hits.push(listHit);
          } else {
            grouped.set(storyId, {
              title: oneLineHtml(hit.story_title) || `Item ${storyId}`,
              lastActivity: hit.created_at || unixSecondsToIso(hit.created_at_i),
              hits: [listHit]
            });
          }
        }
      }

      const items: ListItem[] = [];
      for (const [storyId, group] of grouped.entries()) {
        items.push({
          id: storyId,
          title: group.title,
          url: `${HACKERNEWS_SITE_URL}/item?id=${storyId}`,
          ...(group.lastActivity ? { lastActivity: group.lastActivity } : {}),
          hits: group.hits
        });
      }

      return {
        items,
        page,
        ...(typeof data.nbPages === 'number' ? { hasMore: page < data.nbPages } : {})
      };
    }
  };
}
