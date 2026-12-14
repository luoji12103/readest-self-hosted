import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SyncClient } from '@/libs/sync';
import { clearCustomServerConfig, saveCustomServerConfig } from '@/services/customServerConfig';
import { migrate } from '@/services/database/migrate';
import { getMigrations } from '@/services/database/migrations';
import { NodeDatabaseService } from '@/services/database/nodeDatabaseService';
import { StatisticsDb } from '@/services/statistics/statisticsDb';
import { pullStats, pushStats } from '@/services/statistics/statsSync';
import * as access from '@/utils/access';
import { getSupabaseClient } from '@/utils/supabase';

let connection: NodeDatabaseService;
let stats: StatisticsDb;

beforeEach(async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  connection = await NodeDatabaseService.open(':memory:');
  await migrate(connection, getMigrations('statistics'));
  stats = StatisticsDb.from(connection);
});

afterEach(async () => {
  clearCustomServerConfig();
  await connection.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// A second WebView has its own modules, but Web Locks and the native connection
// are shared. Signal contention so we can switch without racing a wall clock.
function installWebLocks(onBlocked: () => void) {
  const locks = new Map<string, Promise<unknown>>();
  const request = (
    name: string,
    run: LockOptions | LockGrantedCallback<unknown>,
    callback?: LockGrantedCallback<unknown>,
  ) => {
    const grant = typeof run === 'function' ? run : callback!;
    const held = locks.get(name);
    if (held && typeof run === 'function') onBlocked();
    const next = (held ?? Promise.resolve()).then(() => grant({ name, mode: 'exclusive' }));
    locks.set(name, next);
    return next.finally(() => {
      if (locks.get(name) === next) locks.delete(name);
    });
  };
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: { request } } }));
}

function pauseAfter(fragment: string, onBlocked: () => void) {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const onError = (error: unknown): never => {
    if (String(error).includes('cannot start a transaction within a transaction')) onBlocked();
    throw error;
  };
  const batch = connection.batch.bind(connection);
  vi.spyOn(connection, 'batch').mockImplementation((sql) => batch(sql).catch(onError));
  const execute = connection.execute.bind(connection);
  vi.spyOn(connection, 'execute').mockImplementation(async (sql, params) => {
    const result = await execute(sql, params).catch(onError);
    if (sql.includes(fragment)) {
      paused.resolve();
      await resume.promise;
    }
    return result;
  });
  return { paused: paused.promise, resume: resume.resolve };
}

async function signIn(id: string) {
  const api = `https://${id}.example.test`;
  saveCustomServerConfig({
    serverBaseUrl: api,
    apiBaseUrl: api,
    supabaseUrl: `https://auth-${id}.example.test`,
    supabaseAnonKey: `sb_publishable_key_${id}`,
    fetchedAt: 1,
  });
  const { error } = await getSupabaseClient().auth.signInWithPassword({
    email: 'test@example.test',
    password: 'sample',
  });
  expect(error).toBeNull();
}

async function otherWindow() {
  vi.resetModules();
  const other = await import('@/services/statistics/statisticsDb');
  return other.StatisticsDb.from(connection);
}

it.each([
  'read',
  'write',
])('records a page while another native window awaits a local %s result without Web Locks', async (operation) => {
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: undefined } }));
  const reader = await otherWindow();
  const id = await reader.upsertBook({ bookMd5: 'local', title: 'Local', authors: '' });
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delayReturn = async (sql: string) => {
    if (!sql.includes(operation === 'read' ? 'AS seconds' : 'UPDATE book SET')) return;
    reached.resolve();
    await release.promise;
  };
  const select = connection.select.bind(connection);
  vi.spyOn(connection, 'select').mockImplementation(async (sql, params) => {
    const result = await select(sql, params);
    await delayReturn(sql);
    return result;
  });
  const execute = connection.execute.bind(connection);
  vi.spyOn(connection, 'execute').mockImplementation(async (sql, params) => {
    const result = await execute(sql, params);
    await delayReturn(sql);
    return result;
  });
  const batch = connection.batch.bind(connection);
  vi.spyOn(connection, 'batch').mockImplementation(async (statements) => {
    await batch(statements);
    await delayReturn(statements.join(' '));
  });
  const stalled = operation === 'read' ? stats.getReadingTotals() : stats.recomputeBookTotals(id);
  await reached.promise;
  // Advance the acquisition deadline, not the paused SQL. The second window
  // must persist its page before the first one receives its IPC reply.
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 15_001));
  try {
    await expect
      .soft(reader.insertPageEvent(id, { page: 7, startTime: 333, duration: 9, totalPages: 25 }))
      .resolves.toBeUndefined();
  } finally {
    clock.mockRestore();
    release.resolve();
    await stalled;
  }
  expect((await reader.getEventsForPush(0)).events.map(({ page }) => page)).toEqual([7]);
});

