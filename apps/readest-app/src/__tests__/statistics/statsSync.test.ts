import { describe, it, expect, vi } from 'vitest';
import { NodeDatabaseService } from '@/services/database/nodeDatabaseService';
import { migrate } from '@/services/database/migrate';
import { getMigrations } from '@/services/database/migrations';
import { StatisticsDb } from '@/services/statistics/statisticsDb';
import { pushStats, pullStats } from '@/services/statistics/statsSync';
import {
  clearCustomServerConfig,
  saveCustomServerConfig,
  setCustomServerConfigStorageAdapter,
} from '@/services/customServerConfig';

vi.mock('@/utils/access', () => ({ getUserID: async () => 'reader' }));

async function db() {
  const d = await NodeDatabaseService.open(':memory:');
  await migrate(d, getMigrations('statistics'));
  return StatisticsDb.from(d);
}

describe('statsSync', () => {
  it('pushes only events past the cursor and advances it', async () => {
    const stats = await db();
    const id = await stats.upsertBook({ bookMd5: 'm', title: 'T', authors: 'A' });
    await stats.insertPageEvent(id, { page: 1, startTime: 100, duration: 5, totalPages: 9 });
    await stats.insertPageEvent(id, { page: 2, startTime: 200, duration: 6, totalPages: 9 });
    const client = { pushChanges: vi.fn().mockResolvedValue({}) };
    await pushStats(stats, client as never);
    const sent = client.pushChanges.mock.calls[0]![0];
    expect(sent.statPages.map((p: { start_time: number }) => p.start_time)).toEqual([100, 200]);
    expect(await stats.getCursor('push')).toBe(200);
  });

  it('honors previous activation acknowledgments without inheriting unrelated cursors', async () => {
    const stats = await db();
    const id = await stats.upsertBook({ bookMd5: 'm', title: 'T', authors: 'A' });
    await stats.insertPageEvent(id, { page: 1, startTime: 100, duration: 5, totalPages: 9 });
    await stats.insertPageEvent(id, { page: 2, startTime: 200, duration: 6, totalPages: 9 });
    await stats.setCursor('push', 50);
    await stats.setCursor('readest:previous:push', 100);
    await stats.setCursor('readest:previous:pull', 1000);
    await stats.setCursor('bookorbit-push', 300);
    const pushChanges = vi.fn().mockResolvedValue({});
    await pushStats(stats, { pushChanges });
    expect(pushChanges).toHaveBeenCalledOnce();
    expect(pushChanges.mock.calls[0]![0].statPages).toEqual([expect.objectContaining({ page: 2 })]);
    await stats.close();
  });

  it('applies pulled events and advances the pull cursor', async () => {
    const stats = await db();
    const client = {
      pullChanges: vi.fn().mockResolvedValue({
        statBooks: [{ book_hash: 'm', title: 'T', authors: 'A' }],
        statPages: [
          {
            book_hash: 'm',
            page: 1,
            start_time: 300,
            duration: 7,
            total_pages: 9,
            updated_at_ms: 1_750_000_000_000,
          },
        ],
      }),
    };
    await pullStats(stats, client as never);
    const book = await stats.getBookByMd5('m');
    expect(book!.total_read_time).toBe(7);
    expect(await stats.getCursor('pull')).toBe(1_750_000_000_000);
  });

  it('chunks a large push backlog into bounded requests, advancing the cursor per chunk', async () => {
    const stats = await db();
    const id = await stats.upsertBook({ bookMd5: 'm', title: 'T', authors: 'A' });
    // 600 events at distinct start_times — exceeds the 500-event push chunk → 2 requests.
    for (let t = 1; t <= 600; t++) {
      await stats.insertPageEvent(id, { page: t, startTime: t, duration: 1, totalPages: 999 });
    }
    const client = { pushChanges: vi.fn().mockResolvedValue({}) };
    await pushStats(stats, client as never);
    expect(client.pushChanges).toHaveBeenCalledTimes(2);
    expect(client.pushChanges.mock.calls[0]![0].statPages.length).toBe(500);
    expect(client.pushChanges.mock.calls[1]![0].statPages.length).toBe(100);
    expect(await stats.getCursor('push')).toBe(600);
  });

  it('pages through a multi-page pull, applying every page until exhausted', async () => {
    const stats = await db();
    const ev = (n: number, ms: number) => ({
      book_hash: 'm',
      page: n,
      start_time: n,
      duration: 2,
      total_pages: 9,
      updated_at_ms: ms,
    });
    const client = {
      pullChanges: vi
        .fn()
        .mockResolvedValueOnce({
          statBooks: [{ book_hash: 'm', title: 'T', authors: 'A' }],
          statPages: [ev(1, 1000), ev(2, 1000)],
        })
        .mockResolvedValueOnce({ statBooks: [], statPages: [ev(3, 2000)] })
        .mockResolvedValue({ statBooks: [], statPages: [] }),
    };
    await pullStats(stats, client as never);
    expect(client.pullChanges).toHaveBeenCalledTimes(3);
    const book = await stats.getBookByMd5('m');
    expect(book!.total_read_pages).toBe(3); // pages 1, 2, 3 all applied across pages
    expect(await stats.getCursor('pull')).toBe(2000);
  });

  it('keeps local page writes when a switch rolls back an open pull transaction', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
    const connection = await NodeDatabaseService.open(':memory:');
    const resume = Promise.withResolvers<void>();
    try {
      await migrate(connection, getMigrations('statistics'));
      const stats = StatisticsDb.from(connection);
      const id = await stats.upsertBook({ bookMd5: 'local', title: 'Local', authors: '' });
      const record = (page: number) =>
        stats.insertPageEvent(id, { page, startTime: page * 100, duration: 5, totalPages: 9 });
      await record(1);
      const started = Promise.withResolvers<void>();
      const execute = connection.execute.bind(connection);
      vi.spyOn(connection, 'execute').mockImplementation(async (sql, params) => {
        const result = await execute(sql, params);
        if (sql.includes('INSERT INTO book')) {
          started.resolve();
          await resume.promise;
        }
        return result;
      });
      const pull = pullStats(stats, {
        pullChanges: vi.fn().mockResolvedValue({
          statBooks: [{ book_hash: 'remote', title: 'Remote', authors: '' }],
        }),
      });
      await started.promise;
      // Enqueue while BEGIN is open, but don't wait for the write until the pull can finish.
      const local = record(2);
      const url = 'https://b.example.test';
      saveCustomServerConfig({ serverBaseUrl: url, apiBaseUrl: url, fetchedAt: 1 });
      resume.resolve();
      await Promise.all([pull, local]);
      expect(await stats.getBookByMd5('remote')).toBeNull();
      expect((await stats.getEventsForPush(0)).events.map((event) => event.page)).toEqual([1, 2]);
    } finally {
      resume.resolve();
      await connection.close();
      clearCustomServerConfig();
      vi.unstubAllEnvs();
    }
  });

  it('keeps local reading events and discards a late pull after a server switch', async () => {
    const stats = await db();
    const id = await stats.upsertBook({ bookMd5: 'local', title: 'Local', authors: '' });
    await stats.insertPageEvent(id, { page: 1, startTime: 100, duration: 5, totalPages: 9 });
    vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
    const values = new Map<string, string>();
    setCustomServerConfigStorageAdapter({
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    });
    try {
      const client = {
        pullChanges: vi
          .fn()
          .mockImplementationOnce(async () => {
            await saveCustomServerConfig({
              serverBaseUrl: 'https://new.example.test',
              apiBaseUrl: 'https://new.example.test',
              supabaseUrl: 'https://auth.new.example.test',
              supabaseAnonKey: 'anon-key',
              fetchedAt: 1,
            });
            return { statBooks: [{ book_hash: 'old-server', title: 'Remote', authors: '' }] };
          })
          .mockResolvedValue({}),
      };
      await pullStats(stats, client as never);
      expect(await stats.getBookByMd5('old-server')).toBeNull();
      expect((await stats.getEventsForPush(0)).events.map(({ bookMd5 }) => bookMd5)).toEqual([
        'local',
      ]);
    } finally {
      setCustomServerConfigStorageAdapter(null);
      vi.unstubAllEnvs();
    }
  });
});
