import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useInboxDrainer } from '@/hooks/useInboxDrainer';
import { useBooksSync } from '@/app/library/hooks/useBooksSync';
import { saveLibraryBooks as persist } from '@/services/libraryService';
import { importBook, saveBookConfig } from '@/services/bookService';
import { clearCustomServerConfig, saveCustomServerConfig } from '@/services/customServerConfig';
import { drainInbox } from '@/services/send/inboxDrainer';
import { transferManager } from '@/services/transferManager';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import type { DBSendInboxItem } from '@/types/sendRecords';
import type { AppService, FileSystem, SaveLibraryBooksOptions } from '@/types/system';
import { getMetadataHash } from '@/utils/book';

const open = vi.hoisted(() => vi.fn());
vi.mock('@/libs/document', () => ({
  EXTS: { EPUB: 'epub' },
  DocumentLoader: class {
    open = open;
  },
}));
vi.mock('@/utils/md5', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/md5')>()),
  partialMD5: async () => 'new-hash',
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
vi.mock('@/services/send/conversion/conversionWorker', () => ({}));
vi.mock('@/utils/fetch', () => ({ fetchWithAuth: vi.fn() }));

let appService: Partial<AppService>;
const metadata = { title: 'Same Book', author: 'Test', identifier: 'books:1', language: 'en' };
const oldBook: Book = {
  hash: 'old-hash',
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
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function startImport(pauseAt?: string) {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pause = async (phase: string) => {
    if (phase !== pauseAt) return;
    started.resolve();
    await resume.promise;
  };
  open.mockImplementation(async () => {
    await pause('open');
    return {
      book: {
        metadata: { ...metadata },
        getCover: async () => null,
        destroy: () => pause('destroy'),
      },
      format: 'EPUB',
    };
  });
  const files = new Map<string, unknown>([
    ['library.json', JSON.stringify([oldBook])],
    ['old-hash/Same Book.epub', 'previous'],
    ['old-hash/config.json', oldConfig],
  ]);
  const events: string[] = [];
  const fs = {
    createDir: async () => {},
    exists: async (path: string) => {
      if (path === 'old-hash') await pause('cleanup');
      return files.has(path) || path === 'old-hash';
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
  const pending = pause('before import').then(() =>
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
  expect(files.get('old-hash/Same Book.epub')).toBe('previous');
  expect(files.get('old-hash/config.json')).toBe(oldConfig);
  if (phase === 'open') expect(files.size).toBe(3);
  if (phase === 'read config') expect(files.has('new-hash/config.json')).toBe(false);
  const state = useLibraryStore.getState();
  expect(state.library).toEqual([oldBook]);
  expect(state.visibleLibrary).toEqual([oldBook]);
  expect(state.getBookByHash('old-hash')).toEqual(oldBook);
  expect(state.hashIndex.has('new-hash')).toBe(false);
  expect(saveLibraryBooks).not.toHaveBeenCalled();
  expect(transferManager.queueUpload).not.toHaveBeenCalled();
});

it('saves the replacement, tag and tombstone before removing the old directory', async () => {
  const { pending, events, files, saveLibraryBooks } = startImport();
  await pending;
  expect(events).toEqual(['saved', 'remove old-hash']);
  const state = useLibraryStore.getState();
  expect(state.getBookByHash('old-hash')?.deletedAt).toBeTruthy();
  expect(state.visibleLibrary).toEqual([state.getBookByHash('new-hash')]);
  expect(state.visibleLibrary[0]?.tags).toEqual(['from-a']);
  expect(saveLibraryBooks).toHaveBeenCalledWith(
    [state.getBookByHash('new-hash'), state.getBookByHash('old-hash')],
    {
      requirePersisted: true,
      assertCurrent: expect.any(Function),
      original: new Map([['old-hash', oldBook]]),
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
  expect(files.get('old-hash/config.json')).toBe(oldConfig);
  expect(useLibraryStore.getState().getBookByHash('new-hash')?.hash).toBe('new-hash');
});

it('keeps the old directory if the new index could not be saved', async () => {
  const { pending, events, files } = startImport('save error');
  await expect(pending).rejects.toThrow('disk full');
  expect(events).toEqual([]);
  expect(files.get('old-hash/config.json')).toBe(oldConfig);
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
  expect(diskHashes(files)).toEqual(['old-hash']);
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
  const saved = files.get('old-hash/config.json');
  expect(JSON.parse(String(saved)).booknotes).toHaveLength(2);
  resume.resolve();
  await pending;
  expect(files.get('old-hash/config.json')).toBe(saved);
  expect(files.has('old-hash/Same Book.epub')).toBe(true);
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
  expect(diskHashes(files)).toEqual(['local-added-on-b', 'old-hash']);
  expect(visibleHashes()).toEqual(diskHashes(files));
  expect(files.get('old-hash/config.json')).toBe(oldConfig);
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
  expect(files.has('old-hash/Same Book.epub')).toBe(false);
  expect(diskHashes(files)).toEqual(['new-hash']);
  await act(async () => {
    blocked.resolve();
    await blocked.promise;
  });
  await waitFor(() => expect(useLibraryStore.getState().isSyncing).toBe(false));
  expect(diskHashes(files)).toEqual(['cloud', 'new-hash']);
  expect(visibleHashes()).toEqual(diskHashes(files));
  expect(useLibraryStore.getState().getBookByHash('old-hash')?.deletedAt).toBeTruthy();
});

it('does not retire a newer source row saved by another window', async () => {
  const { files, pending, started, resume } = startImport('destroy');
  await started.promise;
  const newer = { ...oldBook, title: 'Changed in reader', updatedAt: 100 };
  files.set('library.json', JSON.stringify([newer]));
  resume.resolve();
  await expect(pending).rejects.toThrow('Library changed');
  expect(JSON.parse(String(files.get('library.json')))).toEqual([newer]);
  expect(files.get('old-hash/config.json')).toBe(oldConfig);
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
  expect(files.has('old-hash/Same Book.epub')).toBe(false);
});
