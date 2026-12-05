// Versioned IndexedDB wrapper (`wukongmind_db`) with all 13 object stores from PROJECT.md.
// Compatible with real Chromium IndexedDB and `fake-indexeddb`. Zero DOM globals, zero .then() chains.

import type { AuditLogEntry } from '@/shared/types/safety';

export const DB_NAME = 'wukongmind_db';
export const DB_VERSION = 1;

export interface IndexSchema {
  readonly name: string;
  readonly keyPath: string | readonly string[];
  readonly options?: IDBIndexParameters;
}

export interface StoreSchema {
  readonly keyPath: string;
  readonly indexes: readonly IndexSchema[];
}

export const STORE_SCHEMAS = Object.freeze({
  conversations: {
    keyPath: 'id',
    indexes: [{ name: 'updatedAt', keyPath: 'updatedAt' }]
  },
  savedAnswers: {
    keyPath: 'id',
    indexes: [
      { name: 'createdAt', keyPath: 'createdAt' },
      { name: 'host', keyPath: 'host' }
    ]
  },
  tasks: {
    keyPath: 'id',
    indexes: [
      { name: 'status', keyPath: 'status' },
      { name: 'updatedAt', keyPath: 'updatedAt' }
    ]
  },
  scripts: {
    keyPath: 'id',
    indexes: [
      // Note: Per W3C IndexedDB spec, booleans are NOT valid IDBValidKey values and are omitted
      // from indexes (or throw DataError on lookup). Callers querying the `enabled` index should
      // use numeric 0 | 1 or filter getAllRecords('scripts') in JS.
      { name: 'enabled', keyPath: 'enabled' },
      { name: 'installUrl', keyPath: 'installUrl' },
      { name: 'updatedAt', keyPath: 'updatedAt' }
    ]
  },
  scriptVersions: {
    keyPath: 'id',
    indexes: [
      { name: 'scriptId', keyPath: 'scriptId' },
      { name: 'createdAt', keyPath: 'createdAt' }
    ]
  },
  requireCache: {
    keyPath: 'url',
    indexes: [{ name: 'fetchedAt', keyPath: 'fetchedAt' }]
  },
  gmStorage: {
    keyPath: 'compositeKey',
    indexes: [{ name: 'scriptId', keyPath: 'scriptId' }]
  },
  gmAiCache: {
    keyPath: 'cacheKey',
    indexes: [
      { name: 'scriptId', keyPath: 'scriptId' },
      { name: 'expiresAt', keyPath: 'expiresAt' }
    ]
  },
  summaryCache: {
    keyPath: 'cacheKey',
    indexes: [{ name: 'updatedAt', keyPath: 'updatedAt' }]
  },
  siteStates: {
    keyPath: 'host',
    indexes: [{ name: 'updatedAt', keyPath: 'updatedAt' }]
  },
  watchedTopics: {
    keyPath: 'id',
    indexes: [
      { name: 'siteId', keyPath: 'siteId' },
      { name: 'url', keyPath: 'url' }
    ]
  },
  auditLog: {
    keyPath: 'id',
    indexes: [
      { name: 'timestamp', keyPath: 'timestamp' },
      { name: 'kind', keyPath: 'kind' }
    ]
  },
  workspaceFiles: {
    keyPath: 'path',
    indexes: [{ name: 'updatedAt', keyPath: 'updatedAt' }]
  }
} as const satisfies Record<string, StoreSchema>);

export type StoreName = keyof typeof STORE_SCHEMAS;
export const ALL_STORE_NAMES: readonly StoreName[] = Object.freeze(Object.keys(STORE_SCHEMAS) as StoreName[]);

export interface WorkspaceFileRecord {
  path: string;
  content: string;
  size: number;
  updatedAt: number;
}

export interface StoreRecordMap {
  conversations: { id: string; updatedAt: number; kept?: boolean; [key: string]: unknown };
  savedAnswers: { id: string; createdAt: number; host: string; [key: string]: unknown };
  tasks: { id: string; status: string; updatedAt: number; [key: string]: unknown };
  scripts: { id: string; enabled: boolean | 0 | 1; installUrl?: string; updatedAt: number; [key: string]: unknown };
  scriptVersions: { id: string; scriptId: string; createdAt: number; [key: string]: unknown };
  requireCache: { url: string; fetchedAt: number; sha256?: string; content?: string; [key: string]: unknown };
  gmStorage: { compositeKey: string; scriptId: string; key: string; value: unknown; updatedAt?: number };
  gmAiCache: { cacheKey: string; scriptId: string; expiresAt: number; value: unknown; createdAt?: number };
  summaryCache: { cacheKey: string; updatedAt: number; [key: string]: unknown };
  siteStates: { host: string; updatedAt: number; [key: string]: unknown };
  watchedTopics: { id: string; siteId: string; url: string; updatedAt?: number; [key: string]: unknown };
  auditLog: AuditLogEntry;
  workspaceFiles: WorkspaceFileRecord;
}

