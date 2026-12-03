// Reddit JSON API adapter aligned with DiscourseCopilot (.json?raw_json=1, base36 IDs, bounded morechildren).

import {
  REDDIT_SITE_URL,
  REDDIT_SUBREDDIT_PATTERN,
  isRedditHostname,
  normalizeRedditId,
  normalizeRedditPostId,
  parseRedditShredditCommentSearch,
  parseRedditShredditPostSearch,
  parseRedditUrl,
  recognizeReddit,
  stripRedditFullname
} from '../../shared/sites/reddit';
import {
  ForumAdapterError,
  clampFiniteInt,
  decodeEntities,
  isLoopbackHost,
  oneLineText,
  sanitizeBody,
  unixSecondsToIso
} from '../../shared/sites/shapes';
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
import { ForumRequestGovernor, classifyForumResponse, isChallengeBody, parseRetryAfterMs } from './governor';

const REDDIT_MORE_CHILDREN_BATCH = 100;
const REDDIT_DEFAULT_MAX_MORE_REQUESTS = 10;
const REDDIT_HARD_MAX_MORE_REQUESTS = 60;
const REDDIT_DEFAULT_MAX_CONTINUE_REQUESTS = 5;
const REDDIT_HARD_MAX_CONTINUE_REQUESTS = 20;
const REDDIT_DEFAULT_MAX_COMMENTS = 500;
const REDDIT_LIST_LIMIT = 30;
const REDDIT_SEARCH_LIMIT = 25;
const REDDIT_MAX_SEARCH_PAGE = 3;
const REDDIT_MAX_QUERY_CHARS = 240;

const REDDIT_ALLOWED_LIST_SORTS = new Set(['hot', 'new', 'top', 'rising', 'best']);
const REDDIT_ALLOWED_SEARCH_SORTS = new Set(['relevance', 'new', 'top', 'comments']);

const REDDIT_JSON_INIT: RequestInit = {
  credentials: 'include',
  headers: {
    Accept: 'application/json',
    'Cache-Control': 'no-cache'
  }
};

const REDDIT_HTML_INIT: RequestInit = {
  credentials: 'include',
  headers: {
    Accept: 'text/html,application/xhtml+xml',
    'Cache-Control': 'no-cache'
  }
};

interface RawRedditPostData {
  id?: string;
  name?: string;
  title?: string;
  permalink?: string;
  author?: string;
  selftext?: string;
  url_overridden_by_dest?: string;
  is_self?: boolean;
  score?: number;
  num_comments?: number;
  created_utc?: number;
  subreddit?: string;
  subreddit_name_prefixed?: string;
}

interface RawRedditCommentData {
  id?: string;
  name?: string;
  parent_id?: string;
  link_id?: string;
  link_title?: string;
  permalink?: string;
  author?: string;
  body?: string;
  score?: number;
  created_utc?: number;
  replies?: '' | { kind?: string; data?: { children?: RawRedditThing[] } } | null;
}

interface RawRedditMoreData {
  parent_id?: string;
  children?: string[];
}

type RawRedditThing =
  | { kind?: 't3'; data?: RawRedditPostData }
  | { kind?: 't1'; data?: RawRedditCommentData }
  | { kind?: 'more'; data?: RawRedditMoreData }
  | { kind?: string; data?: Record<string, unknown> };

interface RawRedditListing {
  kind?: string;
  data?: {
    after?: string | null;
    children?: RawRedditThing[];
  };
}

interface RawRedditMoreChildrenResponse {
  json?: {
    errors?: unknown[];
    data?: {
      things?: RawRedditThing[];
    };
  };
}

export interface RedditAdapterOptions {
  governor?: ForumRequestGovernor;
  fetchImpl?: typeof fetch;
  maxMoreRequests?: number;
  maxContinueRequests?: number;
}

