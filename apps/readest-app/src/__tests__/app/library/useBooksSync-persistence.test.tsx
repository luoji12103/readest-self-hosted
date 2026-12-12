import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useBooksSync } from '@/app/library/hooks/useBooksSync';
import { saveLibraryBooks } from '@/services/libraryService';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import type { FileSystem, SaveLibraryBooksOptions } from '@/types/system';

const local: Book = {
  hash: 'local',
  format: 'EPUB',
  title: 'Book',
  author: 'Author',
  createdAt: 1,
  updatedAt: 1,
  syncedAt: 1,
  coverDownloadedAt: 1,
};
const rows = Array.from({ length: 11 }, (_, i) => ({
  book_hash: `cloud-${i}`,
  format: 'EPUB',
  title: 'Cloud',
  author: 'Author',
  created_at: new Date(1).toISOString(),
  uploaded_at: new Date(2).toISOString(),
  updated_at: new Date(i + 3).toISOString(),
  synced_at: new Date(10000 + i).toISOString(),
}));
const pullChanges = vi.fn(async (since: number) => ({
  books: rows.filter((row) => Date.parse(row.synced_at) >= since),
}));
const syncClient = { pullChanges, pushChanges: vi.fn(async () => ({ books: null })) };
const files = new Map<string, string>();
const writeIndex = vi.fn(async (_data: string) => {});
const fs = {
  readFile: async (path: string) => files.get(path),
  writeFile: async (path: string, _base: string, data: string) => {
    if (path === 'library.json') await writeIndex(data);
    files.set(path, data);
  },
} as unknown as FileSystem;
const appService = {
  saveLibraryBooks: (books: Book[], options: SaveLibraryBooksOptions) =>
    saveLibraryBooks(fs, books, options),
  downloadBookCovers: vi.fn(async () => {}),
  generateCoverImageUrl: async () => '',
};
const envConfig = { getAppService: async () => appService };
const auth = { user: { id: 'test' } };
const translate = (text: string) => text;
const savedCursors: number[] = [];
const settingsStore = {
  settings: { version: 1, lastSyncedAtBooks: 0 },
  setSettings: (settings: { version: number; lastSyncedAtBooks: number }) => {
    settingsStore.settings = settings;
  },
  saveSettings: async (_env: unknown, settings: { lastSyncedAtBooks: number }) => {
    savedCursors.push(settings.lastSyncedAtBooks);
  },
};
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService, envConfig }) }));
vi.mock('@/context/SyncContext', () => ({ useSyncContext: () => ({ syncClient }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => translate }));
vi.mock('@/services/sync/cloudSyncProvider', () => ({
  isReadestCloudEnabled: () => true,
  getActiveFileSyncBackends: () => [],
}));
vi.mock('@/services/sync/file/runLibrarySync', () => ({ runFileLibrarySyncPass: vi.fn() }));
vi.mock('@/services/sync/syncCategories', () => ({ isSyncCategoryEnabled: () => true }));
vi.mock('@/store/settingsStore', () => {
  const getState = () => settingsStore;
  return { useSettingsStore: Object.assign(getState, { getState }) };
});

const diskHashes = () =>
  (JSON.parse(files.get('library.json')!) as Book[]).map((b) => b.hash).sort();
const liveHashes = () =>
  useLibraryStore
    .getState()
    .visibleLibrary.map((b) => b.hash)
    .sort();
const expectedHashes = [local.hash, ...rows.map((r) => r.book_hash)].sort();

beforeEach(() => {
  files.set('library.json', JSON.stringify([local]));
  useLibraryStore.getState().setLibrary([{ ...local }]);
  settingsStore.settings = { version: 1, lastSyncedAtBooks: 0 };
});
afterEach(() => {
  cleanup();
  savedCursors.length = 0;
  files.clear();
  vi.resetAllMocks();
});

it('recovers a failed first index write and persists the remaining synced batch', async () => {
  writeIndex.mockRejectedValueOnce(new Error('one-off disk failure'));
  renderHook(() => useBooksSync());
  await waitFor(() => expect(writeIndex).toHaveBeenCalled());
  await waitFor(() => expect(useLibraryStore.getState().isSyncing).toBe(false));
  expect({
    live: liveHashes().length,
    disk: diskHashes().length,
    downloads: appService.downloadBookCovers.mock.calls.length,
  }).toEqual({ live: 12, disk: 12, downloads: 2 });
  expect(liveHashes()).toEqual(expectedHashes);
  expect(diskHashes()).toEqual(expectedHashes);
  expect(settingsStore.settings.lastSyncedAtBooks).toBe(10010);
});

it('leaves failed rows off the shelf and retries only those rows on the next incremental pull', async () => {
  writeIndex.mockImplementation(async (data) => {
    if (data.includes('cloud-0')) throw new Error('cannot save first batch');
  });
  const { result } = renderHook(() => useBooksSync());
  await waitFor(() => expect(writeIndex).toHaveBeenCalled());
  await waitFor(() => expect(useLibraryStore.getState().isSyncing).toBe(false));
  expect(settingsStore.settings.lastSyncedAtBooks).toBe(0);
  expect(liveHashes()).toEqual(['cloud-10', 'local']);
  expect(diskHashes()).toEqual(liveHashes());
  expect(savedCursors).not.toContain(10010);
  const latest = useLibraryStore
    .getState()
    .library.map((book) =>
      book.hash === 'cloud-10' ? { ...book, title: 'Edited since the failure' } : book,
    );
  act(() => useLibraryStore.getState().setLibrary(latest));
  files.set('library.json', JSON.stringify(latest));
  writeIndex.mockResolvedValue(undefined);
  await act(async () => {
    await result.current.pullLibrary();
  });
  await waitFor(() => expect(diskHashes()).toEqual(expectedHashes));
  expect(liveHashes()).toEqual(expectedHashes);
  expect(settingsStore.settings.lastSyncedAtBooks).toBe(10010);
  expect(savedCursors.at(-1)).toBe(10010);
  expect(useLibraryStore.getState().getBookByHash('cloud-10')?.title).toBe(
    'Edited since the failure',
  );
  expect(files.get('library.json')).toContain('Edited since the failure');
});

it('continues pulling new rows while an earlier batch remains unwritable', async () => {
  writeIndex.mockImplementation(async (data) => {
    if (data.includes('cloud-0')) throw new Error('cannot save first batch');
  });
  const { result } = renderHook(() => useBooksSync());
  await waitFor(() => expect(diskHashes()).toEqual(['cloud-10', 'local']));
  pullChanges.mockResolvedValueOnce({
    books: [
      ...rows,
      {
        ...rows[0]!,
        book_hash: 'newer',
        updated_at: new Date(20).toISOString(),
        synced_at: new Date(10020).toISOString(),
      },
    ],
  });
  await act(async () => {
    await result.current.pullLibrary();
  });
  expect(diskHashes()).toEqual(['cloud-10', 'local', 'newer']);
  expect(settingsStore.settings.lastSyncedAtBooks).toBe(0);
  writeIndex.mockResolvedValue(undefined);
  pullChanges.mockResolvedValueOnce({ books: [] });
  await act(async () => {
    await result.current.pullLibrary();
  });
  expect(diskHashes()).toEqual([...expectedHashes, 'newer'].sort());
  expect(settingsStore.settings.lastSyncedAtBooks).toBe(10020);
});

it('keeps the cursor behind pending writes even if another refresh finds no rows', async () => {
  const resume = Promise.withResolvers<void>();
  writeIndex.mockImplementationOnce(async () => {
    await resume.promise;
  });
  const { result } = renderHook(() => useBooksSync());
  await waitFor(() => expect(writeIndex).toHaveBeenCalled());
  pullChanges.mockResolvedValueOnce({ books: [] });
  await act(async () => {
    await result.current.pullLibrary();
  });
  const cursor = settingsStore.settings.lastSyncedAtBooks;
  const pending = liveHashes();
  await act(async () => {
    useLibraryStore.getState().setLibrary([
      { ...local, title: 'Edited' },
      { ...local, hash: 'imported' },
    ]);
    resume.resolve();
  });
  expect(cursor).toBe(0);
  expect(pending).toEqual(['local']);
  await waitFor(() => expect(settingsStore.settings.lastSyncedAtBooks).toBe(10010));
  expect(useLibraryStore.getState().getBookByHash('local')?.title).toBe('Edited');
  expect(liveHashes()).toEqual([...expectedHashes, 'imported'].sort());
});

it('resumes an interrupted full refresh after remount even with a recent previous cursor', async () => {
  settingsStore.settings.lastSyncedAtBooks = Date.now();
  writeIndex.mockImplementation(async (data) => {
    if (data.includes('cloud-0')) throw new Error('cannot save first batch');
  });
  const { result, unmount } = renderHook(() => useBooksSync());
  await waitFor(() => expect(pullChanges).toHaveBeenCalled());
  await act(async () => {
    await result.current.pullLibrary(true);
  });
  await waitFor(() => expect(diskHashes()).toEqual(['cloud-10', 'local']));
  unmount();
  expect(savedCursors.at(-1)).toBe(0);
  writeIndex.mockResolvedValue(undefined);
  useLibraryStore.getState().setLibrary(JSON.parse(files.get('library.json')!));
  renderHook(() => useBooksSync());
  await waitFor(() => expect(diskHashes()).toEqual(expectedHashes));
  expect(liveHashes()).toEqual(expectedHashes);
});

it('retries a cloud restoration against the original deleted row', async () => {
  const deleted = { ...local, hash: 'cloud-0', deletedAt: 2 };
  files.set('library.json', JSON.stringify([local, deleted]));
  useLibraryStore.getState().setLibrary([local, deleted]);
  writeIndex.mockRejectedValueOnce(new Error('one-off disk failure'));
  renderHook(() => useBooksSync());
  await waitFor(() => expect(writeIndex).toHaveBeenCalled());
  await waitFor(() => expect(useLibraryStore.getState().isSyncing).toBe(false));
  const stored = JSON.parse(files.get('library.json')!) as Book[];
  expect(stored.find((book) => book.hash === deleted.hash)?.deletedAt).toBeNull();
  expect(liveHashes()).toEqual(expectedHashes);
  expect(settingsStore.settings.lastSyncedAtBooks).toBe(10010);
});
