import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WukongDatabase } from '@/services/storage/db';
import { MAX_WORKSPACE_PATH_LENGTH, normalizeWorkspacePath, WorkspaceError, WorkspaceStore } from '@/services/storage/workspace-store';

describe('WorkspaceStore', () => {
  let db: WukongDatabase;
  let workspace: WorkspaceStore;
  let nowMs: number;

  beforeEach(() => {
    nowMs = 1_700_000_000_000;
    db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    workspace = new WorkspaceStore({ db, now: () => nowMs, maxFileBytes: 1024 });
  });

  afterEach(async () => {
    await db.close();
  });

  it('validates and rejects path traversal, absolute, home-relative, backslash, control-char, and oversized paths', () => {
    const invalidPaths = [
      '',
      '/',
      '/a.txt',
      'a/',
      'a//b.txt',
      '.',
      './a.txt',
      'a/./b.txt',
      '..',
      '../secret.txt',
      'a/../b.txt',
      'a\\b.txt',
      'a\u0000b.txt',
      'a\nb.txt',
      'a\u001fb.txt',
      '~',
      '~/secret.txt',
      'a'.repeat(MAX_WORKSPACE_PATH_LENGTH + 1)
    ];

    for (const p of invalidPaths) {
      expect(() => normalizeWorkspacePath(p), `Should reject "${p}"`).toThrow(WorkspaceError);
      try {
        normalizeWorkspacePath(p);
      } catch (err) {
        expect((err as WorkspaceError).code).toBe('INVALID_PATH');
      }
    }

    expect(normalizeWorkspacePath('a'.repeat(MAX_WORKSPACE_PATH_LENGTH))).toBe('a'.repeat(MAX_WORKSPACE_PATH_LENGTH));
    expect(normalizeWorkspacePath('sites/example.org/notes.md')).toBe('sites/example.org/notes.md');
  });

  it('supports atomic overwrite and append writes with UTF-8 byte accounting and size limits', async () => {
    const w1 = await workspace.writeFile('notes/hello.txt', '你好世界');
    expect(w1.path).toBe('notes/hello.txt');
    expect(w1.bytesWritten).toBe(12);
    expect(w1.totalLength).toBe(4);
    expect(w1.size).toBe(12);

    nowMs += 500;
    const w2 = await workspace.writeFile('notes/hello.txt', '!', { mode: 'append' });
    expect(w2.bytesWritten).toBe(1);
    expect(w2.totalLength).toBe(5);
    expect(w2.size).toBe(13);

    const read = await workspace.readFile('notes/hello.txt');
    expect(read.content).toBe('你好世界!');

    await workspace.writeFile('notes/hello.txt', 'replaced', { mode: 'overwrite' });
    expect((await workspace.readFile('notes/hello.txt')).content).toBe('replaced');

    await expect(workspace.writeFile('notes/big.txt', 'x'.repeat(1025))).rejects.toSatisfy(
      err => err instanceof WorkspaceError && err.code === 'FILE_TOO_LARGE'
    );
  });

  it('rejects ancestor and child file/directory hierarchy conflicts', async () => {
    await workspace.writeFile('alpha', 'file content');
    await expect(workspace.writeFile('alpha/child.txt', 'x')).rejects.toSatisfy(
      err => err instanceof WorkspaceError && err.code === 'PATH_CONFLICT'
    );

    await workspace.writeFile('dir/nested/file.txt', 'nested');
    await expect(workspace.writeFile('dir', 'overwrite dir')).rejects.toSatisfy(
      err => err instanceof WorkspaceError && err.code === 'IS_DIRECTORY'
    );
    await expect(workspace.writeFile('dir/nested', 'overwrite subdir')).rejects.toSatisfy(
      err => err instanceof WorkspaceError && err.code === 'IS_DIRECTORY'
    );
  });

  it('supports ranged readFile, clamping offsets, NOT_FOUND, and IS_DIRECTORY errors', async () => {
    await workspace.writeFile('results/out.txt', '0123456789');

    const chunk1 = await workspace.readFile('results/out.txt', { offset: 0, length: 4 });
    expect(chunk1).toEqual({
      path: 'results/out.txt',
      content: '0123',
      totalLength: 10,
      offset: 0,
      truncated: true
    });

    const chunk2 = await workspace.readFile('results/out.txt', { offset: 6, length: 4 });
    expect(chunk2).toEqual({
      path: 'results/out.txt',
      content: '6789',
      totalLength: 10,
      offset: 6,
      truncated: false
    });

    const pastEnd = await workspace.readFile('results/out.txt', { offset: 99, length: 5 });
    expect(pastEnd).toEqual({
      path: 'results/out.txt',
      content: '',
      totalLength: 10,
      offset: 10,
      truncated: false
    });

    await expect(workspace.readFile('missing.txt')).rejects.toSatisfy(err => err instanceof WorkspaceError && err.code === 'NOT_FOUND');
    await expect(workspace.readFile('results')).rejects.toSatisfy(err => err instanceof WorkspaceError && err.code === 'IS_DIRECTORY');
  });

  it('lists sorted files and virtual directories (recursive and non-recursive), plus exists and deleteFile', async () => {
    nowMs = 1000;
    await workspace.writeFile('readme.md', 'root');
    nowMs = 2000;
    await workspace.writeFile('sites/a.org/one.md', '1');
    nowMs = 3000;
    await workspace.writeFile('sites/a.org/two.md', '22');
    nowMs = 2500;
    await workspace.writeFile('sites/b.org/index.md', '333');

    const rootList = await workspace.listFiles();
    expect(rootList).toEqual([
      { path: 'readme.md', type: 'file', size: 4, updatedAt: 1000 },
      { path: 'sites', type: 'directory', size: 0, updatedAt: 3000 }
    ]);

    const sitesShallow = await workspace.listFiles('sites', { recursive: false });
    expect(sitesShallow).toEqual([
      { path: 'sites/a.org', type: 'directory', size: 0, updatedAt: 3000 },
      { path: 'sites/b.org', type: 'directory', size: 0, updatedAt: 2500 }
    ]);

    const sitesRecursive = await workspace.listFiles('sites', { recursive: true });
    expect(sitesRecursive.map(e => `${e.type}:${e.path}`)).toEqual([
      'directory:sites/a.org',
      'file:sites/a.org/one.md',
      'file:sites/a.org/two.md',
      'directory:sites/b.org',
      'file:sites/b.org/index.md'
    ]);

    await expect(workspace.listFiles('readme.md')).rejects.toSatisfy(err => err instanceof WorkspaceError && err.code === 'IS_FILE');
    await expect(workspace.listFiles('../escape')).rejects.toSatisfy(err => err instanceof WorkspaceError && err.code === 'INVALID_PATH');

    expect(await workspace.exists('readme.md')).toBe(true);
    expect(await workspace.deleteFile('readme.md')).toBe(true);
    expect(await workspace.deleteFile('readme.md')).toBe(false);
    expect(await workspace.exists('readme.md')).toBe(false);
  });

  it('S4: handles \\uffff child segments accurately in listFiles, readFile, and writeFile without matching sibling prefixes', async () => {
    await workspace.writeFile('trap/\uffff/child.txt', 'hidden');
    await workspace.writeFile('trap0/sibling.txt', 'sibling');

    const shallow = await workspace.listFiles('trap', { recursive: false });
    expect(shallow.map(e => `${e.type}:${e.path}`)).toEqual(['directory:trap/\uffff']);

    const recursive = await workspace.listFiles('trap', { recursive: true });
    expect(recursive.map(e => `${e.type}:${e.path}`)).toEqual(['directory:trap/\uffff', 'file:trap/\uffff/child.txt']);

    await expect(workspace.writeFile('trap', 'collision')).rejects.toSatisfy(
      err => err instanceof WorkspaceError && err.code === 'IS_DIRECTORY'
    );
    await expect(workspace.readFile('trap')).rejects.toSatisfy(err => err instanceof WorkspaceError && err.code === 'IS_DIRECTORY');
  });
});
