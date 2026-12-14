import { afterEach, expect, it, vi } from 'vitest';
import {
  clearCustomServerConfig,
  saveCustomServerConfig,
  setCustomServerConfigStorageAdapter,
} from '@/services/customServerConfig';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book, BookConfig } from '@/types/book';
import type { SystemSettings } from '@/types/settings';

afterEach(() => {
  localStorage.clear();
  setCustomServerConfigStorageAdapter(null);
  vi.unstubAllEnvs();
  useBookDataStore.setState(useBookDataStore.getInitialState());
  useLibraryStore.setState(useLibraryStore.getInitialState());
  useSettingsStore.setState(useSettingsStore.getInitialState());
});

it('preserves local reading data and preferences but resets cloud cursors on save and reset', () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const book = {
    hash: 'abc',
    title: 'Local',
    format: 'EPUB',
    filePath: '/example/local.epub',
    progress: [42, 100],
  } as Book;
  const config: BookConfig = {
    updatedAt: 1,
    location: 'epubcfi(/6/42)',
    progress: [42, 100],
    booknotes: [
      {
        id: 'one',
        type: 'annotation',
        createdAt: 1,
        updatedAt: 1,
        cfi: 'epubcfi(/6/24)',
        note: 'hello',
      },
    ],
    viewSettings: { defaultFontSize: 23 },
  };
  const device = {
    localBooksDir: '/example/books',
    globalViewSettings: { defaultFontSize: 19, uiLanguage: 'zh' },
    webdav: { enabled: true, serverUrl: 'https://files.example.test' },
  };
  const expected = structuredClone({ book, config, device });
  useSettingsStore.getState().setSettings({ ...device, version: 1 } as SystemSettings);
  useLibraryStore.getState().setLibrary([book]);
  useBookDataStore.setState({
    booksData: {
      abc: { id: book.hash, book, config, file: null, bookDoc: null, isFixedLayout: false },
    },
  });
  const server = 'https://b.example.test';
  const save = () =>
    saveCustomServerConfig({ serverBaseUrl: server, apiBaseUrl: server, fetchedAt: 1 });
  for (const change of [save, clearCustomServerConfig]) {
    const { settings, setSettings } = useSettingsStore.getState();
    setSettings({ ...settings, lastSyncedAtBooks: 13 });
    useBookDataStore.getState().setConfig('abc', { lastSyncedAtNotes: 27, lastSyncedAtConfig: 22 });
    change();
    expect(useLibraryStore.getState().getBookByHash('abc')).toEqual(expected.book);
    expect(useBookDataStore.getState().getConfig('abc')).toMatchObject({
      ...expected.config,
      lastSyncedAtNotes: 0,
      lastSyncedAtConfig: 0,
    });
    expect(useSettingsStore.getState().settings).toMatchObject({
      ...expected.device,
      lastSyncedAtBooks: 0,
    });
  }
});
