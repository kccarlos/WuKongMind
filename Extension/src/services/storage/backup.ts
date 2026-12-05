// Versioned JSON export & import backup service.
// Security guarantees:
// - NEVER silently exports or overwrites wk_local_secrets (explicit opt-in required on both sides).
// - Strips prototype-pollution keys (__proto__, constructor, prototype) recursively.
// - Validates schema version, sync <= 2KB quota, durable store allowlist, keyPaths, and workspace paths
//   BEFORE mutating any storage.

import type {
  LocalConsentState,
  LocalFlagsState,
  LocalSecretsMap,
  SyncGeneralConfig,
  SyncRolesConfig,
  SyncSafetyConfig,
  SyncStorageKey,
  SyncVoiceConfig
} from '@/shared/types';
import { SYNC_STORAGE_KEYS } from '@/shared/types';
import {
  assertSyncItemWithinQuota,
  type ConfigStore,
  maxSyncItemBytes,
  measureSyncItemBytes,
  normalizeLocalConsent,
  normalizeLocalFlags,
  normalizeLocalSecrets,
  serializeSyncGeneral,
  serializeSyncRoles,
  serializeSyncSafety,
  serializeSyncVoice,
  utf8ByteLength
} from './config-store';
import { requestResult, STORE_SCHEMAS, type WorkspaceFileRecord, type WukongDatabase } from './db';
import { MAX_WORKSPACE_FILE_BYTES, normalizeWorkspacePath } from './workspace-store';

export const BACKUP_SCHEMA_VERSION = 1 as const;

export const DURABLE_BACKUP_STORES = Object.freeze([
  'conversations',
  'savedAnswers',
  'scripts',
  'scriptVersions',
  'siteStates',
  'watchedTopics',
  'workspaceFiles',
  'gmStorage'
] as const);

export type DurableBackupStoreName = (typeof DURABLE_BACKUP_STORES)[number];

export const EXCLUDED_BACKUP_STORES = Object.freeze(['tasks', 'requireCache', 'gmAiCache', 'summaryCache', 'auditLog'] as const);

const DURABLE_STORE_SET: ReadonlySet<string> = new Set(DURABLE_BACKUP_STORES);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SANITIZE_DEPTH = 32;

export interface BackupPayload {
  schemaVersion: typeof BACKUP_SCHEMA_VERSION;
  version?: typeof BACKUP_SCHEMA_VERSION;
  exportedAt: string;
  extensionVersion?: string;
  includesSecrets: boolean;
  general?: SyncGeneralConfig;
  safety?: SyncSafetyConfig;
  sync: {
    wk_sync_general: SyncGeneralConfig;
    wk_sync_roles: SyncRolesConfig;
    wk_sync_safety: SyncSafetyConfig;
    wk_sync_voice: SyncVoiceConfig;
  };
  local?: {
    wk_local_consent?: LocalConsentState;
    wk_local_flags?: LocalFlagsState;
    wk_local_secrets?: LocalSecretsMap;
  };
  stores: Partial<Record<DurableBackupStoreName, Record<string, unknown>[]>>;
}

export interface BackupDeps {
  configStore: ConfigStore;
  db: WukongDatabase;
  now?: () => number;
  extensionVersion?: string;
}

export interface ExportBackupOptions {
  includeSecrets?: boolean;
  includeConsent?: boolean;
  includeFlags?: boolean;
  stores?: readonly DurableBackupStoreName[];
}

export interface ImportBackupOptions {
  mode?: 'replace' | 'merge';
  importSecrets?: boolean;
  importConsent?: boolean;
  importFlags?: boolean;
}

export interface ImportBackupResult {
  mode: 'replace' | 'merge';
  importedStores: DurableBackupStoreName[];
  importedSecrets: boolean;
  syncedKeys: SyncStorageKey[];
}

export type BackupValidationResult = { valid: true; payload: BackupPayload } | { valid: false; errors: string[] };

