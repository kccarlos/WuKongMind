import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportBackup, importBackup } from '@/services/storage/backup';
import { ConfigStore, serializeSyncGeneral } from '@/services/storage/config-store';
import {
  DAY_MS,
  countExpiredConversations,
  createOpenConversationTracker,
  DEFAULT_HISTORY_RETENTION_DAYS,
  HISTORY_RETENTION_LOCAL_KEY,
  HISTORY_RETENTION_OPTIONS,
  isConversationKept,
  loadHistoryRetentionDays,
  normalizeHistoryRetentionDays,
  planConversationCleanup,
  pruneConversations,
  putConversationKeepingFlag,
  saveHistoryRetentionDays,
  setConversationKept
} from '@/services/storage/conversation-retention';
import { WukongDatabase } from '@/services/storage/db';
import { createFakeStorageHarness } from './_helpers/fake-storage';

const NOW = Date.UTC(2026, 11, 4, 12);

const convo = (id: string, ageDays: number, extra: Record<string, unknown> = {}) => ({
  id,
  messages: [{ role: 'user', content: `q ${id}` }],
  createdAt: NOW - ageDays * DAY_MS,
  updatedAt: NOW - ageDays * DAY_MS,
  ...extra
});

describe('history retention setting', () => {
  it('offers 7, 30 and 90 days and Forever, with Forever (0) as the default', () => {
    expect(HISTORY_RETENTION_OPTIONS).toEqual([7, 30, 90, 0]);
    expect(DEFAULT_HISTORY_RETENTION_DAYS).toBe(0);
  });

  it('normalizes unknown values to the default (Forever)', () => {
    expect(normalizeHistoryRetentionDays(7)).toBe(7);
    expect(normalizeHistoryRetentionDays(0)).toBe(0);
    expect(normalizeHistoryRetentionDays(13)).toBe(0);
    expect(normalizeHistoryRetentionDays('90')).toBe(0);
    expect(normalizeHistoryRetentionDays(undefined)).toBe(0);
  });

  it('is stored per device in local storage and reads Forever when unset or invalid', async () => {
    const storage = createFakeStorageHarness();
    expect(await loadHistoryRetentionDays(storage.local)).toBe(0);
    expect(await saveHistoryRetentionDays(storage.local, 30)).toBe(30);
    expect(await loadHistoryRetentionDays(storage.local)).toBe(30);
    await storage.local.set({ [HISTORY_RETENTION_LOCAL_KEY]: 13 });
    expect(await loadHistoryRetentionDays(storage.local)).toBe(0);
    expect(await loadHistoryRetentionDays(undefined)).toBe(0);
  });

  it('a synced settings change never changes this device', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged
    });
    try {
      // Another browser of the profile writes a limit into the synced general settings (as an older build did).
      expect(serializeSyncGeneral({ historyRetentionDays: 7 })).not.toHaveProperty('historyRetentionDays');
      await storage.sync.set({ wk_sync_general: { ...serializeSyncGeneral({}), historyRetentionDays: 7 } });
      await configStore.updateGeneral({ historyRetentionDays: 7 } as Partial<ReturnType<typeof serializeSyncGeneral>>);
      await configStore.flushSync();
      expect(await loadHistoryRetentionDays(storage.local)).toBe(0);
    } finally {
      configStore.dispose();
    }
  });
});

