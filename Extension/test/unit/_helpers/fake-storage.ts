// Hermetic in-memory chrome.storage test harness for unit tests.

import type { StorageAreaLike, StorageChangeLike, StorageOnChangedLike } from '@/services/storage/config-store';

export interface FakeStorageArea extends StorageAreaLike {
  readonly data: Map<string, unknown>;
  setCalls: number;
  setError: Error | null;
  getError: Error | null;
  snapshot(): Record<string, unknown>;
}

export interface FakeStorageHarness {
  sync: FakeStorageArea;
  local: FakeStorageArea;
  session: FakeStorageArea;
  onChanged: StorageOnChangedLike & { listenerCount(): number };
}

export function createFakeStorageHarness(): FakeStorageHarness {
  const listeners = new Set<(changes: Record<string, StorageChangeLike>, areaName: string) => void>();

  function emit(areaName: string, changes: Record<string, StorageChangeLike>): void {
    if (Object.keys(changes).length === 0) {
      return;
    }
    for (const cb of [...listeners]) {
      cb(changes, areaName);
    }
  }

  function makeArea(areaName: string): FakeStorageArea {
    const data = new Map<string, unknown>();
    const area: FakeStorageArea = {
      data,
      setCalls: 0,
      setError: null,
      getError: null,
      snapshot() {
        const out: Record<string, unknown> = {};
        for (const [k, v] of data.entries()) {
          out[k] = structuredClone(v);
        }
        return out;
      },
      async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
        if (area.getError) {
          throw area.getError;
        }
        if (keys === undefined || keys === null) {
          return area.snapshot();
        }
        if (typeof keys === 'string') {
          return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
        }
        if (Array.isArray(keys)) {
          const out: Record<string, unknown> = {};
          for (const key of keys) {
            if (data.has(key)) {
              out[key] = structuredClone(data.get(key));
            }
          }
          return out;
        }
        const out: Record<string, unknown> = {};
        for (const [key, defaultVal] of Object.entries(keys)) {
          out[key] = data.has(key) ? structuredClone(data.get(key)) : defaultVal;
        }
        return out;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        area.setCalls += 1;
        if (area.setError) {
          throw area.setError;
        }
        const changes: Record<string, StorageChangeLike> = {};
        for (const [key, value] of Object.entries(items)) {
          const had = data.has(key);
          const oldValue = had ? structuredClone(data.get(key)) : undefined;
          const cloned = structuredClone(value);
          data.set(key, cloned);
          changes[key] = {
            ...(had ? { oldValue } : {}),
            newValue: structuredClone(cloned)
          };
        }
        emit(areaName, changes);
      },
      async remove(keys: string | string[]): Promise<void> {
        const list = typeof keys === 'string' ? [keys] : keys;
        const changes: Record<string, StorageChangeLike> = {};
        for (const key of list) {
          if (data.has(key)) {
            const oldValue = structuredClone(data.get(key));
            data.delete(key);
            changes[key] = { oldValue };
          }
        }
        emit(areaName, changes);
      },
      async clear(): Promise<void> {
        const changes: Record<string, StorageChangeLike> = {};
        for (const [key, val] of data.entries()) {
          changes[key] = { oldValue: structuredClone(val) };
        }
        data.clear();
        emit(areaName, changes);
      }
    };
    return area;
  }

  return {
    sync: makeArea('sync'),
    local: makeArea('local'),
    session: makeArea('session'),
    onChanged: {
      addListener(cb) {
        listeners.add(cb);
      },
      removeListener(cb) {
        listeners.delete(cb);
      },
      listenerCount() {
        return listeners.size;
      }
    }
  };
}
