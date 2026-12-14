import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReadingStatsTracker from '@/app/reader/components/ReadingStatsTracker';
import { migrate } from '@/services/database/migrate';
import { getMigrations } from '@/services/database/migrations';
import { NodeDatabaseService } from '@/services/database/nodeDatabaseService';
import { StatisticsDb } from '@/services/statistics/statisticsDb';
import type { DatabaseRow, DatabaseService } from '@/types/database';

const appService = vi.hoisted(() => ({ openDatabase: vi.fn<() => Promise<DatabaseService>>() }));
let progress: { pageinfo: { current: number; total: number } };
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService }) }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => progress,
  getBookProgress: () => progress,
}));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => () => ({ book: { hash: 'new', title: 'New', author: 'Author' } }),
}));
vi.mock('@/services/tts/TTSSessionManager', () => ({
  ttsSessionManager: { getPlaybackState: () => null },
  getBookHashFromKey: (key: string) => key.split('-')[0],
}));

// The native connection serializes individual IPC calls (including a whole
// batch), but both windows can read the migration list before either writes.
function nativeWindows(connection: DatabaseService) {
  let tail = Promise.resolve();
  function enqueue<T>(call: () => Promise<T>) {
    const result = tail.then(call);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return (): DatabaseService => ({
    select: <T extends DatabaseRow>(sql: string, params?: unknown[]) =>
      enqueue(() => connection.select<T>(sql, params)),
    execute: (sql, params) => enqueue(() => connection.execute(sql, params)),
    batch: (sql) => enqueue(() => connection.batch(sql)),
    close: () => enqueue(() => connection.close()),
  });
}

const migrations = getMigrations('statistics');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  1, 2,
])('opens statistics v%i in both native windows and records one 30s page without Web Locks', async (from) => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: undefined } }));
  const db = await NodeDatabaseService.open(':memory:');
  const windowDb = nativeWindows(db);
  try {
    await migrate(db, migrations.slice(0, from));
    await db.execute(
      "INSERT INTO book (id, md5, title, authors) VALUES (1, 'old', 'Old', 'Author')",
    );
    await db.execute('INSERT INTO page_stat_data VALUES (1, 42, 100, 5, 80)');
    const oldBook = await db.select('SELECT * FROM book');
    if (from === 2) {
      await db.execute(`INSERT INTO readest_stat_pending
        (server, book_hash, title, authors, page, start_time, duration, total_pages)
        VALUES ('server', 'old', 'Old', 'Author', 42, 100, 5, 80)`);
    }
    const pending = from === 2 ? await db.select('SELECT * FROM readest_stat_pending') : [];
    appService.openDatabase.mockImplementation(async () => {
      const view = windowDb();
      await migrate(view, migrations);
      return view;
    });
    const open = vi.spyOn(StatisticsDb, 'open');
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    progress = { pageinfo: { current: 0, total: 100 } };
    const other = appService.openDatabase();
    const reader = render(<ReadingStatsTracker bookKey='new-view1' />);
    const [observer] = await Promise.all([other, open.mock.results[0]!.value]);

    expect(await db.select('PRAGMA user_version')).toEqual([{ user_version: migrations.length }]);
    expect(await db.select('SELECT name FROM __migrations ORDER BY id')).toEqual(
      migrations.map(({ name }) => ({ name })),
    );
    const columns = await db.select<{ name: string }>('PRAGMA table_info(readest_stat_pending)');
    for (const name of ['user_id', 'attempt']) {
      expect(columns.filter((column) => column.name === name)).toHaveLength(1);
    }
    now.mockReturnValue(1_030_000);
    progress = { pageinfo: { current: 1, total: 100 } };
    reader.rerender(<ReadingStatsTracker bookKey='new-view1' />);
    await waitFor(async () => {
      expect(await observer.select("SELECT total_read_time FROM book WHERE md5 = 'new'")).toEqual([
        { total_read_time: 30 },
      ]);
    });
    reader.unmount();
    expect(await db.select('SELECT * FROM book WHERE id = 1')).toEqual(oldBook);
    expect(await db.select('SELECT * FROM readest_stat_pending')).toEqual(
      pending.map((row) => ({ ...row, user_id: null, attempt: null })),
    );
    expect(await db.select('SELECT * FROM page_stat_data ORDER BY start_time')).toEqual([
      { id_book: 1, page: 42, start_time: 100, duration: 5, total_pages: 80 },
      { id_book: 2, page: 1, start_time: 1000, duration: 30, total_pages: 100 },
    ]);
  } finally {
    await StatisticsDb.from(db).close();
  }
});

it('rejects a duplicate column without a committed owner migration and rolls back the first ALTER', async () => {
  const db = await NodeDatabaseService.open(':memory:');
  try {
    await migrate(db, migrations.slice(0, 2));
    await db.execute('ALTER TABLE readest_stat_pending ADD COLUMN attempt TEXT');
    await expect(migrate(db, migrations)).rejects.toThrow(/duplicate column name: attempt/);
    expect(await db.select('PRAGMA user_version')).toEqual([{ user_version: 2 }]);
    expect(await db.select('SELECT name FROM __migrations ORDER BY id')).toEqual(
      migrations.slice(0, 2).map(({ name }) => ({ name })),
    );
    expect(await db.select('PRAGMA table_info(readest_stat_pending)')).not.toContainEqual(
      expect.objectContaining({ name: 'user_id' }),
    );
  } finally {
    await db.close();
  }
});
