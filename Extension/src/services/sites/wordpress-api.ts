// WordPress REST API (/wp-json/wp/v2) adapter (SW-safe, zero DOM).

import {
  ForumAdapterError,
  clampFiniteInt,
  createEmptyPageFacts,
  htmlToText,
  isSameForumUrl,
  oneLineHtml,
  oneLineText,
  wpGmtToIso
} from '../../shared/sites/shapes';
import { parseWordPressUrl, recognizeWordPress } from '../../shared/sites/wordpress';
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
import { ForumRequestGovernor, isAbortError } from './governor';

const WP_COMMENTS_PER_PAGE = 100;
const WP_POSTS_PER_SEARCH = 20;
const WP_COMMENTS_PER_SEARCH = 10;
const WP_LATEST_COUNT = 30;
const WP_MAX_SEARCH_PAGE = 3;
const WP_MAX_COMMENT_PAGES = 10;
const WP_MAX_QUERY_CHARS = 240;
const WP_ID_PATTERN = /^[1-9]\d{0,11}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const ARTICLE_FIELDS = 'id,title,link,date_gmt,modified_gmt,content,author,_embedded,_links';
const LIST_FIELDS = 'id,title,link,date_gmt,excerpt,author,_embedded,_links';
const COMMENT_FIELDS = 'id,parent,author_name,date_gmt,content';

const WP_JSON_INIT: RequestInit = {
  credentials: 'include',
  headers: {
    Accept: 'application/json',
    'Cache-Control': 'no-cache'
  }
};

interface RawWpRendered {
  rendered?: string;
}

interface RawWpPost {
  id?: number;
  title?: RawWpRendered;
  link?: string;
  date_gmt?: string;
  modified_gmt?: string;
  excerpt?: RawWpRendered;
  content?: RawWpRendered;
  _embedded?: {
    author?: Array<{ name?: string }>;
  };
}

interface RawWpSearchResult {
  id?: number;
  title?: string;
  url?: string;
}

interface RawWpCategory {
  id?: number;
  name?: string;
  slug?: string;
}

interface RawWpComment {
  id?: number;
  post?: number;
  parent?: number;
  author_name?: string;
  date_gmt?: string;
  content?: RawWpRendered;
}

export interface WordPressAdapterOptions {
  governor?: ForumRequestGovernor;
  fetchImpl?: typeof fetch;
}

function assertSameSite(url: string, siteUrl: string): void {
  if (!isSameForumUrl(url, siteUrl)) {
    throw new ForumAdapterError('INVALID_URL', `WordPress request escaped site boundary: ${url}`);
  }
}

function sameOriginOrFallback(candidate: string | undefined, fallback: string, siteUrl: string): string {
  const trimmed = candidate?.trim();
  if (trimmed && isSameForumUrl(trimmed, siteUrl)) {
    return trimmed;
  }
  return fallback;
}

function extractEmbeddedAuthor(post: RawWpPost): string | undefined {
  const rawName = post._embedded?.author?.[0]?.name;
  const cleaned = oneLineText(rawName);
  return cleaned || undefined;
}

function mapWpPostListItem(post: RawWpPost, siteUrl: string): ListItem | null {
  if (typeof post.id !== 'number' || !Number.isInteger(post.id) || post.id <= 0) {
    return null;
  }
  const id = String(post.id);
  const title = oneLineHtml(post.title?.rendered) || `Post ${id}`;
  const url = sameOriginOrFallback(post.link, `${siteUrl}/?p=${id}`, siteUrl);
  const lastActivity = wpGmtToIso(post.date_gmt);
  const author = extractEmbeddedAuthor(post);
  const excerpt = oneLineHtml(post.excerpt?.rendered, 300) || undefined;

  return {
    id,
    title,
    url,
    ...(lastActivity ? { lastActivity } : {}),
    ...(author ? { author } : {}),
    ...(excerpt ? { excerpt } : {})
  };
}

