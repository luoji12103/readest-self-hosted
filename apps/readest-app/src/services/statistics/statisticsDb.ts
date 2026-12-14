import { v4 as uuidv4 } from 'uuid';
import { isTauriAppPlatform } from '@/services/environment';
import type { AppService } from '@/types/system';
import type { DatabaseService, DatabaseRow } from '@/types/database';
import { DEFAULT_STATS_TRACKING_CONFIG } from '@/types/statistics';
import type { PageStatEvent, StatBook } from '@/types/statistics';

interface BookRow extends DatabaseRow {
  id: number;
  title: string;
  authors: string;
  md5: string;
  total_read_time: number;
  total_read_pages: number;
  last_open: number;
  pages: number;
}

type CursorKey =
  | 'push'
  | 'pull'
  | `readest:${string}:push`
  | `readest:${string}:pull`
  | 'bookorbit-push'
  | `grimmory-push:${string}`;

type PushData = { events: PageStatEvent[]; books: StatBook[] };
type PushOwner = { server: string; userId: string };
type PushGuard = () => Promise<boolean>;

// Readest caps one page visit at this, so a longer event spans several pages
// (a CrossPoint session recorded in whole percents) and says nothing about pace.
const MAX_PAGE_SECONDS = DEFAULT_STATS_TRACKING_CONFIG.maxEventSeconds;

const PUSH_CURSOR = `SELECT MAX(value) AS value FROM readest_stat_sync_state
                     WHERE key = 'push' OR key GLOB 'readest:*:push'`;

/**
 * Per-tab singleton open promise. OPFS permits only ONE access handle per file
 * across the whole origin, so a second `connect()` to statistics.db throws
 * `NoModificationAllowedError`. Every ReadingStatsTracker instance (and split-
 * view books) must therefore share a single connection — we memoise the open
 * and never thrash it.
 */
let sharedDb: Promise<StatisticsDb> | null = null;
let lifecycleBound = false;

function bindLifecycle(): void {
  if (lifecycleBound || typeof document === 'undefined') return;
  lifecycleBound = true;
  // Fold the WAL into the main db when the tab is backgrounded/closed — the
  // most reliable point for best-effort async OPFS work before teardown.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && sharedDb) {
      void sharedDb.then((s) => s.checkpoint()).catch(() => {});
    }
  });
}

type Statements = Pick<DatabaseService, 'select'> & {
  execute(sql: string, params: (number | string)[], isCurrent?: PushGuard): Promise<unknown>;
};

const isNestedBegin = (error: unknown) =>
  String(error).includes('cannot start a transaction within a transaction');