it('does not return a dirty row when a pull starts just before the native SELECT and rolls back during its reply', async () => {
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: undefined } }));
  const reader = await otherWindow();
  const title = "L'été? 'quoted' 📚";
  const id = await reader.upsertBook({ bookMd5: 'local', title, authors: "O'Neil" });
  await reader.insertPageEvent(id, { page: 7, startTime: 333, duration: 9, totalPages: 25 });
  const select = connection.select.bind(connection);
  const { paused, resume } = pauseAfter('INSERT INTO page_stat_data', () => {});
  let raced = false;
  vi.spyOn(connection, 'select').mockImplementation(async (sql, params) => {
    if (raced || !sql.includes('p.start_time >')) return select(sql, params);
    raced = true;
    let current = true;
    const pull = stats.applyRemoteEvents(
      [],
      [{ bookMd5: 'remote', page: 42, startTime: 100, duration: 5, totalPages: 100 }],
      () => current,
    );
    await paused;
    try {
      const rows = await select(sql, params);
      expect(rows.map((row) => row['page'])).not.toContain(42);
      return rows;
    } finally {
      current = false;
      resume();
      await pull;
    }
  });
  const result = await reader.getEventsForPush(0);
  expect(raced).toBe(true);
  expect(result.events.map(({ page }) => page)).toEqual([7]);
  expect(result.books).toEqual([{ bookMd5: 'local', title, authors: "O'Neil" }]);
});

it.each([
  true,
  false,
])('never posts A’s uncommitted title and page to B (Web Locks: %s)', async (webLocks) => {
  const blocked = Promise.withResolvers<void>();
  if (webLocks) installWebLocks(blocked.resolve);
  const sender = webLocks ? stats : await otherWindow();
  const { paused, resume } = pauseAfter('INSERT INTO page_stat_data', blocked.resolve);
  const sent = Promise.withResolvers<void>();
  const outbound: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo, init: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
    if (url.pathname === '/auth/v1/token') {
      const id = url.hostname.split('.')[0]!.slice(-1);
      return Response.json({
        access_token: `session-${id}`,
        refresh_token: `refresh-${id}`,
        expires_in: 3600,
        token_type: 'bearer',
        user: { id },
      });
    }
    if (url.hostname === 'a.example.test' && req.method === 'GET') {
      return Response.json({
        statBooks: [{ book_hash: 'A-secret', title: 'only on A', authors: '' }],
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
    outbound.push([req.url, req.headers.get('authorization'), await req.json()]);
    sent.resolve();
    return Response.json({});
  });
  try {
    await signIn('a');
    const pull = pullStats(stats, new SyncClient());
    await paused;
    await signIn('b');
    const push = pushStats(sender, new SyncClient());
    await Promise.race([sent.promise, blocked.promise, push]);
    resume();
    await Promise.all([pull, push]);
    expect(outbound).toEqual([]);
    expect(await stats.getEventsForPush(0)).toEqual({ events: [], books: [] });
  } finally {
    resume();
    await getSupabaseClient().auth.stopAutoRefresh();
    await getSupabaseClient().auth.signOut({ scope: 'local' });
  }
});

it.each([
  'server',
  'account',
])('does not reserve a new page for a stale push waiting while the %s changes', async (change) => {
  const account = vi.spyOn(access, 'getUserID').mockResolvedValue('reader');
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: undefined } }));
  const reader = await otherWindow();
  const id = await reader.upsertBook({ bookMd5: 'local', title: 'Local', authors: '' });
  const switchTo = (server: string) => {
    const url = `https://${server}.example.test`;
    saveCustomServerConfig({ serverBaseUrl: url, apiBaseUrl: url, fetchedAt: 1 });
  };
  switchTo('a');
  const batch = connection.batch.bind(connection);
  await connection.execute('BEGIN');
  vi.spyOn(connection, 'batch').mockImplementationOnce(async (statements) => {
    try {
      await batch(statements);
    } finally {
      await connection.execute('ROLLBACK');
      if (change === 'server') switchTo('b');
      else account.mockResolvedValue('other-reader');
      await reader.insertPageEvent(id, { page: 7, startTime: 333, duration: 9, totalPages: 25 });
    }
  });
  const pushChanges = vi.fn().mockResolvedValue({});
  await pushStats(stats, { pushChanges });
  expect(pushChanges).not.toHaveBeenCalled();
  await pushStats(reader, { pushChanges });
  expect(pushChanges).toHaveBeenCalledWith(
    expect.objectContaining({
      statPages: [expect.objectContaining({ page: 7 })],
    }),
    change === 'server' ? 'reader' : 'other-reader',
  );
});

