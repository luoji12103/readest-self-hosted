import { afterEach, expect, it, vi } from 'vitest';
import { rename } from '@tauri-apps/plugin-fs';
import { downloadFile } from '@/libs/storage';
import { CLOUD_BOOKS_SUBDIR } from '@/services/constants';
import { downloadBookCovers } from '@/services/cloudService';
import {
  saveCustomServerConfig,
  setCustomServerConfigStorageAdapter,
} from '@/services/customServerConfig';
import type { Book } from '@/types/book';
import type { AppService, FileSystem } from '@/types/system';
import { fetchWithAuth } from '@/utils/fetch';
import { tauriDownload } from '@/utils/transfer';

vi.mock('@tauri-apps/plugin-fs', () => ({ rename: vi.fn() }));
vi.mock('@/utils/access', () => ({ getUserID: async () => 'reader' }));
vi.mock('@/utils/fetch', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/utils/transfer', () => ({ tauriDownload: vi.fn() }));

const files = new Map<string, string>();
const appService = {
  deleteFile: async (path: string) => {
    files.delete(path);
  },
} as unknown as AppService;
const fs = { exists: async () => true } as unknown as FileSystem;
const dst = '/Books/shared/cover.png';

afterEach(() => {
  localStorage.clear();
  setCustomServerConfigStorageAdapter(null);
  files.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('keeps B’s cover when the native download from A writes its bytes last', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const pending = Promise.withResolvers<void>();
  const downloading = Promise.withResolvers<void>();
  vi.mocked(tauriDownload).mockImplementation(async (url, path) => {
    if (url === 'https://a.example.test/cover') {
      downloading.resolve();
      await pending.promise;
    }
    files.set(path, url);
    return {};
  });
  vi.mocked(rename).mockImplementation(async (from, to) => {
    files.set(String(to), files.get(String(from))!);
    files.delete(String(from));
  });
  const start = (server: string, book: Book) => {
    saveCustomServerConfig({ serverBaseUrl: server, apiBaseUrl: server, fetchedAt: 1 });
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(
      Response.json({
        downloadUrls: { [`reader/${CLOUD_BOOKS_SUBDIR}/shared/cover.png`]: `${server}/cover` },
      }),
    );
    return downloadBookCovers(appService, fs, '/Books', [book]);
  };
  const oldBook = { hash: 'shared' } as Book;
  const newBook = { hash: 'shared' } as Book;
  const oldDownload = start('https://a.example.test', oldBook);
  await downloading.promise;
  await start('https://b.example.test', newBook);
  expect(files.get(dst)).toBe('https://b.example.test/cover');
  pending.resolve();
  await oldDownload;
  expect([...files]).toEqual([[dst, 'https://b.example.test/cover']]);
  expect(newBook.coverDownloadedAt).toBeGreaterThan(0);
  expect(oldBook.coverDownloadedAt).toBeUndefined();
});

it('discards a partial native cloud download without truncating the previous file', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  files.set(dst, 'previous');
  vi.mocked(fetchWithAuth).mockResolvedValueOnce(
    Response.json({ downloadUrl: 'https://a.example.test/cover' }),
  );
  vi.mocked(tauriDownload).mockImplementationOnce(async (_, path) => {
    files.set(path, 'partial');
    throw new Error('interrupted');
  });
  await expect(downloadFile({ appService, dst, cfp: 'books/shared/cover.png' })).rejects.toThrow(
    'interrupted',
  );
  expect([...files]).toEqual([[dst, 'previous']]);
});