function resolveRedditOrigin(site: RecognizedSite): string {
  try {
    const parsed = new URL(site.siteUrl);
    if (isLoopbackHost(parsed.hostname)) {
      return parsed.origin;
    }
    const hasExplicitPort =
      parsed.port !== ''
      && ((parsed.protocol === 'https:' && parsed.port !== '443') || (parsed.protocol === 'http:' && parsed.port !== '80'));
    if (isRedditHostname(parsed.hostname) && hasExplicitPort) {
      return parsed.origin;
    }
  } catch {
    // Fall back to canonical www.reddit.com.
  }
  return REDDIT_SITE_URL;
}

function isRedditLoginHtml(body: string): boolean {
  if (
    body.includes('data-testid="search-post-unit"')
    || body.includes('data-testid="search-sdui-comment-unit"')
    || body.includes('<faceplate-partial')
  ) {
    return false;
  }
  return (
    /<form\b[^>]*\baction=["'][^"']*login/i.test(body)
    || /<input\b[^>]*\btype=["']?password["']?/i.test(body)
    || /\blog\s*in\s+to\s+reddit\b/i.test(body)
  );
}

async function fetchShredditHtml(governor: ForumRequestGovernor, endpoint: string, origin: string, signal?: AbortSignal): Promise<string> {
  const response = await governor.fetch(endpoint, {
    ...REDDIT_HTML_INIT,
    signal
  });
  const body = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  const classification = classifyForumResponse(
    {
      status: response.status,
      ok: response.ok,
      url: response.url || endpoint,
      redirected: response.redirected,
      contentType,
      body
    },
    origin,
    { expect: 'html' }
  );

  if (classification === 'rate_limited') {
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), Date.now()) ?? 0;
    throw new ForumAdapterError('RATE_LIMITED', 'Forum rate limit reached (HTTP 429).', {
      status: 429,
      retryable: true,
      retryAfterMs
    });
  }
  if (classification === 'login_required') {
    throw new ForumAdapterError('LOGIN_REQUIRED', 'Sign in to Reddit to access this content.', {
      status: response.status,
      retryable: false,
      needsUserAction: true
    });
  }
  if (classification === 'challenge') {
    throw new ForumAdapterError('CHALLENGE', 'Reddit returned a bot protection challenge page.', {
      status: response.status,
      retryable: false,
      needsUserAction: true
    });
  }
  if (classification === 'not_found') {
    throw new ForumAdapterError('NOT_FOUND', `Requested Reddit search endpoint was not found (HTTP ${response.status}).`, {
      status: response.status,
      retryable: false
    });
  }
  if (classification === 'http_error') {
    throw new ForumAdapterError('HTTP_ERROR', `Reddit search request failed with HTTP ${response.status}.`, {
      status: response.status,
      retryable: response.status >= 500
    });
  }
  if (classification === 'empty') {
    return '';
  }

  if (isChallengeBody(body)) {
    throw new ForumAdapterError('CHALLENGE', 'Reddit returned a bot protection challenge page.', {
      status: response.status,
      retryable: false,
      needsUserAction: true
    });
  }
  if (isRedditLoginHtml(body)) {
    throw new ForumAdapterError('LOGIN_REQUIRED', 'Sign in to Reddit to access this content.', {
      status: response.status,
      retryable: false,
      needsUserAction: true
    });
  }

  return body;
}

async function fetchRedditJson<T>(
  governor: ForumRequestGovernor,
  endpoint: string,
  origin: string,
  signal?: AbortSignal
): Promise<{ data: T }> {
  try {
    return await governor.fetchJson<T>(endpoint, origin, {
      ...REDDIT_JSON_INIT,
      signal
    });
  } catch (err: unknown) {
    if (err instanceof ForumAdapterError && err.code === 'LOGIN_REQUIRED') {
      throw new ForumAdapterError('LOGIN_REQUIRED', 'Sign in to Reddit to access this content.', {
        status: err.status,
        retryable: false,
        needsUserAction: true,
        cause: err
      });
    }
    throw err;
  }
}

