import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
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
import { installLocks, removeLocks } from '../helpers/libraryLocks';
import { tauriDownload } from '@/utils/transfer';

vi.mock('@tauri-apps/plugin-fs', () => ({ rename: vi.fn() }));
vi.mock('@/utils/access', () => ({ getUserID: async () => 'reader' }));
vi.mock('@/utils/fetch', () => ({ fetchWithAuth: vi.fn() }));
const close = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
  Channel: class {},
  Resource: class {
    constructor(private rid: number) {}
    async close() {
      await close(this.rid);
    }
  },
}));

const files = new Map<string, string>();
const appService = {
  deleteFile: async (path: string) => {
    files.delete(path);
  },
} as unknown as AppService;
const fs = { exists: async () => true } as unknown as FileSystem;
const dst = '/Books/shared/cover.png';

afterEach(() => {
  removeLocks();
  localStorage.clear();
  setCustomServerConfigStorageAdapter(null);
  files.clear();
  close.mockReset();
  vi.mocked(invoke).mockReset();
  vi.mocked(rename).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

it('keeps B’s cover when the native download from A writes its bytes last', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const pending = Promise.withResolvers<void>();
  const downloading = Promise.withResolvers<void>();
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    const { url, filePath: path } = args as { url: string; filePath: string };
    if (url === 'https://a.example.test/cover') {
      downloading.resolve();
      await pending.promise;
    }
    files.set(path, url);
    return { headers: {}, stage: url.startsWith('https://a.') ? 1 : 2 };
  });
  vi.mocked(rename).mockImplementation(async (from, to) => {
    files.set(String(to), files.get(String(from))!);
    files.delete(String(from));
  });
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
  expect(close.mock.calls).toEqual([[2], [1]]);
  expect(invoke).toHaveBeenCalledWith('download_file', expect.objectContaining({ staged: true }));
});

it('discards a partial native cloud download without truncating the previous file', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  files.set(dst, 'previous');
  vi.mocked(fetchWithAuth).mockResolvedValueOnce(
    Response.json({ downloadUrl: 'https://a.example.test/cover' }),
  );
  vi.mocked(invoke).mockImplementationOnce(async (_, args) => {
    const { filePath: path } = args as { filePath: string };
    files.set(path, 'partial');
    throw new Error('interrupted');
  });
  await expect(downloadFile({ appService, dst, cfp: 'books/shared/cover.png' })).rejects.toThrow(
    'interrupted',
  );
  expect([...files]).toEqual([[dst, 'previous']]);
});

const request = () => downloadFile({ appService, dst, cfp: 'books/shared/cover.png' });

const stage = (result: unknown) => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  files.set(dst, 'previous');
  vi.mocked(fetchWithAuth).mockResolvedValueOnce(
    Response.json({ downloadUrl: 'https://a.example.test/cover' }),
  );
  vi.mocked(invoke).mockImplementationOnce(async (_, args) => {
    const { filePath } = args as { filePath: string };
    files.set(filePath, '0000');
    return result;
  });
};

it('does not publish a preallocated file on a headers-only range response', async () => {
  stage({ 'content-range': 'bytes 0-0/4', 'accept-ranges': 'bytes' });
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    files.set(String(to), files.get(String(from))!);
    files.delete(String(from));
  });
  await expect(request()).rejects.toThrow('Incomplete staged download');
  expect([...files]).toEqual([[dst, 'previous']]);
});

it('keeps the stage reserved through rename and releases it even if rename fails', async () => {
  stage({ headers: {}, stage: 7 });
  vi.mocked(rename).mockImplementationOnce(async () => {
    expect(close).not.toHaveBeenCalled();
    throw new Error('rename failed');
  });
  await expect(request()).rejects.toThrow('rename failed');
  expect([...files]).toEqual([[dst, 'previous']]);
  expect(close).toHaveBeenCalledWith(7);
});

it('returns response headers without staging direct native downloads', async () => {
  const headers = { 'content-type': 'image/png' };
  vi.mocked(invoke).mockResolvedValueOnce({ headers, stage: null });
  await expect(tauriDownload('https://example.test/cover', dst)).resolves.toEqual(headers);
  expect(invoke).toHaveBeenCalledWith(
    'download_file',
    expect.objectContaining({ staged: false, filePath: dst }),
  );
  expect(close).not.toHaveBeenCalled();
});

it.each([
  false,
  true,
])('publishes in order when A is inside rename and B finishes downloading (switch again: %s)', async (switchAgain) => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const blocked = Promise.withResolvers<void>();
  installLocks(blocked.resolve);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    const { url, filePath } = args as { url: string; filePath: string };
    files.set(filePath, url);
    return { headers: {}, stage: url.startsWith('https://a.') ? 1 : 2 };
  });
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (files.get(String(from)) === 'https://a.example.test/cover') {
      entered.resolve();
      await release.promise;
    }
    files.set(String(to), files.get(String(from))!);
    files.delete(String(from));
  });
  const a = { hash: 'shared' } as Book;
  const b = { hash: 'shared' } as Book;
  const first = start('https://a.example.test', a);
  await entered.promise;
  const second = start('https://b.example.test', b);
  await Promise.race([blocked.promise, second]);
  if (switchAgain) {
    const url = 'https://c.example.test';
    saveCustomServerConfig({ serverBaseUrl: url, apiBaseUrl: url, fetchedAt: 1 });
  }
  release.resolve();
  await Promise.all([first, second]);
  expect(a.coverDownloadedAt).toBeUndefined();
  if (switchAgain) {
    expect(rename).toHaveBeenCalledOnce();
    expect(b.coverDownloadedAt).toBeUndefined();
    expect([...files.keys()]).toEqual([dst]);
  } else {
    expect([...files]).toEqual([[dst, 'https://b.example.test/cover']]);
    expect(b.coverDownloadedAt).toBeGreaterThan(0);
  }
  expect(close.mock.calls.flat().sort()).toEqual([1, 2]);
});
