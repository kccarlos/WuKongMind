// F13 Forum Tool Wrappers: search_forum, search_comments, list_latest, read_topic.
// Resolves built-in SiteRegistry adapters -> LearnedSlotDelegate -> clean refusal,
// enforces distinct-thread agentMaxTopicReads budget, and handles over-limit workspace auto-save.
// Layer: background (zero DOM globals, zero .then() chains).

import { normalizeSiteHost } from '@/shared/permissions';
import {
  buildDiscourseTopicUrl,
  createEmptyPageFacts,
  DEFAULT_THREAD_PAGE_SIZE,
  ForumAdapterError,
  formatListShape,
  formatThreadShape,
  isSameForumUrl,
  normalizeSiteUrl,
  parseDiscourseUrl,
  parseWordPressUrl
} from '@/shared/sites';
import { getBuiltInToolDefinition } from '@/shared/tools/tool-definitions';
import { redactCookieValues, redactSecrets, TOOL_NOTES } from '@/shared/tools/untrusted-content';
import type {
  ForumShape,
  ListShape,
  PageFactKeys,
  PageFacts,
  ReadTopicArgs,
  RecognizedSite,
  SearchForumArgs,
  SiteId,
  ThreadShape,
  ToolDefinition,
  ToolNote
} from '@/shared/types';
import {
  buildResultFilePath,
  type ToolExecutionBudget,
  type ToolExecutionContext,
  type ToolGroupRegistration,
  type ToolHandler,
  type ToolHandlerOutput
} from '../tool-registry';
import { type ChromeToolsApi, fetchTabPageFacts, isAbortLikeError, resolveChromeToolsApi } from './page-bridge-client';

export type FetchPageFactsFn = (tabId: number, keys: PageFactKeys) => Promise<PageFacts | null>;

export interface ForumToolsDeps {
  chrome?: ChromeToolsApi;
  fetchPageFacts?: FetchPageFactsFn;
}

const NO_READER_REFUSAL =
  'No reading tool for this site yet. If the request needs the whole thread or a list, learn the site; otherwise use `read_page`.';

// Per-run distinct-thread set keyed by ToolExecutionBudget (zero breaking changes to M3a interfaces).
const seenTopicsByBudget = new WeakMap<ToolExecutionBudget, Set<string>>();

function getSeenTopicSet(budget: ToolExecutionBudget): Set<string> {
  let set = seenTopicsByBudget.get(budget);
  if (!set) {
    set = new Set<string>();
    seenTopicsByBudget.set(budget, set);
  }
  return set;
}

function requireBuiltInDefinition(name: string): ToolDefinition {
  const def = getBuiltInToolDefinition(name);
  if (!def) {
    throw new Error(`Missing built-in tool definition for '${name}'.`);
  }
  return def;
}

export function topicNoun(siteId: SiteId): string {
  switch (siteId) {
    case 'discourse':
      return 'topic';
    case 'hackernews':
      return 'story';
    case 'wordpress':
    case 'reddit':
      return 'post';
  }
}

