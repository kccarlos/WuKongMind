import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALL_STORE_NAMES,
  DB_NAME,
  DB_VERSION,
  gmStorageCompositeKey,
  listAuditEntries,
  STORE_SCHEMAS,
  WukongDatabase
} from '@/services/storage/db';
import { createTaskStartAuditEntry } from '@/shared/safety/audit';

describe('WukongDatabase (IndexedDB wukongmind_db)', () => {
  let idbFactory: IDBFactory;
  let db: WukongDatabase;

  beforeEach(() => {
    idbFactory = new IDBFactory();
    db = new WukongDatabase({ indexedDB: idbFactory, keyRange: IDBKeyRange });
  });

  afterEach(async () => {
    await db.close();
  });

  it('creates all 13 required object stores with exact keyPaths and indexes at version 1', async () => {
    expect(DB_NAME).toBe('wukongmind_db');
    expect(DB_VERSION).toBe(1);
    expect([...ALL_STORE_NAMES].sort()).toEqual([
      'auditLog',
      'conversations',
      'gmAiCache',
      'gmStorage',
      'requireCache',
      'savedAnswers',
      'scriptVersions',
      'scripts',
      'siteStates',
      'summaryCache',
      'tasks',
      'watchedTopics',
      'workspaceFiles'
    ]);

    const rawDb = await db.open();
    expect(rawDb.name).toBe('wukongmind_db');
    expect(rawDb.version).toBe(1);
    expect(Array.from(rawDb.objectStoreNames).sort()).toEqual([...ALL_STORE_NAMES].sort());

    const tx = rawDb.transaction([...ALL_STORE_NAMES], 'readonly');
    for (const storeName of ALL_STORE_NAMES) {
      const schema = STORE_SCHEMAS[storeName];
      const store = tx.objectStore(storeName);
      expect(store.keyPath, `keyPath mismatch on ${storeName}`).toBe(schema.keyPath);
      expect(Array.from(store.indexNames).sort(), `index mismatch on ${storeName}`).toEqual(schema.indexes.map(i => i.name).sort());
    }
  });

  it('supports CRUD, batch putRecords, clearStore, countRecords, and index queries across stores', async () => {
    await db.putRecord('savedAnswers', { id: 'sa-1', host: 'example.com', createdAt: 100, answer: 'A1' });
    await db.putRecord('savedAnswers', { id: 'sa-2', host: 'other.org', createdAt: 200, answer: 'A2' });
    await db.putRecord('savedAnswers', { id: 'sa-3', host: 'example.com', createdAt: 300, answer: 'A3' });

    expect(await db.countRecords('savedAnswers')).toBe(3);
    expect((await db.getRecord('savedAnswers', 'sa-2'))?.answer).toBe('A2');

    const byHost = await db.getAllByIndex('savedAnswers', 'host', 'example.com');
    expect(byHost.map(r => r.id).sort()).toEqual(['sa-1', 'sa-3']);

    await db.deleteRecord('savedAnswers', 'sa-1');
    expect(await db.countRecords('savedAnswers')).toBe(2);

    // gmStorage composite key + scriptId index
    const k1 = gmStorageCompositeKey('script-1', 'theme');
    const k2 = gmStorageCompositeKey('script-1', 'count');
    const k3 = gmStorageCompositeKey('script-2', 'theme');
    await db.putRecords('gmStorage', [
      { compositeKey: k1, scriptId: 'script-1', key: 'theme', value: 'dark' },
      { compositeKey: k2, scriptId: 'script-1', key: 'count', value: 42 },
      { compositeKey: k3, scriptId: 'script-2', key: 'theme', value: 'light' }
    ]);
    const script1Vars = await db.getAllByIndex('gmStorage', 'scriptId', 'script-1');
    expect(script1Vars.map(v => v.key).sort()).toEqual(['count', 'theme']);

    // scripts.enabled index using numeric valid IDB key 1 | 0 (booleans are invalid IDBValidKeys)
    await db.putRecords('scripts', [
      { id: 's-on', enabled: 1, updatedAt: 10 },
      { id: 's-off', enabled: 0, updatedAt: 20 }
    ]);
    const enabledScripts = await db.getAllByIndex('scripts', 'enabled', 1);
    expect(enabledScripts.map(s => s.id)).toEqual(['s-on']);

    // auditLog newest-first listing via listAuditEntries()
    const e1 = createTaskStartAuditEntry({ taskId: 't1', prompt: 'older', time: new Date('2026-12-01T01:00:00Z') });
    const e2 = createTaskStartAuditEntry({ taskId: 't2', prompt: 'newer', time: new Date('2026-12-01T02:00:00Z') });
    await db.putRecords('auditLog', [e1, e2]);
    const listed = await listAuditEntries(1, db);
    expect(listed.length).toBe(1);
    expect(listed[0]?.taskId).toBe('t2');

    await db.clearStore('savedAnswers');
    expect(await db.countRecords('savedAnswers')).toBe(0);
  });

  it('preserves data across close/reopen, rolls back failed transactions, and cleanly deletes DB', async () => {
    await db.putRecord('conversations', { id: 'c1', updatedAt: 1000 });
    await db.close();

    const reopened = new WukongDatabase({ indexedDB: idbFactory, keyRange: IDBKeyRange });
    expect((await reopened.getRecord('conversations', 'c1'))?.updatedAt).toBe(1000);

    await expect(
      reopened.runTransaction('conversations', 'readwrite', tx => {
        tx.objectStore('conversations').put({ id: 'c2', updatedAt: 2000 });
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');

    expect(await reopened.getRecord('conversations', 'c2')).toBeUndefined();

    await reopened.delete();
    const fresh = new WukongDatabase({ indexedDB: idbFactory, keyRange: IDBKeyRange });
    expect(await fresh.countRecords('conversations')).toBe(0);
    await fresh.close();
  });

  it('S3: suppresses unhandledRejection when a transaction aborts before fn(tx) completes while still rejecting caller', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      await expect(
        db.runTransaction('conversations', 'readwrite', async tx => {
          tx.abort();
          await new Promise(resolve => setTimeout(resolve, 20));
          return 'done';
        })
      ).rejects.toThrow();

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('S6: falls back to default limit 100 in listAuditEntries when limit is NaN or Infinity', async () => {
    const e1 = createTaskStartAuditEntry({ taskId: 't1', prompt: 'one', time: new Date('2026-12-01T01:00:00Z') });
    const e2 = createTaskStartAuditEntry({ taskId: 't2', prompt: 'two', time: new Date('2026-12-01T02:00:00Z') });
    await db.putRecords('auditLog', [e1, e2]);

    const nanResult = await listAuditEntries(Number.NaN, db);
    expect(nanResult.map(e => e.taskId)).toEqual(['t2', 't1']);

    const infResult = await listAuditEntries(Number.POSITIVE_INFINITY, db);
    expect(infResult.map(e => e.taskId)).toEqual(['t2', 't1']);

    const zeroResult = await listAuditEntries(0, db);
    expect(zeroResult.map(e => e.taskId)).toEqual(['t2']);
  });
});
