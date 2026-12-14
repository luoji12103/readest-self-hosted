import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { NodeAppService, nodeFileSystem } from '@/services/nodeAppService';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import { fsTests } from './suites/fs-tests';
import { libraryTests } from './suites/library-tests';
import { bookTests } from './suites/book-tests';

const FIXTURES_DIR = path.join(process.cwd(), 'src/__tests__/fixtures/data');

async function getBookFile(name: string): Promise<File> {
  const buf = await fsp.readFile(path.join(FIXTURES_DIR, name));
  return new File([buf], name);
}

const SANDBOX_DIR = path.join(process.cwd(), '.test-sandbox-node');

describe('NodeAppService', () => {
  let tmpDir: string;
  let service: NodeAppService;

  beforeAll(async () => {
    await fsp.mkdir(SANDBOX_DIR, { recursive: true });
  });

  afterAll(async () => {
    await fsp.rm(SANDBOX_DIR, { recursive: true, force: true });
  });

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(SANDBOX_DIR, 'node-'));
    service = new NodeAppService(tmpDir);
    await service.init();
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('should copy files from absolute path', async () => {
    const srcPath = path.join(tmpDir, 'source.txt');
    await fsp.writeFile(srcPath, 'copy me');
    await service.copyFile(srcPath, 'None', 'copied.txt', 'Data');
    const content = await service.readFile('copied.txt', 'Data', 'text');
    expect(content).toBe('copy me');
  });

  it('should save files via saveFile', async () => {
    const filepath = path.join(tmpDir, 'saved.txt');
    const result = await service.saveFile('saved.txt', 'saved content', { filePath: filepath });
    expect(result).toBe(true);
    const content = await fsp.readFile(filepath, 'utf-8');
    expect(content).toBe('saved content');
  });

  it('should set localBooksDir after init', () => {
    expect(service.localBooksDir).toBe(path.join(tmpDir, 'Readest', 'Books'));
  });

  it('should resolve file paths correctly', async () => {
    const resolved = await service.resolveFilePath('test.json', 'Books');
    expect(resolved).toBe(path.join(tmpDir, 'Readest', 'Books', 'test.json'));
  });

  it('should resolve empty path to prefix', async () => {
    const resolved = await service.resolveFilePath('', 'Data');
    expect(resolved).toBe(path.join(tmpDir, 'Readest'));
  });

  it('should switch to new root via setCustomRootDir', async () => {
    const newRoot = await fsp.mkdtemp(path.join(SANDBOX_DIR, 'custom-'));
    try {
      await service.setCustomRootDir(newRoot);
      expect(service.localBooksDir).toBe(path.join(newRoot, 'Readest', 'Books'));
      await service.writeFile('test.txt', 'Settings', 'settings data');
      const content = await service.readFile('test.txt', 'Settings', 'text');
      expect(content).toBe('settings data');
    } finally {
      await fsp.rm(newRoot, { recursive: true, force: true });
    }
  });

  it('should use system dirs when no customRootDir', async () => {
    const defaultService = new NodeAppService();
    const settingsPrefix = await defaultService.resolveFilePath('', 'Settings');
    expect(settingsPrefix).toBeTruthy();
    expect(path.isAbsolute(settingsPrefix)).toBe(true);
    expect(settingsPrefix.toLowerCase()).toContain('readest');
  });

  const book: Book = {
    hash: 'oldhash',
    format: 'EPUB',
    title: 'Original',
    author: 'Test',
    createdAt: 1,
    updatedAt: 1,
  };

  it('preserves both indexes when a single-book edit cannot read the shelf', async () => {
    const other = { ...book, hash: 'other', title: 'User title', groupName: 'User group' };
    const initial = [book, other];
    const paths = ['library.json', 'library.json.bak'];
    const original = JSON.stringify(initial, null, 2);
    for (const path of paths) await service.writeFile(path, 'Books', original);
    useLibraryStore.getState().setLibrary(initial);
    const read = nodeFileSystem.readFile.bind(nodeFileSystem);
    const failures = new Set(paths);
    const reads = vi
      .spyOn(nodeFileSystem, 'readFile')
      .mockImplementation(async (path, base, mode) => {
        if (failures.delete(path)) throw new Error('temporary EIO');
        return read(path, base, mode);
      });
    const writes = vi.spyOn(nodeFileSystem, 'writeFile');
    const edit = () =>
      useLibraryStore.getState().updateBook(
        { getAppService: async () => service },
        {
          ...book,
          title: 'Edited',
          updatedAt: 3,
        },
      );
    try {
      await expect.soft(edit()).rejects.toThrow('temporary EIO');
      expect.soft(writes).not.toHaveBeenCalled();
      for (const path of paths) expect.soft(await read(path, 'Books', 'text')).toBe(original);
      reads.mockRestore();
      expect.soft(await service.loadLibraryBooks()).toMatchObject(initial);
      await edit();
      expect(await service.loadLibraryBooks()).toMatchObject([{ title: 'Edited' }, other]);
    } finally {
      reads.mockRestore();
      writes.mockRestore();
      useLibraryStore.getState().setLibrary([]);
    }
  });

  it('keeps the only good index when a backup write fails after truncation', async () => {
    const other = { ...book, hash: 'other', title: 'User title', groupName: 'User group' };
    const shelf = [book, other];
    await service.writeFile('library.json.bak', 'Books', JSON.stringify(shelf));
    useLibraryStore.getState().setLibrary(shelf);
    const write = nodeFileSystem.writeFile.bind(nodeFileSystem);
    const fault = vi
      .spyOn(nodeFileSystem, 'writeFile')
      .mockImplementation(async (file, base, data) => {
        if (file === 'library.json.bak') {
          const fd = await fsp.open(await service.resolveFilePath(file, base), 'w');
          await fd.close();
          throw new Error('EIO after truncation');
        }
        await write(file, base, data);
      });
    const edit = () =>
      useLibraryStore
        .getState()
        .updateBook(
          { getAppService: async () => service },
          { ...book, title: 'Edited', updatedAt: 2 },
        );
    try {
      await expect(edit()).rejects.toThrow('EIO after truncation');
      fault.mockRestore();
      expect(await service.loadLibraryBooks()).toMatchObject(shelf);
      await edit();
      expect(await service.loadLibraryBooks()).toMatchObject([{ title: 'Edited' }, other]);
    } finally {
      fault.mockRestore();
      useLibraryStore.getState().setLibrary([]);
    }
  });

  it.each(['failed', 'cancelled'])('preserves the only backup on %s recovery', async (mode) => {
    const original = JSON.stringify([book]);
    await service.writeFile('library.json.bak', 'Books', original);
    const write = nodeFileSystem.writeFile.bind(nodeFileSystem);
    let cancelled = false;
    const fault = vi
      .spyOn(nodeFileSystem, 'writeFile')
      .mockImplementation(async (file, base, data) => {
        if (file === 'library.json' && mode === 'failed') throw new Error('restore failed');
        await write(file, base, data);
        cancelled = mode === 'cancelled';
      });
    try {
      await expect(
        service.saveLibraryBooks([{ ...book, title: 'Edited' }], {
          assertCurrent: () => {
            if (cancelled) throw new Error('restore cancelled');
          },
        }),
      ).rejects.toThrow(`restore ${mode}`);
      expect(fault.mock.calls.map(([file]) => file)).toEqual(['library.json']);
      expect(await service.readFile('library.json.bak', 'Books', 'text')).toBe(original);
    } finally {
      fault.mockRestore();
    }
  });

  it('creates both indexes on the first incremental save to an empty library', async () => {
    await service.saveLibraryBooks([book], { changedHashes: new Set([book.hash]) });
    for (const path of ['library.json', 'library.json.bak']) {
      expect(JSON.parse(String(await service.readFile(path, 'Books', 'text')))).toEqual([book]);
    }
    expect(await service.loadLibraryBooks()).toMatchObject([book]);
  });

  fsTests(() => service);
  libraryTests(() => service);
  bookTests(() => service, getBookFile);
});