function extractShredditCursor(nextUrl: string): string | undefined {
  if (!nextUrl) {
    return undefined;
  }
  try {
    const parsed = new URL(nextUrl, REDDIT_SITE_URL);
    return parsed.searchParams.get('cursor')?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function cleanSubreddit(raw: string | undefined): string | undefined {
  const trimmed = raw
    ?.trim()
    .replace(/^\/?r\//i, '')
    .replace(/\/+$/, '');
  if (!trimmed) {
    return undefined;
  }
  return REDDIT_SUBREDDIT_PATTERN.test(trimmed) ? trimmed : undefined;
}

function normalizeRedditAuthor(author: string | null | undefined): string {
  const trimmed = String(author ?? '').trim();
  if (!trimmed || trimmed === '[deleted]') {
    return '[deleted]';
  }
  if (trimmed === '[removed]') {
    return '[removed]';
  }
  return trimmed.replace(/^u\//i, '');
}

function resolveRedditPostId(site: RecognizedSite, args: ReadTopicArgs): string {
  const rawUrl = args.url?.trim();
  let urlPostId: string | undefined;
  if (rawUrl) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch (error) {
      throw new ForumAdapterError('INVALID_URL', `Invalid Reddit post URL: ${rawUrl}`, { cause: error });
    }
    const parsed = parseRedditUrl(parsedUrl);
    if (!parsed) {
      throw new ForumAdapterError('INVALID_URL', `URL is not a Reddit URL: ${parsedUrl.href}`);
    }
    if (parsed.kind !== 'post') {
      throw new ForumAdapterError('INVALID_URL', `Reddit URL does not refer to a post: ${parsedUrl.href}`);
    }
    urlPostId = parsed.postId;
  }

  const rawArgId = args.topicId?.trim();
  if (rawArgId) {
    const fromArg = normalizeRedditPostId(rawArgId);
    if (!fromArg) {
      throw new ForumAdapterError('INVALID_ARGUMENT', `Invalid Reddit post ID: ${rawArgId}`);
    }
    return fromArg;
  }
  if (urlPostId) {
    return urlPostId;
  }
  const fromSite = normalizeRedditPostId(site.topicId);
  if (fromSite) {
    return fromSite;
  }
  throw new ForumAdapterError('INVALID_ARGUMENT', 'A valid Reddit base36 post ID or thread URL is required.');
}

function buildRedditPermalink(origin: string, permalink: string | undefined, fallbackPath: string): string {
  const trimmed = permalink?.trim();
  if (trimmed?.startsWith('/')) {
    return `${origin}${trimmed}`;
  }
  return `${origin}${fallbackPath}`;
}

function mapListingPost(post: RawRedditPostData, origin: string): ListItem | null {
  const id = normalizeRedditId(post.id ?? post.name);
  if (!id) {
    return null;
  }
  const subredditLabel = post.subreddit_name_prefixed || (post.subreddit ? `r/${post.subreddit}` : '');
  const excerptRaw = [subredditLabel, post.selftext?.trim() || ''].filter(Boolean).join(' \u00b7 ');
  const excerpt = oneLineText(excerptRaw, 300) || undefined;
  const lastActivity = unixSecondsToIso(post.created_utc);

  return {
    id,
    title: oneLineText(post.title) || `Post ${id}`,
    url: buildRedditPermalink(origin, post.permalink, `/comments/${id}`),
    ...(typeof post.num_comments === 'number' && Number.isInteger(post.num_comments) ? { postsCount: post.num_comments + 1 } : {}),
    ...(lastActivity ? { lastActivity } : {}),
    author: normalizeRedditAuthor(post.author),
    ...(typeof post.score === 'number' && Number.isFinite(post.score) ? { score: post.score } : {}),
    ...(post.subreddit ? { category: post.subreddit } : {}),
    ...(excerpt ? { excerpt } : {})
  };
}

interface OrderedRedditComment {
  comment: RawRedditCommentData;
  id: string;
  parentCommentId: string | null;
  depth: number;
}

class RedditCommentTree {
  readonly comments = new Map<string, RawRedditCommentData>();
  readonly children = new Map<string, string[]>();
  readonly parentById = new Map<string, string>();
  readonly pendingIds = new Set<string>();
  readonly continueFor = new Set<string>();
  private readonly rootFullname: string;

  constructor(rootFullname: string) {
    this.rootFullname = rootFullname;
  }

  private addChild(parentFullname: string, childId: string): void {
    const bucket = this.children.get(parentFullname);
    if (!bucket) {
      this.children.set(parentFullname, [childId]);
    } else if (!bucket.includes(childId)) {
      bucket.push(childId);
    }
  }

  add(things: readonly RawRedditThing[] | undefined, fallbackParentFullname: string): void {
    if (!Array.isArray(things)) {
      return;
    }

    for (const thing of things) {
      if (!thing || typeof thing !== 'object') {
        continue;
      }

      if (thing.kind === 't1' && thing.data) {
        const data = thing.data as RawRedditCommentData;
        const id = normalizeRedditId(data.id ?? data.name);
        if (!id) {
          continue;
        }
        const parentFullname = (data.parent_id?.trim() || fallbackParentFullname).toLowerCase();
        if (!this.comments.has(id)) {
          this.comments.set(id, data);
          this.parentById.set(id, parentFullname);
          this.addChild(parentFullname, id);
        }
        this.pendingIds.delete(id);

        // Reddit encodes empty replies as "" (empty string) rather than null/object.
        const replies = data.replies;
        if (replies && typeof replies === 'object' && Array.isArray(replies.data?.children)) {
          this.add(replies.data.children, `t1_${id}`);
        }
      } else if (thing.kind === 'more' && thing.data) {
        const more = thing.data as RawRedditMoreData;
        if (Array.isArray(more.children) && more.children.length > 0) {
          for (const rawId of more.children) {
            const id = normalizeRedditId(rawId);
            if (id && !this.comments.has(id)) {
              this.pendingIds.add(id);
            }
          }
        } else if (more.parent_id) {
          const parentFullname = more.parent_id.trim().toLowerCase();
          if (parentFullname !== this.rootFullname) {
            const parentCommentId = normalizeRedditId(stripRedditFullname(parentFullname, 't1_'));
            if (parentCommentId) {
              this.continueFor.add(parentCommentId);
            }
          }
        }
      }
    }
  }

  ordered(maxDepth?: number): OrderedRedditComment[] {
    const output: OrderedRedditComment[] = [];
    const seen = new Set<string>();
    const effectiveMaxDepth = typeof maxDepth === 'number' && Number.isFinite(maxDepth) ? Math.floor(maxDepth) : undefined;

    const markSubtreeSeen = (parentFullname: string): void => {
      const kids = this.children.get(parentFullname);
      if (!kids) {
        return;
      }
      for (const id of kids) {
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        markSubtreeSeen(`t1_${id}`);
      }
    };

    const walk = (parentFullname: string, parentCommentId: string | null, depth: number): void => {
      const kids = this.children.get(parentFullname);
      if (!kids) {
        return;
      }
      for (const id of kids) {
        if (seen.has(id)) {
          continue;
        }
        const comment = this.comments.get(id);
        if (!comment) {
          continue;
        }
        seen.add(id);
        if (effectiveMaxDepth === undefined || depth <= effectiveMaxDepth) {
          output.push({ comment, id, parentCommentId, depth });
          walk(`t1_${id}`, id, depth + 1);
        } else {
          // Prune entire subtree so orphan recovery never resurrects deeper descendants at depth 0.
          markSubtreeSeen(`t1_${id}`);
        }
      }
    };

    walk(this.rootFullname, null, 0);

    // Orphan recovery pass 1: emit true orphan roots (whose parent is absent from this.comments)
    // first so out-of-order orphan subtrees keep parent->child nesting and strictly honor maxDepth.
    const emitOrphanRoot = (id: string, comment: RawRedditCommentData): void => {
      seen.add(id);
      if (effectiveMaxDepth === undefined || effectiveMaxDepth >= 0) {
        output.push({ comment, id, parentCommentId: null, depth: 0 });
        walk(`t1_${id}`, id, 1);
      } else {
        markSubtreeSeen(`t1_${id}`);
      }
    };

    for (const [id, comment] of this.comments.entries()) {
      if (seen.has(id)) {
        continue;
      }
      const parentFullname = this.parentById.get(id) ?? '';
      const parentCommentId = parentFullname.startsWith('t1_') ? normalizeRedditId(parentFullname.slice(3)) : null;
      if (parentCommentId !== null && this.comments.has(parentCommentId)) {
        continue;
      }
      emitOrphanRoot(id, comment);
    }

    // Orphan recovery pass 2: emit any remaining cyclic unseen components deterministically.
    for (const [id, comment] of this.comments.entries()) {
      if (seen.has(id)) {
        continue;
      }
      emitOrphanRoot(id, comment);
    }

    return output;
  }
}

export function createRedditAdapter(options: RedditAdapterOptions = {}): SiteAdapter {
  const governor = options.governor ?? new ForumRequestGovernor({ fetchImpl: options.fetchImpl });
  const defaultMaxMore = clampFiniteInt(options.maxMoreRequests, REDDIT_DEFAULT_MAX_MORE_REQUESTS, 0, REDDIT_HARD_MAX_MORE_REQUESTS);
  const defaultMaxContinue = clampFiniteInt(
    options.maxContinueRequests,
    REDDIT_DEFAULT_MAX_CONTINUE_REQUESTS,
    0,
    REDDIT_HARD_MAX_CONTINUE_REQUESTS
  );

  return {
    id: 'reddit',

    recognize(url: URL, facts: PageFacts): RecognizedSite | null {
      return recognizeReddit(url, facts);
    },

    async listLatest(site: RecognizedSite, signal?: AbortSignal): Promise<ListShape> {
      const origin = resolveRedditOrigin(site);
      const sub = cleanSubreddit(site.subreddit);
      const sort = site.listKind && REDDIT_ALLOWED_LIST_SORTS.has(site.listKind) ? site.listKind : 'new';
      const params = new URLSearchParams({
        raw_json: '1',
        limit: String(REDDIT_LIST_LIMIT)
      });
      const endpoint = `${origin}${sub ? `/r/${sub}` : ''}/${sort}.json?${params.toString()}`;

      const { data } = await fetchRedditJson<RawRedditListing>(governor, endpoint, origin, signal);

      const children = Array.isArray(data?.data?.children) ? data.data.children : [];
      const items: ListItem[] = [];
      for (const thing of children) {
        if (thing?.kind !== 't3' || !thing.data) {
          continue;
        }
        const mapped = mapListingPost(thing.data as RawRedditPostData, origin);
        if (mapped) {
          items.push(mapped);
        }
      }

      const nextCursor = typeof data?.data?.after === 'string' && data.data.after ? data.data.after : undefined;
      return {
        items,
        ...(nextCursor ? { nextCursor, hasMore: true } : { hasMore: false })
      };
    },

    async searchForum(site: RecognizedSite, args: SearchForumArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, REDDIT_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
      const origin = resolveRedditOrigin(site);
      const sub = cleanSubreddit(args.category ?? site.subreddit);
      const sort = args.sort && REDDIT_ALLOWED_SEARCH_SORTS.has(args.sort) ? args.sort : 'relevance';
      const targetPage = clampFiniteInt(args.page, 1, 1, REDDIT_MAX_SEARCH_PAGE);

      const initialParams = new URLSearchParams({
        q: query,
        type: 'posts',
        sort
      });
      let nextPath = `/svc/shreddit/${sub ? `r/${sub}/` : ''}search/?${initialParams.toString()}`;
      let parsed = { items: [] as ReturnType<typeof parseRedditShredditPostSearch>['items'], nextUrl: '' };

      for (let currentPage = 1; currentPage <= targetPage; currentPage += 1) {
        const html = await fetchShredditHtml(governor, `${origin}${nextPath}`, origin, signal);
        parsed = parseRedditShredditPostSearch(html);
        if (currentPage < targetPage) {
          if (!parsed.nextUrl) {
            return { items: [], page: targetPage, hasMore: false };
          }
          nextPath = parsed.nextUrl;
        }
      }

      const collapsePlain = (raw: string, maxLen?: number): string => {
        const collapsed = raw.replace(/\s+/g, ' ').trim();
        return maxLen !== undefined && collapsed.length > maxLen ? collapsed.slice(0, maxLen) : collapsed;
      };

      const items: ListItem[] = parsed.items.slice(0, REDDIT_SEARCH_LIMIT).map(hit => {
        const subredditName = hit.subreddit || sub;
        return {
          id: hit.redditId,
          title: collapsePlain(hit.title) || `Post ${hit.redditId}`,
          url: buildRedditPermalink(origin, hit.url, `/comments/${hit.redditId}`),
          ...(hit.commentCount !== null ? { postsCount: hit.commentCount + 1 } : {}),
          ...(hit.date ? { lastActivity: hit.date } : {}),
          ...(hit.author ? { author: normalizeRedditAuthor(hit.author) } : {}),
          ...(hit.score !== null ? { score: hit.score } : {}),
          ...(subredditName ? { category: subredditName } : {})
        };
      });

      const nextCursor = extractShredditCursor(parsed.nextUrl);
      return {
        items,
        page: targetPage,
        ...(parsed.nextUrl ? { ...(nextCursor ? { nextCursor } : {}), hasMore: true } : { hasMore: false })
      };
    },

    async searchComments(site: RecognizedSite, args: SearchCommentsArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, REDDIT_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
      const origin = resolveRedditOrigin(site);
      const sub = cleanSubreddit(args.category ?? site.subreddit);
      const sort = args.sort && REDDIT_ALLOWED_SEARCH_SORTS.has(args.sort) ? args.sort : 'relevance';
      const targetPage = clampFiniteInt(args.page, 1, 1, REDDIT_MAX_SEARCH_PAGE);

      const initialParams = new URLSearchParams({
        q: query,
        type: 'comments',
        sort
      });
      let nextPath = `/svc/shreddit/${sub ? `r/${sub}/` : ''}search/?${initialParams.toString()}`;
      let parsed = { items: [] as ReturnType<typeof parseRedditShredditCommentSearch>['items'], nextUrl: '' };

      for (let currentPage = 1; currentPage <= targetPage; currentPage += 1) {
        const html = await fetchShredditHtml(governor, `${origin}${nextPath}`, origin, signal);
        parsed = parseRedditShredditCommentSearch(html);
        if (currentPage < targetPage) {
          if (!parsed.nextUrl) {
            return { items: [], page: targetPage, hasMore: false };
          }
          nextPath = parsed.nextUrl;
        }
      }

      const collapsePlain = (raw: string, maxLen?: number): string => {
        const collapsed = raw.replace(/\s+/g, ' ').trim();
        return maxLen !== undefined && collapsed.length > maxLen ? collapsed.slice(0, maxLen) : collapsed;
      };

      const grouped = new Map<string, { title: string; url: string; lastActivity?: string; hits: ListHit[] }>();
      for (const hit of parsed.items.slice(0, REDDIT_SEARCH_LIMIT)) {
        const listHit: ListHit = {
          author: normalizeRedditAuthor(hit.author),
          blurb: collapsePlain(hit.text, 500) || '(no text)'
        };
        const existing = grouped.get(hit.postRedditId);
        if (existing) {
          existing.hits.push(listHit);
        } else {
          grouped.set(hit.postRedditId, {
            title: collapsePlain(hit.postTitle) || `Post ${hit.postRedditId}`,
            url: buildRedditPermalink(origin, hit.url, `/comments/${hit.postRedditId}`),
            lastActivity: hit.date || undefined,
            hits: [listHit]
          });
        }
      }

      const items: ListItem[] = [];
      for (const [postId, entry] of grouped.entries()) {
        items.push({
          id: postId,
          title: entry.title,
          url: entry.url,
          ...(entry.lastActivity ? { lastActivity: entry.lastActivity } : {}),
          hits: entry.hits
        });
      }

      const nextCursor = extractShredditCursor(parsed.nextUrl);
      return {
        items,
        page: targetPage,
        ...(parsed.nextUrl ? { ...(nextCursor ? { nextCursor } : {}), hasMore: true } : { hasMore: false })
      };
    },

    async readTopic(site: RecognizedSite, args: ReadTopicArgs, signal?: AbortSignal): Promise<ThreadShape> {
      const redditId = resolveRedditPostId(site, args);
      const origin = resolveRedditOrigin(site);
      const rootFullname = `t3_${redditId}`;
      const maxComments = clampFiniteInt(args.maxComments ?? args.maxPosts, REDDIT_DEFAULT_MAX_COMMENTS, 0);

      const params = new URLSearchParams({
        raw_json: '1',
        limit: String(Math.max(1, Math.min(500, maxComments || 500))),
        depth: '10',
        sort: 'confidence'
      });
      const threadEndpoint = `${origin}/comments/${redditId}.json?${params.toString()}`;
      const { data: payload } = await fetchRedditJson<unknown>(governor, threadEndpoint, origin, signal);

      if (!Array.isArray(payload) || payload.length < 2) {
        throw new ForumAdapterError('INVALID_RESPONSE', 'Reddit thread response did not contain post and comment listings.');
      }

      const postListing = payload[0] as RawRedditListing | undefined;
      const commentListing = payload[1] as RawRedditListing | undefined;
      const postThing = postListing?.data?.children?.[0];
      if (postThing?.kind !== 't3' || !postThing.data) {
        throw new ForumAdapterError('NOT_FOUND', `Reddit post ${redditId} was not found.`, { status: 404 });
      }
      const postData = postThing.data as RawRedditPostData;

      const tree = new RedditCommentTree(rootFullname);
      tree.add(commentListing?.data?.children, rootFullname);

      // Bounded /api/morechildren.json and continue-thread expansion.
      let moreRequests = 0;
      let continueRequests = 0;
      const continued = new Set<string>();
      const requestedMoreIds = new Set<string>();

      while (tree.comments.size < maxComments) {
        if (tree.pendingIds.size > 0 && moreRequests < defaultMaxMore) {
          const remaining = maxComments - tree.comments.size;
          const batchSize = Math.min(REDDIT_MORE_CHILDREN_BATCH, remaining);
          const batch = [...tree.pendingIds].filter(id => !requestedMoreIds.has(id)).slice(0, batchSize);
          if (batch.length === 0) {
            tree.pendingIds.clear();
            continue;
          }
          for (const requestedId of batch) {
            requestedMoreIds.add(requestedId);
          }
          moreRequests += 1;

          const moreParams = new URLSearchParams({
            api_type: 'json',
            raw_json: '1',
            sort: 'confidence',
            link_id: rootFullname,
            children: batch.join(',')
          });
          const moreEndpoint = `${origin}/api/morechildren.json?${moreParams.toString()}`;
          const { data: moreData } = await fetchRedditJson<RawRedditMoreChildrenResponse>(governor, moreEndpoint, origin, signal);
          tree.add(moreData?.json?.data?.things, rootFullname);

          // Always remove already-requested IDs from pendingIds even if Reddit omitted or re-emitted them.
          for (const requestedId of requestedMoreIds) {
            tree.pendingIds.delete(requestedId);
          }
          continue;
        }

        const nextContinue = [...tree.continueFor].find(id => !continued.has(id));
        if (nextContinue && continueRequests < defaultMaxContinue) {
          continued.add(nextContinue);
          continueRequests += 1;
          const subParams = new URLSearchParams({
            raw_json: '1',
            limit: '500',
            depth: '10',
            sort: 'confidence'
          });
          const subEndpoint = `${origin}/comments/${redditId}/_/${nextContinue}.json?${subParams.toString()}`;
          const { data: subPayload } = await fetchRedditJson<unknown>(governor, subEndpoint, origin, signal);
          if (Array.isArray(subPayload) && subPayload.length >= 2) {
            const subComments = subPayload[1] as RawRedditListing | undefined;
            const firstSub = subComments?.data?.children?.[0];
            if (firstSub?.kind === 't1' && firstSub.data) {
              const subData = firstSub.data as RawRedditCommentData;
              if (subData.replies && typeof subData.replies === 'object' && Array.isArray(subData.replies.data?.children)) {
                tree.add(subData.replies.data.children, `t1_${nextContinue}`);
              }
            }
          }
          continue;
        }

        break;
      }

      const opBodyParts: string[] = [];
      if (!postData.is_self && postData.url_overridden_by_dest?.trim()) {
        opBodyParts.push(`Link: ${postData.url_overridden_by_dest.trim()}`);
      }
      const opSelfText = sanitizeBody(decodeEntities(postData.selftext));
      if (opSelfText) {
        opBodyParts.push(opSelfText);
      }

      const posts: ThreadPost[] = [
        {
          number: 1,
          postId: redditId,
          author: normalizeRedditAuthor(postData.author),
          date: unixSecondsToIso(postData.created_utc),
          body: opBodyParts.join('\n\n') || '(no text)',
          ...(typeof postData.score === 'number' && Number.isFinite(postData.score) ? { score: postData.score } : {}),
          depth: 0
        }
      ];

      const orderedComments = tree.ordered(args.maxDepth).slice(0, maxComments);
      const idToNumber = new Map<string, number>();

      for (let i = 0; i < orderedComments.length; i += 1) {
        const entry = orderedComments[i];
        if (!entry) {
          continue;
        }
        const postNumber = i + 2;
        idToNumber.set(entry.id, postNumber);
        const parentNumber = entry.parentCommentId ? idToNumber.get(entry.parentCommentId) : undefined;

        posts.push({
          number: postNumber,
          postId: entry.id,
          author: normalizeRedditAuthor(entry.comment.author),
          date: unixSecondsToIso(entry.comment.created_utc),
          body: sanitizeBody(decodeEntities(entry.comment.body)) || '(no text)',
          ...(typeof entry.comment.score === 'number' && Number.isFinite(entry.comment.score) ? { score: entry.comment.score } : {}),
          ...(parentNumber !== undefined ? { replyTo: parentNumber } : {}),
          ...(entry.parentCommentId ? { parentId: entry.parentCommentId } : {}),
          depth: entry.depth
        });
      }

      const totalPosts = Math.max(
        posts.length,
        typeof postData.num_comments === 'number' && Number.isInteger(postData.num_comments) ? postData.num_comments + 1 : posts.length
      );

      return {
        id: redditId,
        siteId: 'reddit',
        title: oneLineText(postData.title) || `Post ${redditId}`,
        url: buildRedditPermalink(origin, postData.permalink, `/comments/${redditId}`),
        posts,
        totalPosts,
        ...(postData.subreddit ? { category: postData.subreddit } : {}),
        hasMore: tree.pendingIds.size > 0 || totalPosts > posts.length
      };
    }
  };
}