describe('planConversationCleanup', () => {
  it('removes conversations last updated before the cutoff', () => {
    const plan = planConversationCleanup([convo('old', 31), convo('edge', 30), convo('new', 29)], { retentionDays: 30, now: NOW });
    expect(plan).toEqual(['edge', 'old']);
  });

  it('removes nothing when retention is Never (0)', () => {
    expect(planConversationCleanup([convo('ancient', 3000)], { retentionDays: 0, now: NOW })).toEqual([]);
  });

  it('removes nothing with the default setting', async () => {
    const retentionDays = await loadHistoryRetentionDays(createFakeStorageHarness().local);
    expect(planConversationCleanup([convo('ancient', 3000)], { retentionDays, now: NOW })).toEqual([]);
  });

  it('never removes a kept conversation', () => {
    const plan = planConversationCleanup([convo('kept', 400, { kept: true }), convo('gone', 400)], { retentionDays: 7, now: NOW });
    expect(plan).toEqual(['gone']);
  });

  it('never removes a protected (open or running) conversation', () => {
    const plan = planConversationCleanup([convo('open', 400), convo('gone', 400)], {
      retentionDays: 7,
      now: NOW,
      protectedIds: new Set(['open'])
    });
    expect(plan).toEqual(['gone']);
  });

  it('treats records without a numeric updatedAt as unknown age and keeps them', () => {
    const odd = { id: 'odd', messages: [], createdAt: 0, updatedAt: Number.NaN };
    expect(planConversationCleanup([odd], { retentionDays: 7, now: NOW })).toEqual([]);
  });
});

describe('conversation records in IndexedDB', () => {
  let db: WukongDatabase;

  beforeEach(() => {
    db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
  });
  afterEach(async () => {
    await db.close();
  });

  it('reads legacy records without a kept flag as not kept (migration)', async () => {
    await db.putRecord('conversations', convo('legacy', 1));
    const record = await db.getRecord('conversations', 'legacy');
    expect(record).toBeDefined();
    expect(isConversationKept(record)).toBe(false);
    expect(isConversationKept({ ...record, kept: 'yes' })).toBe(false);
    expect(isConversationKept({ ...record, kept: true })).toBe(true);
  });

  it('setConversationKept toggles the flag without touching updatedAt or messages', async () => {
    const original = convo('c1', 50);
    await db.putRecord('conversations', original);
    expect(await setConversationKept(db, 'c1', true)).toBe(true);
    const kept = await db.getRecord('conversations', 'c1');
    expect(kept?.kept).toBe(true);
    expect(kept?.updatedAt).toBe(original.updatedAt);
    expect(kept?.messages).toEqual(original.messages);
    expect(await setConversationKept(db, 'c1', false)).toBe(true);
    expect((await db.getRecord('conversations', 'c1'))?.kept).toBeUndefined();
    expect(await setConversationKept(db, 'missing', true)).toBe(false);
  });

  it('pruneConversations deletes old records but keeps kept, protected and recent ones', async () => {
    await db.putRecords('conversations', [
      convo('old', 40),
      convo('legacy-old', 45),
      convo('kept', 400, { kept: true }),
      convo('open', 400),
      convo('recent', 2)
    ]);
    const removed = await pruneConversations(db, { retentionDays: 30, now: NOW, protectedIds: new Set(['open']) });
    expect(removed).toEqual(['legacy-old', 'old']);
    const left = (await db.getAllRecords('conversations')).map(r => r.id).sort();
    expect(left).toEqual(['kept', 'open', 'recent']);
  });

  it('pruneConversations at Forever opens no transaction', async () => {
    await db.putRecord('conversations', convo('ancient', 3000));
    const spy = vi.spyOn(db, 'runTransaction');
    expect(await pruneConversations(db, { retentionDays: 0, now: NOW })).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    expect(await db.countRecords('conversations')).toBe(1);
  });

  it('putConversationKeepingFlag carries over the stored flag, not the caller copy', async () => {
    await db.putRecord('conversations', convo('kept', 1, { kept: true }));
    await putConversationKeepingFlag(db, { ...convo('kept', 0), messages: ['new'] });
    expect(await db.getRecord('conversations', 'kept')).toMatchObject({ kept: true, messages: ['new'] });
    // Un-kept while a run was going: the run's stale copy does not bring the flag back.
    await db.putRecord('conversations', convo('unkept', 1));
    await putConversationKeepingFlag(db, convo('unkept', 0, { kept: true }));
    expect(isConversationKept(await db.getRecord('conversations', 'unkept'))).toBe(false);
  });

  it("a backup import never changes this device's retention, and exports leave it out", async () => {
    const source = createFakeStorageHarness();
    const target = createFakeStorageHarness();
    const sourceStore = new ConfigStore({ sync: source.sync, local: source.local, session: source.session, onChanged: source.onChanged });
    const targetStore = new ConfigStore({ sync: target.sync, local: target.local, session: target.session, onChanged: target.onChanged });
    const targetDb = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    try {
      await saveHistoryRetentionDays(source.local, 7);
      await saveHistoryRetentionDays(target.local, 90);
      await db.putRecord('conversations', convo('old', 400));
      const payload = await exportBackup({ configStore: sourceStore, db });
      expect(JSON.stringify(payload)).not.toContain(HISTORY_RETENTION_LOCAL_KEY);
      // A backup from an older build that carried the limit in the synced general settings.
      const legacy = {
        ...payload,
        sync: { ...payload.sync, wk_sync_general: { ...payload.sync.wk_sync_general, historyRetentionDays: 7 } }
      };
      await importBackup({ configStore: targetStore, db: targetDb }, legacy, { mode: 'replace', importFlags: true, importConsent: true });
      expect(await loadHistoryRetentionDays(target.local)).toBe(90);
      // A fresh device stays at Forever after an import.
      const fresh = createFakeStorageHarness();
      const freshStore = new ConfigStore({ sync: fresh.sync, local: fresh.local, session: fresh.session, onChanged: fresh.onChanged });
      try {
        await importBackup({ configStore: freshStore, db: targetDb }, legacy, { mode: 'replace', importFlags: true, importConsent: true });
        expect(await loadHistoryRetentionDays(fresh.local)).toBe(0);
      } finally {
        freshStore.dispose();
      }
    } finally {
      sourceStore.dispose();
      targetStore.dispose();
      await targetDb.close();
    }
  });

  it('kept flag round-trips through backup export and import', async () => {
    const storage = createFakeStorageHarness();
    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: storage.onChanged
    });
    try {
      await db.putRecords('conversations', [convo('kept', 400, { kept: true }), convo('plain', 1)]);
      const payload = await exportBackup({ configStore, db });
      const target = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      try {
        await importBackup({ configStore, db: target }, payload, { mode: 'replace' });
        expect(isConversationKept(await target.getRecord('conversations', 'kept'))).toBe(true);
        expect(isConversationKept(await target.getRecord('conversations', 'plain'))).toBe(false);
      } finally {
        await target.close();
      }
    } finally {
      configStore.dispose();
    }
  });
});

