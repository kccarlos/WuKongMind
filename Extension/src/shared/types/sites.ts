// Forum adapters, site recognition, learned reader slots, and watched topic contracts.

export const SITE_IDS = ['discourse', 'wordpress', 'hackernews', 'reddit'] as const;
export type SiteId = (typeof SITE_IDS)[number];

export interface PageFactKeys {
  meta: string[];
  links: string[];
  elements: Record<string, string[]>;
  selectors: string[];
}

export interface PageFeedLink {
  type: string;
  href: string;
  title?: string;
}

export interface PageFacts {
  url: string;
  title: string;
  meta: Record<string, string>;
  links: Record<string, string>;
  elements: Record<string, Record<string, string>>;
  matches: string[];
  htmlClass: string;
  bodyClass: string;
  iconUrl?: string;
  looksLikeThread: boolean;
  feeds?: PageFeedLink[];
}

export interface RecognizedSite {
  siteId: SiteId;
  siteUrl: string;
  host: string;
  basePath: string;
  name: string;
  topicId?: string;
  isThread: boolean;
  isList: boolean;
  canonicalUrl?: string;
  postNumber?: number;
  slug?: string;
  subreddit?: string;
  commentId?: string;
  category?: string;
  listKind?: string;
}

export interface ThreadPost {
  number: number;
  author: string;
  body: string;
  date?: string;
  score?: number;
  replyTo?: number;
  postId?: string;
  parentId?: string;
  url?: string;
  depth?: number;
}

export type PostItem = ThreadPost;

export interface ThreadShape {
  id?: string;
  siteId?: SiteId;
  title: string;
  url: string;
  posts: ThreadPost[];
  totalPosts?: number;
  page?: number;
  hasMore?: boolean;
  category?: string;
}

export interface ListHit {
  number?: number;
  author?: string;
  blurb?: string;
}

export interface ListItem {
  id?: string;
  title: string;
  url: string;
  postsCount?: number;
  lastActivity?: string;
  excerpt?: string;
  author?: string;
  score?: number;
  category?: string;
  hits?: ListHit[];
}

export interface ListShape {
  items: ListItem[];
  page?: number;
  hasMore?: boolean;
  nextCursor?: string;
}

export type ForumShape = { kind: 'thread'; thread: ThreadShape } | { kind: 'list'; list: ListShape };

export interface SearchForumArgs {
  query: string;
  category?: string;
  after?: string;
  before?: string;
  page?: number;
  sort?: 'relevance' | 'new' | 'top';
}

export interface SearchCommentsArgs {
  query: string;
  category?: string;
  after?: string;
  before?: string;
  page?: number;
  sort?: 'relevance' | 'new' | 'top';
}

export interface ReadTopicArgs {
  topicId?: string;
  url?: string;
  page?: number;
  query?: string;
  startPost?: number;
  maxPosts?: number;
  maxDepth?: number;
  maxComments?: number;
}

export interface SiteAdapter {
  readonly id: SiteId;
  recognize(url: URL, facts: PageFacts): RecognizedSite | null;
  searchForum(site: RecognizedSite, args: SearchForumArgs, signal?: AbortSignal): Promise<ListShape>;
  searchComments?(site: RecognizedSite, args: SearchCommentsArgs, signal?: AbortSignal): Promise<ListShape>;
  listLatest(site: RecognizedSite, signal?: AbortSignal): Promise<ListShape>;
  readTopic(site: RecognizedSite, args: ReadTopicArgs, signal?: AbortSignal): Promise<ThreadShape>;
}

export const SITE_TOOL_SLOTS = ['read_topic', 'list_latest', 'search_forum'] as const;
export type SiteToolSlot = (typeof SITE_TOOL_SLOTS)[number];

export type SiteSlotStatus = 'untried' | 'learned' | 'broken' | 'failed' | 'notApplicable';

export type SiteFailureCode = 'no_posts' | 'shape' | 'threw' | 'timeout' | 'refused_3' | 'repair_3' | 'load_errors_3' | 'gave_up';

export interface SiteSlotFailure {
  code: SiteFailureCode;
  sentence: string;
  date: string;
  agentReason?: string;
}

export interface SiteVerificationStepResult {
  name: string;
  passed: boolean;
  detail?: string;
  durationMs?: number;
}

export interface SiteSlotCheck {
  date: string;
  url: string;
  result: string;
  counts: number[];
  durationMs?: number;
  steps?: SiteVerificationStepResult[];
}

export interface SiteSlotState {
  status: SiteSlotStatus;
  scriptId?: string;
  scriptHash?: string;
  testUrls: string[];
  verifiedAt?: string;
  postStarts: Record<string, string[]>;
  repairFailures: number;
  failure?: SiteSlotFailure;
  lastCheck?: SiteSlotCheck;
}

export type SiteLogEventKind = 'learned' | 'failed' | 'broken' | 'repaired' | 'turned_off' | 'forgotten';

export interface SiteLogEntry {
  kind: SiteLogEventKind;
  slot?: SiteToolSlot;
  date: string;
  taskId?: string;
}

export interface SiteToolState {
  host: string;
  slots: Partial<Record<SiteToolSlot, SiteSlotState>>;
  threadMatch: string[];
  listMatch: string[];
  log: SiteLogEntry[];
  readerApproved?: boolean;
}

export interface WatchedTopic {
  id: string;
  siteId: SiteId;
  siteUrl: string;
  topicId: string;
  url: string;
  title: string;
  lastPostCount?: number;
  lastCheckedAt?: string;
  lastNotifiedPostCount?: number;
  autoRefreshSummary: boolean;
  createdAt: string;
}