export function gmStorageCompositeKey(scriptId: string, key: string): string {
  return `${scriptId}\u0000${key}`;
}

export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
  });
}

export function upgradeDatabase(request: IDBOpenDBRequest, _event?: IDBVersionChangeEvent): void {
  const db = request.result;
  const tx = request.transaction;
  for (const storeName of ALL_STORE_NAMES) {
    const schema = STORE_SCHEMAS[storeName];
    const store = db.objectStoreNames.contains(storeName)
      ? tx?.objectStore(storeName)
      : db.createObjectStore(storeName, { keyPath: schema.keyPath });
    if (!store) {
      continue;
    }
    const indexes: readonly IndexSchema[] = schema.indexes;
    for (const index of indexes) {
      if (!store.indexNames.contains(index.name)) {
        store.createIndex(index.name, index.keyPath as string | string[], index.options);
      }
    }
  }
}

export interface WukongDatabaseOptions {
  indexedDB?: IDBFactory;
  keyRange?: typeof IDBKeyRange;
  dbName?: string;
  version?: number;
}

export class WukongDatabase {
  private readonly idbFactoryOpt?: IDBFactory;
  private readonly keyRangeOpt?: typeof IDBKeyRange;
  readonly dbName: string;
  readonly version: number;

  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(options: WukongDatabaseOptions = {}) {
    this.idbFactoryOpt = options.indexedDB;
    this.keyRangeOpt = options.keyRange;
    this.dbName = options.dbName ?? DB_NAME;
    this.version = options.version ?? DB_VERSION;
  }

  private getFactory(): IDBFactory {
    const factory = this.idbFactoryOpt ?? globalThis.indexedDB;
    if (!factory) {
      throw new Error('IndexedDB is unavailable in this environment.');
    }
    return factory;
  }

  get keyRange(): typeof IDBKeyRange {
    const kr = this.keyRangeOpt ?? globalThis.IDBKeyRange;
    if (!kr) {
      throw new Error('IDBKeyRange is unavailable in this environment.');
    }
    return kr;
  }

  open(): Promise<IDBDatabase> {
    if (this.dbPromise) {
      return this.dbPromise;
    }
    const factory = this.getFactory();
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(this.dbName, this.version);
      request.onupgradeneeded = event => {
        upgradeDatabase(request, event);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (this.dbPromise === promise) {
            this.dbPromise = null;
          }
        };
        resolve(db);
      };
      request.onerror = () => {
        if (this.dbPromise === promise) {
          this.dbPromise = null;
        }
        reject(request.error ?? new Error(`Failed to open IndexedDB "${this.dbName}".`));
      };
      request.onblocked = () => {
        if (this.dbPromise === promise) {
          this.dbPromise = null;
        }
        reject(new Error(`Opening IndexedDB "${this.dbName}" was blocked.`));
      };
    });

    this.dbPromise = promise;
    return promise;
  }

  async runTransaction<T>(
    stores: StoreName | readonly StoreName[],
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => Promise<T> | T
  ): Promise<T> {
    const db = await this.open();
    const storeList = typeof stores === 'string' ? [stores] : [...stores];
    const tx = db.transaction(storeList, mode);
    const completion = transactionComplete(tx);
    // Observe completion immediately so aborting tx while fn(tx) is awaiting never leaks unhandledRejection.
    void (async () => {
      try {
        await completion;
      } catch {
        // Rejection is re-observed and propagated when awaiting completion below.
      }
    })();
    let result: T;
    try {
      result = await fn(tx);
    } catch (error: unknown) {
      try {
        tx.abort();
      } catch {
        // Transaction may already be finished or aborted.
      }
      try {
        await completion;
      } catch {
        // Swallow expected abort rejection in favor of original error.
      }
      throw error;
    }
    await completion;
    return result;
  }

  async getRecord<S extends StoreName>(store: S, key: IDBValidKey): Promise<StoreRecordMap[S] | undefined> {
    return this.runTransaction(store, 'readonly', async tx => {
      const res = await requestResult(tx.objectStore(store).get(key));
      return res as StoreRecordMap[S] | undefined;
    });
  }

  async putRecord<S extends StoreName>(store: S, record: StoreRecordMap[S]): Promise<IDBValidKey> {
    return this.runTransaction(store, 'readwrite', async tx => {
      return await requestResult(tx.objectStore(store).put(record));
    });
  }

  async putRecords<S extends StoreName>(store: S, records: readonly StoreRecordMap[S][]): Promise<void> {
    if (records.length === 0) {
      return;
    }
    await this.runTransaction(store, 'readwrite', tx => {
      const objectStore = tx.objectStore(store);
      for (const record of records) {
        objectStore.put(record);
      }
    });
  }

  async deleteRecord<S extends StoreName>(store: S, key: IDBValidKey): Promise<void> {
    await this.runTransaction(store, 'readwrite', async tx => {
      await requestResult(tx.objectStore(store).delete(key));
    });
  }

  async getAllRecords<S extends StoreName>(
    store: S,
    query?: IDBValidKey | IDBKeyRange | null,
    count?: number
  ): Promise<StoreRecordMap[S][]> {
    return this.runTransaction(store, 'readonly', async tx => {
      const res = await requestResult(tx.objectStore(store).getAll(query ?? undefined, count));
      return res as StoreRecordMap[S][];
    });
  }

  async getAllByIndex<S extends StoreName>(
    store: S,
    indexName: string,
    query?: IDBValidKey | IDBKeyRange | null,
    count?: number
  ): Promise<StoreRecordMap[S][]> {
    return this.runTransaction(store, 'readonly', async tx => {
      const index = tx.objectStore(store).index(indexName);
      const res = await requestResult(index.getAll(query ?? undefined, count));
      return res as StoreRecordMap[S][];
    });
  }

  async clearStore<S extends StoreName>(store: S): Promise<void> {
    await this.runTransaction(store, 'readwrite', async tx => {
      await requestResult(tx.objectStore(store).clear());
    });
  }

  async countRecords<S extends StoreName>(store: S, query?: IDBValidKey | IDBKeyRange): Promise<number> {
    return this.runTransaction(store, 'readonly', async tx => {
      return await requestResult(tx.objectStore(store).count(query));
    });
  }

  async close(): Promise<void> {
    const current = this.dbPromise;
    this.dbPromise = null;
    if (!current) {
      return;
    }
    try {
      const db = await current;
      db.close();
    } catch {
      // Ignore open failures during close.
    }
  }

  async delete(): Promise<void> {
    await this.close();
    const factory = this.getFactory();
    await new Promise<void>((resolve, reject) => {
      const request = factory.deleteDatabase(this.dbName);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error(`Failed to delete IndexedDB "${this.dbName}".`));
      request.onblocked = () => reject(new Error(`Deleting IndexedDB "${this.dbName}" was blocked.`));
    });
  }
}