describe('open conversation tracker', () => {
  it('keeps working after one session-storage write rejects', async () => {
    const storage = createFakeStorageHarness();
    const tracker = createOpenConversationTracker(storage.session);
    storage.session.setError = new Error('quota');
    await tracker.mark('lost');
    storage.session.setError = null;
    await tracker.mark('a');
    await tracker.mark('b');
    await tracker.mark('a');
    await tracker.settled();
    expect(await tracker.read()).toEqual(['b', 'a']);
  });

  it('keeps the newest 20 ids and reads [] without session storage', async () => {
    const storage = createFakeStorageHarness();
    const tracker = createOpenConversationTracker(storage.session);
    for (let i = 0; i < 25; i += 1) await tracker.mark(`c${i}`);
    const ids = await tracker.read();
    expect(ids).toHaveLength(20);
    expect(ids.at(-1)).toBe('c24');
    expect(await createOpenConversationTracker(undefined).read()).toEqual([]);
  });
});

describe('countExpiredConversations', () => {
  it('counts what a cleanup would delete, without deleting', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    try {
      await db.putRecords('conversations', [convo('old', 40), convo('kept', 400, { kept: true }), convo('open', 400), convo('new', 2)]);
      expect(await countExpiredConversations(db, { retentionDays: 30, now: NOW, protectedIds: new Set(['open']) })).toBe(1);
      expect(await countExpiredConversations(db, { retentionDays: 0, now: NOW })).toBe(0);
      expect(await db.countRecords('conversations')).toBe(4);
    } finally {
      await db.close();
    }
  });
});