it.each([
  true,
  false,
])('keeps another window’s page on rollback (Web Locks: %s)', async (webLocks) => {
  const blocked = Promise.withResolvers<void>();
  if (webLocks) installWebLocks(blocked.resolve);
  const reader = await otherWindow();
  const book = { bookMd5: 'local', title: 'Local', authors: '' };
  const record = async (page: number) => {
    const id = await reader.upsertBook(book);
    await reader.insertPageEvent(id, { page, startTime: page * 100, duration: 5, totalPages: 9 });
    await reader.recomputeBookTotals(id);
  };
  await record(1);
  const { paused, resume } = pauseAfter('INSERT INTO book', blocked.resolve);
  const pull = pullStats(stats, {
    pullChanges: vi
      .fn()
      .mockResolvedValue({ statBooks: [{ book_hash: 'remote', title: 'A', authors: '' }] }),
  });
  await paused;
  const local = record(2);
  await Promise.race([local, blocked.promise]);
  const url = 'https://b.example.test';
  saveCustomServerConfig({ serverBaseUrl: url, apiBaseUrl: url, fetchedAt: 1 });
  resume();
  await Promise.all([pull, local]);
  expect(await stats.getBookByMd5('remote')).toBeNull();
  expect((await stats.getEventsForPush(0)).events.map(({ page }) => page)).toEqual([1, 2]);
  expect((await stats.getBookByMd5('local'))?.total_read_time).toBe(10);
});

it.each([
  'commit',
  'rollback',
])('keeps a local page exactly once after a slow remote %s without Web Locks', async (outcome) => {
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: undefined } }));
  const reader = await otherWindow();
  const book = { bookMd5: 'local', title: 'Local', authors: '' };
  await reader.upsertBook(book);
  const blocked = Promise.withResolvers<void>();
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { paused, resume } = pauseAfter('INSERT INTO page_stat_data', () => {
    // The first rejected BEGIN arrives after the ordinary 30 s deadline.
    now += 30_500;
    blocked.resolve();
  });
  let current = true;
  const pull = stats.applyRemoteEvents(
    [{ bookMd5: 'remote', title: 'Remote', authors: 'Alice' }],
    [{ bookMd5: 'remote', page: 42, startTime: 100, duration: 5, totalPages: 100 }],
    () => current,
  );
  await paused;
  const local = (async () => {
    const id = await reader.upsertBook(book);
    await reader.insertPageEvent(id, { page: 7, startTime: 333, duration: 9, totalPages: 25 });
    await reader.recomputeBookTotals(id);
  })();
  try {
    await Promise.race([blocked.promise, local]);
    current = outcome === 'commit';
  } finally {
    resume();
    await Promise.allSettled([pull, local]);
    clock.mockRestore();
  }
  await expect(pull).resolves.toBeUndefined();
  await expect.soft(local).resolves.toBeUndefined();
  const { events } = await reader.getEventsForPush(0);
  expect(events.map(({ page }) => page)).toEqual(current ? [42, 7] : [7]);
  expect(await reader.getBookByMd5('local')).toMatchObject({
    total_read_pages: 1,
    total_read_time: 9,
  });
});

it('commits a page delivered before its book metadata without re-entering the transaction', async () => {
  const pullChanges = vi
    .fn()
    .mockResolvedValueOnce({
      statBooks: [],
      statPages: [
        {
          book_hash: 'remote',
          page: 1,
          start_time: 300,
          duration: 7,
          total_pages: 9,
          updated_at_ms: 11,
        },
      ],
    })
    .mockResolvedValue({});
  await pullStats(stats, { pullChanges });
  expect(pullChanges).toHaveBeenCalledTimes(2);
  expect(await stats.getBookByMd5('remote')).toMatchObject({ title: 'remote', total_read_time: 7 });
});

it('rolls back a failed import and releases the connection for the next local write', async () => {
  const error = new Error('page insert failed');
  const execute = connection.execute.bind(connection);
  vi.spyOn(connection, 'execute').mockImplementation(async (sql, params) => {
    if (sql.includes('INSERT INTO page_stat_data')) throw error;
    return execute(sql, params);
  });
  await expect(
    stats.applyRemoteEvents(
      [],
      [{ bookMd5: 'failed', page: 1, startTime: 100, duration: 3, totalPages: 9 }],
    ),
  ).rejects.toBe(error);
  expect(await stats.getBookByMd5('failed')).toBeNull();
  await stats.upsertBook({ bookMd5: 'local', title: 'Local', authors: '' });
  expect(await stats.getBookByMd5('local')).toMatchObject({ title: 'Local' });
});