async function waitForConnection<T>(acquire: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await acquire();
    } catch (error) {
      // Only retry a nested BEGIN. Never roll back the other window's work.
      if (Date.now() >= deadline || !isNestedBegin(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

// The native plugin holds its connection mutex through a whole batch, including
// BEGIN and COMMIT. A delayed IPC reply therefore never holds a transaction.
function localStatements(db: DatabaseService): Statements {
  const changes = async () => (await db.select<{ n: number }>('SELECT total_changes() AS n'))[0]!.n;
  return {
    async select<T extends DatabaseRow>(sql: string, params?: unknown[]) {
      // The empty batch can only start outside a transaction. Check the shared
      // connection's change count in the SELECT itself: a pull that wrote after
      // the sample (even if later rolled back) must not return rows over IPC.
      for (;;) {
        const before = await changes();
        await waitForConnection(() => db.batch([]));
        const rows = await db.select<T>(`SELECT * FROM (${sql}) WHERE total_changes() = ?`, [
          ...(params ?? []),
          before,
        ]);
        // Distinguish an empty result from a rejected snapshot.
        if (rows.length || before === (await changes())) return rows;
      }
    },
    execute(sql, params, isCurrent) {
      // batch has no bind API. Only these fixed SQL templates use '?' slots.
      let i = 0;
      const statement = sql.replaceAll('?', () => {
        const value = params[i++]!;
        return typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`;
      });
      return waitForConnection(async () => {
        if (!isCurrent || (await isCurrent())) await db.batch([statement]);
      });
    },
  };
}

/**
 * Typed wrapper over the KOReader-compatible `statistics.db`. All identity is
 * keyed on `book_hash` (= Book.hash); the local autoincrement `id_book` never
 * leaves this class.
 */
export class StatisticsDb {
  private queue: Promise<void> = Promise.resolve();

  private constructor(private readonly db: DatabaseService) {}

  // All native WebViews share one connection per path. The plugin serializes
  // individual calls, so hold the same origin-wide lock from BEGIN to rollback
  // or commit. In particular, a push must not see rows that could roll back.
  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    const locks = globalThis.navigator?.locks;
    if (locks) return locks.request('readest-statistics.db', task);
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private withAccess<T>(task: (db: Statements) => Promise<T>): Promise<T> {
    return this.withLock(() =>
      task(
        isTauriAppPlatform() && !globalThis.navigator?.locks ? localStatements(this.db) : this.db,
      ),
    );
  }

  // The tracker has already drained its events. If another window's pull
  // outlasts the connection deadline, yield the queue and replay this local
  // upsert after a pause. A rejected BEGIN never ran the blocked statement.
  private async record<T>(task: (db: Statements) => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await this.withAccess(task);
      } catch (error) {
        if (!isTauriAppPlatform() || globalThis.navigator?.locks || !isNestedBegin(error))
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  private async transaction<T>(task: () => Promise<T>, isCurrent = () => true): Promise<T> {
    await waitForConnection(() => this.db.execute('BEGIN'));
    try {
      const result = await task();
      await this.db.execute(isCurrent() ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await this.db.execute('ROLLBACK');
      throw error;
    }
  }

  private read<T extends DatabaseRow>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.withAccess((db) => db.select<T>(sql, params));
  }

  /** Production entry point — opens + migrates statistics.db (per-tab singleton). */
  static async open(appService: AppService): Promise<StatisticsDb> {
    bindLifecycle();
    if (!sharedDb) {
      const opening = (async () => {
        const db = await appService.openDatabase('statistics', 'statistics.db', 'Data');
        return new StatisticsDb(db);
      })();
      sharedDb = opening;
      void opening.catch(() => {
        if (sharedDb === opening) sharedDb = null;
      });
    }
    return sharedDb;
  }

  /** Test/advanced entry point — wrap an already-migrated DatabaseService. */
  static from(db: DatabaseService): StatisticsDb {
    return new StatisticsDb(db);
  }

  /**
   * Fold the WAL into the main db file and truncate it. The Turso engine does
   * NOT implement `PRAGMA wal_autocheckpoint` (so there's no auto threshold to
   * rely on), but `wal_checkpoint(TRUNCATE)` works — verified folding a 688 KB
   * WAL back to 0 B. We call this when the tab is hidden so the WAL stays bounded.
   */
  async checkpoint(): Promise<void> {
    await this.withLock(() => this.db.execute('PRAGMA wal_checkpoint(TRUNCATE)'));
  }

  /** Checkpoint, close the underlying connection, and reset the singleton. */
  async close(): Promise<void> {
    try {
      await this.checkpoint();
    } catch {
      // best-effort — a checkpoint failure must not block close
    }
    await this.db.close();
    sharedDb = null;
  }

  upsertBook(book: StatBook): Promise<number> {
    return this.record((db) => this.upsertBookUnlocked(book, db));
  }

  private async upsertBookUnlocked(book: StatBook, db: Statements = this.db): Promise<number> {
    const existing = await db.select<BookRow>(`SELECT id FROM book WHERE md5 = ? LIMIT 1`, [
      book.bookMd5,
    ]);
    if (existing[0]) {
      // md5 is the identity; keep the latest title/authors (LWW, matches server stat_books).
      await db.execute(`UPDATE book SET title = ?, authors = ? WHERE id = ?`, [
        book.title,
        book.authors,
        existing[0].id,
      ]);
      return existing[0].id;
    }
    await db.execute(
      `INSERT INTO book (title, authors, md5, notes, last_open, highlights, pages, total_read_time, total_read_pages)
       VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0)
       ON CONFLICT(title, authors, md5) DO NOTHING`,
      [book.title, book.authors, book.bookMd5],
    );
    const rows = await db.select<BookRow>(`SELECT id FROM book WHERE md5 = ? LIMIT 1`, [
      book.bookMd5,
    ]);
    return rows[0]!.id;
  }

  insertPageEvent(idBook: number, e: Omit<PageStatEvent, 'bookMd5'>): Promise<void> {
    return this.record((db) => this.insertPageEventUnlocked(idBook, e, db));
  }

  private async insertPageEventUnlocked(
    idBook: number,
    e: Omit<PageStatEvent, 'bookMd5'>,
    db: Statements = this.db,
  ): Promise<void> {
    await db.execute(
      `INSERT INTO page_stat_data (id_book, page, start_time, duration, total_pages)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id_book, page, start_time)
       DO UPDATE SET duration = max(duration, excluded.duration), total_pages = excluded.total_pages`,
      [idBook, e.page, e.startTime, e.duration, e.totalPages],
    );
  }

  recomputeBookTotals(idBook: number): Promise<void> {
    return this.record((db) => this.recomputeBookTotalsUnlocked(idBook, db));
  }

  private async recomputeBookTotalsUnlocked(
    idBook: number,
    db: Statements = this.db,
  ): Promise<void> {
    await db.execute(
      `UPDATE book SET
         total_read_time  = COALESCE((SELECT SUM(duration) FROM page_stat_data WHERE id_book = ?), 0),
         total_read_pages = COALESCE((SELECT COUNT(DISTINCT page) FROM page_stat_data WHERE id_book = ?), 0),
         last_open        = COALESCE((SELECT MAX(start_time + duration) FROM page_stat_data WHERE id_book = ?), last_open),
         pages            = COALESCE((SELECT total_pages FROM page_stat_data WHERE id_book = ? ORDER BY start_time DESC LIMIT 1), pages)
       WHERE id = ?`,
      [idBook, idBook, idBook, idBook, idBook],
    );
  }

  /**
   * Returns the median duration of time spent on each page in seconds. Returns
   * `null` if sufficient data is not available.
   *
   * Use the median since reading times are skewed; thus the median must be
   * used to get the middle value.
   */
  async getMedianPageDurationSecs(idBook: number): Promise<number | null> {
    const PAGE_THRESHOLD = 5;
    const rows = await this.read<{ duration: number }>(
      `SELECT duration
         FROM page_stat_data
         WHERE id_book = ? AND duration <= ?
         ORDER BY start_time DESC, page DESC
         LIMIT 50`,
      [idBook, MAX_PAGE_SECONDS],
    );
    if (rows.length < PAGE_THRESHOLD) return null;
    // The query orders by recency; sort by value so the middle is the true median.
    const pageDurations = rows.map((d) => d['duration']).sort((a, b) => a - b);
    const mid = Math.floor(pageDurations.length / 2);
    return pageDurations.length % 2 !== 0
      ? (pageDurations[mid] ?? 0)
      : ((pageDurations[mid - 1] ?? 0) + (pageDurations[mid] ?? 0)) / 2;
  }

  /** Load shelf paces in one query, using the same last-50 sample as book labels. */
  async getMedianPageDurationsSecs(): Promise<Record<string, number>> {
    const rows = await this.read<{ md5: string; duration: number }>(
      `SELECT md5, duration FROM (
         SELECT b.md5, p.duration,
           ROW_NUMBER() OVER (PARTITION BY p.id_book ORDER BY p.start_time DESC, p.page DESC) AS recency
         FROM page_stat_data p JOIN book b ON b.id = p.id_book
         WHERE p.duration <= ?
       ) WHERE recency <= 50 ORDER BY md5, duration`,
      [MAX_PAGE_SECONDS],
    );
    const samples = new Map<string, number[]>();
    for (const { md5, duration } of rows) {
      const durations = samples.get(md5) ?? [];
      durations.push(duration);
      samples.set(md5, durations);
    }
    const medians: Record<string, number> = {};
    for (const [md5, durations] of samples) {
      if (durations.length < 5) continue;
      const mid = Math.floor(durations.length / 2);
      medians[md5] =
        durations.length % 2 ? durations[mid]! : (durations[mid - 1]! + durations[mid]!) / 2;
    }
    return medians;
  }

  /**
   * Seconds read in each quarter hour (`start_time / 900`). Every UTC offset is
   * a multiple of 15 minutes, so callers can fold these into local days in JS
   * instead of trusting SQL `localtime` to know the host's time zone.
   */
  async getQuarterHourDurations(): Promise<{ quarter: number; seconds: number }[]> {
    return this.read<{ quarter: number; seconds: number }>(
      `SELECT start_time / 900 AS quarter, SUM(duration) AS seconds
       FROM page_stat_data GROUP BY quarter ORDER BY quarter`,
    );
  }

  async getReadingTotals(): Promise<{ seconds: number; books: number; pages: number }> {
    const rows = await this.read<{ seconds: number; books: number; pages: number }>(
      `SELECT COALESCE(SUM(duration), 0) AS seconds,
              COUNT(DISTINCT id_book) AS books,
              COUNT(DISTINCT id_book || '-' || page) AS pages
       FROM page_stat_data`,
    );
    return rows[0] ?? { seconds: 0, books: 0, pages: 0 };
  }

  async getBookByMd5(md5: string): Promise<BookRow | null> {
    const rows = await this.read<BookRow>(`SELECT * FROM book WHERE md5 = ? LIMIT 1`, [md5]);
    return rows[0] ?? null;
  }

  /**
   * Ensure a book row exists for an event whose metadata record isn't in the
   * current batch (paged pull can deliver an event before its `stat_books`
   * record). Unlike `upsertBook`, this NEVER overwrites an existing real title
   * with the hash placeholder — the real record, arriving in any page, wins.
   */
  private async ensureBookId(bookMd5: string): Promise<number> {
    const existing = await this.db.select<BookRow>(`SELECT id FROM book WHERE md5 = ? LIMIT 1`, [
      bookMd5,
    ]);
    if (existing[0]) return existing[0].id;
    return this.upsertBookUnlocked({ bookMd5, title: bookMd5, authors: '' });
  }

  /** Reserve the whole backlog before the first POST, including later chunks.
   * Only this attempt may send the metadata it captured. On retry neither that
   * snapshot nor the shared book table is authoritative for this account.
   * Sample the cursor in the INSERT so a concurrent acknowledgment cannot reopen a row.
   */
  async prepareReadestPush(owner: PushOwner, isCurrent: PushGuard) {
    const attempt = uuidv4();
    await this.withAccess(async (db) => {
      if (!(await isCurrent())) return;
      await db.execute(
        `INSERT INTO readest_stat_pending
           (server, user_id, attempt, book_hash, title, authors, page, start_time, duration, total_pages)
         SELECT ?, ?, ?, b.md5, b.title, b.authors, p.page, p.start_time, p.duration, p.total_pages
         FROM page_stat_data p JOIN book b ON b.id = p.id_book
         WHERE p.start_time > COALESCE((${PUSH_CURSOR}), 0)
         ON CONFLICT(book_hash, page, start_time) DO NOTHING`,
        [owner.server, owner.userId, attempt],
        isCurrent,
      );
    });
    return (await isCurrent()) ? this.getEventsForPush({ ...owner, attempt }) : null;
  }

  async acknowledgeReadestPush(
    owner: PushOwner,
    ids: number[],
    through: number,
    isCurrent: PushGuard,
  ) {
    const match = `server = ? AND user_id = ? AND id IN (SELECT value FROM json_each(?))`;
    const params = [owner.server, owner.userId, JSON.stringify(ids)];
    await this.withAccess(async (db) => {
      if (!(await isCurrent())) return;
      // Advance first: interrupted cleanup can retry but cannot reassign a row.
      await db.execute(
        `INSERT INTO readest_stat_sync_state (key, value)
         SELECT 'push', ? WHERE EXISTS (SELECT 1 FROM readest_stat_pending WHERE ${match})
         ON CONFLICT(key) DO UPDATE SET value = max(value, excluded.value)`,
        [through, ...params],
        isCurrent,
      );
      if (!(await isCurrent())) return;
      await db.execute(`DELETE FROM readest_stat_pending WHERE ${match}`, params, isCurrent);
    });
  }

  /** Backup and third-party integrations read the full local stream by time.
   * Readest retries its own pending rows even below another server's cursor. */
  getEventsForPush(sinceStartTime: number): Promise<PushData>;
  getEventsForPush(source: PushOwner & { attempt: string }): Promise<PushData & { ids: number[] }>;
  async getEventsForPush(
    source: number | (PushOwner & { attempt: string }),
  ): Promise<PushData & { ids?: number[] }> {
    const rows =
      typeof source === 'number'
        ? await this.read<DatabaseRow>(
            `SELECT b.md5 AS bookMd5, b.title AS title, b.authors AS authors,
              p.page AS page, p.start_time AS startTime, p.duration AS duration, p.total_pages AS totalPages
       FROM page_stat_data p JOIN book b ON b.id = p.id_book
       WHERE p.start_time > ?
       ORDER BY p.start_time ASC`,
            [source],
          )
        : await this.read<DatabaseRow>(
            `SELECT id, attempt, book_hash AS bookMd5, title, authors, page, start_time AS startTime,
              duration, total_pages AS totalPages
       FROM readest_stat_pending WHERE server = ? AND user_id = ? ORDER BY start_time ASC`,
            [source.server, source.userId],
          );
    const events: PageStatEvent[] = rows.map((r) => ({
      bookMd5: String(r['bookMd5']),
      page: Number(r['page']),
      startTime: Number(r['startTime']),
      duration: Number(r['duration']),
      totalPages: Number(r['totalPages']),
    }));
    const bookMap = new Map<string, StatBook>();
    const retries = new Set<string>();
    for (const r of rows) {
      const md5 = String(r['bookMd5']);
      if (typeof source !== 'number' && r['attempt'] !== source.attempt) retries.add(md5);
      if (!bookMap.has(md5)) {
        bookMap.set(md5, {
          bookMd5: md5,
          title: String(r['title']),
          authors: String(r['authors']),
        });
      }
    }
    // A new page for a retried hash may still carry another server's title.
    for (const md5 of retries) bookMap.delete(md5);
    const result = { events, books: [...bookMap.values()] };
    return typeof source === 'number'
      ? result
      : { ...result, ids: rows.map((r) => Number(r['id'])) };
  }

  async applyRemoteEvents(
    books: StatBook[],
    events: PageStatEvent[],
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    if (books.length === 0 && events.length === 0) return;
    await this.withLock(async () => {
      if (!isCurrent()) return;
      await this.transaction(async () => {
        const idByMd5 = new Map<string, number>();
        for (const b of books) {
          if (!isCurrent()) return;
          idByMd5.set(b.bookMd5, await this.upsertBookUnlocked(b));
        }
        // Books referenced only by events (no metadata record) get a placeholder row.
        const touched = new Set<number>();
        for (const e of events) {
          if (!isCurrent()) return;
          let id = idByMd5.get(e.bookMd5);
          if (id === undefined) {
            id = await this.ensureBookId(e.bookMd5);
            idByMd5.set(e.bookMd5, id);
          }
          await this.insertPageEventUnlocked(id, e);
          touched.add(id);
        }
        for (const id of touched) {
          if (!isCurrent()) return;
          await this.recomputeBookTotalsUnlocked(id);
        }
      }, isCurrent);
    });
  }

  async getCursor(key: CursorKey): Promise<number> {
    // Include acknowledgments already written under per-activation keys. Pull
    // timestamps and the other integrations have independent timelines.
    if (key === 'push') {
      const rows = await this.read<{ value: number | null }>(PUSH_CURSOR);
      return rows[0]?.value ?? 0;
    }
    const rows = await this.read<{ value: number }>(
      `SELECT value FROM readest_stat_sync_state WHERE key = ?`,
      [key],
    );
    return rows[0]?.value ?? 0;
  }

  async setCursor(key: CursorKey, value: number): Promise<void> {
    await this.withAccess((db) =>
      db.execute(
        `INSERT INTO readest_stat_sync_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value =
         CASE WHEN excluded.key = 'push' THEN max(value, excluded.value) ELSE excluded.value END`,
        [key, value],
      ),
    );
  }
}