export class BackupValidationError extends Error {
  readonly code = 'INVALID_BACKUP' as const;
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Invalid backup payload: ${errors.join('; ')}`);
    this.name = 'BackupValidationError';
    this.errors = [...errors];
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findWorkspacePathConflicts(paths: Iterable<string>): string[] {
  const filePaths = new Set<string>();
  const ancestorDirs = new Map<string, string>();

  for (const path of paths) {
    filePaths.add(path);
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i += 1) {
      const ancestor = segments.slice(0, i).join('/');
      if (!ancestorDirs.has(ancestor)) {
        ancestorDirs.set(ancestor, path);
      }
    }
  }

  const conflicts: string[] = [];
  for (const filePath of filePaths) {
    const childPath = ancestorDirs.get(filePath);
    if (childPath !== undefined) {
      conflicts.push(`stores.workspaceFiles path conflict: "${filePath}" cannot be both a file and a parent directory of "${childPath}".`);
    }
  }
  return conflicts;
}

export function stripUnsafeKeys<T>(value: T, depth = 0): T {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new Error(`Backup payload exceeds maximum nesting depth (${MAX_SANITIZE_DEPTH}).`);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => stripUnsafeKeys(item, depth + 1)) as unknown as T;
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(key)) {
      continue;
    }
    const propVal = (value as Record<string, unknown>)[key];
    Object.defineProperty(clean, key, {
      value: stripUnsafeKeys(propVal, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return clean as T;
}

export async function exportBackup(deps: BackupDeps, options: ExportBackupOptions = {}): Promise<BackupPayload> {
  const includeSecrets = options.includeSecrets === true;
  const includeConsent = options.includeConsent !== false;
  const includeFlags = options.includeFlags !== false;
  const selectedStores: readonly DurableBackupStoreName[] = options.stores
    ? options.stores.filter(s => DURABLE_STORE_SET.has(s))
    : DURABLE_BACKUP_STORES;

  const nowMs = (deps.now ?? (() => Date.now()))();
  const cfg = await deps.configStore.loadConfig();

  const sync = {
    wk_sync_general: serializeSyncGeneral(cfg.general),
    wk_sync_roles: serializeSyncRoles(cfg.roles),
    wk_sync_safety: serializeSyncSafety(cfg.safety),
    wk_sync_voice: serializeSyncVoice(cfg.voice)
  };

  const local: BackupPayload['local'] = {};
  if (includeConsent) {
    local.wk_local_consent = stripUnsafeKeys(normalizeLocalConsent(cfg.consent));
  }
  if (includeFlags) {
    local.wk_local_flags = stripUnsafeKeys(normalizeLocalFlags(cfg.flags));
  }
  if (includeSecrets) {
    local.wk_local_secrets = stripUnsafeKeys(normalizeLocalSecrets(cfg.secrets));
  }

  const stores: Partial<Record<DurableBackupStoreName, Record<string, unknown>[]>> = {};
  for (const storeName of selectedStores) {
    const records = await deps.db.getAllRecords(storeName);
    stores[storeName] = records.map(rec => stripUnsafeKeys(rec as Record<string, unknown>));
  }

  const payload: BackupPayload = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    version: BACKUP_SCHEMA_VERSION,
    exportedAt: new Date(nowMs).toISOString(),
    ...(deps.extensionVersion ? { extensionVersion: deps.extensionVersion } : {}),
    includesSecrets: includeSecrets,
    general: { ...sync.wk_sync_general },
    safety: { ...sync.wk_sync_safety },
    sync,
    ...(Object.keys(local).length > 0 ? { local } : {}),
    stores
  };

  return payload;
}

export function validateBackupPayload(raw: unknown): BackupValidationResult {
  if (!isPlainObject(raw)) {
    return { valid: false, errors: ['Backup payload must be a JSON object.'] };
  }

  let sanitized: Record<string, unknown>;
  try {
    sanitized = stripUnsafeKeys(raw);
  } catch (error: unknown) {
    return {
      valid: false,
      errors: [error instanceof Error ? error.message : 'Backup payload could not be sanitized.']
    };
  }

  const errors: string[] = [];

  if (sanitized.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion: ${String(sanitized.schemaVersion)} (expected ${BACKUP_SCHEMA_VERSION}).`);
  }

  if (sanitized.version !== undefined) {
    if (typeof sanitized.version !== 'number' || !Number.isInteger(sanitized.version) || sanitized.version !== BACKUP_SCHEMA_VERSION) {
      errors.push(`Unsupported version: ${String(sanitized.version)} (expected ${BACKUP_SCHEMA_VERSION}).`);
    }
  }

  if (sanitized.general !== undefined && !isPlainObject(sanitized.general)) {
    errors.push('general alias must be an object when present.');
  }

  if (sanitized.safety !== undefined && !isPlainObject(sanitized.safety)) {
    errors.push('safety alias must be an object when present.');
  }

  const exportedAt = sanitized.exportedAt;
  if (typeof exportedAt !== 'string' || !exportedAt.trim() || !Number.isFinite(Date.parse(exportedAt))) {
    errors.push('exportedAt must be a valid ISO-8601 date string.');
  }

  let sync: BackupPayload['sync'] = {
    wk_sync_general: serializeSyncGeneral(undefined),
    wk_sync_roles: serializeSyncRoles(undefined),
    wk_sync_safety: serializeSyncSafety(undefined),
    wk_sync_voice: serializeSyncVoice(undefined)
  };

  if (!isPlainObject(sanitized.sync)) {
    errors.push('sync section must be an object.');
  } else {
    const rawSync = sanitized.sync;
    const sectionValidators: Array<[SyncStorageKey, (val: unknown) => unknown]> = [
      [SYNC_STORAGE_KEYS.general, serializeSyncGeneral],
      [SYNC_STORAGE_KEYS.roles, serializeSyncRoles],
      [SYNC_STORAGE_KEYS.safety, serializeSyncSafety],
      [SYNC_STORAGE_KEYS.voice, serializeSyncVoice]
    ];
    const nextSync: Record<string, unknown> = {};
    for (const [key, serializer] of sectionValidators) {
      if (Object.hasOwn(rawSync, key) && rawSync[key] !== undefined) {
        if (!isPlainObject(rawSync[key])) {
          errors.push(`sync.${key} must be an object.`);
          continue;
        }
        const maxBytes = maxSyncItemBytes(key);
        const rawBytes = measureSyncItemBytes(key, rawSync[key]);
        if (rawBytes > maxBytes) {
          errors.push(`sync.${key} exceeds the ${maxBytes}-byte sync quota (${rawBytes} bytes).`);
          continue;
        }
        const cleaned = serializer(rawSync[key]);
        const bytes = measureSyncItemBytes(key, cleaned);
        if (bytes > maxBytes) {
          errors.push(`sync.${key} exceeds the ${maxBytes}-byte sync quota (${bytes} bytes).`);
          continue;
        }
        nextSync[key] = cleaned;
      } else {
        nextSync[key] = serializer(undefined);
      }
    }
    sync = nextSync as BackupPayload['sync'];
  }

  let local: BackupPayload['local'];
  if (sanitized.local !== undefined) {
    if (!isPlainObject(sanitized.local)) {
      errors.push('local section must be an object when present.');
    } else {
      local = {};
      if (sanitized.local.wk_local_consent !== undefined) {
        if (!isPlainObject(sanitized.local.wk_local_consent)) {
          errors.push('local.wk_local_consent must be an object.');
        } else {
          local.wk_local_consent = normalizeLocalConsent(sanitized.local.wk_local_consent);
        }
      }
      if (sanitized.local.wk_local_flags !== undefined) {
        if (!isPlainObject(sanitized.local.wk_local_flags)) {
          errors.push('local.wk_local_flags must be an object.');
        } else {
          local.wk_local_flags = normalizeLocalFlags(sanitized.local.wk_local_flags);
        }
      }
      if (sanitized.local.wk_local_secrets !== undefined) {
        if (!isPlainObject(sanitized.local.wk_local_secrets)) {
          errors.push('local.wk_local_secrets must be an object.');
        } else {
          local.wk_local_secrets = normalizeLocalSecrets(sanitized.local.wk_local_secrets);
        }
      }
    }
  }

  const stores: Partial<Record<DurableBackupStoreName, Record<string, unknown>[]>> = {};
  if (sanitized.stores !== undefined) {
    if (!isPlainObject(sanitized.stores)) {
      errors.push('stores section must be an object when present.');
    } else {
      for (const [storeName, value] of Object.entries(sanitized.stores)) {
        if (!DURABLE_STORE_SET.has(storeName)) {
          errors.push(`Disallowed or unknown store in backup: "${storeName}".`);
          continue;
        }
        if (!Array.isArray(value)) {
          errors.push(`stores.${storeName} must be an array.`);
          continue;
        }
        const durableName = storeName as DurableBackupStoreName;
        const keyPath = STORE_SCHEMAS[durableName].keyPath;
        const cleanedRecords: Record<string, unknown>[] = [];
        const workspacePaths: string[] = [];
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i];
          if (!isPlainObject(item)) {
            errors.push(`stores.${storeName}[${i}] must be an object.`);
            continue;
          }
          const keyVal = item[keyPath];
          if (typeof keyVal !== 'string' || !keyVal.trim()) {
            errors.push(`stores.${storeName}[${i}] is missing valid string keyPath "${keyPath}".`);
            continue;
          }
          if (durableName === 'workspaceFiles') {
            let normalizedPath: string;
            try {
              normalizedPath = normalizeWorkspacePath(keyVal);
            } catch (error: unknown) {
              errors.push(
                `stores.workspaceFiles[${i}] has invalid path "${keyVal}": ${error instanceof Error ? error.message : 'invalid'}`
              );
              continue;
            }
            if (typeof item.content !== 'string') {
              errors.push(`stores.workspaceFiles[${i}] must have string content.`);
              continue;
            }
            const byteSize = utf8ByteLength(item.content);
            if (byteSize > MAX_WORKSPACE_FILE_BYTES) {
              errors.push(`stores.workspaceFiles[${i}] exceeds the ${MAX_WORKSPACE_FILE_BYTES}-byte limit (${byteSize} bytes).`);
              continue;
            }
            if (item.size !== undefined && (typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0)) {
              errors.push(`stores.workspaceFiles[${i}] has invalid size.`);
              continue;
            }
            if (typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt) || item.updatedAt < 0) {
              errors.push(`stores.workspaceFiles[${i}] must have a finite non-negative numeric updatedAt.`);
              continue;
            }
            workspacePaths.push(normalizedPath);
            cleanedRecords.push({
              path: normalizedPath,
              content: item.content,
              size: byteSize,
              updatedAt: Math.trunc(item.updatedAt)
            });
            continue;
          }
          cleanedRecords.push(item);
        }
        if (durableName === 'workspaceFiles' && workspacePaths.length > 0) {
          errors.push(...findWorkspacePathConflicts(workspacePaths));
        }
        stores[durableName] = cleanedRecords;
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    payload: {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt: exportedAt as string,
      ...(typeof sanitized.extensionVersion === 'string' ? { extensionVersion: sanitized.extensionVersion } : {}),
      includesSecrets: sanitized.includesSecrets === true,
      sync,
      ...(local ? { local } : {}),
      stores
    }
  };
}

