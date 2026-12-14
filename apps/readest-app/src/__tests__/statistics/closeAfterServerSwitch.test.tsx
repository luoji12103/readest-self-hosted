import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReadingStatsTracker from '@/app/reader/components/ReadingStatsTracker';
import { SyncClient, type SyncData } from '@/libs/sync';
import { clearCustomServerConfig, saveCustomServerConfig } from '@/services/customServerConfig';
import { migrate } from '@/services/database/migrate';
import { getMigrations } from '@/services/database/migrations';
import { NodeDatabaseService } from '@/services/database/nodeDatabaseService';
import { StatisticsDb } from '@/services/statistics/statisticsDb';
import * as sync from '@/services/statistics/statsSync';
import { useSettingsStore } from '@/store/settingsStore';
import { getSupabaseClient } from '@/utils/supabase';

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: {} }) }));
const user = vi.hoisted(() => ({ id: '' }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user }) }));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => () => ({ book: { hash: 'bbook', title: 'B book', author: 'Bob' } }),
}));
vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => null,
  getBookProgress: () => null,
}));
vi.mock('@/services/tts/TTSSessionManager', () => ({
  ttsSessionManager: { getPlaybackState: () => null },
  getBookHashFromKey: (key: string) => key.split('-')[0],
}));

afterEach(async () => {
  cleanup();
  await getSupabaseClient().auth.stopAutoRefresh();
  await getSupabaseClient().auth.signOut({ scope: 'local' });
  clearCustomServerConfig();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function selectServer(id: string) {
  const api = `https://${id}.example.test`;
  saveCustomServerConfig({
    serverBaseUrl: api,
    apiBaseUrl: api,
    supabaseUrl: `https://auth-${id}.example.test`,
    supabaseAnonKey: `sb_publishable_key_${id}`,
    fetchedAt: 1,
  });
}

async function signIn(id: string, account = id) {
  selectServer(id);
  const { data, error } = await getSupabaseClient().auth.signInWithPassword({
    email: `${account}@example.test`,
    password: 'sample',
  });
  expect(error).toBeNull();
  expect(data.user?.id).toBe(account);
  user.id = account;
}

async function authResponse(req: Request, url: URL) {
  if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
  if (url.pathname === '/auth/v1/token') {
    const id = (await req.json()).email.split('@')[0];
    return Response.json({
      access_token: `session-${id}`,
      refresh_token: `refresh-${id}`,
      expires_in: 3600,
      token_type: 'bearer',
      user: { id },
    });
  }
  return null;
}

it.each([
  'before send',
  'before acknowledgment',
])('keeps the pending page when the account changes %s', async (when) => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const connection = await NodeDatabaseService.open(':memory:');
  const posts: (string | null)[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo, init: RequestInit) => {
    const req = new Request(input, init);
    const auth = await authResponse(req, new URL(req.url));
    if (auth) return auth;
    posts.push(req.headers.get('authorization'));
    return Response.json({});
  });
  try {
    await migrate(connection, getMigrations('statistics'));
    const stats = StatisticsDb.from(connection);
    await signIn('a');
    const id = await stats.upsertBook({ bookMd5: 'book', title: 'Title', authors: 'Alice' });
    await stats.insertPageEvent(id, { page: 42, startTime: 100, duration: 5, totalPages: 100 });
    const client = new SyncClient();
    const send = client.pushChanges.bind(client);
    vi.spyOn(client, 'pushChanges').mockImplementationOnce(async (...args) => {
      if (when === 'before send') await signIn('a', 'a2');
      const result = await send(...args);
      if (when === 'before acknowledgment') await signIn('a', 'a2');
      return result;
    });
    const first = sync.pushStats(stats, client);
    if (when === 'before send') await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    else await first;
    await sync.pushStats(stats, client);
    expect(posts).toEqual(when === 'before send' ? [] : ['Bearer session-a']);
    expect(await stats.getCursor('push')).toBe(0);
    await signIn('a');
    await sync.pushStats(stats, client);
    expect(posts.at(-1)).toBe('Bearer session-a');
    expect(await stats.getCursor('push')).toBe(100);
  } finally {
    await connection.close();
  }
});

