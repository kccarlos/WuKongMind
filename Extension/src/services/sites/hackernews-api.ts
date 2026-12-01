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
const HN_ITEM_CONCURRENCY = 4;
const HN_MAX_SEARCH_PAGE = 3;
const HN_MAX_QUERY_CHARS = 240;

const PUBLIC_JSON_INIT: RequestInit = {
  credentials: 'omit',
  headers: {
    Accept: 'application/json'
  }
};

interface FirebaseHNItem {
  id: number;
  type?: 'story' | 'comment' | 'job' | 'poll' | 'pollopt';
  by?: string;
  time?: number;
  text?: string;
  dead?: boolean;
  deleted?: boolean;
  parent?: number;
  kids?: number[];
  url?: string;
  score?: number;
  title?: string;
  descendants?: number;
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

function resolveListEndpoint(listKind?: string): string {
  switch (listKind) {
    case 'top':
    case 'front':
      return 'topstories.json';
    case 'ask':
      return 'askstories.json';
    case 'show':
      return 'showstories.json';
    case 'jobs':
      return 'jobstories.json';
    case 'best':
      return 'beststories.json';
    default:
      return 'newstories.json';
  }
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

async function runBoundedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item === undefined) {
        continue;
      }
      results[idx] = await worker(item, idx);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, items.length));
  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(next());
  }
  await Promise.all(workers);
  return results;
}

