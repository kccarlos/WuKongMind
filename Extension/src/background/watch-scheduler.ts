// Periodic followed-thread watch scheduler backed by IndexedDB `watchedTopics`,
// `chrome.alarms`, and `chrome.notifications`.
// Layer: background (zero DOM globals, zero .then() chains).

import type { SiteRegistry } from '@/services/sites/site-registry';
import type { ConfigStore } from '@/services/storage/config-store';
import { getDefaultDatabase, type WukongDatabase } from '@/services/storage/db';
import { normalizeSiteUrl } from '@/shared/sites/shapes';
import type { BroadcastEvent, RecognizedSite, SiteId, ThreadShape, WatchedTopic } from '@/shared/types';
import { broadcast as defaultBroadcast } from './message-router';
import type { ChromeNotificationsApiLike, ChromeRuntimeApiLike, ChromeTabsApiLike, ChromeWindowsApiLike } from './tools/page-bridge-client';

export const WATCH_CHECK_ALARM = 'wukongmind-watch-check';
export const WATCH_CHECK_PERIOD_MINUTES = 30;
export const WATCH_NOTIFICATION_PREFIX = 'wukong-watch:';
export const NOTIFICATION_ICON_PATH = 'icons/icon-128.png';

export interface WatchAlarmsApiLike {
  create(name: string, alarmInfo: chrome.alarms.AlarmCreateInfo): Promise<void> | void;
  clear(name: string): Promise<boolean> | boolean;
  get?(name: string): Promise<chrome.alarms.Alarm | undefined>;
}

export interface WatchedTopicRecord extends WatchedTopic {
  id: string;
  siteId: SiteId;
  siteUrl: string;
  topicId: string;
  url: string;
  title: string;
  lastPostCount?: number;
  lastHighestPostNumber?: number;
  lastCheckedAt?: string;
  lastNotifiedPostCount?: number;
  newRepliesCount?: number;
  autoRefreshSummary: boolean;
  createdAt: string;
  updatedAt: number;
  [key: string]: unknown;
}

export interface FollowTopicInput {
  readonly siteId: SiteId;
  readonly siteUrl: string;
  readonly topicId: string;
  readonly url: string;
  readonly title: string;
  readonly lastPostCount?: number;
  readonly lastHighestPostNumber?: number;
  readonly autoRefreshSummary?: boolean;
}

export interface WatchCheckReport {
  readonly checked: number;
  readonly updatedIds: string[];
  readonly skippedIds: string[];
  readonly errors: Array<{ id: string; error: string }>;
}

export interface WatchSchedulerOptions {
  db?: WukongDatabase;
  sites: SiteRegistry;
  configStore?: ConfigStore;
  alarmsApi?: WatchAlarmsApiLike;
  notificationsApi?: ChromeNotificationsApiLike;
  tabsApi?: ChromeTabsApiLike;
  windowsApi?: ChromeWindowsApiLike;
  runtimeApi?: Pick<ChromeRuntimeApiLike, 'getURL'>;
  broadcast?: (event: BroadcastEvent) => Promise<void>;
  onAutoRefreshSummary?: (watched: WatchedTopicRecord, thread: ThreadShape) => Promise<void>;
  alarmName?: string;
  periodInMinutes?: number;
  now?: () => number;
}

export function buildWatchId(siteId: SiteId, siteUrl: string, topicId: string): string {
  const normalizedSite = normalizeSiteUrl(siteUrl) || siteUrl.trim().replace(/\/+$/, '');
  return `${siteId}:${normalizedSite}:${topicId.trim()}`;
}