it.each([
  { late: false, newPage: false, scenario: 'acknowledged' },
  { late: false, newPage: true, scenario: 'acknowledged with a new page on B' },
  { late: true, newPage: false, scenario: 'late response' },
  { late: true, newPage: true, scenario: 'late response with a new page on B' },
  { late: true, newPage: false, scenario: 'another account on A' },
  { late: true, newPage: false, scenario: 'newer title on A' },
  { late: true, newPage: false, scenario: 'same book edited on B' },
])('keeps A history off B on close: $scenario', async ({ late, newPage, scenario }) => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const { settings } = useSettingsStore.getState();
  useSettingsStore.setState({
    settings: {
      ...settings,
      bookorbit: { ...settings.bookorbit, enabled: false },
      grimmory: { ...settings.grimmory, enabled: false },
    },
  });
  const connection = await NodeDatabaseService.open(':memory:');
  const posts: { url: string; auth: string | null; body: SyncData }[] = [];
  const accepted = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const pulls: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo, init: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const auth = await authResponse(req, url);
    if (auth) return auth;
    if (req.method === 'GET') {
      pulls.push(`${url.hostname}:${url.searchParams.get('since')}`);
      if (scenario === 'newer title on A' && pulls.length > 3 && user.id === 'a') {
        return Response.json({
          statBooks: [{ book_hash: 'A-secret', title: 'Updated on A', authors: 'New author' }],
        });
      }
      if (scenario === 'same book edited on B' && user.id === 'b') {
        return Response.json({
          statBooks: [{ book_hash: 'A-secret', title: 'Updated on B', authors: 'Bob' }],
        });
      }
      if (pulls.length !== 1) return Response.json({});
      return Response.json({
        statBooks: [{ book_hash: 'A-secret', title: 'only from A', authors: 'Alice' }],
        statPages: [
          {
            book_hash: 'A-secret',
            page: 42,
            start_time: 100,
            duration: 5,
            total_pages: 100,
            updated_at_ms: 1000,
          },
        ],
      });
    }
    posts.push({ url: req.url, auth: req.headers.get('authorization'), body: await req.json() });
    if (late && posts.length === 1) {
      accepted.resolve();
      await complete.promise;
    }
    return Response.json({});
  });
  try {
    await migrate(connection, getMigrations('statistics'));
    const stats = StatisticsDb.from(connection);
    await signIn('a');
    await sync.pullStats(stats, new SyncClient());
    const first = sync.pushStats(stats, new SyncClient());
    if (late) {
      await accepted.promise;
      selectServer('b');
      complete.resolve();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      expect(await stats.getCursor('push')).toBe(0);
    } else {
      await first;
      await sync.pushStats(stats, new SyncClient());
    }
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      auth: 'Bearer session-a',
      body: {
        statBooks: [{ book_hash: 'A-secret', title: 'only from A', authors: 'Alice' }],
        statPages: [{ page: 42 }],
      },
    });

    await signIn('b');
    vi.spyOn(StatisticsDb, 'open').mockResolvedValue(stats);
    const push = vi.spyOn(sync, 'pushStats');
    const reader = render(<ReadingStatsTracker bookKey='bbook-view1' />);
    await waitFor(() =>
      expect(pulls).toEqual(['a.example.test:0', 'a.example.test:1000', 'b.example.test:0']),
    );
    if (scenario === 'same book edited on B') {
      await waitFor(async () =>
        expect(await stats.getBookByMd5('A-secret')).toMatchObject({
          title: 'Updated on B',
          authors: 'Bob',
        }),
      );
    }
    if (newPage) {
      const id = await stats.upsertBook({ bookMd5: 'bbook', title: 'B book', authors: 'Bob' });
      await stats.insertPageEvent(id, { page: 3, startTime: 200, duration: 8, totalPages: 120 });
      await stats.recomputeBookTotals(id);
    }
    reader.unmount();
    await waitFor(() => expect(push).toHaveBeenCalledOnce());
    await push.mock.results[0]!.value;
    expect(posts.slice(1)).toEqual(
      newPage
        ? [
            {
              url: 'https://b.example.test/api/sync',
              auth: 'Bearer session-b',
              body: {
                statBooks: [{ book_hash: 'bbook', title: 'B book', authors: 'Bob' }],
                statPages: [
                  { book_hash: 'bbook', page: 3, start_time: 200, duration: 8, total_pages: 120 },
                ],
              },
            },
          ]
        : [],
    );
    expect((await stats.getBookByMd5('A-secret'))?.total_read_time).toBe(5);
    if (late) {
      // A has a fresh activation. Even B's newer acknowledgment must not hide A's retry.
      const beforeRetry = posts.length;
      const reopened = StatisticsDb.from(connection);
      vi.mocked(StatisticsDb.open).mockResolvedValue(reopened);
      const pull = vi.spyOn(sync, 'pullStats');
      const closeOnA = async (account: string) => {
        await signIn('a', account);
        pull.mockClear();
        push.mockClear();
        const view = render(<ReadingStatsTracker bookKey='bbook-view2' />);
        await waitFor(() => expect(pull).toHaveBeenCalledOnce());
        await pull.mock.results[0]!.value;
        if (scenario === 'newer title on A') {
          expect(await reopened.getBookByMd5('A-secret')).toMatchObject({
            title: 'Updated on A',
            authors: 'New author',
          });
        }
        view.unmount();
        await waitFor(() => expect(push).toHaveBeenCalledOnce());
        await push.mock.results[0]!.value;
      };
      if (scenario === 'another account on A') {
        await closeOnA('a2');
        expect(posts.slice(beforeRetry)).toEqual([]);
        expect(await reopened.getCursor('push')).toBe(0);
      }
      await closeOnA('a');
      await sync.pushStats(reopened, new SyncClient());
      expect(posts.slice(beforeRetry)).toEqual([
        { ...posts[0], body: { statBooks: [], statPages: posts[0]!.body.statPages } },
      ]);
      expect(await reopened.getCursor('push')).toBe(newPage ? 200 : 100);
    }
  } finally {
    complete.resolve();
    useSettingsStore.setState({ settings });
    await connection.close();
  }
});
