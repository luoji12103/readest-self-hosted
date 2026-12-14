import { installLocks, removeLocks } from '../helpers/libraryLocks';
import { createElement } from 'react';
import SendPage from '@/app/send/page';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useInboxDrainer } from '@/hooks/useInboxDrainer';
import { useBooksSync } from '@/app/library/hooks/useBooksSync';
import { ingestFile } from '@/services/ingestService';
import { loadLibraryBooks, saveLibraryBooks as persist } from '@/services/libraryService';
import { importBook, saveBookConfig } from '@/services/bookService';
import { clearCustomServerConfig, saveCustomServerConfig } from '@/services/customServerConfig';
import { drainInbox } from '@/services/send/inboxDrainer';
import { transferManager } from '@/services/transferManager';
import { useLibraryStore } from '@/store/libraryStore';
import type { SystemSettings } from '@/types/settings';
import type { Book, BookConfig } from '@/types/book';
import type { DBSendInboxItem } from '@/types/sendRecords';
import type { AppService, FileSystem, SaveLibraryBooksOptions } from '@/types/system';
import { getMetadataHash } from '@/utils/book';

const hashFile = vi.hoisted(() => vi.fn(async () => 'new-hash'));
const open = vi.hoisted(() => vi.fn());
vi.mock('@/libs/document', () => ({
  EXTS: { EPUB: 'epub' },
  DocumentLoader: class {
    open = open;
  },
}));
vi.mock('@/utils/md5', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/md5')>()),
  partialMD5: hashFile,
}));
vi.mock('@/utils/txt', () => ({ TxtToEpubConverter: vi.fn() }));
vi.mock('@/services/transferManager', () => ({ transferManager: { queueUpload: vi.fn() } }));
vi.mock('@/services/send/inboxDrainer', () => ({
  DEFAULT_MAX_ITEMS_PER_PASS: 5,
  drainInbox: vi.fn(async () => ({ processed: 0, failed: 0 })),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService, envConfig: { getAppService: async () => appService } }),
}));
const syncState = vi.hoisted(() => ({
  syncedBooks: null as Book[] | null,
  useSyncInited: true,
  lastSyncedAtBooks: 0,
  syncBooks: vi.fn(async () => 0),
}));
vi.mock('@/hooks/useSync', () => ({ useSync: () => syncState }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));
vi.mock('@/services/sync/file/runLibrarySync', () => ({ runFileLibrarySyncPass: vi.fn() }));
vi.mock('@/store/settingsStore', () => {
  const getState = () => ({ settings: {} });
  return { useSettingsStore: Object.assign(getState, { getState }) };
});
vi.mock('@/services/send/devicePrefs', () => ({ isInboxDrainEnabled: () => true }));
vi.mock('@/services/send/conversion/conversionWorker', () => ({
  convertFileIfNeeded: async (file: File) => file,
}));
vi.mock('@/utils/fetch', () => ({ fetchWithAuth: vi.fn() }));

let appService: Partial<AppService>;
const metadata = { title: 'Same Book', author: 'Test', identifier: 'books:1', language: 'en' };
const oldBook: Book = {
  hash: 'oldhash',
  format: 'EPUB',
  title: metadata.title,
  author: metadata.author,
  metaHash: getMetadataHash(metadata),
  createdAt: 1,
  updatedAt: 1,
  downloadedAt: 1,
};
const oldConfig = JSON.stringify({ location: 'page-42', booknotes: [{ id: '1', cfi: 'abc' }] });

beforeEach(() => {
  installLocks();
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  saveCustomServerConfig({
    serverBaseUrl: 'https://a.example.test',
    apiBaseUrl: 'https://a.example.test',
    fetchedAt: 1,
  });
  useLibraryStore.getState().setLibrary([{ ...oldBook }]);
});