export function buildThreadCacheKey(siteId: SiteId, siteUrl: string, topicId: string): string {
  const normalizedSite = normalizeSiteUrl(siteUrl) || siteUrl.trim().replace(/\/+$/, '');
  return `${siteId}:${normalizedSite}:${topicId.trim()}`;
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function buildRecognizedFromPageContext(ctx: ToolExecutionContext): RecognizedSite | null {
  const siteId = ctx.pageContext.siteId;
  if (!siteId || !ctx.pageContext.url) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(ctx.pageContext.url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const siteUrl = siteId === 'hackernews' ? 'https://news.ycombinator.com' : siteId === 'reddit' ? 'https://www.reddit.com' : parsed.origin;
  return {
    siteId,
    siteUrl,
    host: parsed.hostname.toLowerCase(),
    basePath: '',
    name: ctx.pageContext.siteName || parsed.hostname.toLowerCase(),
    ...(ctx.pageContext.topicId ? { topicId: ctx.pageContext.topicId } : {}),
    isThread: ctx.pageContext.kind === 'forumThread',
    isList: ctx.pageContext.kind === 'forumList'
  };
}

export async function resolveCurrentSite(
  ctx: ToolExecutionContext,
  fetchFacts?: FetchPageFactsFn,
  chromeApi?: ChromeToolsApi
): Promise<RecognizedSite | null> {
  const ctxUrl = ctx.pageContext.url?.trim() ?? '';
  let rawUrl = ctxUrl;
  let urlChangedFromContext = false;

  if (ctx.tabId !== undefined) {
    const api = resolveChromeToolsApi(chromeApi);
    if (api?.tabs?.get) {
      try {
        const liveTab = await api.tabs.get(ctx.tabId);
        const liveUrl = liveTab?.url?.trim() ?? '';
        if (liveUrl && liveUrl !== ctxUrl) {
          let liveParsed: URL | null = null;
          try {
            liveParsed = new URL(liveUrl);
          } catch {
            liveParsed = null;
          }
          if (liveParsed) {
            if (liveParsed.protocol !== 'http:' && liveParsed.protocol !== 'https:') {
              return null;
            }
            rawUrl = liveUrl;
            urlChangedFromContext = true;
          }
        }
      } catch {
        // Fall back to ctx.pageContext.url if live tab lookup fails.
      }
    }
  }

  if (!rawUrl) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  // Step A: URL-only recognition (instant for Hacker News & Reddit).
  const urlOnly = ctx.sites.recognize(parsed);
  if (urlOnly) {
    return urlOnly;
  }

  // Step B: DOM PageFacts recognition (Discourse & WordPress).
  if (ctx.tabId !== undefined && fetchFacts) {
    try {
      const facts = await fetchFacts(ctx.tabId, ctx.sites.getDeclaredFactKeys());
      if (facts) {
        const withFacts = ctx.sites.recognize(parsed, facts);
        if (withFacts) {
          return withFacts;
        }
      }
    } catch {
      // Fall through to pageContext fallback.
    }
  }

  // Step C: Reconstruct from pre-populated pageContext.siteId (only if live tab URL did not change).
  if (urlChangedFromContext) {
    return null;
  }
  return buildRecognizedFromPageContext(ctx);
}

function isSameUrlIgnoringHash(currentUrl: string, target: URL): boolean {
  try {
    const current = new URL(currentUrl);
    return current.origin === target.origin && current.pathname === target.pathname && current.search === target.search;
  } catch {
    return false;
  }
}

/** Strips active-tab page/post-specific DOM facts so site-level markers recognize other URLs without leaking post IDs. */
function toSiteOnlyPageFacts(targetUrl: URL, facts: PageFacts): PageFacts {
  const siteLinks: Record<string, string> = {};
  for (const [key, value] of Object.entries(facts.links)) {
    const lower = key.toLowerCase();
    if (lower === 'shortlink' || lower === 'canonical') {
      continue;
    }
    siteLinks[key] = value;
  }
  const siteBodyTokens = facts.bodyClass.split(/\s+/).filter(token => /^wp-theme-[\w-]+$/i.test(token));
  return {
    url: targetUrl.href,
    title: '',
    meta: facts.meta,
    links: siteLinks,
    elements: facts.elements,
    matches: facts.matches,
    htmlClass: '',
    bodyClass: siteBodyTokens.join(' '),
    ...(facts.iconUrl ? { iconUrl: facts.iconUrl } : {}),
    looksLikeThread: false,
    ...(facts.feeds ? { feeds: facts.feeds } : {})
  };
}

export async function resolveSiteForUrl(
  targetUrl: string,
  ctx: ToolExecutionContext,
  fetchFacts?: FetchPageFactsFn,
  chromeApi?: ChromeToolsApi
): Promise<RecognizedSite | null> {
  const trimmed = targetUrl.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) {
    return null;
  }

  // Direct URL-only recognition (HN / Reddit from any tab).
  const direct = ctx.sites.recognize(parsed);
  if (direct) {
    return direct;
  }

  // Check if target URL belongs to the currently open recognized forum (Discourse / WordPress).
  const openSite = await resolveCurrentSite(ctx, fetchFacts, chromeApi);
  if (openSite && isSameForumUrl(parsed, openSite.siteUrl)) {
    const sameUrlAsCurrent = isSameUrlIgnoringHash(ctx.pageContext.url, parsed);

    // Re-recognize the target URL using site-only PageFacts when targeting a different URL on the same site
    // so active-tab page markers (e.g., WordPress shortlink/?p=, canonical, postid-N bodyClass) never leak.
    if (ctx.tabId !== undefined && fetchFacts) {
      try {
        const facts = await fetchFacts(ctx.tabId, ctx.sites.getDeclaredFactKeys());
        if (facts) {
          const factsMatchTarget = sameUrlAsCurrent && (!facts.url || isSameUrlIgnoringHash(facts.url, parsed));
          const targetFacts = factsMatchTarget ? facts : toSiteOnlyPageFacts(parsed, facts);
          const recognizedTarget = ctx.sites.recognize(parsed, targetFacts);
          if (recognizedTarget) {
            return recognizedTarget;
          }
        }
      } catch {
        // Fall through to openSite fallback below.
      }
    }

    if (sameUrlAsCurrent) {
      return openSite;
    }

    if (openSite.siteId === 'discourse') {
      const route = parseDiscourseUrl(parsed, openSite.basePath);
      if (route.kind === 'topic') {
        return {
          ...openSite,
          topicId: route.topicId,
          slug: route.slug,
          postNumber: route.postNumber,
          canonicalUrl: buildDiscourseTopicUrl(openSite.siteUrl, route.topicId, route.slug),
          isThread: true,
          isList: false
        };
      }
      return {
        ...openSite,
        topicId: undefined,
        slug: undefined,
        postNumber: undefined,
        canonicalUrl: undefined,
        isThread: false,
        isList: route.kind === 'list' || route.kind === 'category' || route.kind === 'search'
      };
    }

    if (openSite.siteId === 'wordpress') {
      const route = parseWordPressUrl(parsed, createEmptyPageFacts(parsed.href), openSite.basePath);
      return {
        ...openSite,
        topicId: route.topicId,
        slug: route.slug,
        postNumber: undefined,
        canonicalUrl: route.topicId ? `${openSite.siteUrl}/?p=${route.topicId}` : undefined,
        isThread: route.isThread,
        isList: route.isList
      };
    }

    return { ...openSite, topicId: undefined, slug: undefined, postNumber: undefined, canonicalUrl: undefined };
  }

  return null;
}

function buildBoundedForumContext(fullText: string, limit: number, totalPages: number): string {
  if (fullText.length <= limit) {
    return fullText;
  }
  const pageHint = totalPages > 1 ? `pass page=2..${totalPages} or ` : '';
  const marker = `\n\n[Older middle replies omitted to fit the selected context limit; ${pageHint}query="<keywords>" to read other parts.]\n\n`;
  const usable = Math.max(200, limit - marker.length);
  const headLen = Math.floor(usable / 2);
  const tailLen = usable - headLen;
  return `${fullText.slice(0, headLen)}${marker}${fullText.slice(fullText.length - tailLen)}`;
}

function formatForumAdapterError(error: unknown, signal?: AbortSignal): ToolHandlerOutput {
  if (isAbortLikeError(error, signal)) {
    throw error;
  }
  if (error instanceof ForumAdapterError) {
    return {
      content: `Error [${error.code}]: ${error.message}`,
      summary: error.code,
      isError: true
    };
  }
  const msg = error instanceof Error ? error.message : String(error);
  return {
    content: `Error: ${msg}`,
    summary: msg.slice(0, 120),
    isError: true
  };
}

function parseSearchArgs(args: Record<string, unknown>): SearchForumArgs {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
  const after = typeof args.after === 'string' && args.after.trim() ? args.after.trim() : undefined;
  const before = typeof args.before === 'string' && args.before.trim() ? args.before.trim() : undefined;
  const page = typeof args.page === 'number' && Number.isFinite(args.page) ? Math.trunc(args.page) : undefined;
  const sort =
    args.sort === 'relevance' || args.sort === 'new' || args.sort === 'top' ? (args.sort as 'relevance' | 'new' | 'top') : undefined;
  return {
    query,
    ...(category ? { category } : {}),
    ...(after ? { after } : {}),
    ...(before ? { before } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(sort ? { sort } : {})
  };
}

function hasUnnumberedHits(list: ListShape): boolean {
  return list.items.some(item => item.hits?.some(hit => hit.number === undefined));
}

function formatLearnedSlotOutput(
  slot: 'search_forum' | 'list_latest' | 'read_topic',
  result: {
    shape?: ForumShape;
    content?: string;
    summary?: string;
    isError?: boolean;
    notes?: readonly ToolNote[];
    touchedUrls?: readonly string[];
  },
  readArgs?: ReadTopicArgs
): ToolHandlerOutput {
  let content = result.content;
  let defaultSummary: string = slot;
  if (content === undefined && result.shape) {
    if (result.shape.kind === 'thread') {
      content = formatThreadShape(result.shape.thread, { page: readArgs?.page, query: readArgs?.query });
      defaultSummary = countLabel(result.shape.thread.posts.length, 'post', 'posts');
    } else {
      content = formatListShape(result.shape.list, { limit: slot === 'list_latest' ? 30 : 20 });
      defaultSummary = countLabel(result.shape.list.items.length, 'thread', 'threads');
    }
  }
  return {
    content: content ?? '',
    summary: result.summary ?? defaultSummary,
    ...(result.isError ? { isError: true } : {}),
    ...(result.shape ? { shape: result.shape } : {}),
    ...(result.notes && result.notes.length > 0 ? { notes: result.notes } : {}),
    ...(result.touchedUrls && result.touchedUrls.length > 0 ? { touchedUrls: result.touchedUrls } : {})
  };
}

export function createForumToolGroup(deps: ForumToolsDeps = {}): ToolGroupRegistration {
  const fetchFacts: FetchPageFactsFn =
    deps.fetchPageFacts ?? ((tabId, keys) => fetchTabPageFacts(tabId, keys, resolveChromeToolsApi(deps.chrome)));

  const searchForumHandler: ToolHandler = {
    name: 'search_forum',
    group: 'forum',
    surface: 'text',
    definition: requireBuiltInDefinition('search_forum'),
    async execute(args, ctx) {
      const searchArgs = parseSearchArgs(args);
      if (!searchArgs.query) {
        return {
          content: "Error: Invalid arguments for 'search_forum': query must not be empty.",
          summary: 'Empty query',
          isError: true
        };
      }

      const site = await resolveCurrentSite(ctx, fetchFacts, deps.chrome);
      if (site) {
        try {
          const list = await ctx.sites.searchForum(site, searchArgs, ctx.signal);
          const content = formatListShape(list, { limit: 20 });
          const notes: ToolNote[] = hasUnnumberedHits(list) ? [TOOL_NOTES.unnumberedHits()] : [];
          return {
            content,
            summary: countLabel(list.items.length, 'thread', 'threads'),
            shape: { kind: 'list', list },
            ...(notes.length > 0 ? { notes } : {}),
            touchedUrls: [site.siteUrl]
          };
        } catch (error: unknown) {
          return formatForumAdapterError(error, ctx.signal);
        }
      }

      const host = normalizeSiteHost(ctx.pageContext.url || ctx.pageContext.host);
      if (ctx.learnedSlots && host && (await ctx.learnedSlots.hasVerifiedSlot(host, 'search_forum'))) {
        const slotResult = await ctx.learnedSlots.invokeSlot('search_forum', searchArgs, ctx);
        if (slotResult.handled) {
          return formatLearnedSlotOutput('search_forum', slotResult);
        }
      }

      return {
        content: NO_READER_REFUSAL,
        summary: 'Not a forum',
        isError: true
      };
    }
  };

  const searchCommentsHandler: ToolHandler = {
    name: 'search_comments',
    group: 'forum',
    surface: 'text',
    definition: requireBuiltInDefinition('search_comments'),
    async execute(args, ctx) {
      const searchArgs = parseSearchArgs(args);
      if (!searchArgs.query) {
        return {
          content: "Error: Invalid arguments for 'search_comments': query must not be empty.",
          summary: 'Empty query',
          isError: true
        };
      }

      const site = await resolveCurrentSite(ctx, fetchFacts, deps.chrome);
      if (!site) {
        return {
          content: "`search_comments` isn't available on this site; use `search_forum` or `read_topic` instead.",
          summary: 'Not supported on this site',
          isError: true
        };
      }

      const adapter = ctx.sites.getAdapter(site.siteId);
      if (!adapter?.searchComments) {
        return {
          content: `\`search_comments\` isn't available on ${site.name}; use \`search_forum\` or \`read_topic\` there.`,
          summary: 'Not supported on this site',
          isError: true
        };
      }

      try {
        const list = await ctx.sites.searchComments(site, searchArgs, ctx.signal);
        const content = formatListShape(list, { limit: 20 });
        const totalHits = list.items.reduce((sum, item) => sum + (item.hits?.length ?? 1), 0);
        const notes: ToolNote[] = hasUnnumberedHits(list) ? [TOOL_NOTES.unnumberedHits()] : [];
        return {
          content,
          summary: countLabel(totalHits, 'comment', 'comments'),
          shape: { kind: 'list', list },
          ...(notes.length > 0 ? { notes } : {}),
          touchedUrls: [site.siteUrl]
        };
      } catch (error: unknown) {
        return formatForumAdapterError(error, ctx.signal);
      }
    }
  };

  const listLatestHandler: ToolHandler = {
    name: 'list_latest',
    group: 'forum',
    surface: 'text',
    definition: requireBuiltInDefinition('list_latest'),
    async execute(_args, ctx) {
      const site = await resolveCurrentSite(ctx, fetchFacts, deps.chrome);
      if (site) {
        try {
          const list = await ctx.sites.listLatest(site, ctx.signal);
          const content = formatListShape(list, { limit: 30 });
          const notes: ToolNote[] = list.items.length > 0 ? [TOOL_NOTES.latestList(topicNoun(site.siteId))] : [];
          return {
            content,
            summary: countLabel(list.items.length, 'thread', 'threads'),
            shape: { kind: 'list', list },
            ...(notes.length > 0 ? { notes } : {}),
            touchedUrls: [site.siteUrl]
          };
        } catch (error: unknown) {
          return formatForumAdapterError(error, ctx.signal);
        }
      }

      const host = normalizeSiteHost(ctx.pageContext.url || ctx.pageContext.host);
      if (ctx.learnedSlots && host && (await ctx.learnedSlots.hasVerifiedSlot(host, 'list_latest'))) {
        const slotResult = await ctx.learnedSlots.invokeSlot('list_latest', {}, ctx);
        if (slotResult.handled) {
          return formatLearnedSlotOutput('list_latest', slotResult);
        }
      }

      return {
        content: NO_READER_REFUSAL,
        summary: 'Not a forum',
        isError: true
      };
    }
  };

  const readTopicHandler: ToolHandler = {
    name: 'read_topic',
    group: 'forum',
    surface: 'text',
    definition: requireBuiltInDefinition('read_topic'),
    async execute(args, ctx) {
      const rawTopicId =
        typeof args.topic_id === 'string'
          ? args.topic_id.trim()
          : typeof args.topic_id === 'number' && Number.isSafeInteger(args.topic_id) && args.topic_id >= 0
            ? String(args.topic_id)
            : '';
      const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
      const page = typeof args.page === 'number' && Number.isFinite(args.page) ? Math.trunc(args.page) : undefined;
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;

      if (!rawTopicId && !rawUrl) {
        return {
          content: "Error: Invalid arguments for 'read_topic': provide 'topic_id' or 'url'.",
          summary: 'Missing topic_id or url',
          isError: true
        };
      }

      const site = rawUrl
        ? await resolveSiteForUrl(rawUrl, ctx, fetchFacts, deps.chrome)
        : await resolveCurrentSite(ctx, fetchFacts, deps.chrome);
      const effectiveTopicId = rawTopicId || site?.topicId?.trim() || '';

      const seenTopics = getSeenTopicSet(ctx.budget);

      if (site) {
        // Compute pre-fetch distinct-thread key if topicId or URL is known.
        const preKey = effectiveTopicId ? buildThreadCacheKey(site.siteId, site.siteUrl, effectiveTopicId) : `url:${site.siteId}:${rawUrl}`;
        const urlPreKey = rawUrl ? `url:${site.siteId}:${rawUrl}` : undefined;
        const alreadyRead = seenTopics.has(preKey) || (urlPreKey !== undefined && seenTopics.has(urlPreKey));
        if (!alreadyRead && ctx.budget.topicReadsUsed >= ctx.budget.maxTopicReads) {
          return {
            content: `Error: Topic-read budget reached (${ctx.budget.maxTopicReads} distinct threads per request). Summarize or answer from the threads already read, or raise the limit in Settings.`,
            summary: 'Topic read limit reached',
            isError: true
          };
        }

        let thread: ThreadShape;
        try {
          thread = await ctx.sites.readTopic(
            site,
            {
              ...(effectiveTopicId ? { topicId: effectiveTopicId } : {}),
              ...(rawUrl ? { url: rawUrl } : {}),
              ...(page !== undefined ? { page } : {}),
              ...(query ? { query } : {})
            },
            ctx.signal
          );
        } catch (error: unknown) {
          return formatForumAdapterError(error, ctx.signal);
        }

        const canonicalKey = thread.id ? buildThreadCacheKey(site.siteId, site.siteUrl, thread.id) : preKey;
        const threadUrlKey = thread.url ? `url:${site.siteId}:${thread.url}` : undefined;
        if (
          !seenTopics.has(canonicalKey)
          && !seenTopics.has(preKey)
          && !(urlPreKey && seenTopics.has(urlPreKey))
          && !(threadUrlKey && seenTopics.has(threadUrlKey))
        ) {
          if (ctx.budget.topicReadsUsed >= ctx.budget.maxTopicReads) {
            return {
              content: `Error: Topic-read budget reached (${ctx.budget.maxTopicReads} distinct threads per request). Summarize or answer from the threads already read, or raise the limit in Settings.`,
              summary: 'Topic read limit reached',
              isError: true
            };
          }
          seenTopics.add(canonicalKey);
          seenTopics.add(preKey);
          if (urlPreKey) {
            seenTopics.add(urlPreKey);
          }
          if (threadUrlKey) {
            seenTopics.add(threadUrlKey);
          }
          ctx.budget.topicReadsUsed += 1;
        } else {
          seenTopics.add(canonicalKey);
          seenTopics.add(preKey);
          if (urlPreKey) {
            seenTopics.add(urlPreKey);
          }
          if (threadUrlKey) {
            seenTopics.add(threadUrlKey);
          }
        }

        const hasPage = page !== undefined;
        const hasQuery = Boolean(query);
        const postCount = thread.totalPosts ?? thread.posts.length;
        const notes: ToolNote[] = [];

        if (!hasPage && !hasQuery) {
          const fullText = formatThreadShape(thread);
          const secrets = ctx.collectKnownSecrets();
          let scrubbedFull = redactSecrets(fullText, secrets, { scrubPatterns: true });
          const truncationLimit = Math.max(500, ctx.limits.browserAgentTruncationLimit);

          if (scrubbedFull.length > truncationLimit) {
            // Always scrub known and observed cookies before persisting to workspace IDB.
            const hosts = new Set<string>();
            if (ctx.pageContext.host) {
              hosts.add(ctx.pageContext.host.toLowerCase());
            }
            for (const candidateUrl of [thread.url, site.siteUrl, rawUrl]) {
              if (!candidateUrl) {
                continue;
              }
              try {
                const parsed = new URL(candidateUrl);
                if (parsed.hostname) {
                  hosts.add(parsed.hostname.toLowerCase());
                }
              } catch {
                // Ignore invalid URLs.
              }
            }
            try {
              const cookies = await ctx.collectKnownCookies([...hosts]);
              if (cookies.length > 0) {
                scrubbedFull = redactCookieValues(scrubbedFull, cookies, false);
              }
            } catch {
              // Proceed with secret-redacted text.
            }

            const boundedLimit = Math.max(500, Math.min(ctx.limits.agentReadLimit, truncationLimit));
            const totalPages = Math.max(1, Math.ceil(thread.posts.length / DEFAULT_THREAD_PAGE_SIZE));
            const bounded = buildBoundedForumContext(scrubbedFull, boundedLimit, totalPages);
            const targetPath = buildResultFilePath(ctx.taskId, ctx.stepNumber, 'read_topic');
            try {
              const written = await ctx.workspace.writeFile(targetPath, scrubbedFull, { mode: 'overwrite' });
              const header = `Topic: ${thread.title.trim() || thread.url}\nURL: ${thread.url}`;
              const extent = thread.hasMore ? `Part of the thread: ${thread.posts.length} of ${postCount}` : `Full thread: ${postCount}`;
              return {
                content: `${header}\n${extent} posts, ${scrubbedFull.length} characters, saved to ${written.path}\n\n${bounded}`,
                summary: `saved to ${written.path}`,
                savedPath: written.path,
                isRanged: true,
                shape: { kind: 'thread', thread },
                touchedUrls: [thread.url]
              };
            } catch {
              // If workspace save fails, return bounded view cleanly.
              return {
                content: bounded,
                summary: countLabel(postCount, 'post', 'posts'),
                isRanged: true,
                shape: { kind: 'thread', thread },
                touchedUrls: [thread.url]
              };
            }
          }

          return {
            content: fullText,
            summary: countLabel(postCount, 'post', 'posts'),
            isRanged: true,
            shape: { kind: 'thread', thread },
            touchedUrls: [thread.url]
          };
        }

        if (hasQuery && !hasPage) {
          notes.push(TOOL_NOTES.queryInTopic(topicNoun(site.siteId)));
        }

        const formatted = formatThreadShape(thread, { page, query });
        return {
          content: formatted,
          summary: countLabel(thread.posts.length, 'post', 'posts'),
          shape: { kind: 'thread', thread },
          ...(notes.length > 0 ? { notes } : {}),
          touchedUrls: [thread.url]
        };
      }

      // Fallback to LearnedSlotDelegate.
      const hostSource = rawUrl || ctx.pageContext.url || ctx.pageContext.host;
      const host = normalizeSiteHost(hostSource);
      if (ctx.learnedSlots && host && (await ctx.learnedSlots.hasVerifiedSlot(host, 'read_topic'))) {
        let canonicalLearnedUrl = rawUrl || ctx.pageContext.url;
        try {
          const parsed = new URL(canonicalLearnedUrl);
          canonicalLearnedUrl = `${parsed.origin}${parsed.pathname}`;
        } catch {
          // Keep raw string if not parseable.
        }
        const learnedKey = `learned:${canonicalLearnedUrl}`;
        const alreadyRead = seenTopics.has(learnedKey);
        if (!alreadyRead && ctx.budget.topicReadsUsed >= ctx.budget.maxTopicReads) {
          return {
            content: `Error: Topic-read budget reached (${ctx.budget.maxTopicReads} distinct threads per request). Summarize or answer from the threads already read, or raise the limit in Settings.`,
            summary: 'Topic read limit reached',
            isError: true
          };
        }

        const readArgs: ReadTopicArgs = {
          ...(effectiveTopicId ? { topicId: effectiveTopicId } : {}),
          ...(rawUrl ? { url: rawUrl } : {}),
          ...(page !== undefined ? { page } : {}),
          ...(query ? { query } : {})
        };
        const slotResult = await ctx.learnedSlots.invokeSlot('read_topic', readArgs, ctx);
        if (slotResult.handled) {
          if (!slotResult.isError && !seenTopics.has(learnedKey)) {
            seenTopics.add(learnedKey);
            ctx.budget.topicReadsUsed += 1;
          }
          return formatLearnedSlotOutput('read_topic', slotResult, readArgs);
        }
      }

      return {
        content: NO_READER_REFUSAL,
        summary: 'Not a forum',
        isError: true
      };
    }
  };

  return {
    id: 'forum',
    handlers: [searchForumHandler, searchCommentsHandler, listLatestHandler, readTopicHandler]
  };
}
