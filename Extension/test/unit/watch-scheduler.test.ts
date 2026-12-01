import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildWatchId,
  NOTIFICATION_ICON_PATH,
  WATCH_CHECK_ALARM,
  WATCH_NOTIFICATION_PREFIX,
  WatchScheduler
} from '@/background/watch-scheduler';
import { SiteRegistry } from '@/services/sites/site-registry';
import { WukongDatabase } from '@/services/storage/db';
import type { BroadcastEvent, SiteAdapter, ThreadShape } from '@/shared/types';

function createMockSiteAdapter(readTopicImpl: (topicId: string) => Promise<ThreadShape>): SiteAdapter {
  return {
    id: 'hackernews',
    recognize(url: URL) {
      if (url.hostname === 'news.ycombinator.com') {
        const id = url.searchParams.get('id') ?? undefined;
        return {
          siteId: 'hackernews',
          siteUrl: 'https://news.ycombinator.com',
          host: 'news.ycombinator.com',
          basePath: '',
          name: 'Hacker News',
          ...(id ? { topicId: id } : {}),
          isThread: Boolean(id),
          isList: !id
        };
      }
      return null;
    },
    async searchForum() {
      return { items: [] };
    },
    async listLatest() {
      return { items: [] };
    },
    async readTopic(_site, args) {
      return readTopicImpl(args.topicId ?? '1');
    }
  };
}