let defaultDb: WukongDatabase | null = null;

export function getDefaultDatabase(): WukongDatabase {
  if (!defaultDb) {
    defaultDb = new WukongDatabase();
  }
  return defaultDb;
}

export async function closeDatabase(db: WukongDatabase = getDefaultDatabase()): Promise<void> {
  await db.close();
  if (db === defaultDb) {
    defaultDb = null;
  }
}

export async function deleteDatabase(db: WukongDatabase = getDefaultDatabase()): Promise<void> {
  await db.delete();
  if (db === defaultDb) {
    defaultDb = null;
  }
}

export function getRecord<S extends StoreName>(
  store: S,
  key: IDBValidKey,
  db: WukongDatabase = getDefaultDatabase()
): Promise<StoreRecordMap[S] | undefined> {
  return db.getRecord(store, key);
}

export function putRecord<S extends StoreName>(
  store: S,
  record: StoreRecordMap[S],
  db: WukongDatabase = getDefaultDatabase()
): Promise<IDBValidKey> {
  return db.putRecord(store, record);
}

export function deleteRecord<S extends StoreName>(store: S, key: IDBValidKey, db: WukongDatabase = getDefaultDatabase()): Promise<void> {
  return db.deleteRecord(store, key);
}

export function getAllRecords<S extends StoreName>(
  store: S,
  query?: IDBValidKey | IDBKeyRange | null,
  count?: number,
  db: WukongDatabase = getDefaultDatabase()
): Promise<StoreRecordMap[S][]> {
  return db.getAllRecords(store, query, count);
}

export function getAllByIndex<S extends StoreName>(
  store: S,
  indexName: string,
  query?: IDBValidKey | IDBKeyRange | null,
  count?: number,
  db: WukongDatabase = getDefaultDatabase()
): Promise<StoreRecordMap[S][]> {
  return db.getAllByIndex(store, indexName, query, count);
}

export function clearStore<S extends StoreName>(store: S, db: WukongDatabase = getDefaultDatabase()): Promise<void> {
  return db.clearStore(store);
}

export function countRecords<S extends StoreName>(
  store: S,
  query?: IDBValidKey | IDBKeyRange,
  db: WukongDatabase = getDefaultDatabase()
): Promise<number> {
  return db.countRecords(store, query);
}

export async function listAuditEntries(limit = 100, db: WukongDatabase = getDefaultDatabase()): Promise<AuditLogEntry[]> {
  const safeLimit = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.trunc(limit))) : 100;
  const entries = await db.getAllRecords('auditLog');
  entries.sort((a, b) => b.timestamp - a.timestamp);
  return entries.slice(0, safeLimit);
}
