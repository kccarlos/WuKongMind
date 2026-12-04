import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKUP_SCHEMA_VERSION,
  BackupValidationError,
  DURABLE_BACKUP_STORES,
  EXCLUDED_BACKUP_STORES,
  exportBackup,
  importBackup,
  validateBackupPayload
} from '@/services/storage/backup';
import { ConfigStore, SYNC_KEYS } from '@/services/storage/config-store';
import { gmStorageCompositeKey, WukongDatabase } from '@/services/storage/db';
import { createTaskStartAuditEntry } from '@/shared/safety/audit';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function makeEnv() {
  const storage = createFakeStorageHarness();
  const configStore = new ConfigStore({
    sync: storage.sync,
    local: storage.local,
    session: storage.session,
    onChanged: storage.onChanged
  });
  const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
  return { storage, configStore, db };
}

describe('JSON Backup export & import', () => {
  let source: ReturnType<typeof makeEnv>;
  let target: ReturnType<typeof makeEnv>;

  beforeEach(() => {
    source = makeEnv();
    target = makeEnv();
  });

  afterEach(async () => {
    source.configStore.dispose();
    target.configStore.dispose();
    await source.db.close();
    await target.db.close();
  });

  async function seedSource(): Promise<void> {
    await source.configStore.updateGeneral({ locale: 'zh-TW', theme: 'dark', developerMode: true, termsVersionAccepted: 1 });
    await source.configStore.updateSafety({ agentMode: 'ask', browserAgentMaxSteps: 40 });
    await source.configStore.flushSync();
    await source.configStore.setProviderSecret('openai', { apiKey: 'sk-super-secret-source' });
    await source.configStore.setProviderConsent('openai', 'allowed', '2026-12-01T00:00:00.000Z');
    await source.configStore.updateFlags({ onboardingCompleted: true });

    await source.db.putRecord('conversations', { id: 'conv-1', updatedAt: 100 });
    await source.db.putRecord('savedAnswers', { id: 'sa-1', host: 'example.com', createdAt: 200 });
    await source.db.putRecord('scripts', { id: 'scr-1', enabled: 1, updatedAt: 300 });
    await source.db.putRecord('scriptVersions', { id: 'sv-1', scriptId: 'scr-1', createdAt: 300 });
    await source.db.putRecord('siteStates', { host: 'example.com', updatedAt: 400 });
    await source.db.putRecord('watchedTopics', { id: 'wt-1', siteId: 'discourse', url: 'https://example.com/t/1' });
    await source.db.putRecord('workspaceFiles', { path: 'notes/a.md', content: 'hello', size: 5, updatedAt: 500 });
    await source.db.putRecord('gmStorage', {
      compositeKey: gmStorageCompositeKey('scr-1', 'k'),
      scriptId: 'scr-1',
      key: 'k',
      value: 'v'
    });

    // Populate all 5 ephemeral/excluded stores too — they MUST NOT appear in backups.
    await source.db.putRecord('tasks', { id: 'task-1', status: 'running', updatedAt: 1 });
    await source.db.putRecord('requireCache', { url: 'https://cdn.example.com/a.js', fetchedAt: 1 });
    await source.db.putRecord('gmAiCache', { cacheKey: 'ai-1', scriptId: 'scr-1', expiresAt: 999999, value: 'x' });
    await source.db.putRecord('summaryCache', { cacheKey: 'sum-1', updatedAt: 1 });
    await source.db.putRecord('auditLog', createTaskStartAuditEntry({ taskId: 'task-1', prompt: 'hi' }));
  }

  it('NEVER exports secrets or ephemeral stores by default, and exports secrets only on explicit opt-in', async () => {
    await seedSource();

    const defaultBackup = await exportBackup({
      configStore: source.configStore,
      db: source.db,
      extensionVersion: '0.1.0'
    });

    expect(defaultBackup.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(defaultBackup.includesSecrets).toBe(false);
    expect(defaultBackup.local?.wk_local_secrets).toBeUndefined();
    expect(JSON.stringify(defaultBackup)).not.toContain('sk-super-secret-source');
    expect(Object.keys(defaultBackup.stores).sort()).toEqual([...DURABLE_BACKUP_STORES].sort());
    for (const excluded of EXCLUDED_BACKUP_STORES) {
      expect(Object.hasOwn(defaultBackup.stores, excluded)).toBe(false);
    }

    const withSecrets = await exportBackup({ configStore: source.configStore, db: source.db }, { includeSecrets: true });
    expect(withSecrets.includesSecrets).toBe(true);
    expect(withSecrets.local?.wk_local_secrets?.openai?.apiKey).toBe('sk-super-secret-source');
  });

  it('round-trips JSON export/import in replace and merge modes without silently overwriting target secrets', async () => {
    await seedSource();
    await target.configStore.setProviderSecret('anthropic', { apiKey: 'sk-target-existing-key' });
    await target.db.putRecord('conversations', { id: 'conv-existing', updatedAt: 50 });

    const exportedWithSecrets = await exportBackup({ configStore: source.configStore, db: source.db }, { includeSecrets: true });
    const parsedJson = JSON.parse(JSON.stringify(exportedWithSecrets));

    // Default import (mode: 'replace', importSecrets: false) MUST preserve target's existing secrets!
    const replaceRes = await importBackup({ configStore: target.configStore, db: target.db }, parsedJson, {
      mode: 'replace'
    });
    expect(replaceRes.importedSecrets).toBe(false);
    expect([...replaceRes.syncedKeys].sort()).toEqual(Object.values(SYNC_KEYS).sort());

    const targetCfg = await target.configStore.loadConfig();
    expect(targetCfg.general.locale).toBe('zh-TW');
    expect(targetCfg.general.developerMode).toBe(true);
    expect(targetCfg.safety.browserAgentMaxSteps).toBe(40);
    expect(targetCfg.secrets.anthropic?.apiKey).toBe('sk-target-existing-key');
    expect(targetCfg.secrets.openai).toBeUndefined();

    expect((await target.db.getRecord('conversations', 'conv-1'))?.updatedAt).toBe(100);
    expect(await target.db.getRecord('conversations', 'conv-existing')).toBeUndefined();
    expect((await target.db.getRecord('workspaceFiles', 'notes/a.md'))?.content).toBe('hello');

    // Merge mode with importSecrets: true preserves existing records AND merges secrets.
    await target.db.putRecord('conversations', { id: 'conv-keep', updatedAt: 999 });
    const mergeRes = await importBackup({ configStore: target.configStore, db: target.db }, parsedJson, {
      mode: 'merge',
      importSecrets: true
    });
    expect(mergeRes.importedSecrets).toBe(true);
    expect(await target.db.getRecord('conversations', 'conv-keep')).toBeDefined();
    expect(await target.db.getRecord('conversations', 'conv-1')).toBeDefined();
    const mergedSecrets = await target.configStore.getSecrets();
    expect(mergedSecrets.anthropic?.apiKey).toBe('sk-target-existing-key');
    expect(mergedSecrets.openai?.apiKey).toBe('sk-super-secret-source');
  });

  it('rejects invalid backups before mutating storage and strips prototype-pollution keys', async () => {
    await target.configStore.updateGeneral({ locale: 'en' });
    await target.configStore.flushSync();
    await target.db.putRecord('conversations', { id: 'untouched', updatedAt: 1 });

    // 1. Bad schema version
    await expect(
      importBackup(
        { configStore: target.configStore, db: target.db },
        { schemaVersion: 99, exportedAt: '2026-12-01T00:00:00Z', sync: {}, stores: {} }
      )
    ).rejects.toThrow(BackupValidationError);

    // 2. Disallowed ephemeral store in payload
    await expect(
      importBackup(
        { configStore: target.configStore, db: target.db },
        { schemaVersion: 1, exportedAt: '2026-12-01T00:00:00Z', sync: {}, stores: { tasks: [{ id: 't1' }] } }
      )
    ).rejects.toThrow(BackupValidationError);

    // 3. Traversal path inside workspaceFiles
    await expect(
      importBackup(
        { configStore: target.configStore, db: target.db },
        {
          schemaVersion: 1,
          exportedAt: '2026-12-01T00:00:00Z',
          sync: {},
          stores: { workspaceFiles: [{ path: '../evil.txt', content: 'pwn', size: 3, updatedAt: 1 }] }
        }
      )
    ).rejects.toThrow(BackupValidationError);

    // 4. Oversized sync section (> 2048 bytes)
    await expect(
      importBackup(
        { configStore: target.configStore, db: target.db },
        {
          schemaVersion: 1,
          exportedAt: '2026-12-01T00:00:00Z',
          sync: { wk_sync_general: { systemPrompt: '中'.repeat(800) } },
          stores: {}
        }
      )
    ).rejects.toThrow(BackupValidationError);

    // Verify target remained untouched after all rejected imports.
    expect(await target.db.getRecord('conversations', 'untouched')).toBeDefined();

    // 5. Prototype pollution payload parsed from JSON must be stripped cleanly.
    const maliciousJson = JSON.parse(
      '{"schemaVersion":1,"exportedAt":"2026-12-01T00:00:00Z","__proto__":{"polluted":true},"sync":{"wk_sync_general":{"locale":"en","__proto__":{"polluted":true}}},"stores":{"conversations":[{"id":"c1","updatedAt":1,"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}]}}'
    );
    const validated = validateBackupPayload(maliciousJson);
    expect(validated.valid).toBe(true);
    await importBackup({ configStore: target.configStore, db: target.db }, maliciousJson, { mode: 'replace' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const rec = await target.db.getRecord('conversations', 'c1');
    expect(rec).toBeDefined();
    expect(Object.hasOwn(rec as object, '__proto__')).toBe(false);
    expect(Object.hasOwn(rec as object, 'constructor')).toBe(false);
  });

  it('S5: rejects workspaceFiles schema/hierarchy conflicts (in-payload and merge) and keeps configStore untouched on IDB failure', async () => {
    await target.configStore.updateGeneral({ locale: 'zh-CN', theme: 'light' });
    await target.configStore.flushSync();
    await target.db.putRecord('workspaceFiles', { path: 'foo', content: 'root-file', size: 9, updatedAt: 100 });

    // 1. In-payload ancestor/child conflict
    const internalConflict = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      sync: {},
      stores: {
        workspaceFiles: [
          { path: 'conflict', content: 'file', size: 4, updatedAt: 1 },
          { path: 'conflict/child.txt', content: 'child', size: 5, updatedAt: 2 }
        ]
      }
    };
    expect(validateBackupPayload(internalConflict).valid).toBe(false);
    await expect(importBackup({ configStore: target.configStore, db: target.db }, internalConflict)).rejects.toThrow(BackupValidationError);

    // 2. Missing/invalid updatedAt or size on workspaceFiles
    const missingMeta = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      sync: {},
      stores: {
        workspaceFiles: [{ path: 'dir/file.txt', content: 'hello' }]
      }
    };
    expect(validateBackupPayload(missingMeta).valid).toBe(false);
    await expect(importBackup({ configStore: target.configStore, db: target.db }, missingMeta)).rejects.toThrow(BackupValidationError);

    const badSize = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      sync: {},
      stores: {
        workspaceFiles: [{ path: 'dir/file.txt', content: 'hello', size: -5, updatedAt: 100 }]
      }
    };
    expect(validateBackupPayload(badSize).valid).toBe(false);

    // 3. Merge-mode conflict against existing IDB file ('foo' vs incoming 'foo/bar.txt')
    const mergeConflict = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      sync: { wk_sync_general: { locale: 'en', theme: 'dark' } },
      stores: {
        workspaceFiles: [{ path: 'foo/bar.txt', content: 'child', size: 5, updatedAt: 200 }]
      }
    };
    await expect(importBackup({ configStore: target.configStore, db: target.db }, mergeConflict, { mode: 'merge' })).rejects.toThrow(
      BackupValidationError
    );
    expect(await target.db.getRecord('workspaceFiles', 'foo/bar.txt')).toBeUndefined();
    expect((await target.configStore.loadConfig()).general).toMatchObject({ locale: 'zh-CN', theme: 'light' });

    // 4. IDB failure (e.g. QuotaExceededError) must leave configStore completely untouched
    const failingDb = Object.create(target.db) as WukongDatabase;
    failingDb.runTransaction = async () => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    };
    const validPayload = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      sync: { wk_sync_general: { locale: 'en', theme: 'dark' } },
      stores: { workspaceFiles: [{ path: 'ok/file.txt', content: 'hi', size: 2, updatedAt: 300 }] }
    };
    await expect(importBackup({ configStore: target.configStore, db: failingDb }, validPayload, { mode: 'replace' })).rejects.toThrow(
      'Quota exceeded'
    );
    expect((await target.configStore.loadConfig()).general).toMatchObject({ locale: 'zh-CN', theme: 'light' });
  });

  it('S7b: exportBackup() during in-flight flushSync() with active subscribe() exports updated state (read-your-own-writes)', async () => {
    const h = createFakeStorageHarness();
    const setResolvers: Array<() => void> = [];
    const localGetResolvers: Array<() => void> = [];
    let holdLocalGet = false;

    const gatedSync = {
      get: h.sync.get.bind(h.sync),
      remove: h.sync.remove.bind(h.sync),
      async set(items: Record<string, unknown>): Promise<void> {
        const { promise, resolve } = Promise.withResolvers<void>();
        setResolvers.push(resolve);
        await promise;
        await h.sync.set(items);
      }
    };
    const gatedLocal = {
      set: h.local.set.bind(h.local),
      remove: h.local.remove.bind(h.local),
      async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
        const snap = await h.local.get(keys);
        if (holdLocalGet) {
          holdLocalGet = false;
          const { promise, resolve } = Promise.withResolvers<void>();
          localGetResolvers.push(resolve);
          await promise;
        }
        return snap;
      }
    };

    const subStore = new ConfigStore({
      sync: gatedSync,
      local: gatedLocal,
      session: h.session,
      onChanged: h.onChanged,
      debounceMs: 60_000
    });
    const unsub = subStore.subscribe(() => {});

    await subStore.updateGeneral({ theme: 'dark', developerMode: true });
    const flushP = subStore.flushSync();
    await Promise.resolve();
    await Promise.resolve();
    expect(setResolvers.length).toBe(1);

    holdLocalGet = true;
    const exportP = exportBackup({ configStore: subStore, db: source.db });
    await Promise.resolve();
    await Promise.resolve();
    expect(localGetResolvers.length).toBe(1);

    setResolvers[0]?.();
    await flushP;

    localGetResolvers[0]?.();
    const exported = await exportP;
    expect(exported.sync.wk_sync_general.theme).toBe('dark');
    expect(exported.sync.wk_sync_general.developerMode).toBe(true);

    unsub();
    subStore.dispose();
  });

  it('S8b: importBackup() throws loudly when flushSync() fails instead of silently reporting syncedKeys', async () => {
    await target.configStore.updateGeneral({ locale: 'en', theme: 'light' });
    await target.configStore.flushSync();
    await target.configStore.updateFlags({ onboardingCompleted: false });

    const payload = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      includesSecrets: false,
      sync: {
        wk_sync_general: { locale: 'zh-TW', theme: 'dark', developerMode: true }
      },
      local: {
        wk_local_flags: { onboardingCompleted: true }
      },
      stores: {
        conversations: [{ id: 'conv-new', updatedAt: 500 }]
      }
    };

    // 1. sync.set rejects -> importBackup MUST throw loudly and NOT mutate local flags.
    target.storage.sync.setError = new Error('QUOTA_BYTES_PER_ITEM exceeded');
    await expect(importBackup({ configStore: target.configStore, db: target.db }, payload, { mode: 'replace' })).rejects.toThrow(
      /Failed to persist synced configuration during backup import.*QUOTA_BYTES_PER_ITEM exceeded/
    );
    target.storage.sync.setError = null;

    // Reloading config must observe persisted pre-import values, and local flags must not have been overwritten.
    const reloaded = await target.configStore.loadConfig();
    expect(reloaded.general.theme).toBe('light');
    expect(reloaded.general.locale).toBe('en');
    expect(reloaded.flags.onboardingCompleted).toBe(false);

    // 2. sync unavailable (sync: null) -> importBackup MUST also throw loudly.
    const noSyncStore = new ConfigStore({
      sync: null,
      local: target.storage.local,
      session: null
    });
    await expect(importBackup({ configStore: noSyncStore, db: target.db }, payload, { mode: 'replace' })).rejects.toThrow(
      /Failed to persist synced configuration during backup import/
    );
    noSyncStore.dispose();
  });

  it('S8c (3G, 3H, 3I): importBackup() surfaces batch-2 sync failures and reports all 4 syncedKeys even when a debounce or explicit flushSync() is in flight', async () => {
    const backupPayload = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      includesSecrets: false,
      sync: {
        wk_sync_general: { locale: 'zh-CN', theme: 'dark', developerMode: true },
        wk_sync_roles: { favorites: [{ providerId: 'openai', modelId: 'gpt-4o' }] },
        wk_sync_safety: { browserAgentMaxSteps: 45 },
        wk_sync_voice: { voiceName: 'Kore' }
      },
      local: {
        wk_local_consent: { providers: { openai: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } }, voice: {} },
        wk_local_flags: { onboardingCompleted: true }
      },
      stores: {
        conversations: [{ id: 'conv-s8c', updatedAt: 900 }]
      }
    };

    // 3G: Debounce timer's void flushSync() is in flight on batch 1 while importBackup() queues 4 keys and batch 2 rejects.
    {
      const h = createFakeStorageHarness();
      const batch1Started = Promise.withResolvers<void>();
      const batch1Release = Promise.withResolvers<void>();
      let setCall = 0;
      const batch2Err = new Error('DEBOUNCE_BATCH2_FAILED');

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          setCall += 1;
          if (setCall === 1) {
            batch1Started.resolve();
            await batch1Release.promise;
            await h.sync.set(items);
            return;
          }
          throw batch2Err;
        }
      };

      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 0
      });

      await s.setProviderConsent('openai', 'declined', '2026-11-01T00:00:00.000Z');
      await s.updateFlags({ onboardingCompleted: false });
      await s.updateGeneral({ theme: 'light' });

      // Wait for debounce timer (0ms) to enter batch 1 sync.set().
      await batch1Started.promise;
      expect(setCall).toBe(1);

      const importFlushEntered = Promise.withResolvers<void>();
      const origSetAndFlush = s.setSyncSectionsAndFlush.bind(s);
      s.setSyncSectionsAndFlush = sections => {
        const p = origSetAndFlush(sections);
        importFlushEntered.resolve();
        return p;
      };

      // Launch importBackup() while batch 1 is in flight; release batch 1 deterministically once importBackup enters atomic sync flush.
      const importPromise = importBackup({ configStore: s, db }, backupPayload, { mode: 'replace' });
      await importFlushEntered.promise;
      batch1Release.resolve();

      let caught: unknown;
      try {
        await importPromise;
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/Failed to persist synced configuration during backup import.*DEBOUNCE_BATCH2_FAILED/);
      expect((caught as Error & { cause?: unknown }).cause).toBe(batch2Err);

      // Local consent and flags MUST NOT have been mutated; persisted sync state stays at batch 1 ('light').
      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('light');
      expect(reloaded.flags.onboardingCompleted).toBe(false);
      expect(reloaded.consent.providers.openai?.status).toBe('declined');

      s.dispose();
      await db.close();
    }

    // 3H (backup): Explicit earlier flushSync() in flight on batch 1 while importBackup() queues 4 keys and batch 2 rejects.
    {
      const h = createFakeStorageHarness();
      const batch1Started = Promise.withResolvers<void>();
      const batch1Release = Promise.withResolvers<void>();
      let setCall = 0;
      const batch2Err = new Error('PRIOR_FLUSH_BATCH2_FAILED');

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          setCall += 1;
          if (setCall === 1) {
            batch1Started.resolve();
            await batch1Release.promise;
            await h.sync.set(items);
            return;
          }
          throw batch2Err;
        }
      };

      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 60_000
      });

      await s.updateFlags({ onboardingCompleted: false });
      await s.updateGeneral({ theme: 'light' });
      const priorFlush = s.flushSync();
      await batch1Started.promise;

      const importFlushEntered = Promise.withResolvers<void>();
      const origSetAndFlush = s.setSyncSectionsAndFlush.bind(s);
      s.setSyncSectionsAndFlush = sections => {
        const p = origSetAndFlush(sections);
        importFlushEntered.resolve();
        return p;
      };

      const importPromise = importBackup({ configStore: s, db }, backupPayload, { mode: 'replace' });
      await importFlushEntered.promise;
      batch1Release.resolve();

      const [priorRes, importOutcome] = await Promise.allSettled([priorFlush, importPromise]);
      expect(priorRes.status).toBe('fulfilled');
      if (priorRes.status === 'fulfilled') {
        expect(priorRes.value.synced).toBe(false);
        expect(priorRes.value.error).toBe(batch2Err);
      }
      expect(importOutcome.status).toBe('rejected');
      if (importOutcome.status === 'rejected') {
        expect(importOutcome.reason).toBeInstanceOf(Error);
        expect((importOutcome.reason as Error & { cause?: unknown }).cause).toBe(batch2Err);
      }

      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('light');
      expect(reloaded.flags.onboardingCompleted).toBe(false);

      s.dispose();
      await db.close();
    }

    // 3I: Debounce timer in flight on batch 1 while importBackup() queues 4 keys and batch 2 succeeds -> reports all 4 syncedKeys.
    {
      const h = createFakeStorageHarness();
      const batch1Started = Promise.withResolvers<void>();
      const batch1Release = Promise.withResolvers<void>();
      let setCall = 0;

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          setCall += 1;
          if (setCall === 1) {
            batch1Started.resolve();
            await batch1Release.promise;
          }
          await h.sync.set(items);
        }
      };

      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 0
      });

      await s.updateGeneral({ theme: 'light' });
      await batch1Started.promise;
      expect(setCall).toBe(1);

      const importFlushEntered = Promise.withResolvers<void>();
      const origSetAndFlush = s.setSyncSectionsAndFlush.bind(s);
      s.setSyncSectionsAndFlush = sections => {
        const p = origSetAndFlush(sections);
        importFlushEntered.resolve();
        return p;
      };

      const importPromise = importBackup({ configStore: s, db }, backupPayload, { mode: 'replace' });
      await importFlushEntered.promise;
      batch1Release.resolve();

      const res = await importPromise;
      expect(setCall).toBe(2);
      expect([...res.syncedKeys].sort()).toEqual(Object.values(SYNC_KEYS).sort());

      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('dark');
      expect(reloaded.general.locale).toBe('zh-CN');
      expect(reloaded.safety.browserAgentMaxSteps).toBe(45);
      expect(reloaded.voice.voiceName).toBe('Kore');
      expect(reloaded.flags.onboardingCompleted).toBe(true);

      s.dispose();
      await db.close();
    }
  });

  it('S8d: importBackup() flushes all 4 sync sections as one atomic batch when B1 settles mid-import and is never poisoned by an unrelated B1 failure', async () => {
    const backupPayload = {
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00Z',
      includesSecrets: true,
      sync: {
        wk_sync_general: { locale: 'zh-TW', theme: 'dark', developerMode: true },
        wk_sync_roles: { favorites: [{ providerId: 'openai', modelId: 'gpt-4o' }] },
        wk_sync_safety: { browserAgentMaxSteps: 55 },
        wk_sync_voice: { voiceName: 'Kore' }
      },
      local: {
        wk_local_consent: { providers: { openai: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } }, voice: {} },
        wk_local_flags: { onboardingCompleted: true },
        wk_local_secrets: { openai: { apiKey: 'sk-imported-s8d' } }
      },
      stores: {
        conversations: [{ id: 'conv-s8d', updatedAt: 950 }]
      }
    };

    // 1. Mid-import B1 resolution (zero timers): B1 settles synchronously as importBackup() begins staging,
    //    and B2 rejects -> ZERO split-batch, throws loudly with cause === b2Err, local state untouched, no error bleed.
    {
      const h = createFakeStorageHarness();
      const b1Started = Promise.withResolvers<void>();
      const b1Gate = Promise.withResolvers<void>();
      const batchKeyCounts: number[] = [];
      const b2Err = new Error('MID_IMPORT_ATOMIC_B2_FAILED');

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          batchKeyCounts.push(Object.keys(items).length);
          if (batchKeyCounts.length === 1) {
            b1Started.resolve();
            await b1Gate.promise;
            await h.sync.set(items);
            return;
          }
          throw b2Err;
        }
      };

      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 60_000
      });

      await s.setProviderConsent('openai', 'declined', '2026-11-01T00:00:00.000Z');
      await s.updateFlags({ onboardingCompleted: false });
      await s.updateGeneral({ theme: 'light' });
      const priorFlush = s.flushSync();
      await b1Started.promise;

      // Release B1 immediately when importBackup() starts setSyncSectionsAndFlush (no extra await).
      const origSetAndFlush = s.setSyncSectionsAndFlush.bind(s);
      s.setSyncSectionsAndFlush = sections => {
        const p = origSetAndFlush(sections);
        b1Gate.resolve();
        return p;
      };

      let caught: unknown;
      try {
        await importBackup({ configStore: s, db }, backupPayload, { mode: 'replace', importSecrets: true });
      } catch (err: unknown) {
        caught = err;
      }
      await priorFlush;

      expect(batchKeyCounts).toEqual([1, 4]);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error & { cause?: unknown }).cause).toBe(b2Err);

      // Local consent, flags, and secrets MUST NOT have been mutated; persisted sync stays at B1 ('light').
      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('light');
      expect(reloaded.safety.browserAgentMaxSteps).toBe(30);
      expect(reloaded.flags.onboardingCompleted).toBe(false);
      expect(reloaded.consent.providers.openai?.status).toBe('declined');
      expect(reloaded.secrets.openai).toBeUndefined();

      // Subsequent idle flushSync() must return clean success (zero error bleed).
      expect(await s.flushSync()).toEqual({ flushedKeys: [], synced: true });

      s.dispose();
      await db.close();
    }

    // 2. Mid-import B1 resolution (zero timers): B1 settles synchronously as importBackup() begins staging,
    //    and B2 succeeds immediately -> ONE atomic 4-key batch, returns all 4 syncedKeys, persists all local state.
    {
      const h = createFakeStorageHarness();
      const b1Started = Promise.withResolvers<void>();
      const b1Gate = Promise.withResolvers<void>();
      const batchKeyCounts: number[] = [];

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          batchKeyCounts.push(Object.keys(items).length);
          if (batchKeyCounts.length === 1) {
            b1Started.resolve();
            await b1Gate.promise;
          }
          await h.sync.set(items);
        }
      };

      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 60_000
      });

      await s.updateGeneral({ theme: 'light' });
      const priorFlush = s.flushSync();
      await b1Started.promise;

      const origSetAndFlush = s.setSyncSectionsAndFlush.bind(s);
      s.setSyncSectionsAndFlush = sections => {
        const p = origSetAndFlush(sections);
        b1Gate.resolve();
        return p;
      };

      const res = await importBackup({ configStore: s, db }, backupPayload, { mode: 'replace', importSecrets: true });
      await priorFlush;

      expect(batchKeyCounts).toEqual([1, 4]);
      expect([...res.syncedKeys].sort()).toEqual(Object.values(SYNC_KEYS).sort());
      expect(res.importedSecrets).toBe(true);

      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('dark');
      expect(reloaded.general.locale).toBe('zh-TW');
      expect(reloaded.safety.browserAgentMaxSteps).toBe(55);
      expect(reloaded.voice.voiceName).toBe('Kore');
      expect(reloaded.flags.onboardingCompleted).toBe(true);
      expect(reloaded.consent.providers.openai?.status).toBe('allowed');
      expect(reloaded.secrets.openai?.apiKey).toBe('sk-imported-s8d');

      s.dispose();
      await db.close();
    }

    // 3. Unrelated pre-import B1 rejects while importBackup()'s atomic B2 succeeds ->
    //    importBackup() MUST succeed with all 4 syncedKeys and persist local flags/consent/secrets (no B1 poisoning!).
    {
      const h = createFakeStorageHarness();
      const b1Started = Promise.withResolvers<void>();
      const b1Gate = Promise.withResolvers<void>();
      const batchKeyCounts: number[] = [];
      const b1Err = new Error('UNRELATED_PRIOR_B1_TRANSIENT_FAILURE');

      const gatedSync = {
        get: h.sync.get.bind(h.sync),
        remove: h.sync.remove.bind(h.sync),
        async set(items: Record<string, unknown>): Promise<void> {
          batchKeyCounts.push(Object.keys(items).length);
          if (batchKeyCounts.length === 1) {
            b1Started.resolve();
            await b1Gate.promise;
            throw b1Err;
          }
          await h.sync.set(items);
        }
      };

      const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
      const s = new ConfigStore({
        sync: gatedSync,
        local: h.local,
        session: h.session,
        onChanged: h.onChanged,
        debounceMs: 60_000
      });

      await s.updateFlags({ onboardingCompleted: false });
      await s.updateGeneral({ theme: 'light' });
      const priorFlush = s.flushSync();
      await b1Started.promise;

      const importEntered = Promise.withResolvers<void>();
      const origSetAndFlush = s.setSyncSectionsAndFlush.bind(s);
      s.setSyncSectionsAndFlush = sections => {
        const p = origSetAndFlush(sections);
        importEntered.resolve();
        return p;
      };

      const importPromise = importBackup({ configStore: s, db }, backupPayload, { mode: 'replace', importSecrets: true });
      await importEntered.promise;
      b1Gate.resolve();

      const [priorRes, importRes] = await Promise.all([priorFlush, importPromise]);
      expect(batchKeyCounts).toEqual([1, 4]);
      expect(priorRes.synced).toBe(false);
      expect(priorRes.error).toBe(b1Err);
      expect(priorRes.flushedKeys).toEqual([]);

      expect([...importRes.syncedKeys].sort()).toEqual(Object.values(SYNC_KEYS).sort());
      expect(importRes.importedSecrets).toBe(true);

      const reloaded = await s.loadConfig();
      expect(reloaded.general.theme).toBe('dark');
      expect(reloaded.general.locale).toBe('zh-TW');
      expect(reloaded.safety.browserAgentMaxSteps).toBe(55);
      expect(reloaded.voice.voiceName).toBe('Kore');
      expect(reloaded.flags.onboardingCompleted).toBe(true);
      expect(reloaded.consent.providers.openai?.status).toBe('allowed');
      expect(reloaded.secrets.openai?.apiKey).toBe('sk-imported-s8d');

      expect(await s.flushSync()).toEqual({ flushedKeys: [], synced: true });

      s.dispose();
      await db.close();
    }
  });

  it('M6c dual-schema: exports top-level version/general/safety aliases alongside canonical schemaVersion/sync without secrets and validates on re-import', async () => {
    await seedSource();

    const exported = await exportBackup({ configStore: source.configStore, db: source.db });
    expect(exported.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(exported.version).toBe(BACKUP_SCHEMA_VERSION);
    expect(exported.includesSecrets).toBe(false);
    expect(exported.general).toEqual(exported.sync.wk_sync_general);
    expect(exported.safety).toEqual(exported.sync.wk_sync_safety);
    expect(exported.general).not.toBe(exported.sync.wk_sync_general);
    expect(exported.safety).not.toBe(exported.sync.wk_sync_safety);
    expect(JSON.stringify(exported)).not.toContain('sk-super-secret-source');

    // Clean round-trip re-import of the dual-schema payload
    const parsed = JSON.parse(JSON.stringify(exported)) as Record<string, unknown>;
    const validation = validateBackupPayload(parsed);
    expect(validation.valid).toBe(true);
    await importBackup({ configStore: target.configStore, db: target.db }, parsed, { mode: 'replace' });
    const loaded = await target.configStore.loadConfig();
    expect(loaded.general).toMatchObject({ locale: 'zh-TW', theme: 'dark', developerMode: true });
    expect(loaded.safety).toMatchObject({ agentMode: 'ask', browserAgentMaxSteps: 40 });

    // Conflicting version alias or non-object general/safety aliases MUST be rejected without mutating target
    const badVersion = { ...parsed, version: 99 };
    expect(validateBackupPayload(badVersion).valid).toBe(false);
    await expect(importBackup({ configStore: target.configStore, db: target.db }, badVersion)).rejects.toThrow(BackupValidationError);

    const badGeneral = { ...parsed, general: 'corrupt' };
    expect(validateBackupPayload(badGeneral).valid).toBe(false);

    const badSafety = { ...parsed, safety: ['bad'] };
    expect(validateBackupPayload(badSafety).valid).toBe(false);

    // Prototype pollution inside top-level aliases is stripped cleanly
    const pollutedAlias = JSON.parse(
      '{"schemaVersion":1,"version":1,"exportedAt":"2026-12-01T00:00:00Z","general":{"__proto__":{"pollutedAlias":true}},"safety":{"constructor":{"prototype":{"pollutedAlias":true}}},"sync":{"wk_sync_general":{"locale":"en"}},"stores":{}}'
    );
    expect(validateBackupPayload(pollutedAlias).valid).toBe(true);
    expect(({} as Record<string, unknown>).pollutedAlias).toBeUndefined();
  });

  it('imports a legacy safety section (Confirm before writes) as a mode in replace and merge, without the old key', async () => {
    const legacy = (safety: Record<string, unknown>) => ({
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt: '2026-12-01T00:00:00Z',
      sync: { wk_sync_safety: safety },
      stores: {}
    });
    const deps = { configStore: target.configStore, db: target.db };

    await importBackup(deps, legacy({ agentConfirmBeforeWrites: false, browserAgentMaxSteps: 41 }), { mode: 'replace' });
    let loaded = await target.configStore.loadConfig();
    expect(loaded.safety).toMatchObject({ agentMode: 'auto', browserAgentMaxSteps: 41 });
    expect(loaded.safety).not.toHaveProperty('agentConfirmBeforeWrites');

    await importBackup(deps, legacy({ agentConfirmBeforeWrites: true }), { mode: 'merge' });
    loaded = await target.configStore.loadConfig();
    expect(loaded.safety.agentMode).toBe('ask');
    expect(loaded.safety).not.toHaveProperty('agentConfirmBeforeWrites');

    await importBackup(deps, legacy({ agentConfirmBeforeWrites: false }), { mode: 'merge' });
    expect((await target.configStore.loadConfig()).safety.agentMode).toBe('auto');

    await importBackup(deps, legacy({ agentMode: 'AUTO', agentConfirmBeforeWrites: false }), { mode: 'replace' });
    expect((await target.configStore.loadConfig()).safety.agentMode).toBe('ask');
  });
});