export function createHackerNewsAdapter(options: HackerNewsAdapterOptions = {}): SiteAdapter {
  const governor = options.governor ?? new ForumRequestGovernor({ fetchImpl: options.fetchImpl });
  const firebaseBase = (options.firebaseBaseUrl ?? HN_FIREBASE_BASE).replace(/\/+$/, '');
  const algoliaBase = (options.algoliaBaseUrl ?? HN_ALGOLIA_BASE).replace(/\/+$/, '');
  const itemConcurrency = clampFiniteInt(options.itemConcurrency, HN_ITEM_CONCURRENCY, 1, 8);

  async function fetchFirebaseItem(id: number, signal?: AbortSignal): Promise<FirebaseHNItem | null> {
    const endpoint = `${firebaseBase}/item/${id}.json`;
    const { data } = await governor.fetchJson<FirebaseHNItem | null>(endpoint, undefined, {
      ...PUBLIC_JSON_INIT,
      signal
    });
    if (!data || typeof data !== 'object' || typeof data.id !== 'number') {
      return null;
    }
    return data;
  }

  return {
    id: 'hackernews',

    recognize(url: URL, facts: PageFacts): RecognizedSite | null {
      return recognizeHackerNews(url, facts);
    },

    async listLatest(site: RecognizedSite, signal?: AbortSignal): Promise<ListShape> {
      const listEndpoint = `${firebaseBase}/${resolveListEndpoint(site.listKind)}`;
      const { data: rawIds } = await governor.fetchJson<unknown>(listEndpoint, undefined, {
        ...PUBLIC_JSON_INIT,
        signal
      });

      const ids = Array.isArray(rawIds)
        ? rawIds
            .filter((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0)
            .slice(0, HN_MAX_LATEST)
        : [];

      const fetched = await runBoundedPool(ids, itemConcurrency, id => fetchFirebaseItem(id, signal));
      const items: ListItem[] = [];

      for (const item of fetched) {
        if (!item || item.deleted || item.dead) {
          continue;
        }
        const id = String(item.id);
        const excerptParts = [
          typeof item.score === 'number' ? `${item.score} points` : '',
          item.url?.trim() || '',
          item.text ? oneLineHtml(item.text, 200) : ''
        ].filter(Boolean);
        const excerpt = excerptParts.join(' \u00b7 ').slice(0, 300) || undefined;
        const lastActivity = unixSecondsToIso(item.time);

        items.push({
          id,
          title: oneLineHtml(item.title) || `Item ${id}`,
          url: `${HACKERNEWS_SITE_URL}/item?id=${id}`,
          postsCount: typeof item.descendants === 'number' && Number.isInteger(item.descendants) ? item.descendants + 1 : 1,
          ...(lastActivity ? { lastActivity } : {}),
          ...(item.by ? { author: item.by } : {}),
          ...(typeof item.score === 'number' ? { score: item.score } : {}),
          ...(excerpt ? { excerpt } : {})
        });
      }

      return { items };
    },

    async readTopic(site: RecognizedSite, args: ReadTopicArgs, signal?: AbortSignal): Promise<ThreadShape> {
      const itemId = resolveItemId(site, args);
      const root = await fetchFirebaseItem(Number.parseInt(itemId, 10), signal);
      if (!root || root.deleted || root.dead) {
        throw new ForumAdapterError('NOT_FOUND', `Hacker News item ${itemId} was not found.`, { status: 404 });
      }

      const maxDepth = clampFiniteInt(args.maxDepth, HN_DEFAULT_MAX_DEPTH, 0, HN_HARD_MAX_DEPTH);
      const maxComments = clampFiniteInt(args.maxComments ?? args.maxPosts, HN_DEFAULT_MAX_COMMENTS, 0, HN_HARD_MAX_COMMENTS);

      // BFS level-by-level fetching so one deep thread cannot starve top-level comments,
      // then DFS preorder flattening for exact Hacker News conversation order.
      const seenIds = new Set<number>([root.id]);
      const fetchedById = new Map<number, FirebaseHNItem>();
      let remainingBudget = maxComments;

      let currentParents: FirebaseHNItem[] = [root];
      for (let depth = 1; depth <= maxDepth && remainingBudget > 0 && currentParents.length > 0; depth += 1) {
        const nextLevelIds: number[] = [];
        for (const parent of currentParents) {
          if (!Array.isArray(parent.kids)) {
            continue;
          }
          for (const kidId of parent.kids) {
            if (remainingBudget <= 0) {
              break;
            }
            if (typeof kidId !== 'number' || !Number.isInteger(kidId) || kidId <= 0 || seenIds.has(kidId)) {
              continue;
            }
            seenIds.add(kidId);
            nextLevelIds.push(kidId);
            remainingBudget -= 1;
          }
          if (remainingBudget <= 0) {
            break;
          }
        }

        if (nextLevelIds.length === 0) {
          break;
        }

        const levelItems = await runBoundedPool(nextLevelIds, itemConcurrency, id => fetchFirebaseItem(id, signal));
        const nextParents: FirebaseHNItem[] = [];
        for (const item of levelItems) {
          if (!item) {
            continue;
          }
          fetchedById.set(item.id, item);
          nextParents.push(item);
        }
        currentParents = nextParents;
      }

      function hasLiveDescendant(item: FirebaseHNItem, visited: Set<number>): boolean {
        if (!Array.isArray(item.kids)) {
          return false;
        }
        for (const kidId of item.kids) {
          if (visited.has(kidId)) {
            continue;
          }
          const child = fetchedById.get(kidId);
          if (!child) {
            continue;
          }
          visited.add(kidId);
          const childText = htmlToText(child.text);
          if (!child.deleted && !child.dead && childText.length > 0) {
            return true;
          }
          if (hasLiveDescendant(child, visited)) {
            return true;
          }
        }
        return false;
      }

      const rootBodyParts: string[] = [];
      if (root.url?.trim()) {
        rootBodyParts.push(`Link: ${root.url.trim()}`);
      }
      const rootText = htmlToText(root.text);
      if (rootText) {
        rootBodyParts.push(rootText);
      }

      const posts: ThreadPost[] = [
        {
          number: 1,
          postId: String(root.id),
          author: root.by?.trim() || '[deleted]',
          date: unixSecondsToIso(root.time),
          body: rootBodyParts.join('\n\n') || '(no text)',
          ...(typeof root.score === 'number' ? { score: root.score } : {}),
          depth: 0
        }
      ];

      let nextPostNumber = 2;
      const emitted = new Set<number>([root.id]);

      function flattenKids(parentItem: FirebaseHNItem, parentNumber: number, commentDepth: number): void {
        if (commentDepth >= maxDepth || !Array.isArray(parentItem.kids)) {
          return;
        }
        for (const kidId of parentItem.kids) {
          if (emitted.has(kidId)) {
            continue;
          }
          const item = fetchedById.get(kidId);
          if (!item) {
            continue;
          }
          emitted.add(kidId);
          const isUnavailable = Boolean(item.deleted || item.dead);
          const text = isUnavailable ? '' : htmlToText(item.text);
          if (isUnavailable && !hasLiveDescendant(item, new Set([kidId]))) {
            continue;
          }

          const postNumber = nextPostNumber;
          nextPostNumber += 1;
          posts.push({
            number: postNumber,
            postId: String(item.id),
            author: isUnavailable ? '[deleted]' : item.by?.trim() || '[deleted]',
            date: unixSecondsToIso(item.time),
            body: isUnavailable ? (item.deleted ? '[deleted]' : '[dead]') : text || '(no text)',
            replyTo: parentNumber,
            ...(typeof item.parent === 'number' ? { parentId: String(item.parent) } : {}),
            depth: commentDepth
          });

          flattenKids(item, postNumber, commentDepth + 1);
        }
      }

      flattenKids(root, 1, 0);

      const totalPosts = Math.max(
        posts.length,
        typeof root.descendants === 'number' && Number.isInteger(root.descendants) ? root.descendants + 1 : posts.length
      );

      return {
        id: String(root.id),
        siteId: 'hackernews',
        title: oneLineHtml(root.title) || `Item ${root.id}`,
        url: `${HACKERNEWS_SITE_URL}/item?id=${root.id}`,
        posts,
        totalPosts,
        hasMore: totalPosts > posts.length
      };
    },

    async searchForum(_site: RecognizedSite, args: SearchForumArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, HN_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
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
          const objectId = hit.objectID?.trim();
          if (!objectId || !HN_ID_PATTERN.test(objectId)) {
            continue;
          }
          const excerptParts = [
            typeof hit.points === 'number' ? `${hit.points} points` : '',
            hit.url?.trim() || '',
            hit.story_text ? oneLineHtml(hit.story_text, 200) : ''
          ].filter(Boolean);
          const excerpt = excerptParts.join(' \u00b7 ').slice(0, 300) || undefined;
          const lastActivity = hit.created_at || unixSecondsToIso(hit.created_at_i);

          items.push({
            id: objectId,
            title: oneLineHtml(hit.title || hit.story_title) || `Item ${objectId}`,
            url: `${HACKERNEWS_SITE_URL}/item?id=${objectId}`,
            ...(typeof hit.num_comments === 'number' && Number.isInteger(hit.num_comments) ? { postsCount: hit.num_comments + 1 } : {}),
            ...(lastActivity ? { lastActivity } : {}),
            ...(hit.author ? { author: hit.author } : {}),
            ...(typeof hit.points === 'number' ? { score: hit.points } : {}),
            ...(excerpt ? { excerpt } : {})
          });
        }
      }

      return {
        items,
        page,
        ...(typeof data.nbPages === 'number' ? { hasMore: page < data.nbPages } : {})
      };
    },

    async searchComments(_site: RecognizedSite, args: SearchCommentsArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, HN_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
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