afterEach(() => {
  cleanup();
  syncState.syncedBooks = null;
  clearCustomServerConfig();
  useLibraryStore.getState().setLibrary([]);
  removeLocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function startImport(pauseAt?: string) {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pause = async (phase: string) => {
    if (phase !== pauseAt) return;
    started.resolve();
    pauseAt = undefined;
    await resume.promise;
  };
  open.mockImplementation(async () => {
    await pause('open');
    return {
      book: {
        metadata: { ...metadata },
        getCover: async () => {
          await pause('cover');
          return null;
        },
        destroy: () => pause('destroy'),
      },
      format: 'EPUB',
    };
  });
  const files = new Map<string, unknown>([
    ['library.json', JSON.stringify([oldBook])],
    ['oldhash/Same Book.epub', 'previous'],
    ['oldhash/config.json', oldConfig],
  ]);
  const events: string[] = [];
  const fs = {
    createDir: async () => {},
    exists: async (path: string) => {
      if (path === 'oldhash') await pause('cleanup');
      return files.has(path) || path === 'oldhash';
    },
    readFile: async (path: string) => {
      const data = files.get(path);
      await pause(path === 'library.json' ? 'read index' : 'read config');
      return data;
    },
    writeFile: async (path: string, _base: string, value: unknown) => {
      await pause(`write ${path}`);
      files.set(path, value);
    },
    removeDir: async (path: string) => {
      events.push(`remove ${path}`);
      for (const key of files.keys()) if (key.startsWith(`${path}/`)) files.delete(key);
    },
  } as unknown as FileSystem;
  const saveLibraryBooks = vi.fn(async (books: Book[], options?: SaveLibraryBooksOptions) => {
    if (pauseAt === 'save error') throw new Error('disk full');
    await persist(fs, books, options);
    await pause('save');
    events.push('saved');
  });
  appService = {
    osPlatform: 'linux',
    saveLibraryBooks,
    loadLibraryBooks: async () => {
      await pause('load library');
      return [{ ...oldBook }];
    },
    importBook: (file, books, options) =>
      importBook(fs, file, books, {
        ...options,
        saveBookConfig: async () => {},
        generateCoverImageUrl: async () => '',
      }),
  };
  const hook = renderHook(() => useInboxDrainer());
  const { importItem } = vi.mocked(drainInbox).mock.calls[0]![0];
  hook.unmount();
  const pending =
    pauseAt === 'manual'
      ? Promise.resolve()
      : pause('before import').then(() =>
          importItem(new File(['new bytes'], 'book.epub'), {
            subject_tag: 'from-a',
          } as DBSendInboxItem),
        );
  const switchServer = async () => {
    await started.promise;
    saveCustomServerConfig({
      serverBaseUrl: 'https://b.example.test',
      apiBaseUrl: 'https://b.example.test',
      fetchedAt: 1,
    });
    resume.resolve();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  };
  return { pending, switchServer, files, events, saveLibraryBooks, started, resume, fs };
}

it('does not publish an inbox import if the server switches during the initial library load', async () => {
  useLibraryStore.getState().setLibrary([]);
  useLibraryStore.setState({ libraryLoaded: false });
  const { switchServer, files, saveLibraryBooks } = startImport('load library');
  await switchServer();
  expect(useLibraryStore.getState().getBookByHash('new-hash')).toBeUndefined();
  expect(files.size).toBe(3);
  expect(saveLibraryBooks).not.toHaveBeenCalled();
});

it.each([
  'open',
  'read config',
  'destroy',
])('keeps the old book and index when switching during %s', async (phase) => {
  const { switchServer, files, events, saveLibraryBooks } = startImport(phase);
  await switchServer();
  expect(events).toEqual([]);
  expect(files.get('oldhash/Same Book.epub')).toBe('previous');
  expect(files.get('oldhash/config.json')).toBe(oldConfig);
  if (phase === 'open') expect(files.size).toBe(3);
  if (phase === 'read config') expect(files.has('new-hash/config.json')).toBe(false);
  const state = useLibraryStore.getState();
  expect(state.library).toEqual([oldBook]);
  expect(state.visibleLibrary).toEqual([oldBook]);
  expect(state.getBookByHash('oldhash')).toEqual(oldBook);
  expect(state.hashIndex.has('new-hash')).toBe(false);
  expect(saveLibraryBooks).not.toHaveBeenCalled();
  expect(transferManager.queueUpload).not.toHaveBeenCalled();
});

it('saves the replacement, tag and tombstone before removing the old directory', async () => {
  const { pending, events, files, saveLibraryBooks } = startImport();
  await pending;
  expect(events).toEqual(['saved', 'remove oldhash']);
  const state = useLibraryStore.getState();
  expect(state.getBookByHash('oldhash')?.deletedAt).toBeTruthy();
  expect(state.visibleLibrary).toEqual([state.getBookByHash('new-hash')]);
  expect(state.visibleLibrary[0]?.tags).toEqual(['from-a']);
  expect(saveLibraryBooks).toHaveBeenCalledWith(
    [state.getBookByHash('new-hash'), state.getBookByHash('oldhash')],
    {
      requirePersisted: true,
      assertCurrent: expect.any(Function),
      original: new Map([['oldhash', oldBook]]),
    },
  );
  expect(JSON.parse(String(files.get('new-hash/config.json')))).toMatchObject(
    JSON.parse(oldConfig),
  );
  expect(transferManager.queueUpload).toHaveBeenCalledOnce();
});

it.each(['save', 'cleanup'])('keeps the old directory when switching during %s', async (phase) => {
  const { switchServer, events, files } = startImport(phase);
  await switchServer();
  expect(events).toEqual(['saved']);
  expect(files.get('oldhash/config.json')).toBe(oldConfig);
  expect(useLibraryStore.getState().getBookByHash('new-hash')?.hash).toBe('new-hash');
});

it('keeps the old directory if the new index could not be saved', async () => {
  const { pending, events, files } = startImport('save error');
  await expect(pending).rejects.toThrow('disk full');
  expect(events).toEqual([]);
  expect(files.get('oldhash/config.json')).toBe(oldConfig);
});

const visibleHashes = () =>
  useLibraryStore
    .getState()
    .visibleLibrary.map((book) => book.hash)
    .sort();
const diskHashes = (files: Map<string, unknown>) =>
  (JSON.parse(String(files.get('library.json'))) as Book[])
    .filter((book) => !book.deletedAt)
    .map((book) => book.hash)
    .sort();

it('does not publish a replacement if the main index write fails', async () => {
  const { files, pending, fs } = startImport();
  const write = fs.writeFile;
  fs.writeFile = async (path, base, data) => {
    if (path === 'library.json') throw new Error('disk full');
    await write(path, base, data);
  };
  await expect(pending).rejects.toThrow('disk full');
  expect(diskHashes(files)).toEqual(['oldhash']);
  expect(visibleHashes()).toEqual(diskHashes(files));
  expect(useLibraryStore.getState().hashIndex.has('new-hash')).toBe(false);
  expect(transferManager.queueUpload).not.toHaveBeenCalled();
});

it('retains a newer note saved by the reader after the config was copied', async () => {
  const { files, pending, started, resume, fs } = startImport('write library.json');
  await started.promise;
  const latest = {
    ...JSON.parse(oldConfig),
    booknotes: [
      { id: '1', cfi: 'abc' },
      { id: '2', cfi: 'new' },
    ],
  };
  await saveBookConfig(fs, oldBook, latest);
  const saved = files.get('oldhash/config.json');
  expect(JSON.parse(String(saved)).booknotes).toHaveLength(2);
  resume.resolve();
  await pending;
  expect(files.get('oldhash/config.json')).toBe(saved);
  expect(files.has('oldhash/Same Book.epub')).toBe(true);
  expect(diskHashes(files)).toEqual(['new-hash']);
});

it.each([
  'read index',
  'write library.json.bak',
])('does not overwrite the new server when interrupted during %s', async (phase) => {
  const { files, pending, started, resume, events, saveLibraryBooks } = startImport(phase);
  await started.promise;
  const url = 'https://b.example.test';
  saveCustomServerConfig({ serverBaseUrl: url, apiBaseUrl: url, fetchedAt: 1 });
  const added = {
    ...oldBook,
    hash: 'local-added-on-b',
    metaHash: 'different',
    title: 'Another book',
  };
  const second = useLibraryStore
    .getState()
    .updateBooks({ getAppService: async () => appService as AppService }, [added]);
  await waitFor(() => expect(saveLibraryBooks).toHaveBeenCalledTimes(2));
  resume.resolve();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await second;
  expect(events).toEqual(['saved']);
  expect(diskHashes(files)).toEqual(['local-added-on-b', 'oldhash']);
  expect(visibleHashes()).toEqual(diskHashes(files));
  expect(files.get('oldhash/config.json')).toBe(oldConfig);
});

it('keeps the inbox replacement committed while unrelated cloud covers are downloading', async () => {
  const { files, pending, started, resume } = startImport('before import');
  await started.promise;
  const blocked = Promise.withResolvers<void>();
  appService.downloadBookCovers = vi.fn(() => blocked.promise);
  appService.generateCoverImageUrl = async () => '';
  syncState.syncedBooks = [
    { ...oldBook, hash: 'cloud', metaHash: 'unrelated', uploadedAt: 2, title: 'Unrelated' },
  ];
  renderHook(() => useBooksSync());
  await waitFor(() => expect(appService.downloadBookCovers).toHaveBeenCalledOnce());
  await act(async () => {
    resume.resolve();
    await pending;
  });
  expect(files.has('oldhash/Same Book.epub')).toBe(false);
  expect(diskHashes(files)).toEqual(['new-hash']);
  await act(async () => {
    blocked.resolve();
    await blocked.promise;
  });
  await waitFor(() => expect(useLibraryStore.getState().isSyncing).toBe(false));
  expect(diskHashes(files)).toEqual(['cloud', 'new-hash']);
  expect(visibleHashes()).toEqual(diskHashes(files));
  expect(useLibraryStore.getState().getBookByHash('oldhash')?.deletedAt).toBeTruthy();
});

it('does not retire a newer source row saved by another window', async () => {
  const { files, pending, started, resume } = startImport('destroy');
  await started.promise;
  const newer = { ...oldBook, title: 'Changed in reader', updatedAt: 100 };
  files.set('library.json', JSON.stringify([newer]));
  resume.resolve();
  await expect(pending).rejects.toThrow('Library changed');
  expect(JSON.parse(String(files.get('library.json')))).toEqual([newer]);
  expect(files.get('oldhash/config.json')).toBe(oldConfig);
  expect(transferManager.queueUpload).not.toHaveBeenCalled();
});

it('serializes successful saves without replaying unrelated rows from the old shelf', async () => {
  const { files, pending, started, resume, saveLibraryBooks } = startImport('write library.json');
  await started.promise;
  const added = { ...oldBook, hash: 'another', metaHash: 'different' };
  const second = useLibraryStore
    .getState()
    .updateBooks({ getAppService: async () => appService as AppService }, [added]);
  await waitFor(() => expect(saveLibraryBooks).toHaveBeenCalledTimes(2));
  resume.resolve();
  await Promise.all([pending, second]);
  expect(diskHashes(files)).toEqual(['another', 'new-hash']);
  expect(visibleHashes()).toEqual(diskHashes(files));
  expect(files.has('oldhash/Same Book.epub')).toBe(false);
});

const reloadHashes = async (fs: FileSystem) =>
  (await loadLibraryBooks(fs, async () => ''))
    .filter((book) => !book.deletedAt)
    .map((book) => book.hash)
    .sort();

it.each([
  false,
  true,
])('only reports a cold /send reimport after restoring the observed deletion (conflict: %s)', async (conflict) => {
  const { files, fs } = startImport('manual');
  const deleted = { ...oldBook, hash: 'new-hash', updatedAt: 100, deletedAt: 100 };
  files.set('library.json', JSON.stringify([deleted]));
  useLibraryStore.getState().setLibrary([]);
  useLibraryStore.setState({ libraryLoaded: false });
  appService.loadLibraryBooks = async () => {
    const snapshot = await loadLibraryBooks(fs, async () => '');
    if (conflict) {
      files.set('library.json', JSON.stringify([{ ...deleted, updatedAt: 200, deletedAt: 200 }]));
    }
    return snapshot;
  };
  const page = render(createElement(SendPage));
  fireEvent.drop(page.getByRole('button', { name: /Drop a book/ }), {
    dataTransfer: { files: [new File(['new bytes'], 'book.epub')] },
  });
  await waitFor(() => expect(page.queryByText('Working…')).toBeNull());
  const success = page.queryByText('Added to your library. It will sync to your other devices.');
  if (conflict) {
    expect(success).toBeNull();
    expect(page.getByText(/Library changed/)).toBeTruthy();
    expect(transferManager.queueUpload).not.toHaveBeenCalled();
    expect(visibleHashes()).toEqual([]);
    expect(await reloadHashes(fs)).toEqual([]);
  } else {
    expect(success).toBeTruthy();
    expect(transferManager.queueUpload).toHaveBeenCalledOnce();
    expect(visibleHashes()).toEqual(['new-hash']);
    expect(await reloadHashes(fs)).toEqual(['new-hash']);
  }
});

async function importFromSend() {
  const book = await ingestFile(
    {
      file: new File(['new bytes'], 'book.epub'),
      books: useLibraryStore.getState().library,
      forceUpload: true,
    },
    { appService: appService as AppService, settings: {} as SystemSettings, isLoggedIn: true },
  );
  expect(book).toBeTruthy();
  await useLibraryStore
    .getState()
    .updateBooks({ getAppService: async () => appService as AppService }, [book!]);
}

it.each([
  false,
  true,
])('persists all retirements when /send returns just the survivor (exact match: %s)', async (exact) => {
  const { fs, files } = startImport('manual');
  const other = { ...oldBook, hash: 'duplicate' };
  const books = [{ ...oldBook }, other];
  if (exact) books.unshift({ ...oldBook, hash: 'new-hash' });
  files.set('library.json', JSON.stringify(books));
  useLibraryStore.getState().setLibrary(books);
  await importFromSend();
  expect(visibleHashes()).toEqual(['new-hash']);
  expect(await reloadHashes(fs)).toEqual(['new-hash']);
  expect(files.has('oldhash/Same Book.epub')).toBe(false);
});

it.each([
  'inbox',
  'send',
])('restores an explicitly reimported edition even if the deletion clock is ahead (%s)', async (source) => {
  const stamp = Date.now() + 60_000;
  const retired = { ...oldBook, hash: 'new-hash', deletedAt: stamp, updatedAt: stamp };
  useLibraryStore.getState().setLibrary([retired, { ...oldBook }]);
  const { files, fs, pending } = startImport(source === 'send' ? 'manual' : undefined);
  files.set('library.json', JSON.stringify([retired, oldBook]));
  if (source === 'send') await importFromSend();
  await pending;
  expect(visibleHashes()).toEqual(['new-hash']);
  expect(await reloadHashes(fs)).toEqual(['new-hash']);
  expect(transferManager.queueUpload).toHaveBeenCalledOnce();
});

it('rejects the whole inbox replacement if the retired edition vanished during import', async () => {
  const retired = { ...oldBook, hash: 'new-hash', deletedAt: 2 };
  useLibraryStore.getState().setLibrary([retired, { ...oldBook }]);
  const { files, pending, started, resume } = startImport('destroy');
  files.set('library.json', JSON.stringify([retired, oldBook]));
  await started.promise;
  files.set('library.json', JSON.stringify([oldBook]));
  resume.resolve();
  await expect(pending).rejects.toThrow('Library changed');
  expect(diskHashes(files)).toEqual(['oldhash']);
  expect(visibleHashes()).toEqual(['oldhash']);
  expect(files.get('oldhash/config.json')).toBe(oldConfig);
  expect(transferManager.queueUpload).not.toHaveBeenCalled();
});

it('never recovers an aborted first import from the backup on restart', async () => {
  useLibraryStore.getState().setLibrary([]);
  const { files, fs, switchServer } = startImport('write library.json.bak');
  files.clear();
  await switchServer();
  expect(visibleHashes()).toEqual([]);
  expect(files.has('library.json')).toBe(false);
  expect(await reloadHashes(fs)).toEqual([]);
  expect(transferManager.queueUpload).not.toHaveBeenCalled();
});

const lateConfig: BookConfig = {
  ...JSON.parse(oldConfig),
  progress: [43, 90],
  booknotes: [
    { id: '1', cfi: 'abc' },
    { id: '2', cfi: 'new' },
  ],
};

it('does not revive the old edition when a second reader flushes newer progress after retirement', async () => {
  const { files, fs, pending, started, resume } = startImport('write library.json');
  await started.promise;
  vi.resetModules();
  const { useLibraryStore: readerShelf } = await import('@/store/libraryStore');
  const { useBookDataStore, flushPendingLibrarySave } = await import('@/store/bookDataStore');
  const reader = await import('@/services/bookService');
  const shelf = await import('@/services/libraryService');
  const service: Partial<AppService> = {
    saveBookConfig: (book, config) => reader.saveBookConfig(fs, book, config),
    saveLibraryBooks: (rows, options) => shelf.saveLibraryBooks(fs, rows, options),
  };
  readerShelf.getState().setLibrary([{ ...oldBook }]);
  useBookDataStore.setState({
    booksData: {
      oldhash: {
        id: 'oldhash',
        book: oldBook,
        config: JSON.parse(oldConfig),
        file: null,
        bookDoc: null,
        isFixedLayout: false,
      },
    },
  });
  await useBookDataStore
    .getState()
    .saveConfig(
      { getAppService: async () => service as AppService },
      'oldhash-1',
      lateConfig,
      {} as SystemSettings,
    );
  resume.resolve();
  await pending;
  expect(diskHashes(files)).toEqual(['new-hash']);
  await flushPendingLibrarySave();
  expect(await reloadHashes(fs)).toEqual(['new-hash']);
  expect(JSON.parse(String(files.get('oldhash/config.json'))).booknotes).toEqual(
    lateConfig.booknotes,
  );
});

it('can reimport the first edition again before a folder checkpoint', async () => {
  const { fs } = startImport('manual');
  const books = useLibraryStore.getState().library;
  const deps = {
    appService: appService as AppService,
    settings: {} as SystemSettings,
    isLoggedIn: false,
  };
  for (const hash of ['new-hash', 'oldhash']) {
    hashFile.mockResolvedValueOnce(hash);
    await ingestFile({ file: new File([hash], 'book.epub'), books }, deps);
  }
  await persist(fs, books);
  expect(await reloadHashes(fs)).toEqual(['oldhash']);
});

it.each([
  'unseen',
  'removed',
  'edited',
])('rejects a required sync write when the tombstone was %s', async (cause) => {
  const { fs, files } = startImport('manual');
  const retired = { ...oldBook, deletedAt: 100, updatedAt: 100 };
  const original = cause === 'removed' ? [] : [retired];
  files.set('library.json', JSON.stringify(original));
  const restored =
    cause === 'unseen' ? undefined : new Map([[oldBook.hash, { ...retired, updatedAt: 99 }]]);
  await expect(
    persist(fs, [{ ...oldBook, updatedAt: 101 }], { requirePersisted: true, restored }),
  ).rejects.toThrow('Library changed');
  expect(JSON.parse(String(files.get('library.json')))).toEqual(original);
});

it('merges a note saved on the surviving edition while its cover was loading', async () => {
  const survivor = { ...oldBook, hash: 'new-hash' };
  const books = [survivor, { ...oldBook }];
  useLibraryStore.getState().setLibrary(books);
  const { files, fs, pending, started, resume } = startImport('cover');
  files.set('library.json', JSON.stringify(books));
  files.set('new-hash/config.json', oldConfig);
  files.set('new-hash/Same Book.epub', 'new bytes');
  await started.promise;
  await saveBookConfig(fs, survivor, lateConfig);
  const readNotes = () => JSON.parse(String(files.get('new-hash/config.json'))).booknotes;
  expect(readNotes()).toEqual(lateConfig.booknotes);
  resume.resolve();
  await pending;
  expect(readNotes()).toEqual(lateConfig.booknotes);
  expect(diskHashes(files)).toEqual(['new-hash']);
});

it('retains the source if a second window can save after the final read without Web Locks', async () => {
  removeLocks();
  const { files, fs, pending, started, resume, events } = startImport('write library.json');
  await started.promise;
  vi.resetModules();
  const reader = await import('@/services/bookService');
  const read = fs.readFile;
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fs.readFile = async (path, base, mode) => {
    const value = await read(path, base, mode);
    if (path === 'oldhash/config.json') {
      paused.resolve();
      await release.promise;
    }
    return value;
  };
  resume.resolve();
  // The conservative path skips the final read entirely.
  await Promise.race([pending, paused.promise]);
  await reader.saveBookConfig(fs, oldBook, lateConfig);
  release.resolve();
  await pending;
  expect(events).toEqual(['saved']);
  expect(files.get('oldhash/Same Book.epub')).toBe('previous');
  expect(JSON.parse(String(files.get('oldhash/config.json'))).booknotes).toEqual(
    lateConfig.booknotes,
  );
});

it('keeps ordinary import sources too when there is no cross-window lock', async () => {
  removeLocks();
  const { files, events } = startImport('manual');
  await importFromSend();
  expect(events).toEqual(['saved']);
  expect(files.get('oldhash/Same Book.epub')).toBe('previous');
  expect(diskHashes(files)).toEqual(['new-hash']);
});

it('serializes a second window save behind the final migration write', async () => {
  const blocked = Promise.withResolvers<void>();
  installLocks(blocked.resolve);
  const { files, fs, pending, started, resume } = startImport('write new-hash/config.json');
  await started.promise;
  vi.resetModules();
  const reader = await import('@/services/bookService');
  const saving = reader.saveBookConfig(fs, { ...oldBook, hash: 'new-hash' }, lateConfig);
  await Promise.race([blocked.promise, saving]);
  resume.resolve();
  await Promise.all([pending, saving]);
  expect(JSON.parse(String(files.get('new-hash/config.json'))).booknotes).toEqual(
    lateConfig.booknotes,
  );
});