function formatWpDateParam(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (ISO_DATE_PATTERN.test(trimmed)) {
    return `${trimmed}T00:00:00`;
  }
  return trimmed;
}

function parsePositiveHeaderInt(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name)?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) ? value : undefined;
}

export function createWordPressAdapter(options: WordPressAdapterOptions = {}): SiteAdapter {
  const governor = options.governor ?? new ForumRequestGovernor({ fetchImpl: options.fetchImpl });

  async function resolveCategoryId(siteUrl: string, rawCategory: string, signal?: AbortSignal): Promise<number> {
    const query = rawCategory.trim();
    const params = new URLSearchParams({
      search: query,
      per_page: '10',
      _fields: 'id,name,slug'
    });
    const endpoint = `${siteUrl}/wp-json/wp/v2/categories?${params.toString()}`;
    assertSameSite(endpoint, siteUrl);

    const { data } = await governor.fetchJson<RawWpCategory[]>(endpoint, siteUrl, { ...WP_JSON_INIT, signal });
    if (!Array.isArray(data) || data.length === 0) {
      throw new ForumAdapterError('INVALID_ARGUMENT', `WordPress category "${query}" was not found.`);
    }
    const lower = query.toLowerCase();
    const exact = data.find(
      cat =>
        typeof cat.id === 'number' && (oneLineText(cat.name).toLowerCase() === lower || (cat.slug ?? '').trim().toLowerCase() === lower)
    );
    const chosen = exact ?? data.find(cat => typeof cat.id === 'number');
    if (typeof chosen?.id !== 'number') {
      throw new ForumAdapterError('INVALID_ARGUMENT', `WordPress category "${query}" was not found.`);
    }
    return chosen.id;
  }

  async function fetchArticleById(siteUrl: string, id: string, signal?: AbortSignal): Promise<RawWpPost> {
    const params = new URLSearchParams({ _embed: 'author', _fields: ARTICLE_FIELDS });
    const postUrl = `${siteUrl}/wp-json/wp/v2/posts/${id}?${params.toString()}`;
    assertSameSite(postUrl, siteUrl);

    try {
      const { data } = await governor.fetchJson<RawWpPost>(postUrl, siteUrl, { ...WP_JSON_INIT, signal });
      return data;
    } catch (error) {
      if (!(error instanceof ForumAdapterError) || error.code !== 'NOT_FOUND') {
        throw error;
      }
    }

    const pageUrl = `${siteUrl}/wp-json/wp/v2/pages/${id}?${params.toString()}`;
    assertSameSite(pageUrl, siteUrl);
    const { data } = await governor.fetchJson<RawWpPost>(pageUrl, siteUrl, { ...WP_JSON_INIT, signal });
    return data;
  }

  async function fetchArticleBySlug(siteUrl: string, slug: string, signal?: AbortSignal): Promise<RawWpPost> {
    const params = new URLSearchParams({ slug, _embed: 'author', _fields: ARTICLE_FIELDS });
    const postsUrl = `${siteUrl}/wp-json/wp/v2/posts?${params.toString()}`;
    assertSameSite(postsUrl, siteUrl);

    try {
      const { data: postMatches } = await governor.fetchJson<RawWpPost[]>(postsUrl, siteUrl, { ...WP_JSON_INIT, signal });
      if (Array.isArray(postMatches) && postMatches[0] && typeof postMatches[0].id === 'number') {
        return postMatches[0];
      }
    } catch (error) {
      if (!(error instanceof ForumAdapterError) || error.code !== 'NOT_FOUND') {
        throw error;
      }
    }

    const pagesUrl = `${siteUrl}/wp-json/wp/v2/pages?${params.toString()}`;
    assertSameSite(pagesUrl, siteUrl);
    const { data: pageMatches } = await governor.fetchJson<RawWpPost[]>(pagesUrl, siteUrl, { ...WP_JSON_INIT, signal });
    if (Array.isArray(pageMatches) && pageMatches[0] && typeof pageMatches[0].id === 'number') {
      return pageMatches[0];
    }

    throw new ForumAdapterError('NOT_FOUND', `WordPress post or page with slug "${slug}" was not found.`, { status: 404 });
  }

  return {
    id: 'wordpress',

    recognize(url: URL, facts: PageFacts): RecognizedSite | null {
      return recognizeWordPress(url, facts);
    },

    async searchForum(site: RecognizedSite, args: SearchForumArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, WP_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
      const base = site.siteUrl.replace(/\/+$/, '');
      const page = clampFiniteInt(args.page, 1, 1, WP_MAX_SEARCH_PAGE);
      const params = new URLSearchParams({
        search: query,
        per_page: String(WP_POSTS_PER_SEARCH),
        page: String(page),
        _embed: 'author',
        _fields: LIST_FIELDS
      });

      const after = formatWpDateParam(args.after);
      const before = formatWpDateParam(args.before);
      if (after) {
        params.set('after', after);
      }
      if (before) {
        params.set('before', before);
      }

      let hasFilters = Boolean(after || before);
      if (args.category?.trim()) {
        hasFilters = true;
        const categoryId = await resolveCategoryId(base, args.category, signal);
        params.set('categories', String(categoryId));
      }

      const postsEndpoint = `${base}/wp-json/wp/v2/posts?${params.toString()}`;
      assertSameSite(postsEndpoint, site.siteUrl);

      try {
        const { data } = await governor.fetchJson<RawWpPost[]>(postsEndpoint, site.siteUrl, { ...WP_JSON_INIT, signal });
        const items: ListItem[] = [];
        if (Array.isArray(data)) {
          for (const post of data) {
            const mapped = mapWpPostListItem(post, base);
            if (mapped) {
              items.push(mapped);
            }
          }
        }
        return { items, page };
      } catch (error) {
        if (hasFilters || !(error instanceof ForumAdapterError) || error.code !== 'NOT_FOUND') {
          throw error;
        }
      }

      // Fallback to /wp-json/wp/v2/search on custom-post-type installs where /posts returns 404.
      const fallbackParams = new URLSearchParams({
        search: query,
        per_page: String(WP_POSTS_PER_SEARCH),
        page: String(page),
        type: 'post'
      });
      const searchEndpoint = `${base}/wp-json/wp/v2/search?${fallbackParams.toString()}`;
      assertSameSite(searchEndpoint, site.siteUrl);

      const { data: fallbackData } = await governor.fetchJson<RawWpSearchResult[]>(searchEndpoint, site.siteUrl, {
        ...WP_JSON_INIT,
        signal
      });
      const items: ListItem[] = [];
      if (Array.isArray(fallbackData)) {
        for (const hit of fallbackData) {
          if (typeof hit.id !== 'number' || !Number.isInteger(hit.id) || hit.id <= 0) {
            continue;
          }
          const id = String(hit.id);
          items.push({
            id,
            title: oneLineHtml(hit.title) || `Post ${id}`,
            url: sameOriginOrFallback(hit.url, `${base}/?p=${id}`, base)
          });
        }
      }
      return { items, page };
    },

    async searchComments(site: RecognizedSite, args: SearchCommentsArgs, signal?: AbortSignal): Promise<ListShape> {
      const query = args.query.trim().slice(0, WP_MAX_QUERY_CHARS);
      if (!query) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'Search query must not be empty.');
      }
      const base = site.siteUrl.replace(/\/+$/, '');
      const page = clampFiniteInt(args.page, 1, 1, WP_MAX_SEARCH_PAGE);
      const params = new URLSearchParams({
        search: query,
        per_page: String(WP_COMMENTS_PER_SEARCH),
        page: String(page),
        order: 'desc',
        orderby: 'date_gmt',
        _fields: 'id,post,parent,author_name,date_gmt,content'
      });

      const after = formatWpDateParam(args.after);
      const before = formatWpDateParam(args.before);
      if (after) {
        params.set('after', after);
      }
      if (before) {
        params.set('before', before);
      }

      const commentsEndpoint = `${base}/wp-json/wp/v2/comments?${params.toString()}`;
      assertSameSite(commentsEndpoint, site.siteUrl);

      let comments: RawWpComment[];
      try {
        const { data } = await governor.fetchJson<RawWpComment[]>(commentsEndpoint, site.siteUrl, { ...WP_JSON_INIT, signal });
        comments = Array.isArray(data) ? data : [];
      } catch (error) {
        if (
          error instanceof ForumAdapterError
          && (error.code === 'LOGIN_REQUIRED'
            || error.code === 'NOT_FOUND'
            || error.status === 401
            || error.status === 403
            || error.status === 404)
        ) {
          throw new ForumAdapterError('COMMENTS_UNAVAILABLE', 'This site does not allow searching comments.', {
            status: error.status,
            cause: error
          });
        }
        throw error;
      }

      const grouped = new Map<number, RawWpComment[]>();
      for (const comment of comments) {
        if (typeof comment.post !== 'number' || !Number.isInteger(comment.post) || comment.post <= 0) {
          continue;
        }
        const bucket = grouped.get(comment.post);
        if (bucket) {
          bucket.push(comment);
        } else {
          grouped.set(comment.post, [comment]);
        }
      }

      if (grouped.size === 0) {
        return { items: [], page };
      }

      const postIds = [...grouped.keys()];
      const postMetaById = new Map<number, { title: string; url: string }>();
      try {
        const includeParams = new URLSearchParams({
          include: postIds.join(','),
          per_page: String(postIds.length),
          _fields: 'id,title,link'
        });
        const includeUrl = `${base}/wp-json/wp/v2/posts?${includeParams.toString()}`;
        assertSameSite(includeUrl, site.siteUrl);
        const { data: posts } = await governor.fetchJson<RawWpPost[]>(includeUrl, site.siteUrl, { ...WP_JSON_INIT, signal });
        if (Array.isArray(posts)) {
          for (const post of posts) {
            if (typeof post.id === 'number' && Number.isInteger(post.id)) {
              postMetaById.set(post.id, {
                title: oneLineHtml(post.title?.rendered) || `Post ${post.id}`,
                url: sameOriginOrFallback(post.link, `${base}/?p=${post.id}`, base)
              });
            }
          }
        }
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        // Fall back to Post <id> metadata so comment search hits still return.
      }

      const items: ListItem[] = [];
      for (const [postId, postComments] of grouped.entries()) {
        const meta = postMetaById.get(postId) ?? { title: `Post ${postId}`, url: `${base}/?p=${postId}` };
        const hits: ListHit[] = postComments.map(c => ({
          author: oneLineText(c.author_name) || 'anonymous',
          blurb: oneLineHtml(c.content?.rendered, 500) || '(no text)'
        }));
        const latestActivity = wpGmtToIso(postComments[0]?.date_gmt);
        items.push({
          id: String(postId),
          title: meta.title,
          url: meta.url,
          ...(latestActivity ? { lastActivity: latestActivity } : {}),
          hits
        });
      }

      return { items, page };
    },

    async listLatest(site: RecognizedSite, signal?: AbortSignal): Promise<ListShape> {
      const base = site.siteUrl.replace(/\/+$/, '');
      const params = new URLSearchParams({
        per_page: String(WP_LATEST_COUNT),
        orderby: 'date',
        order: 'desc',
        _embed: 'author',
        _fields: LIST_FIELDS
      });
      const endpoint = `${base}/wp-json/wp/v2/posts?${params.toString()}`;
      assertSameSite(endpoint, site.siteUrl);

      const { data } = await governor.fetchJson<RawWpPost[]>(endpoint, site.siteUrl, { ...WP_JSON_INIT, signal });
      const items: ListItem[] = [];
      if (Array.isArray(data)) {
        for (const post of data.slice(0, WP_LATEST_COUNT)) {
          const mapped = mapWpPostListItem(post, base);
          if (mapped) {
            items.push(mapped);
          }
        }
      }

      return { items };
    },

    async readTopic(site: RecognizedSite, args: ReadTopicArgs, signal?: AbortSignal): Promise<ThreadShape> {
      const base = site.siteUrl.replace(/\/+$/, '');
      let numericId: string | undefined;
      let slug: string | undefined;

      const rawUrl = args.url?.trim();
      if (rawUrl) {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl, site.siteUrl);
        } catch (error) {
          throw new ForumAdapterError('INVALID_URL', `Invalid WordPress post URL: ${rawUrl}`, { cause: error });
        }
        if (!isSameForumUrl(parsedUrl, site.siteUrl)) {
          throw new ForumAdapterError('INVALID_URL', `WordPress post URL is outside the current site: ${parsedUrl.href}`);
        }
        const route = parseWordPressUrl(parsedUrl, createEmptyPageFacts(parsedUrl.href), site.basePath);
        if (!route.topicId && !route.slug) {
          throw new ForumAdapterError('INVALID_URL', `WordPress URL does not refer to a post or page: ${parsedUrl.href}`);
        }
        numericId = route.topicId;
        slug = route.slug;
      }

      const argId = args.topicId?.trim();
      if (argId) {
        if (!WP_ID_PATTERN.test(argId)) {
          throw new ForumAdapterError('INVALID_ARGUMENT', `Invalid WordPress numeric post ID: ${argId}`);
        }
        numericId = argId;
      }

      if (!numericId && !slug) {
        if (site.topicId && WP_ID_PATTERN.test(site.topicId)) {
          numericId = site.topicId;
        }
        if (site.slug) {
          slug = site.slug;
        }
      }

      if (!numericId && !slug) {
        throw new ForumAdapterError('INVALID_ARGUMENT', 'A WordPress post ID, slug, or post URL is required.');
      }

      const article = numericId ? await fetchArticleById(base, numericId, signal) : await fetchArticleBySlug(base, slug ?? '', signal);

      if (typeof article.id !== 'number' || !Number.isInteger(article.id) || article.id <= 0) {
        throw new ForumAdapterError('INVALID_RESPONSE', 'WordPress article payload is missing a valid numeric ID.');
      }

      const articleId = article.id;
      const articleTitle = oneLineHtml(article.title?.rendered) || `Post ${articleId}`;
      const articleUrl = sameOriginOrFallback(article.link, `${base}/?p=${articleId}`, base);
      const articlePost: ThreadPost = {
        number: 1,
        postId: String(articleId),
        author: extractEmbeddedAuthor(article) || 'anonymous',
        date: wpGmtToIso(article.date_gmt),
        body: htmlToText(article.content?.rendered, { baseUrl: base }) || '(no text)'
      };

      const rawMaxComments = args.maxComments ?? args.maxPosts;
      const maxComments =
        typeof rawMaxComments === 'number' && Number.isFinite(rawMaxComments) ? Math.max(0, Math.floor(rawMaxComments)) : undefined;
      const maxCommentPages =
        maxComments !== undefined
          ? Math.max(1, Math.min(WP_MAX_COMMENT_PAGES, Math.ceil(Math.max(1, maxComments) / WP_COMMENTS_PER_PAGE)))
          : WP_MAX_COMMENT_PAGES;

      const fetchedComments: RawWpComment[] = [];
      let totalCommentsHeader: number | undefined;
      let totalPagesHeader: number | undefined;

      const requestedPage = typeof args.page === 'number' && Number.isFinite(args.page) ? Math.max(1, Math.floor(args.page)) : undefined;
      const startPage = requestedPage ?? 1;
      const endPage = requestedPage ?? maxCommentPages;

      for (let page = startPage; page <= endPage; page += 1) {
        const params = new URLSearchParams({
          post: String(articleId),
          per_page: String(WP_COMMENTS_PER_PAGE),
          page: String(page),
          order: 'asc',
          orderby: 'date_gmt',
          _fields: COMMENT_FIELDS
        });
        const commentsUrl = `${base}/wp-json/wp/v2/comments?${params.toString()}`;
        assertSameSite(commentsUrl, site.siteUrl);

        try {
          const { data, headers } = await governor.fetchJson<RawWpComment[]>(commentsUrl, site.siteUrl, {
            ...WP_JSON_INIT,
            signal
          });
          if (totalCommentsHeader === undefined) {
            totalCommentsHeader = parsePositiveHeaderInt(headers, 'x-wp-total');
          }
          if (totalPagesHeader === undefined) {
            totalPagesHeader = parsePositiveHeaderInt(headers, 'x-wp-totalpages');
          }
          if (!Array.isArray(data) || data.length === 0) {
            break;
          }
          fetchedComments.push(...data);
          if (totalPagesHeader !== undefined && page >= totalPagesHeader) {
            break;
          }
          if (data.length < WP_COMMENTS_PER_PAGE) {
            break;
          }
        } catch (error) {
          if (error instanceof ForumAdapterError) {
            // Page 1 closed/disabled comments (401/403/404): return article cleanly with 0 comments.
            if (
              page === 1
              && (error.code === 'LOGIN_REQUIRED'
                || error.code === 'NOT_FOUND'
                || error.status === 401
                || error.status === 403
                || error.status === 404)
            ) {
              break;
            }
            // Page > 1 HTTP 400 (rest_post_invalid_page_number): past last page.
            if (page > 1 && error.status === 400) {
              break;
            }
          }
          throw error;
        }
      }

      const limitedComments = maxComments !== undefined ? fetchedComments.slice(0, Math.max(0, maxComments)) : fetchedComments;
      const posts: ThreadPost[] = [];
      if (requestedPage === undefined || requestedPage === 1) {
        posts.push(articlePost);
      }

      const commentIdToNumber = new Map<number, number>();
      const baseCommentNumber = requestedPage && requestedPage > 1 ? (requestedPage - 1) * WP_COMMENTS_PER_PAGE + 2 : 2;
      for (let i = 0; i < limitedComments.length; i += 1) {
        const comment = limitedComments[i];
        if (!comment) {
          continue;
        }
        const num = baseCommentNumber + i;
        if (typeof comment.id === 'number' && Number.isInteger(comment.id)) {
          commentIdToNumber.set(comment.id, num);
        }
      }

      for (let i = 0; i < limitedComments.length; i += 1) {
        const comment = limitedComments[i];
        if (!comment) {
          continue;
        }
        const num = baseCommentNumber + i;
        const parentIdNum = typeof comment.parent === 'number' && comment.parent > 0 ? comment.parent : undefined;
        const replyTo = parentIdNum !== undefined ? commentIdToNumber.get(parentIdNum) : undefined;

        posts.push({
          number: num,
          author: oneLineText(comment.author_name) || 'anonymous',
          date: wpGmtToIso(comment.date_gmt),
          body: htmlToText(comment.content?.rendered, { baseUrl: base }) || '(no text)',
          ...(typeof comment.id === 'number' ? { postId: String(comment.id) } : {}),
          ...(parentIdNum !== undefined ? { parentId: String(parentIdNum) } : {}),
          ...(replyTo !== undefined ? { replyTo } : {})
        });
      }

      const totalPosts = (totalCommentsHeader ?? fetchedComments.length) + 1;
      return {
        id: String(articleId),
        siteId: 'wordpress',
        title: articleTitle,
        url: articleUrl,
        posts,
        totalPosts,
        ...(requestedPage !== undefined ? { page: requestedPage } : {}),
        hasMore: totalPagesHeader !== undefined && (requestedPage ?? endPage) < totalPagesHeader
      };
    }
  };
}
