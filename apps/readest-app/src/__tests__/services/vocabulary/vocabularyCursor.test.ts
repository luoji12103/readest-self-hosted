import { afterEach, expect, it, vi } from 'vitest';
import {
  getServerGeneration,
  clearCustomServerConfig,
  saveCustomServerConfig,
} from '@/services/customServerConfig';
import type { AppService } from '@/types/system';

vi.mock('@/utils/access', () => ({
  getAccessToken: async () => 'session-b',
  getUserID: async () => 'u1',
}));

const key = 'readest_vocabulary_sync_cursor_v1';

afterEach(() => {
  clearCustomServerConfig();
  localStorage.removeItem(key);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('isolates a saved cursor even when the server changes before vocabulary sync loads', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const old = { userId: 'u1', ts: '2026-12-01T00:00:00Z', id: 'en:old' };
  localStorage.setItem(key, JSON.stringify(old));
  // A cold launch on the sign-in page can switch without any sync listeners.
  const url = 'https://b.example.test';
  saveCustomServerConfig({ serverBaseUrl: url, apiBaseUrl: url, fetchedAt: 1 });
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(old);
  const { syncVocabulary } = await import('@/services/vocabulary/vocabularySync');
  const { useVocabularyStore } = await import('@/store/vocabularyStore');
  const entry = {
    id: 'en:old',
    lang: 'en',
    word: 'old',
    key: 'old',
    modifiedAt: 1,
    createdAt: 1,
    occurrences: [],
  };
  await useVocabularyStore.getState().load({
    exists: async () => true,
    readFile: async () => JSON.stringify({ version: 1, entries: [entry] }),
    writeFile: vi.fn(),
  } as unknown as AppService);
  expect(useVocabularyStore.getState().loadedCount).toBe(1);
  const requests: URL[] = [];
  const ts = '2026-11-01T00:00:00Z';
  vi.stubGlobal('fetch', async (input: string) => {
    requests.push(new URL(input));
    return Response.json({
      rows: [
        {
          id: 'en:earlier',
          lang: 'en',
          word_key: 'earlier',
          word: 'earlier',
          state: 'learning',
          hint: null,
          occurrences: [],
          created_at: 1,
          modified_at: 1,
          deleted_at: null,
          updated_at: ts,
        },
      ],
    });
  });
  await syncVocabulary();
  expect(requests).toHaveLength(1);
  expect(requests[0]!.origin).toBe(url);
  expect(requests[0]!.searchParams.has('since_ts')).toBe(false);
  const serverId = getServerGeneration().authStorageId;
  expect(serverId).toBeTruthy();
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
    serverId,
    userId: 'u1',
    ts,
    id: 'en:earlier',
  });
  await syncVocabulary();
  expect(requests[1]!.searchParams.get('since_ts')).toBe('2026-10-31T23:59:00.000Z');
  // Even a tagged cursor for the same user must be ignored on another server.
  localStorage.setItem(key, JSON.stringify({ ...old, serverId: 'server-a' }));
  await syncVocabulary();
  expect(requests[2]!.searchParams.has('since_ts')).toBe(false);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
    serverId,
    userId: 'u1',
    ts,
    id: 'en:earlier',
  });
});
