import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { uploadFileToCloud } from '@/services/cloudService';
import { createReadestCloudDestination } from '@/services/sync/bookData/cloudDestination';
import { pushBookData } from '@/services/sync/bookData/engine';
import { createTTSBookDataKind } from '@/services/sync/bookData/ttsKind';
import type { SqliteTTSCacheStore } from '@/services/tts/providers/sqliteCacheStore';
import type { AppService, FileSystem } from '@/types/system';
import { mockTTSServers, restoreTTSServers, signIn } from '../../tts-server-switch';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {}, Resource: class {} }));

afterEach(restoreTTSServers);

const pack = '0-abcd.mp3';
const kind = createTTSBookDataKind({
  listPacks: async () => [{ name: pack }],
  readPackBytes: async () => new TextEncoder().encode('A-only audio').buffer,
  buildPackSidecar: async () => ({ section: 0 }),
} as unknown as SqliteTTSCacheStore);

const setup = async (phase: 'disk' | 'native' | 'failed' | 'success') => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pause = () => {
    started.resolve();
    return resume.promise;
  };
  const calls: string[] = [];
  const files = new Map<string, ArrayBuffer>();
  mockTTSServers((request) => {
    const url = new URL(request.url);
    calls.push(
      `${request.method} ${url.host}${url.pathname} ${request.headers.get('authorization')}`,
    );
    if (url.pathname.endsWith('/list')) {
      return Response.json({
        files: [{ file_key: 'a/Readest/Books/abc/Title.epub' }],
        totalPages: 1,
      });
    }
    if (url.pathname.endsWith('/upload'))
      return Response.json({ uploadUrl: `${url.origin}/signed` });
    return Response.json({});
  });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const { url, filePath } = args as { url: string; filePath: string };
    calls.push(`${command} ${url} ${new TextDecoder().decode(files.get(filePath))}`);
    if (phase === 'native') await pause();
    if (phase === 'failed') throw new Error('Transfer failed');
    return 'ok';
  });
  const fs = {
    openFile: async (path: string, _: string, name: string) => new File([files.get(path)!], name),
  } as unknown as FileSystem;
  const app = {
    writeFile: async (path: string, _: string, value: ArrayBuffer) => {
      files.set(path, value);
      if (phase === 'disk') await pause();
    },
    deleteFile: async (path: string) => {
      files.delete(path);
    },
    uploadFileToCloud: (...args: Parameters<AppService['uploadFileToCloud']>) =>
      uploadFileToCloud(fs, async (path) => path, ...args),
  } as unknown as AppService;
  await signIn('a');
  const push = pushBookData(kind, 'abc', [createReadestCloudDestination(app)]);
  return { calls, files, push, started, resume };
};

const list = 'GET a.example.test/api/storage/list Bearer session-a';
const upload = 'POST a.example.test/api/storage/upload Bearer session-a';
const audio = 'upload_file https://a.example.test/signed A-only audio';

it.each([
  'native',
  'disk',
] as const)('only clears local staging after switching during %s upload', async (phase) => {
  const { calls, files, push, started, resume } = await setup(phase);
  await started.promise;
  await signIn('b');
  resume.resolve();
  const pushed = await push;
  expect(calls).toEqual(phase === 'native' ? [list, upload, audio] : [list]);
  expect(pushed).toBe(0);
  expect(files.size).toBe(0);
});

it('still compensates a native failure on the original server', async () => {
  const { calls, files, push } = await setup('failed');
  expect(await push).toBe(0);
  expect(calls).toEqual([
    list,
    upload,
    audio,
    'DELETE a.example.test/api/storage/delete Bearer session-a',
  ]);
  expect(files.size).toBe(0);
});

it('uploads the complete pack in order on the original server', async () => {
  const { calls, files, push } = await setup('success');
  expect(await push).toBe(1);
  expect(calls).toEqual([
    list,
    upload,
    audio,
    upload,
    'upload_file https://a.example.test/signed {"section":0}',
  ]);
  expect(files.size).toBe(0);
});

it('never redirects a pending inbox read or a retained destination to a new login at the same API', async () => {
  const requests: string[] = [];
  mockTTSServers((request) => {
    requests.push(`${request.url} ${request.headers.get('authorization')}`);
    return Response.json({ files: [] });
  });
  const resolving = Promise.withResolvers<void>();
  const path = Promise.withResolvers<string>();
  const remove = vi.fn(async () => {});
  const app = {
    createDir: async () => {},
    resolveFilePath: () => {
      resolving.resolve();
      return path.promise;
    },
    deleteFile: remove,
  } as unknown as AppService;
  await signIn('a');
  const dest = createReadestCloudDestination(app);
  const reading = dest.read('abc', 'tts', pack);
  await resolving.promise;
  await signIn('b', 'https://a.example.test');
  path.resolve(`/Cache/book-data-inbox/${pack}`);
  expect(await reading).toBeNull();
  expect(remove).toHaveBeenCalledWith(`book-data-inbox/${pack}`, 'Cache');
  await expect(dest.list('abc', 'tts')).rejects.toMatchObject({ name: 'AbortError' });
  expect(requests).toEqual([]);
});