export async function importBackup(deps: BackupDeps, raw: unknown, options: ImportBackupOptions = {}): Promise<ImportBackupResult> {
  const validation = validateBackupPayload(raw);
  if (!validation.valid) {
    throw new BackupValidationError(validation.errors);
  }

  const { payload } = validation;
  const mode = options.mode ?? 'replace';
  const importSecrets = options.importSecrets === true;
  const importConsent = options.importConsent !== false;
  const importFlags = options.importFlags !== false;

  const nextSyncSections: BackupPayload['sync'] =
    mode === 'merge'
      ? await (async () => {
          const existing = await deps.configStore.loadConfig();
          const mergedGeneral = serializeSyncGeneral({ ...existing.general, ...payload.sync.wk_sync_general });
          const mergedRoles = serializeSyncRoles({
            ...existing.roles,
            ...payload.sync.wk_sync_roles,
            favorites: [...existing.roles.favorites, ...payload.sync.wk_sync_roles.favorites],
            customModels: { ...existing.roles.customModels, ...payload.sync.wk_sync_roles.customModels },
            // Merge adds or replaces per role; it cannot clear one (empty roles are not exported). Replace mode can.
            instructions: { ...existing.roles.instructions, ...payload.sync.wk_sync_roles.instructions }
          });
          const mergedSafety = serializeSyncSafety({ ...existing.safety, ...payload.sync.wk_sync_safety });
          const mergedVoice = serializeSyncVoice({ ...existing.voice, ...payload.sync.wk_sync_voice });

          assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.general, mergedGeneral);
          assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.roles, mergedRoles);
          assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.safety, mergedSafety);
          assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.voice, mergedVoice);

          return {
            wk_sync_general: mergedGeneral,
            wk_sync_roles: mergedRoles,
            wk_sync_safety: mergedSafety,
            wk_sync_voice: mergedVoice
          };
        })()
      : payload.sync;

  // Pre-validate all sync sections before mutating anything.
  assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.general, nextSyncSections.wk_sync_general);
  assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.roles, nextSyncSections.wk_sync_roles);
  assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.safety, nextSyncSections.wk_sync_safety);
  assertSyncItemWithinQuota(SYNC_STORAGE_KEYS.voice, nextSyncSections.wk_sync_voice);

  // Execute the atomic IndexedDB transaction BEFORE mutating configStore so any IDB error
  // or merge-time workspace hierarchy conflict leaves sync/local config completely untouched.
  const importedStores: DurableBackupStoreName[] = [];
  await deps.db.runTransaction(DURABLE_BACKUP_STORES, 'readwrite', async tx => {
    if (mode === 'merge' && Object.hasOwn(payload.stores, 'workspaceFiles')) {
      const incomingFiles = payload.stores.workspaceFiles ?? [];
      if (incomingFiles.length > 0) {
        const existingFiles = (await requestResult(tx.objectStore('workspaceFiles').getAll())) as WorkspaceFileRecord[];
        const combinedPaths = [...existingFiles.map(rec => rec.path), ...incomingFiles.map(rec => String(rec.path))];
        const conflicts = findWorkspacePathConflicts(combinedPaths);
        if (conflicts.length > 0) {
          throw new BackupValidationError(conflicts);
        }
      }
    }

    for (const storeName of DURABLE_BACKUP_STORES) {
      const store = tx.objectStore(storeName);
      if (mode === 'replace') {
        store.clear();
        const records = payload.stores[storeName] ?? [];
        for (const rec of records) {
          store.put(rec);
        }
        importedStores.push(storeName);
      } else if (Object.hasOwn(payload.stores, storeName)) {
        const records = payload.stores[storeName] ?? [];
        for (const rec of records) {
          store.put(rec);
        }
        importedStores.push(storeName);
      }
    }
  });

  const flushResult = await deps.configStore.setSyncSectionsAndFlush(nextSyncSections);
  if (!flushResult.synced) {
    const detail = flushResult.error instanceof Error ? flushResult.error.message : String(flushResult.error ?? 'Unknown error');
    throw new Error(
      `Failed to persist synced configuration during backup import: ${detail}`,
      flushResult.error !== undefined ? { cause: flushResult.error } : undefined
    );
  }

  if (importConsent && payload.local?.wk_local_consent) {
    if (mode === 'merge') {
      const existingConsent = await deps.configStore.getConsent();
      await deps.configStore.setAllConsent({
        providers: { ...existingConsent.providers, ...payload.local.wk_local_consent.providers },
        voice: { ...existingConsent.voice, ...payload.local.wk_local_consent.voice }
      });
    } else {
      await deps.configStore.setAllConsent(payload.local.wk_local_consent);
    }
  }

  if (importFlags && payload.local?.wk_local_flags) {
    if (mode === 'merge') {
      await deps.configStore.updateFlags(payload.local.wk_local_flags);
    } else {
      await deps.configStore.setAllFlags(payload.local.wk_local_flags);
    }
  }

  // STRICT GUARD: never mutate wk_local_secrets unless explicitly opted in AND present in payload.
  let importedSecrets = false;
  if (importSecrets && payload.local?.wk_local_secrets !== undefined) {
    if (mode === 'merge') {
      const existingSecrets = await deps.configStore.getSecrets();
      await deps.configStore.setAllSecrets({
        ...existingSecrets,
        ...payload.local.wk_local_secrets
      });
    } else {
      await deps.configStore.setAllSecrets(payload.local.wk_local_secrets);
    }
    importedSecrets = true;
  }

  return {
    mode,
    importedStores,
    importedSecrets,
    syncedKeys: flushResult.flushedKeys
  };
}
