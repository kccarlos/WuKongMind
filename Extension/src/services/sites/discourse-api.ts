// Discourse JSON API adapter (SW-safe, zero DOM).

import { buildDiscourseTopicUrl, parseDiscourseUrl, recognizeDiscourse } from '../../shared/sites/discourse';
import { ForumAdapterError, clampFiniteInt, htmlToText, isSameForumUrl, oneLineHtml, sanitizeBody } from '../../shared/sites/shapes';
import type {
  ListHit,
  ListItem,
  ListShape,
  PageFacts,
  ReadTopicArgs,
  RecognizedSite,
  SearchForumArgs,
  SiteAdapter,
  ThreadPost,
  ThreadShape
} from '../../shared/types/sites';
import { ForumRequestGovernor } from './governor';

const DISCOURSE_MAX_QUERY_CHARS = 240;
const DISCOURSE_MAX_SEARCH_PAGE = 3;
const DISCOURSE_MAX_LATEST = 30;
const DISCOURSE_POST_CHUNK_SIZE = 20;
const DISCOURSE_DEFAULT_MAX_POSTS = 100;
const DISCOURSE_HARD_MAX_POSTS = 200;
const POSITIVE_ID_PATTERN = /^[1-9]\d{0,11}$/;

const DISCOURSE_JSON_INIT: RequestInit = {
  credentials: 'include',
  headers: {
    Accept: 'application/json',
    'Cache-Control': 'no-cache'
  }
};

interface RawDiscourseTopicSummary {
  id?: number;
  title?: string;
  fancy_title?: string;
  slug?: string;
  posts_count?: number;
  last_posted_at?: string;
  bumped_at?: string;
  excerpt?: string;
}

interface RawDiscourseSearchPost {
  id?: number;
  topic_id?: number;
  post_number?: number;
  username?: string;
  name?: string;
  blurb?: string;
  excerpt?: string;
  created_at?: string;
}

interface RawDiscourseSearchResponse {
  topics?: RawDiscourseTopicSummary[];
  posts?: RawDiscourseSearchPost[];
}

interface RawDiscourseLatestResponse {
  topic_list?: {
    topics?: RawDiscourseTopicSummary[];
  };
}

interface RawDiscourseActionSummary {
  id?: number;
  count?: number;
}

interface RawDiscoursePost {
  id?: number;
  post_number?: number;
  username?: string;
  name?: string;
  created_at?: string;
  cooked?: string;
  raw?: string;
  like_count?: number;
  actions_summary?: RawDiscourseActionSummary[];
  reply_to_post_number?: number | null;
}

interface RawDiscourseTopicResponse {
  id?: number;
  title?: string;
  fancy_title?: string;
  slug?: string;
  posts_count?: number;
  highest_post_number?: number;
  post_stream?: {
    posts?: RawDiscoursePost[];
    stream?: number[];
  };
}

interface RawDiscoursePostsChunkResponse {
  post_stream?: {
    posts?: RawDiscoursePost[];
  };
  posts?: RawDiscoursePost[];
}

export interface DiscourseAdapterOptions {
  governor?: ForumRequestGovernor;
  fetchImpl?: typeof fetch;
}

function assertSameSite(url: string, siteUrl: string): void {
  if (!isSameForumUrl(url, siteUrl)) {
    throw new ForumAdapterError('INVALID_URL', `Discourse request escaped site boundary: ${url}`);
  }
}

function resolveDiscourseTopicId(site: RecognizedSite, args: ReadTopicArgs): string {
  const rawUrl = args.url?.trim();
  let urlTopicId: string | undefined;
  if (rawUrl) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, site.siteUrl);
    } catch (error) {
      throw new ForumAdapterError('INVALID_URL', `Invalid Discourse topic URL: ${rawUrl}`, { cause: error });
    }
    if (!isSameForumUrl(parsedUrl, site.siteUrl)) {
      throw new ForumAdapterError('INVALID_URL', `Discourse topic URL is outside the current site: ${parsedUrl.href}`);
    }
    const route = parseDiscourseUrl(parsedUrl, site.basePath);
    if (route.kind !== 'topic') {
      throw new ForumAdapterError('INVALID_URL', `Discourse URL does not refer to a topic: ${parsedUrl.href}`);
    }
    urlTopicId = route.topicId;
  }

  const fromArg = args.topicId?.trim();
  if (fromArg) {
    if (!POSITIVE_ID_PATTERN.test(fromArg)) {
      throw new ForumAdapterError('INVALID_ARGUMENT', `Invalid Discourse topicId: ${fromArg}`);
    }
    return fromArg;
  }
  if (urlTopicId) {
    return urlTopicId;
  }
  if (site.topicId && POSITIVE_ID_PATTERN.test(site.topicId)) {
    return site.topicId;
  }
  throw new ForumAdapterError('INVALID_ARGUMENT', 'A valid positive numeric Discourse topicId or topic URL is required.');
}

