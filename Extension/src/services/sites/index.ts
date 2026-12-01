// Barrel exports for built-in forum adapters, request governor, and SiteRegistry.

export { createDiscourseAdapter } from './discourse-api';
export type { DiscourseAdapterOptions } from './discourse-api';

export {
  classifyForumResponse,
  createAbortError,
  defaultSleep,
  ForumRequestGovernor,
  isAbortError,
  isChallengeBody,
  isLoginRedirect,
  looksLikeHtml,
  PACE_PRESETS,
  parseRetryAfterMs
} from './governor';
export type {
  ClassifyForumResponseOptions,
  FetchJsonResult,
  ForumRequestGovernorOptions,
  ForumResponseClassification,
  ForumResponseSnapshot,
  ForumRetryEvent
} from './governor';

export { createHackerNewsAdapter, HN_ALGOLIA_BASE, HN_FIREBASE_BASE } from './hackernews-api';
export type { HackerNewsAdapterOptions } from './hackernews-api';

export { createRedditAdapter } from './reddit-api';
export type { RedditAdapterOptions } from './reddit-api';

export { createSiteRegistry, SiteRegistry } from './site-registry';
export type { SiteRegistryOptions } from './site-registry';

export { createWordPressAdapter } from './wordpress-api';
export type { WordPressAdapterOptions } from './wordpress-api';