function clipNotificationText(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function isSafeHttpUrl(rawUrl: string | undefined): URL | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function sameUrlIgnoringHash(a: string | undefined, target: URL): boolean {
  const parsed = isSafeHttpUrl(a);
  if (!parsed) {
    return false;
  }
  return parsed.origin === target.origin && parsed.pathname === target.pathname && parsed.search === target.search;
}

function buildRecognizedSiteFromWatch(record: WatchedTopicRecord): RecognizedSite {
  let host = '';
  let basePath = '';
  try {
    const parsed = new URL(record.siteUrl);
    host = parsed.hostname.toLowerCase();
    basePath = parsed.pathname.replace(/\/+$/, '');
  } catch {
    // Fallback to empty host/basePath.
  }
  return {
    siteId: record.siteId,
    siteUrl: normalizeSiteUrl(record.siteUrl) || record.siteUrl,
    host,
    basePath,
    name: host || record.siteId,
    topicId: record.topicId,
    isThread: true,
    isList: false
  };
}

export class WatchScheduler {
  private readonly db: WukongDatabase;
  private readonly sites: SiteRegistry;
  private readonly configStore?: ConfigStore;
  private readonly alarmsApi?: WatchAlarmsApiLike;
  private readonly notificationsApi?: ChromeNotificationsApiLike;
  private readonly tabsApi?: ChromeTabsApiLike;
  private readonly windowsApi?: ChromeWindowsApiLike;
  private readonly runtimeApi?: Pick<ChromeRuntimeApiLike, 'getURL'>;
  private readonly broadcastFn: (event: BroadcastEvent) => Promise<void>;
  private readonly onAutoRefreshSummary?: (watched: WatchedTopicRecord, thread: ThreadShape) => Promise<void>;
  readonly alarmName: string;
  private readonly periodInMinutes: number;
  private readonly now: () => number;

  private activeFullCheck: Promise<WatchCheckReport> | null = null;

  constructor(options: WatchSchedulerOptions) {
    this.db = options.db ?? getDefaultDatabase();
    this.sites = options.sites;
    this.configStore = options.configStore;
    this.alarmsApi = options.alarmsApi;
    this.notificationsApi = options.notificationsApi;
    this.tabsApi = options.tabsApi;
    this.windowsApi = options.windowsApi;
    this.runtimeApi = options.runtimeApi;
    this.broadcastFn = options.broadcast ?? (event => defaultBroadcast(event));
    this.onAutoRefreshSummary = options.onAutoRefreshSummary;
    this.alarmName = options.alarmName ?? WATCH_CHECK_ALARM;
    this.periodInMinutes = Math.max(0.5, options.periodInMinutes ?? WATCH_CHECK_PERIOD_MINUTES);
    this.now = options.now ?? (() => Date.now());
  }

  private resolveAlarmsApi(): WatchAlarmsApiLike | undefined {
    return this.alarmsApi ?? (globalThis as { chrome?: { alarms?: WatchAlarmsApiLike } }).chrome?.alarms;
  }

  private resolveNotificationsApi(): ChromeNotificationsApiLike | undefined {
    return this.notificationsApi ?? (globalThis as { chrome?: { notifications?: ChromeNotificationsApiLike } }).chrome?.notifications;
  }

  private resolveTabsApi(): ChromeTabsApiLike | undefined {
    return this.tabsApi ?? (globalThis as { chrome?: { tabs?: ChromeTabsApiLike } }).chrome?.tabs;
  }

  private resolveWindowsApi(): ChromeWindowsApiLike | undefined {
    return this.windowsApi ?? (globalThis as { chrome?: { windows?: ChromeWindowsApiLike } }).chrome?.windows;
  }

  private resolveIconUrl(): string {
    const runtime = this.runtimeApi ?? (globalThis as { chrome?: { runtime?: Pick<ChromeRuntimeApiLike, 'getURL'> } }).chrome?.runtime;
    return runtime?.getURL?.(NOTIFICATION_ICON_PATH) ?? NOTIFICATION_ICON_PATH;
  }

  async follow(input: FollowTopicInput): Promise<WatchedTopicRecord> {
    const normalizedSiteUrl = normalizeSiteUrl(input.siteUrl) || input.siteUrl.trim().replace(/\/+$/, '');
    const id = buildWatchId(input.siteId, normalizedSiteUrl, input.topicId);
    const existing = (await this.db.getRecord('watchedTopics', id)) as WatchedTopicRecord | undefined;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const mergedPostCount =
      existing?.lastPostCount !== undefined && input.lastPostCount !== undefined
        ? Math.max(existing.lastPostCount, input.lastPostCount)
        : (input.lastPostCount ?? existing?.lastPostCount);

    const mergedHighestPost =
      existing?.lastHighestPostNumber !== undefined && input.lastHighestPostNumber !== undefined
        ? Math.max(existing.lastHighestPostNumber, input.lastHighestPostNumber)
        : (input.lastHighestPostNumber ?? existing?.lastHighestPostNumber);

    const record: WatchedTopicRecord = {
      id,
      siteId: input.siteId,
      siteUrl: normalizedSiteUrl,
      topicId: input.topicId.trim(),
      url: input.url.trim(),
      title: input.title.trim() || existing?.title || input.url.trim(),
      ...(mergedPostCount !== undefined ? { lastPostCount: mergedPostCount } : {}),
      ...(mergedHighestPost !== undefined ? { lastHighestPostNumber: mergedHighestPost } : {}),
      ...(existing?.lastCheckedAt ? { lastCheckedAt: existing.lastCheckedAt } : {}),
      ...(existing?.lastNotifiedPostCount !== undefined ? { lastNotifiedPostCount: existing.lastNotifiedPostCount } : {}),
      ...(existing?.newRepliesCount !== undefined ? { newRepliesCount: existing.newRepliesCount } : {}),
      autoRefreshSummary: input.autoRefreshSummary ?? existing?.autoRefreshSummary ?? false,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowMs
    };

    await this.db.putRecord('watchedTopics', record);
    await this.ensureAlarm();
    await this.broadcastFn({ action: 'watchUpdated', watchedId: record.id });
    return record;
  }

  async unfollow(idOrUrl: string): Promise<boolean> {
    const key = idOrUrl.trim();
    if (!key) {
      return false;
    }

    let existing = (await this.db.getRecord('watchedTopics', key)) as WatchedTopicRecord | undefined;
    if (!existing) {
      const byUrl = (await this.db.getAllByIndex('watchedTopics', 'url', key)) as WatchedTopicRecord[];
      existing = byUrl[0];
    }
    if (!existing) {
      return false;
    }

    await this.db.deleteRecord('watchedTopics', existing.id);

    const notifications = this.resolveNotificationsApi();
    try {
      await notifications?.clear?.(`${WATCH_NOTIFICATION_PREFIX}${existing.id}`);
    } catch {
      // Best-effort notification cleanup.
    }

    await this.ensureAlarm();
    await this.broadcastFn({ action: 'watchUpdated', watchedId: existing.id });
    return true;
  }

  async get(id: string): Promise<WatchedTopicRecord | undefined> {
    return (await this.db.getRecord('watchedTopics', id)) as WatchedTopicRecord | undefined;
  }

  async findByUrl(url: string): Promise<WatchedTopicRecord | undefined> {
    const trimmed = url.trim();
    if (!trimmed) {
      return undefined;
    }
    const matches = (await this.db.getAllByIndex('watchedTopics', 'url', trimmed)) as WatchedTopicRecord[];
    return matches[0];
  }

  async isFollowing(idOrUrl: string): Promise<boolean> {
    const key = idOrUrl.trim();
    if (!key) {
      return false;
    }
    const byId = await this.get(key);
    if (byId) {
      return true;
    }
    const byUrl = await this.findByUrl(key);
    return byUrl !== undefined;
  }

  async list(): Promise<WatchedTopicRecord[]> {
    const all = (await this.db.getAllRecords('watchedTopics')) as WatchedTopicRecord[];
    return all.sort((a, b) => {
      const diff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      if (diff !== 0) {
        return diff;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  async toggle(
    input: { id?: string; url?: string } & Partial<FollowTopicInput>
  ): Promise<{ following: boolean; watched?: WatchedTopicRecord }> {
    const lookupKey =
      input.id?.trim()
      || (input.siteId && input.siteUrl && input.topicId ? buildWatchId(input.siteId, input.siteUrl, input.topicId) : undefined);
    if (lookupKey) {
      const existing = await this.get(lookupKey);
      if (existing) {
        await this.unfollow(existing.id);
        return { following: false };
      }
    }
    if (input.url) {
      const existingByUrl = await this.findByUrl(input.url);
      if (existingByUrl) {
        await this.unfollow(existingByUrl.id);
        return { following: false };
      }
    }

    if (!input.siteId || !input.siteUrl || !input.topicId || !input.url) {
      throw new Error('Cannot follow topic without siteId, siteUrl, topicId, and url.');
    }

    const watched = await this.follow({
      siteId: input.siteId,
      siteUrl: input.siteUrl,
      topicId: input.topicId,
      url: input.url,
      title: input.title ?? input.url,
      lastPostCount: input.lastPostCount,
      lastHighestPostNumber: input.lastHighestPostNumber,
      autoRefreshSummary: input.autoRefreshSummary
    });
    return { following: true, watched };
  }

  async ensureAlarm(): Promise<void> {
    const alarms = this.resolveAlarmsApi();
    if (!alarms) {
      return;
    }
    const count = await this.db.countRecords('watchedTopics');
    try {
      if (count > 0) {
        const existing = alarms.get ? await alarms.get(this.alarmName) : undefined;
        if (!existing) {
          await alarms.create(this.alarmName, { periodInMinutes: this.periodInMinutes });
        }
      } else {
        await alarms.clear(this.alarmName);
      }
    } catch (error: unknown) {
      console.warn('WukongMind: failed to sync watch alarm', error);
    }
  }

  syncAlarm(): Promise<void> {
    return this.ensureAlarm();
  }

  restore(): Promise<void> {
    return this.ensureAlarm();
  }

  async checkNow(options: { signal?: AbortSignal; watchedId?: string } = {}): Promise<WatchCheckReport> {
    if (!options.watchedId && this.activeFullCheck) {
      return this.activeFullCheck;
    }

    const run = this.executeCheck(options);
    if (!options.watchedId) {
      this.activeFullCheck = run;
      try {
        return await run;
      } finally {
        if (this.activeFullCheck === run) {
          this.activeFullCheck = null;
        }
      }
    }
    return run;
  }

  private async executeCheck(options: { signal?: AbortSignal; watchedId?: string }): Promise<WatchCheckReport> {
    let targets: WatchedTopicRecord[];
    if (options.watchedId) {
      const one = await this.get(options.watchedId);
      targets = one ? [one] : [];
    } else {
      targets = await this.list();
      // Check least-recently-checked topics first.
      targets.sort((a, b) => {
        if (!a.lastCheckedAt && !b.lastCheckedAt) {
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        }
        if (!a.lastCheckedAt) {
          return -1;
        }
        if (!b.lastCheckedAt) {
          return 1;
        }
        return a.lastCheckedAt < b.lastCheckedAt ? -1 : a.lastCheckedAt > b.lastCheckedAt ? 1 : 0;
      });
    }

    const updatedIds: string[] = [];
    const skippedIds: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];
    let checked = 0;

    let globalAutoRefresh = false;
    if (this.configStore) {
      try {
        const cfg = await this.configStore.loadConfig();
        globalAutoRefresh = cfg.safety.watchAutoRefreshSummaries === true;
      } catch {
        globalAutoRefresh = false;
      }
    }

    for (const watched of targets) {
      if (options.signal?.aborted) {
        break;
      }
      checked += 1;

      const adapter = this.sites.getAdapter(watched.siteId);
      if (!adapter) {
        skippedIds.push(watched.id);
        continue;
      }

      const recognized = buildRecognizedSiteFromWatch(watched);
      let thread: ThreadShape;
      try {
        thread = await this.sites.readTopic(recognized, { topicId: watched.topicId, url: watched.url }, options.signal);
      } catch (error: unknown) {
        if (options.signal?.aborted) {
          break;
        }
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ id: watched.id, error: message });

        // Update lastCheckedAt only if record still exists (never resurrect unfollowed watches).
        const latestOnErr = await this.get(watched.id);
        if (latestOnErr) {
          const errNow = this.now();
          await this.db.putRecord('watchedTopics', {
            ...latestOnErr,
            lastCheckedAt: new Date(errNow).toISOString(),
            updatedAt: errNow
          });
        }
        continue;
      }

      // Re-read after async fetch: if unfollowed mid-check, do NOT resurrect!
      const latest = await this.get(watched.id);
      if (!latest) {
        skippedIds.push(watched.id);
        continue;
      }

      const observedPosts = thread.totalPosts ?? thread.posts.length;
      const observedHighest = thread.posts.reduce((max, post) => Math.max(max, post.number), 0);
      const hadBaseline = latest.lastPostCount !== undefined || latest.lastHighestPostNumber !== undefined;

      let delta = 0;
      if (hadBaseline) {
        const postDelta = latest.lastPostCount !== undefined ? Math.max(0, observedPosts - latest.lastPostCount) : 0;
        const highestDelta = latest.lastHighestPostNumber !== undefined ? Math.max(0, observedHighest - latest.lastHighestPostNumber) : 0;
        delta = Math.max(postDelta, highestDelta);
      }

      const checkNowMs = this.now();
      const checkNowIso = new Date(checkNowMs).toISOString();
      const nextTitle = thread.title.trim() || latest.title;

      const nextRecord: WatchedTopicRecord = {
        ...latest,
        title: nextTitle,
        lastPostCount: latest.lastPostCount !== undefined ? Math.max(latest.lastPostCount, observedPosts) : observedPosts,
        lastHighestPostNumber:
          latest.lastHighestPostNumber !== undefined ? Math.max(latest.lastHighestPostNumber, observedHighest) : observedHighest,
        lastCheckedAt: checkNowIso,
        updatedAt: checkNowMs
      };

      if (delta > 0) {
        const prevNotifiedPosts = latest.lastNotifiedPostCount ?? latest.lastPostCount ?? 0;
        const prevHighest = latest.lastHighestPostNumber ?? 0;
        const shouldNotify = observedPosts > prevNotifiedPosts || observedHighest > prevHighest;

        nextRecord.newRepliesCount = (latest.newRepliesCount ?? 0) + delta;

        let createdNotificationId: string | undefined;
        if (shouldNotify) {
          nextRecord.lastNotifiedPostCount = Math.max(prevNotifiedPosts, observedPosts);
          const notifications = this.resolveNotificationsApi();
          if (notifications?.create) {
            try {
              const replyWord = delta === 1 ? 'reply' : 'replies';
              const notifId = `${WATCH_NOTIFICATION_PREFIX}${latest.id}`;
              await notifications.create(notifId, {
                type: 'basic',
                iconUrl: this.resolveIconUrl(),
                title: clipNotificationText(nextTitle, 120),
                message: clipNotificationText(`${delta} new ${replyWord} in a watched topic.`, 300)
              });
              createdNotificationId = notifId;
            } catch (error: unknown) {
              console.warn('WukongMind: watch notification creation failed', error);
            }
          }
        }

        // Re-verify immediately before persisting so a concurrent unfollow() during notifications.create()
        // can NEVER resurrect the deleted watch record.
        const stillFollowed = await this.get(watched.id);
        if (!stillFollowed) {
          if (createdNotificationId) {
            try {
              await this.resolveNotificationsApi()?.clear?.(createdNotificationId);
            } catch {
              // Best-effort cleanup of stale notification.
            }
          }
          skippedIds.push(watched.id);
          continue;
        }

        await this.db.putRecord('watchedTopics', nextRecord);
        updatedIds.push(latest.id);
        await this.broadcastFn({ action: 'watchUpdated', watchedId: latest.id });

        if (latest.autoRefreshSummary && globalAutoRefresh && this.onAutoRefreshSummary) {
          try {
            await this.onAutoRefreshSummary(nextRecord, thread);
          } catch (error: unknown) {
            console.warn('WukongMind: watch auto-refresh summary failed', error);
          }
        }
      } else {
        await this.db.putRecord('watchedTopics', nextRecord);
      }
    }

    return { checked, updatedIds, skippedIds, errors };
  }

  async handleAlarm(alarm: { name: string }): Promise<boolean> {
    if (alarm.name !== this.alarmName) {
      return false;
    }
    await this.checkNow();
    return true;
  }

  async handleNotificationClick(notificationId: string): Promise<boolean> {
    if (!notificationId.startsWith(WATCH_NOTIFICATION_PREFIX)) {
      return false;
    }

    const watchedId = notificationId.slice(WATCH_NOTIFICATION_PREFIX.length);
    const watched = await this.get(watchedId);
    const notifications = this.resolveNotificationsApi();

    const safeUrl = isSafeHttpUrl(watched?.url);
    if (watched && safeUrl) {
      const tabs = this.resolveTabsApi();
      const windows = this.resolveWindowsApi();
      if (tabs?.query) {
        try {
          const allTabs = await tabs.query({});
          const existing = allTabs.find(t => t.url === safeUrl.href || sameUrlIgnoringHash(t.url, safeUrl));
          if (existing?.id !== undefined && tabs.update) {
            await tabs.update(existing.id, { active: true });
            if (existing.windowId !== undefined && windows?.update) {
              await windows.update(existing.windowId, { focused: true });
            }
          } else if (tabs.create) {
            await tabs.create({ url: safeUrl.href, active: true });
          }
        } catch (error: unknown) {
          console.warn('WukongMind: failed to open watched topic on notification click', error);
        }
      } else if (tabs?.create) {
        try {
          await tabs.create({ url: safeUrl.href, active: true });
        } catch (error: unknown) {
          console.warn('WukongMind: failed to open watched topic on notification click', error);
        }
      }

      if (watched.newRepliesCount && watched.newRepliesCount > 0) {
        const latest = await this.get(watched.id);
        if (latest) {
          await this.db.putRecord('watchedTopics', {
            ...latest,
            newRepliesCount: 0,
            updatedAt: this.now()
          });
          await this.broadcastFn({ action: 'watchUpdated', watchedId: latest.id });
        }
      }
    }

    try {
      await notifications?.clear?.(notificationId);
    } catch {
      // Best-effort clear.
    }

    return true;
  }
}