function mapTopicSummary(topic: RawDiscourseTopicSummary, siteUrl: string, hits?: ListHit[]): ListItem | null {
  if (typeof topic.id !== 'number' || !Number.isInteger(topic.id) || topic.id <= 0) {
    return null;
  }
  const id = String(topic.id);
  const title = topic.title?.trim() || oneLineHtml(topic.fancy_title) || `Topic ${id}`;
  const url = buildDiscourseTopicUrl(siteUrl, id, topic.slug);
  const lastActivity = topic.last_posted_at || topic.bumped_at || undefined;
  const excerpt = oneLineHtml(topic.excerpt) || hits?.[0]?.blurb || undefined;

  return {
    id,
    title,
    url,
    ...(typeof topic.posts_count === 'number' && Number.isInteger(topic.posts_count) ? { postsCount: topic.posts_count } : {}),
    ...(lastActivity ? { lastActivity } : {}),
    ...(excerpt ? { excerpt } : {}),
    ...(hits && hits.length > 0 ? { hits } : {})
  };
}

function normalizeDiscoursePost(post: RawDiscoursePost, siteUrl: string): ThreadPost | null {
  if (typeof post.post_number !== 'number' || !Number.isInteger(post.post_number) || post.post_number <= 0) {
    return null;
  }
  const body = post.raw ? sanitizeBody(post.raw) : htmlToText(post.cooked, { baseUrl: siteUrl, stripDiscourseMeta: true });
  const likeFromSummary = Array.isArray(post.actions_summary) ? post.actions_summary.find(action => action.id === 2)?.count : undefined;
  const score = typeof post.like_count === 'number' ? post.like_count : typeof likeFromSummary === 'number' ? likeFromSummary : undefined;
  const replyTo =
    typeof post.reply_to_post_number === 'number' && Number.isInteger(post.reply_to_post_number) && post.reply_to_post_number > 0
      ? post.reply_to_post_number
      : undefined;

  return {
    number: post.post_number,
    author: (post.username || post.name || '').trim() || 'anonymous',
    body: body || '(no text)',
    ...(post.created_at ? { date: post.created_at } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(typeof post.id === 'number' && Number.isInteger(post.id) ? { postId: String(post.id) } : {})
  };
}

export function createDiscourseAdapter(options: DiscourseAdapterOptions = {}): SiteAdapter {
  const governor = options.governor ?? new ForumRequestGovernor({ fetchImpl: options.fetchImpl });

  return {
    id: 'discourse',

    recognize(url: URL, facts: PageFacts): RecognizedSite | null {
      return recognizeDiscourse(url, facts);
    },

    async searchForum(site: RecognizedSite, args: SearchForumArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, DISCOURSE_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
      const page = clampFiniteInt(args.page, 1, 1, DISCOURSE_MAX_SEARCH_PAGE);
      const base = site.siteUrl.replace(/\/+$/, '');
      const params = new URLSearchParams({ q: query, page: String(page) });
      const endpoint = `${base}/search.json?${params.toString()}`;
      assertSameSite(endpoint, site.siteUrl);

      const { data } = await governor.fetchJson<RawDiscourseSearchResponse>(endpoint, site.siteUrl, {
        ...DISCOURSE_JSON_INIT,
        signal
      });

      const hitsByTopic = new Map<number, ListHit[]>();
      if (Array.isArray(data.posts)) {
        for (const post of data.posts) {
          if (typeof post.topic_id !== 'number' || !Number.isInteger(post.topic_id)) {
            continue;
          }
          const blurb = oneLineHtml(post.blurb ?? post.excerpt);
          const hit: ListHit = {
            ...(typeof post.post_number === 'number' && Number.isInteger(post.post_number) ? { number: post.post_number } : {}),
            ...(post.username || post.name ? { author: (post.username || post.name || '').trim() } : {}),
            ...(blurb ? { blurb } : {})
          };
          const list = hitsByTopic.get(post.topic_id);
          if (list) {
            list.push(hit);
          } else {
            hitsByTopic.set(post.topic_id, [hit]);
          }
        }
      }

      const items: ListItem[] = [];
      if (Array.isArray(data.topics)) {
        for (const topic of data.topics) {
          const hits = typeof topic.id === 'number' ? hitsByTopic.get(topic.id) : undefined;
          const mapped = mapTopicSummary(topic, base, hits);
          if (mapped) {
            items.push(mapped);
          }
        }
      }

      return { items, page };
    },

    async listLatest(site: RecognizedSite, signal?: AbortSignal): Promise<ListShape> {
      const base = site.siteUrl.replace(/\/+$/, '');
      const endpoint = `${base}/latest.json`;
      assertSameSite(endpoint, site.siteUrl);

      const { data } = await governor.fetchJson<RawDiscourseLatestResponse>(endpoint, site.siteUrl, {
        ...DISCOURSE_JSON_INIT,
        signal
      });

      const topics = Array.isArray(data.topic_list?.topics) ? data.topic_list.topics.slice(0, DISCOURSE_MAX_LATEST) : [];
      const items: ListItem[] = [];
      for (const topic of topics) {
        const mapped = mapTopicSummary(topic, base);
        if (mapped) {
          items.push(mapped);
        }
      }

      return { items };
    },

    async readTopic(site: RecognizedSite, args: ReadTopicArgs, signal?: AbortSignal): Promise<ThreadShape> {
      const topicId = resolveDiscourseTopicId(site, args);
      const base = site.siteUrl.replace(/\/+$/, '');
      const endpoint = `${base}/t/${topicId}.json`;
      assertSameSite(endpoint, site.siteUrl);

      const { data } = await governor.fetchJson<RawDiscourseTopicResponse>(endpoint, site.siteUrl, {
        ...DISCOURSE_JSON_INIT,
        signal
      });

      const title = data.title?.trim() || oneLineHtml(data.fancy_title) || `Topic ${topicId}`;
      const slug = data.slug?.trim() || undefined;
      const initialPosts = Array.isArray(data.post_stream?.posts) ? data.post_stream.posts : [];
      const stream: number[] = [];
      if (Array.isArray(data.post_stream?.stream)) {
        const seenStreamIds = new Set<number>();
        for (const id of data.post_stream.stream) {
          if (typeof id === 'number' && Number.isInteger(id) && id > 0 && !seenStreamIds.has(id)) {
            seenStreamIds.add(id);
            stream.push(id);
          }
        }
      }

      const totalPosts = Math.max(
        typeof data.posts_count === 'number' ? data.posts_count : 0,
        typeof data.highest_post_number === 'number' ? data.highest_post_number : 0,
        stream.length,
        initialPosts.length
      );

      const maxPosts = clampFiniteInt(args.maxPosts, DISCOURSE_DEFAULT_MAX_POSTS, 1, DISCOURSE_HARD_MAX_POSTS);
      const hasFiniteStartPost = typeof args.startPost === 'number' && Number.isFinite(args.startPost);
      const hasFinitePage = typeof args.page === 'number' && Number.isFinite(args.page);
      const safePage = hasFinitePage ? clampFiniteInt(args.page, 1, 1) : undefined;
      const startOffset = hasFiniteStartPost
        ? Math.max(0, Math.floor(args.startPost as number) - 1)
        : safePage !== undefined
          ? Math.max(0, (safePage - 1) * maxPosts)
          : 0;

      let selectedRaw: RawDiscoursePost[];
      if (stream.length > 0) {
        const targetIds = stream.slice(startOffset, startOffset + maxPosts);
        const postsById = new Map<number, RawDiscoursePost>();
        for (const post of initialPosts) {
          if (typeof post.id === 'number' && Number.isInteger(post.id)) {
            postsById.set(post.id, post);
          }
        }

        const missingIds = targetIds.filter(id => !postsById.has(id));
        for (let i = 0; i < missingIds.length; i += DISCOURSE_POST_CHUNK_SIZE) {
          const chunk = missingIds.slice(i, i + DISCOURSE_POST_CHUNK_SIZE);
          const queryParts = chunk.map(id => `post_ids[]=${encodeURIComponent(String(id))}`).join('&');
          const chunkUrl = `${base}/t/${topicId}/posts.json?${queryParts}`;
          assertSameSite(chunkUrl, site.siteUrl);

          const { data: chunkData } = await governor.fetchJson<RawDiscoursePostsChunkResponse>(chunkUrl, site.siteUrl, {
            ...DISCOURSE_JSON_INIT,
            signal
          });
          const chunkPosts = chunkData.post_stream?.posts ?? chunkData.posts ?? [];
          for (const post of chunkPosts) {
            if (typeof post.id === 'number' && Number.isInteger(post.id)) {
              postsById.set(post.id, post);
            }
          }
        }

        selectedRaw = [];
        for (const id of targetIds) {
          const post = postsById.get(id);
          if (post) {
            selectedRaw.push(post);
          }
        }
      } else {
        selectedRaw = initialPosts.slice(startOffset, startOffset + maxPosts);
      }

      const posts = selectedRaw
        .map(post => normalizeDiscoursePost(post, base))
        .filter((post): post is ThreadPost => post !== null)
        .toSorted((a, b) => a.number - b.number);

      return {
        id: topicId,
        siteId: 'discourse',
        title,
        url: buildDiscourseTopicUrl(base, topicId, slug),
        posts,
        totalPosts,
        ...(safePage !== undefined ? { page: safePage } : {}),
        hasMore: stream.length > startOffset + maxPosts
      };
    }
  };
}
