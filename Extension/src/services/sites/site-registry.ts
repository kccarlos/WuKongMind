// Built-in SiteRegistry orchestrating Discourse, WordPress, Hacker News, and Reddit adapters (PROJECT.md § 4).

import { BUILTIN_PAGE_FACT_KEYS, ForumAdapterError, createEmptyPageFacts } from '../../shared/sites/index';
import type {
  ListShape,
  PageFactKeys,
  PageFacts,
  ReadTopicArgs,
  RecognizedSite,
  SearchCommentsArgs,
  SearchForumArgs,
  SiteAdapter,
  SiteId,
  ThreadShape
} from '../../shared/types/sites';
import { createDiscourseAdapter } from './discourse-api';
import { ForumRequestGovernor } from './governor';
import { createHackerNewsAdapter } from './hackernews-api';
import { createRedditAdapter } from './reddit-api';
import { createWordPressAdapter } from './wordpress-api';

export interface SiteRegistryOptions {
  governor?: ForumRequestGovernor;
  adapters?: readonly SiteAdapter[];
  fetchImpl?: typeof fetch;
  hnFirebaseBaseUrl?: string;
  hnAlgoliaBaseUrl?: string;
  redditMaxMoreRequests?: number;
  redditMaxContinueRequests?: number;
}

export class SiteRegistry {
  private readonly adapters: readonly SiteAdapter[];
  private readonly adaptersById = new Map<SiteId, SiteAdapter>();

  constructor(adapters: readonly SiteAdapter[]) {
    for (const adapter of adapters) {
      if (this.adaptersById.has(adapter.id)) {
        throw new Error(`Duplicate SiteAdapter registered for siteId "${adapter.id}".`);
      }
      this.adaptersById.set(adapter.id, adapter);
    }
    this.adapters = [...adapters];
  }

  recognize(url: URL | string, facts?: Partial<PageFacts>): RecognizedSite | null {
    let parsed: URL;
    try {
      parsed = url instanceof URL ? url : new URL(url);
    } catch {
      return null;
    }
    const fullFacts = createEmptyPageFacts(parsed.href, facts);
    for (const adapter of this.adapters) {
      const match = adapter.recognize(parsed, fullFacts);
      if (match) {
        return match;
      }
    }
    return null;
  }

  getAdapter(siteId: SiteId): SiteAdapter | undefined {
    return this.adaptersById.get(siteId);
  }

  listAdapters(): readonly SiteAdapter[] {
    return this.adapters;
  }

  getDeclaredFactKeys(): PageFactKeys {
    return BUILTIN_PAGE_FACT_KEYS;
  }

  private requireAdapter(siteId: SiteId): SiteAdapter {
    const adapter = this.adaptersById.get(siteId);
    if (!adapter) {
      throw new ForumAdapterError('UNSUPPORTED', `No built-in forum adapter is registered for "${siteId}".`, {
        retryable: false
      });
    }
    return adapter;
  }

  async searchForum(site: RecognizedSite, args: SearchForumArgs, signal?: AbortSignal): Promise<ListShape> {
    return this.requireAdapter(site.siteId).searchForum(site, args, signal);
  }

  async searchComments(site: RecognizedSite, args: SearchCommentsArgs, signal?: AbortSignal): Promise<ListShape> {
    const adapter = this.requireAdapter(site.siteId);
    if (!adapter.searchComments) {
      throw new ForumAdapterError('UNSUPPORTED', `${site.siteId} does not support separate comment search. Use search_forum instead.`, {
        retryable: false
      });
    }
    return adapter.searchComments(site, args, signal);
  }

  async listLatest(site: RecognizedSite, signal?: AbortSignal): Promise<ListShape> {
    return this.requireAdapter(site.siteId).listLatest(site, signal);
  }

  async readTopic(site: RecognizedSite, args: ReadTopicArgs, signal?: AbortSignal): Promise<ThreadShape> {
    return this.requireAdapter(site.siteId).readTopic(site, args, signal);
  }
}

export function createSiteRegistry(options: SiteRegistryOptions = {}): SiteRegistry {
  if (options.adapters) {
    return new SiteRegistry(options.adapters);
  }
  const governor = options.governor ?? new ForumRequestGovernor({ fetchImpl: options.fetchImpl });
  return new SiteRegistry([
    createDiscourseAdapter({ governor }),
    createWordPressAdapter({ governor }),
    createHackerNewsAdapter({
      governor,
      firebaseBaseUrl: options.hnFirebaseBaseUrl,
      algoliaBaseUrl: options.hnAlgoliaBaseUrl
    }),
    createRedditAdapter({
      governor,
      maxMoreRequests: options.redditMaxMoreRequests,
      maxContinueRequests: options.redditMaxContinueRequests
    })
  ]);
}
