import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useInboxDrainer } from '@/hooks/useInboxDrainer';
import { importBook } from '@/services/bookService';
import { clearCustomServerConfig, saveCustomServerConfig } from '@/services/customServerConfig';
import { drainInbox } from '@/services/send/inboxDrainer';
import { transferManager } from '@/services/transferManager';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import type { DBSendInboxItem } from '@/types/sendRecords';
import type { AppService, FileSystem } from '@/types/system';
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
vi.mock('@/store/settingsStore', () => ({ useSettingsStore: () => ({ settings: {} }) }));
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
      await pause('read config');
      return files.get(path);
    },
    writeFile: async (path: string, _base: string, value: unknown) => files.set(path, value),
    removeDir: async (path: string) => {
      events.push(`remove ${path}`);
      for (const key of files.keys()) if (key.startsWith(`${path}/`)) files.delete(key);
    },
  } as unknown as FileSystem;
  const saveLibraryBooks = vi.fn(async (_books: Book[]) => {
    if (pauseAt === 'save error') throw new Error('disk full');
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
  const pending = importItem(new File(['new bytes'], 'book.epub'), {
    subject_tag: 'from-a',
  } as DBSendInboxItem);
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
  return { pending, switchServer, files, events, saveLibraryBooks };
}

it('does not publish an inbox import if the server switches during the initial library load', async () => {
  useLibraryStore.getState().setLibrary([]);
  useLibraryStore.setState({ libraryLoaded: false });
  const { switchServer, files, saveLibraryBooks } = startImport('load library');
  await switchServer();
  expect(useLibraryStore.getState().getBookByHash('new-hash')).toBeUndefined();
  expect(files.size).toBe(2);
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
  if (phase === 'open') expect(files.size).toBe(2);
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
  expect(saveLibraryBooks).toHaveBeenCalledWith(state.library, { requirePersisted: true });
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
