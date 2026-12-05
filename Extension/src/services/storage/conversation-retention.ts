// History retention: by default conversations stay forever. When the user picks 7, 30 or 90 days on this device,
// conversations not updated for that long are deleted, unless the user kept them or they are open or running.
// The choice is per device (chrome.storage.local, outside sync and backup): Keep flags and open conversations are
// local, so a choice made elsewhere must never delete here. Records from before the `kept` flag read as not kept.

import type { StorageAreaLike } from './config-store';
import { requestResult, type StoreRecordMap, type WukongDatabase } from './db';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Days a conversation stays after its last update; 0 means never clean up. */
export const HISTORY_RETENTION_OPTIONS = Object.freeze([7, 30, 90, 0] as const);
export type HistoryRetentionDays = (typeof HISTORY_RETENTION_OPTIONS)[number];
/** Forever: nothing is deleted after an update until the user chooses a limit. */
export const DEFAULT_HISTORY_RETENTION_DAYS: HistoryRetentionDays = 0;
export const HISTORY_RETENTION_LOCAL_KEY = 'wk_local_history_retention';
export const HISTORY_CLEANUP_ALARM = 'wk-history-cleanup';
export const HISTORY_CLEANUP_PERIOD_MINUTES = 24 * 60;

type ConversationRecord = StoreRecordMap['conversations'];
type ConversationLike = Pick<ConversationRecord, 'id' | 'updatedAt' | 'kept'>;

export function normalizeHistoryRetentionDays(value: unknown): HistoryRetentionDays {
  return HISTORY_RETENTION_OPTIONS.find(option => option === value) ?? DEFAULT_HISTORY_RETENTION_DAYS;
}

export async function loadHistoryRetentionDays(local: StorageAreaLike | undefined): Promise<HistoryRetentionDays> {
  const stored = await local?.get(HISTORY_RETENTION_LOCAL_KEY);
  return normalizeHistoryRetentionDays(stored?.[HISTORY_RETENTION_LOCAL_KEY]);
}

export async function saveHistoryRetentionDays(local: StorageAreaLike | undefined, value: unknown): Promise<HistoryRetentionDays> {
  const days = normalizeHistoryRetentionDays(value);
  await local?.set({ [HISTORY_RETENTION_LOCAL_KEY]: days });
  return days;
}

export function isConversationKept(record: Readonly<Record<string, unknown>> | undefined): boolean {
  return record?.kept === true;
}

export interface ConversationCleanupOptions {
  readonly retentionDays: number;
  readonly now: number;
  /** Conversations that must stay whatever their age: the open one and those with work queued or running. */
  readonly protectedIds?: ReadonlySet<string>;
}

/** The last `updatedAt` that is old enough to delete, or null when nothing is ever deleted (Forever). */
function cleanupCutoff(options: ConversationCleanupOptions): number | null {
  const days = normalizeHistoryRetentionDays(options.retentionDays);
  return days === 0 ? null : options.now - days * DAY_MS;
}

function isExpired(record: ConversationLike, cutoff: number, options: ConversationCleanupOptions): boolean {
  return (
    !isConversationKept(record) && !options.protectedIds?.has(record.id) && Number.isFinite(record.updatedAt) && record.updatedAt <= cutoff
  );
}

/** Ids of the conversations to delete, sorted. */
export function planConversationCleanup(records: readonly ConversationLike[], options: ConversationCleanupOptions): string[] {
  const cutoff = cleanupCutoff(options);
  if (cutoff === null) {
    return [];
  }
  return records
    .filter(record => isExpired(record, cutoff, options))
    .map(record => record.id)
    .sort();
}

/** Walks records at or before the cutoff through the `updatedAt` index; `remove` deletes the expired ones as it goes. */
async function walkExpired(db: WukongDatabase, options: ConversationCleanupOptions, remove: boolean): Promise<string[]> {
  const cutoff = cleanupCutoff(options);
  if (cutoff === null) {
    return [];
  }
  const range = db.keyRange.upperBound(cutoff);
  const ids = await db.runTransaction('conversations', remove ? 'readwrite' : 'readonly', tx => {
    const request = tx.objectStore('conversations').index('updatedAt').openCursor(range);
    return new Promise<string[]>((resolve, reject) => {
      const found: string[] = [];
      request.onerror = () => reject(request.error ?? new Error('Conversation cleanup failed'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(found);
          return;
        }
        const record = cursor.value as ConversationLike;
        if (isExpired(record, cutoff, options)) {
          if (remove) cursor.delete();
          found.push(record.id);
        }
        cursor.continue();
      };
    });
  });
  return ids.sort();
}

/**
 * Deletes expired conversations in one transaction, so a Keep that lands first is always honoured. Forever opens no
 * transaction; with a limit only records at or before the cutoff are read, through the `updatedAt` index.
 */
export function pruneConversations(db: WukongDatabase, options: ConversationCleanupOptions): Promise<string[]> {
  return walkExpired(db, options, true);
}

/** How many conversations a cleanup with `options` would delete now (for the confirmation before a shorter limit). */
export async function countExpiredConversations(db: WukongDatabase, options: ConversationCleanupOptions): Promise<number> {
  return (await walkExpired(db, options, false)).length;
}

const OPEN_CONVERSATIONS_SESSION_KEY = 'wkOpenConversationIds';
const MAX_OPEN_CONVERSATIONS = 20;

/** The conversations side panels show, kept in session storage. Writes are serialized, and a failed one never blocks the next. */
export function createOpenConversationTracker(session: StorageAreaLike | undefined) {
  let writes: Promise<void> = Promise.resolve();
  const read = async (): Promise<string[]> => {
    try {
      const ids = (await session?.get(OPEN_CONVERSATIONS_SESSION_KEY))?.[OPEN_CONVERSATIONS_SESSION_KEY];
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  };
  const mark = (conversationId: string): Promise<void> => {
    writes = writes
      .then(async () => {
        const ids = (await read()).filter(id => id !== conversationId);
        await session?.set({ [OPEN_CONVERSATIONS_SESSION_KEY]: [...ids, conversationId].slice(-MAX_OPEN_CONVERSATIONS) });
      })
      .catch(() => {});
    return writes;
  };
  return { read, mark, settled: (): Promise<void> => writes };
}

/** Saves a conversation, carrying over the stored kept flag in the same transaction so a Keep made meanwhile stays. */
export async function putConversationKeepingFlag(db: WukongDatabase, record: ConversationRecord): Promise<void> {
  await db.runTransaction('conversations', 'readwrite', async tx => {
    const store = tx.objectStore('conversations');
    const stored = (await requestResult(store.get(record.id))) as ConversationRecord | undefined;
    const { kept: _ignored, ...rest } = record;
    await requestResult(store.put(isConversationKept(stored) ? { ...rest, kept: true } : rest));
  });
}

/** Sets or clears the kept flag; false when the conversation does not exist. Leaves `updatedAt` alone. */
export async function setConversationKept(db: WukongDatabase, conversationId: string, kept: boolean): Promise<boolean> {
  return db.runTransaction('conversations', 'readwrite', async tx => {
    const store = tx.objectStore('conversations');
    const record = (await requestResult(store.get(conversationId))) as StoreRecordMap['conversations'] | undefined;
    if (!record) {
      return false;
    }
    const { kept: _previous, ...rest } = record;
    await requestResult(store.put(kept ? { ...rest, kept: true } : rest));
    return true;
  });
}
