// UTF-8 agent workspace file storage backed by IndexedDB `workspaceFiles` store.
// Enforces strict path normalization, traversal rejection, hierarchy conflict detection,
// atomic overwrite/append writes, ranged reads, and lexicographically sorted listings.

import { utf8ByteLength } from './config-store';
import { getDefaultDatabase, requestResult, type WorkspaceFileRecord, type WukongDatabase } from './db';

export const MAX_WORKSPACE_PATH_LENGTH = 512;
export const MAX_WORKSPACE_FILE_BYTES = 50 * 1_000_000;
export const MAX_WORKSPACE_LIST_ENTRIES = 500;
export const DEFAULT_WORKSPACE_READ_LENGTH = 20_000;

export type WorkspaceErrorCode =
  | 'INVALID_PATH'
  | 'NOT_FOUND'
  | 'IS_DIRECTORY'
  | 'IS_FILE'
  | 'PATH_CONFLICT'
  | 'FILE_TOO_LARGE'
  | 'INVALID_ARGUMENT';

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export interface WorkspaceReadOptions {
  offset?: number;
  length?: number;
}

export interface WorkspaceReadResult {
  path: string;
  content: string;
  totalLength: number;
  offset: number;
  truncated: boolean;
}

export interface WorkspaceWriteOptions {
  mode?: 'overwrite' | 'append';
}

export interface WorkspaceWriteResult {
  path: string;
  bytesWritten: number;
  totalLength: number;
  size: number;
  updatedAt: number;
}

export interface WorkspaceListOptions {
  recursive?: boolean;
}

export interface WorkspaceListEntry {
  path: string;
  type: 'file' | 'directory';
  size: number;
  updatedAt: number;
}

export interface WorkspaceStoreOptions {
  db?: WukongDatabase;
  now?: () => number;
  maxFileBytes?: number;
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function normalizeWorkspacePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new WorkspaceError('INVALID_PATH', 'Workspace path must be a non-empty string.');
  }
  if (rawPath.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new WorkspaceError('INVALID_PATH', `Workspace path exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit.`);
  }
  if (rawPath.startsWith('/') || rawPath.endsWith('/')) {
    throw new WorkspaceError('INVALID_PATH', `Workspace path must be relative without leading/trailing slashes: "${rawPath}".`);
  }
  if (rawPath === '~' || rawPath.startsWith('~/')) {
    throw new WorkspaceError('INVALID_PATH', `Home-relative paths are not allowed: "${rawPath}".`);
  }
  if (rawPath.includes('\\')) {
    throw new WorkspaceError('INVALID_PATH', `Backslashes are not allowed in workspace paths: "${rawPath}".`);
  }
  if (hasControlChar(rawPath)) {
    throw new WorkspaceError('INVALID_PATH', 'Control characters are not allowed in workspace paths.');
  }

  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new WorkspaceError('INVALID_PATH', `Invalid path segment in workspace path: "${rawPath}".`);
    }
  }

  return segments.join('/');
}

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function childPrefixRange(keyRange: typeof IDBKeyRange, prefix: string): IDBKeyRange {
  // '/' is U+002F and '0' is U+0030, so [prefix + '/', prefix + '0') captures every string
  // starting with `${prefix}/`, including segments containing '\uffff' or astral code points.
  return keyRange.bound(`${prefix}/`, `${prefix}0`, false, true);
}

export class WorkspaceStore {
  private readonly db: WukongDatabase;
  private readonly now: () => number;
  private readonly maxFileBytes: number;

  constructor(options: WorkspaceStoreOptions = {}) {
    this.db = options.db ?? getDefaultDatabase();
    this.now = options.now ?? (() => Date.now());
    this.maxFileBytes = options.maxFileBytes ?? MAX_WORKSPACE_FILE_BYTES;
  }

  async readFile(path: string, options: WorkspaceReadOptions = {}): Promise<WorkspaceReadResult> {
    const normalized = normalizeWorkspacePath(path);
    const offset = options.offset ?? 0;
    const length = options.length ?? DEFAULT_WORKSPACE_READ_LENGTH;

    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new WorkspaceError('INVALID_ARGUMENT', 'offset must be a non-negative safe integer.');
    }
    if (!Number.isSafeInteger(length) || length < 1) {
      throw new WorkspaceError('INVALID_ARGUMENT', 'length must be a positive safe integer.');
    }

    const keyRange = this.db.keyRange;
    const record = await this.db.runTransaction('workspaceFiles', 'readonly', async tx => {
      const store = tx.objectStore('workspaceFiles');
      const existing = (await requestResult(store.get(normalized))) as WorkspaceFileRecord | undefined;
      if (existing) {
        return existing;
      }
      const childCursor = await requestResult(store.openCursor(childPrefixRange(keyRange, normalized)));
      if (childCursor) {
        throw new WorkspaceError('IS_DIRECTORY', `'${normalized}' is a directory; use listFiles.`);
      }
      throw new WorkspaceError('NOT_FOUND', `No file at '${normalized}'.`);
    });

    const totalLength = record.content.length;
    const clampedOffset = Math.min(offset, totalLength);
    const end = Math.min(clampedOffset + length, totalLength);
    const content = record.content.slice(clampedOffset, end);
    const truncated = end < totalLength;