describe('WatchScheduler', () => {
  const dbs: WukongDatabase[] = [];

  afterEach(async () => {
    while (dbs.length > 0) {
      await dbs.pop()?.close();
    }
  });

  it('manages follow/unfollow/list/toggle and alarm lifecycle (create on follow, idempotent restore, clear at 0)', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    dbs.push(db);

    let activeAlarm: chrome.alarms.Alarm | undefined;
    const alarmsApi = {
      create: vi.fn(async (name: string) => {
        activeAlarm = { name, scheduledTime: Date.now() + 1_000 } as chrome.alarms.Alarm;
      }),
      clear: vi.fn(async (name: string) => {
        if (activeAlarm?.name === name) {
          activeAlarm = undefined;
          return true;
        }
        return false;
      }),
      get: vi.fn(async (name: string) => (activeAlarm?.name === name ? activeAlarm : undefined))
    };
    const notificationsClear = vi.fn(async () => true);
    const broadcasts: BroadcastEvent[] = [];

    const sites = new SiteRegistry([
      createMockSiteAdapter(async id => ({
        id,
        siteId: 'hackernews',
        title: `Story ${id}`,
        url: `https://news.ycombinator.com/item?id=${id}`,
        totalPosts: 5,
        posts: [{ number: 5, author: 'alice', date: '2026-12-01T00:00:00Z', body: 'hi' }]
      }))
    ]);

    const scheduler = new WatchScheduler({
      db,
      sites,
      alarmsApi,
      notificationsApi: { create: vi.fn(async (id: string) => id), clear: notificationsClear },
      runtimeApi: { getURL: path => `chrome-extension://ext/${path}` },
      broadcast: async ev => {
        broadcasts.push(ev);
      }
    });

    const record = await scheduler.follow({
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      topicId: '123',
      url: 'https://news.ycombinator.com/item?id=123',
      title: 'Story 123',
      lastPostCount: 5,
      lastHighestPostNumber: 5
    });

    expect(record.id).toBe(buildWatchId('hackernews', 'https://news.ycombinator.com', '123'));
    expect(alarmsApi.create).toHaveBeenCalledTimes(1);
    expect(activeAlarm?.name).toBe(WATCH_CHECK_ALARM);
    expect(broadcasts[0]).toEqual({ action: 'watchUpdated', watchedId: record.id });

    // Idempotent restore does NOT recreate an already scheduled alarm.
    await scheduler.restore();
    expect(alarmsApi.create).toHaveBeenCalledTimes(1);

    // Toggle existing topic -> unfollows and clears alarm when 0 remain.
    const toggledOff = await scheduler.toggle({ url: 'https://news.ycombinator.com/item?id=123' });
    expect(toggledOff.following).toBe(false);
    expect(await scheduler.list()).toHaveLength(0);
    expect(alarmsApi.clear).toHaveBeenCalledWith(WATCH_CHECK_ALARM);
    expect(notificationsClear).toHaveBeenCalledWith(`${WATCH_NOTIFICATION_PREFIX}${record.id}`);
  });

  it('enforces single-flight checkNow, detects new replies without duplicate notifications, and guards mid-check unfollow non-resurrection', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    dbs.push(db);

    let fetchCount = 0;
    const gate = Promise.withResolvers<void>();
    const currentPosts = 7;

    const sites = new SiteRegistry([
      createMockSiteAdapter(async id => {
        fetchCount += 1;
        await gate.promise;
        return {
          id,
          siteId: 'hackernews',
          title: `Story ${id}`,
          url: `https://news.ycombinator.com/item?id=${id}`,
          totalPosts: currentPosts,
          posts: [{ number: currentPosts, author: 'bob', date: '2026-12-01T01:00:00Z', body: 'new reply' }]
        };
      })
    ]);

    const notificationsCreate = vi.fn(async (id: string) => id);
    const broadcasts: BroadcastEvent[] = [];

    const scheduler = new WatchScheduler({
      db,
      sites,
      alarmsApi: { create: vi.fn(), clear: vi.fn(), get: vi.fn(async () => undefined) },
      notificationsApi: { create: notificationsCreate, clear: vi.fn(async () => true) },
      runtimeApi: { getURL: path => `chrome-extension://ext/${path}` },
      broadcast: async ev => {
        broadcasts.push(ev);
      }
    });

    const w1 = await scheduler.follow({
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      topicId: '1',
      url: 'https://news.ycombinator.com/item?id=1',
      title: 'Story 1',
      lastPostCount: 5,
      lastHighestPostNumber: 5
    });
    const w2 = await scheduler.follow({
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      topicId: '2',
      url: 'https://news.ycombinator.com/item?id=2',
      title: 'Story 2',
      lastPostCount: 5,
      lastHighestPostNumber: 5
    });

    // Trigger two concurrent checkNow calls -> single-flight shares one run.
    const p1 = scheduler.checkNow();
    const p2 = scheduler.checkNow();

    // Unfollow w2 mid-check BEFORE fetch resolves -> must NOT resurrect w2!
    await scheduler.unfollow(w2.id);
    gate.resolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(fetchCount).toBe(2); // only 1 pass over the 2 initially loaded topics
    expect(r1.updatedIds).toEqual([w1.id]);
    expect(r1.skippedIds).toContain(w2.id);
    expect(await scheduler.get(w2.id)).toBeUndefined();

    // Notification created for w1 with real PNG icon.
    expect(notificationsCreate).toHaveBeenCalledTimes(1);
    expect(notificationsCreate).toHaveBeenCalledWith(
      `${WATCH_NOTIFICATION_PREFIX}${w1.id}`,
      expect.objectContaining({
        type: 'basic',
        iconUrl: `chrome-extension://ext/${NOTIFICATION_ICON_PATH}`,
        title: 'Story 1',
        message: '2 new replies in a watched topic.'
      })
    );

    // Re-checking with unchanged count does NOT send a duplicate notification.
    notificationsCreate.mockClear();
    const r3 = await scheduler.checkNow();
    expect(r3.updatedIds).toEqual([]);
    expect(notificationsCreate).not.toHaveBeenCalled();

    // handleAlarm only runs for WATCH_CHECK_ALARM
    expect(await scheduler.handleAlarm({ name: 'other-alarm' })).toBe(false);
    expect(await scheduler.handleAlarm({ name: WATCH_CHECK_ALARM })).toBe(true);
  });

  it('handleNotificationClick focuses existing tab or opens new tab and rejects unsafe URLs', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    dbs.push(db);

    const tabsUpdate = vi.fn(async () => ({ id: 42 }));
    const tabsCreate = vi.fn(async () => ({ id: 43 }));
    const windowsUpdate = vi.fn(async () => undefined);
    const notificationsClear = vi.fn(async () => true);

    let openTabs: Array<{ id: number; windowId: number; url: string }> = [
      { id: 42, windowId: 7, url: 'https://news.ycombinator.com/item?id=555' }
    ];

    const scheduler = new WatchScheduler({
      db,
      sites: new SiteRegistry([]),
      tabsApi: {
        query: vi.fn(async () => openTabs),
        update: tabsUpdate,
        create: tabsCreate
      },
      windowsApi: { update: windowsUpdate },
      notificationsApi: { clear: notificationsClear },
      broadcast: async () => undefined
    });

    const w = await scheduler.follow({
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      topicId: '555',
      url: 'https://news.ycombinator.com/item?id=555',
      title: 'Existing Tab Story'
    });

    // 1. Existing tab matched -> focuses it instead of creating a duplicate tab.
    expect(await scheduler.handleNotificationClick('unrelated-id')).toBe(false);
    expect(await scheduler.handleNotificationClick(`${WATCH_NOTIFICATION_PREFIX}${w.id}`)).toBe(true);
    expect(tabsUpdate).toHaveBeenCalledWith(42, { active: true });
    expect(windowsUpdate).toHaveBeenCalledWith(7, { focused: true });
    expect(tabsCreate).not.toHaveBeenCalled();
    expect(notificationsClear).toHaveBeenCalledWith(`${WATCH_NOTIFICATION_PREFIX}${w.id}`);

    // 2. No matching tab -> opens new active tab.
    openTabs = [];
    tabsUpdate.mockClear();
    expect(await scheduler.handleNotificationClick(`${WATCH_NOTIFICATION_PREFIX}${w.id}`)).toBe(true);
    expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://news.ycombinator.com/item?id=555', active: true });

    // 3. Corrupted javascript: URL in IDB -> refuses to open tab!
    tabsCreate.mockClear();
    await db.putRecord('watchedTopics', {
      ...w,
      id: 'evil:1',
      url: 'javascript:alert(1)'
    });
    expect(await scheduler.handleNotificationClick(`${WATCH_NOTIFICATION_PREFIX}evil:1`)).toBe(true);
    expect(tabsCreate).not.toHaveBeenCalled();
  });

  it('D3: handleNotificationClick distinguishes query parameters (HN ?id=111 vs ?id=222) while ignoring hash fragments', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    dbs.push(db);

    const tabsUpdate = vi.fn(async () => ({ id: 5 }));
    const tabsCreate = vi.fn(async () => ({ id: 6 }));
    const windowsUpdate = vi.fn(async () => undefined);
    const notificationsClear = vi.fn(async () => true);

    let openTabs: Array<{ id: number; windowId: number; url: string }> = [
      { id: 5, windowId: 1, url: 'https://news.ycombinator.com/item?id=11111' }
    ];

    const scheduler = new WatchScheduler({
      db,
      sites: new SiteRegistry([]),
      tabsApi: {
        query: vi.fn(async () => openTabs),
        update: tabsUpdate,
        create: tabsCreate
      },
      windowsApi: { update: windowsUpdate },
      notificationsApi: { clear: notificationsClear },
      broadcast: async () => undefined
    });

    const w222 = await scheduler.follow({
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      topicId: '22222',
      url: 'https://news.ycombinator.com/item?id=22222',
      title: 'Story 22222'
    });

    // Different ?id=11111 tab open -> MUST NOT focus tab 5; MUST open new tab for ?id=22222.
    expect(await scheduler.handleNotificationClick(`${WATCH_NOTIFICATION_PREFIX}${w222.id}`)).toBe(true);
    expect(tabsUpdate).not.toHaveBeenCalled();
    expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://news.ycombinator.com/item?id=22222', active: true });

    // Same ?id=22222 with a #comment hash -> DOES focus the matching tab!
    tabsCreate.mockClear();
    openTabs = [{ id: 8, windowId: 2, url: 'https://news.ycombinator.com/item?id=22222#comment-99' }];
    expect(await scheduler.handleNotificationClick(`${WATCH_NOTIFICATION_PREFIX}${w222.id}`)).toBe(true);
    expect(tabsUpdate).toHaveBeenCalledWith(8, { active: true });
    expect(windowsUpdate).toHaveBeenCalledWith(2, { focused: true });
    expect(tabsCreate).not.toHaveBeenCalled();
  });

  it('D4: checkNow does not resurrect an unfollowed watch when unfollow runs while notifications.create is awaiting', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    dbs.push(db);

    const notifyStarted = Promise.withResolvers<void>();
    const notifyGate = Promise.withResolvers<void>();
    const notificationsCreate = vi.fn(async (id: string) => {
      notifyStarted.resolve();
      await notifyGate.promise;
      return id;
    });
    const notificationsClear = vi.fn(async () => true);

    const sites = new SiteRegistry([
      createMockSiteAdapter(async id => ({
        id,
        siteId: 'hackernews',
        title: `Story ${id}`,
        url: `https://news.ycombinator.com/item?id=${id}`,
        totalPosts: 5,
        posts: [{ number: 5, author: 'alice', date: '2026-12-01T00:00:00Z', body: 'new reply' }]
      }))
    ]);

    const scheduler = new WatchScheduler({
      db,
      sites,
      alarmsApi: { create: vi.fn(), clear: vi.fn(), get: vi.fn(async () => undefined) },
      notificationsApi: { create: notificationsCreate, clear: notificationsClear },
      runtimeApi: { getURL: path => `chrome-extension://ext/${path}` },
      broadcast: async () => undefined
    });

    const rec = await scheduler.follow({
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      topicId: '777',
      url: 'https://news.ycombinator.com/item?id=777',
      title: 'Story 777',
      lastPostCount: 1,
      lastHighestPostNumber: 1
    });

    const checkPromise = scheduler.checkNow();
    await notifyStarted.promise;

    // Concurrently unfollow while notifications.create is awaiting!
    expect(await scheduler.unfollow(rec.id)).toBe(true);
    notifyGate.resolve();

    const report = await checkPromise;
    expect(report.updatedIds).toEqual([]);
    expect(report.skippedIds).toContain(rec.id);
    expect(await scheduler.get(rec.id)).toBeUndefined();
    expect(await scheduler.list()).toHaveLength(0);
    expect(notificationsClear).toHaveBeenCalledWith(`${WATCH_NOTIFICATION_PREFIX}${rec.id}`);
  });
});