    return {
      path: normalized,
      content,
      totalLength,
      offset: clampedOffset,
      truncated
    };
  }

  async writeFile(path: string, content: string, options: WorkspaceWriteOptions = {}): Promise<WorkspaceWriteResult> {
    const normalized = normalizeWorkspacePath(path);
    if (typeof content !== 'string') {
      throw new WorkspaceError('INVALID_ARGUMENT', 'File content must be a string.');
    }
    const mode = options.mode ?? 'overwrite';
    if (mode !== 'overwrite' && mode !== 'append') {
      throw new WorkspaceError('INVALID_ARGUMENT', `Invalid write mode: ${String(mode)}.`);
    }

    const keyRange = this.db.keyRange;
    const segments = normalized.split('/');
    const ancestors: string[] = [];
    for (let i = 1; i < segments.length; i += 1) {
      ancestors.push(segments.slice(0, i).join('/'));
    }

    return this.db.runTransaction('workspaceFiles', 'readwrite', async tx => {
      const store = tx.objectStore('workspaceFiles');

      for (const ancestor of ancestors) {
        const conflict = await requestResult(store.get(ancestor));
        if (conflict) {
          throw new WorkspaceError('PATH_CONFLICT', `Cannot write '${normalized}' because ancestor '${ancestor}' is an existing file.`);
        }
      }

      const childCursor = await requestResult(store.openCursor(childPrefixRange(keyRange, normalized)));
      if (childCursor) {
        throw new WorkspaceError('IS_DIRECTORY', `'${normalized}' is a directory.`);
      }

      const existing = (await requestResult(store.get(normalized))) as WorkspaceFileRecord | undefined;
      const nextContent = mode === 'append' && existing ? existing.content + content : content;
      const bytesWritten = utf8ByteLength(content);
      const size = utf8ByteLength(nextContent);

      if (size > this.maxFileBytes) {
        throw new WorkspaceError(
          'FILE_TOO_LARGE',
          `File '${normalized}' would be ${size} bytes, exceeding the ${this.maxFileBytes}-byte limit.`
        );
      }

      const updatedAt = this.now();
      const record: WorkspaceFileRecord = {
        path: normalized,
        content: nextContent,
        size,
        updatedAt
      };
      await requestResult(store.put(record));

      return {
        path: normalized,
        bytesWritten,
        totalLength: nextContent.length,
        size,
        updatedAt
      };
    });
  }

  async deleteFile(path: string): Promise<boolean> {
    const normalized = normalizeWorkspacePath(path);
    return this.db.runTransaction('workspaceFiles', 'readwrite', async tx => {
      const store = tx.objectStore('workspaceFiles');
      const existing = await requestResult(store.get(normalized));
      if (!existing) {
        return false;
      }
      await requestResult(store.delete(normalized));
      return true;
    });
  }

  async exists(path: string): Promise<boolean> {
    const normalized = normalizeWorkspacePath(path);
    return (await this.db.getRecord('workspaceFiles', normalized)) !== undefined;
  }

  async listFiles(prefix?: string, options: WorkspaceListOptions = {}): Promise<WorkspaceListEntry[]> {
    const recursive = options.recursive === true;
    const normPrefix = prefix === undefined || prefix === '' ? '' : normalizeWorkspacePath(prefix);
    const keyRange = this.db.keyRange;

    const records = await this.db.runTransaction('workspaceFiles', 'readonly', async tx => {
      const store = tx.objectStore('workspaceFiles');
      if (normPrefix) {
        const exact = await requestResult(store.get(normPrefix));
        if (exact) {
          throw new WorkspaceError('IS_FILE', `'${normPrefix}' is a file; use readFile.`);
        }
        return (await requestResult(store.getAll(childPrefixRange(keyRange, normPrefix)))) as WorkspaceFileRecord[];
      }
      return (await requestResult(store.getAll())) as WorkspaceFileRecord[];
    });

    const prefixSlash = normPrefix ? `${normPrefix}/` : '';
    const dirMap = new Map<string, number>();
    const files: WorkspaceListEntry[] = [];

    for (const rec of records) {
      const rest = rec.path.slice(prefixSlash.length);
      if (!recursive) {
        const slashIdx = rest.indexOf('/');
        if (slashIdx === -1) {
          files.push({
            path: rec.path,
            type: 'file',
            size: rec.size,
            updatedAt: rec.updatedAt
          });
        } else {
          const dirPath = `${prefixSlash}${rest.slice(0, slashIdx)}`;
          const prev = dirMap.get(dirPath) ?? 0;
          dirMap.set(dirPath, Math.max(prev, rec.updatedAt));
        }
      } else {
        files.push({
          path: rec.path,
          type: 'file',
          size: rec.size,
          updatedAt: rec.updatedAt
        });
        const parts = rest.split('/');
        for (let i = 1; i < parts.length; i += 1) {
          const dirPath = `${prefixSlash}${parts.slice(0, i).join('/')}`;
          const prev = dirMap.get(dirPath) ?? 0;
          dirMap.set(dirPath, Math.max(prev, rec.updatedAt));
        }
      }
    }

    const entries: WorkspaceListEntry[] = [...files];
    for (const [dirPath, updatedAt] of dirMap.entries()) {
      entries.push({
        path: dirPath,
        type: 'directory',
        size: 0,
        updatedAt
      });
    }

    entries.sort((a, b) => compareUtf16(a.path, b.path));
    return entries.slice(0, MAX_WORKSPACE_LIST_ENTRIES);
  }
}
