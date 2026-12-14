import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useEnv } from '@/context/EnvContext';
import { useSyncContext } from '@/context/SyncContext';
import { SyncData, SyncOp, SyncResult, SyncType } from '@/libs/sync';
import { recordFlow } from '@/services/sync/dataFlow/log';
import type { FlowDirection } from '@/services/sync/dataFlow/types';
import { isSyncCategoryEnabled } from '@/services/sync/syncCategories';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { transformBookConfigFromDB } from '@/utils/transform';
import { transformBookNoteFromDB } from '@/utils/transform';
import { transformBookFromDB } from '@/utils/transform';
import { DBBook, DBBookConfig, DBBookNote } from '@/types/records';
import { Book, BookConfig, BookDataRecord, BookNote } from '@/types/book';
import { navigateToLogin } from '@/utils/nav';
import { useReaderStore } from '@/store/readerStore';
import { isServerGenerationCurrent, subscribeBeforeServerSwitch } from '@/services/runtimeConfig';
import { useServerGeneration } from './useServerGeneration';

const transformsFromDB = {
  notes: transformBookNoteFromDB,
  configs: transformBookConfigFromDB,
};

// The incremental-pull watermark. The server stamps a `synced_at` on every
// books write (issue #4678), so it — not updated_at — is the monotonic cursor:
// keying on it lets a server-resolved merge propagate without the date-read
// library jumping to sync-processing time. Rows without synced_at (configs,
// notes, or a pre-migration server) fall back to max(updated_at, deleted_at);
// for books a delete bumps synced_at too, so deleted_at need not be consulted.
export const computeMaxTimestamp = (records: BookDataRecord[]): number => {
  let maxTime = 0;
  for (const rec of records) {
    if (rec.synced_at) {
      maxTime = Math.max(maxTime, new Date(rec.synced_at).getTime());
      continue;
    }
    if (rec.updated_at) {
      maxTime = Math.max(maxTime, new Date(rec.updated_at).getTime());
    }
    if (rec.deleted_at) {
      maxTime = Math.max(maxTime, new Date(rec.deleted_at).getTime());
    }
  }
  return maxTime;
};

// Count the records a pull surfaces to the user as "synced". Deleted records
// never count. For books we additionally require an upload state: a book is
// indexed in the cloud as soon as its metadata syncs, but updateLibrary only
// adds books that are uploaded && !deleted, so counting metadata-only books
// would over-report relative to what actually lands in the library.
export const countSyncedRecords = (
  type: SyncType,
  records: BookDataRecord[] | null | undefined,
): number => {
  if (!records?.length) return 0;
  return records.filter((rec) => !rec.deleted_at && (type !== 'books' || !!rec.uploaded_at)).length;
};

const FLOW_KINDS = { books: 'books', configs: 'progress', notes: 'notes' } as const;

// Book rows are metadata: their files are counted by the transfer manager.
const recordCloudFlow = (
  direction: FlowDirection,
  type: SyncType,
  count: number,
  error?: string,
) => {
  if (type === 'stats') return;
  const kind = FLOW_KINDS[type];
  const entries = type === 'books' ? 0 : count;
  recordFlow({ connector: 'readest-cloud', direction, kind, count: entries, error });
};

export const BOOKS_PULL_PAGE_SIZE = 1000;

/**
 * Pull the books delta in bounded pages: a delta grown to a whole 10k-book
 * library in one response exceeded Cloudflare Worker limits (error 1102) and
 * wedged the device — the pull failed forever and the cursor never advanced.
 * The server orders each page by synced_at ascending and completes it to the
 * trailing timestamp, so advancing the cursor to the newest row seen never
 * skips rows; the millisecond-truncated cursor can re-return boundary rows,
 * deduped here with last-wins. A page shorter than the limit — or a cursor
 * that cannot advance — ends the walk. `onPage` reports fetch progress;
 * only a successful library merge can commit the durable cursor.
 */
export async function pullBooksPaged(
  pull: (since: number, limit: number) => Promise<BookDataRecord[] | null | undefined>,
  since: number,
  onPage?: (cursor: number) => void,
  pageSize = BOOKS_PULL_PAGE_SIZE,
): Promise<BookDataRecord[]> {
  const byHash = new Map<string, BookDataRecord>();
  let cursor = since;
  for (;;) {
    let page: BookDataRecord[];
    try {
      page = (await pull(cursor, pageSize)) ?? [];
    } catch (err) {
      // A failed FIRST page delivered nothing — let the caller handle it
      // (auth redirect, error surface). A failed LATER page must not discard
      // the pages already pulled: merge the partial delta so the next sync
      // can resume from the last page that reached the library.
      if (cursor === since) throw err;
      break;
    }
    for (const rec of page) {
      byHash.set(rec.book_hash ?? rec.id, rec);
    }
    const pageMax = computeMaxTimestamp(page);
    if (pageMax > cursor) {
      cursor = pageMax;
      onPage?.(cursor);
    } else if (page.length > 0) {
      break;
    }
    if (page.length < pageSize) break;
  }
  return [...byHash.values()];
}

const toBooks = (records: BookDataRecord[]) =>
  records.map((record) => transformBookFromDB(record as unknown as DBBook));

const ONE_DAY_IN_MS = 24 * 60 * 60 * 1000;
const EMPTY_SYNC_RESULT: SyncResult = { books: null, configs: null, notes: null };

export function useSync(bookKey?: string) {
  const generation = useServerGeneration();
  const [stateGeneration, setStateGeneration] = useState(generation);
  const router = useRouter();
  const { envConfig } = useEnv();
  const { settings, setSettings, saveSettings } = useSettingsStore();
  const { getConfig, setConfig } = useBookDataStore();
  const { setIsSyncing } = useReaderStore();
  const config = bookKey ? getConfig(bookKey) : null;

  const [syncingBooks, setSyncingBooks] = useState(false);
  const [syncingConfigs, setSyncingConfigs] = useState(false);
  const [syncingNotes, setSyncingNotes] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncedAtBooks, setLastSyncedAtBooks] = useState<number>(0);
  const [lastSyncedAtConfigs, setLastSyncedAtConfigs] = useState<number>(0);
  const [lastSyncedAtNotes, setLastSyncedAtNotes] = useState<number>(0);
  const [lastSyncedAtInited, setLastSyncedAtInited] = useState(false);

  const [syncing, setSyncing] = useState(false);
  // null means unsynced, empty array means synced no changes
  const [syncResult, setSyncResult] = useState<SyncResult>(EMPTY_SYNC_RESULT);
  const [syncedBooks, setSyncedBooks] = useState<Book[] | null>(null);
  // A page cursor describes what we fetched, not what survived a restart.
  // Keep the exact delta until the library has acknowledged every batch.
  const bookPull = useRef<{ books: Book[]; cursor: number; retry?: Book[] } | null>(null);
  const [syncedConfigs, setSyncedConfigs] = useState<BookConfig[] | null>(null);
  const [syncedNotes, setSyncedNotes] = useState<BookNote[] | null>(null);

  const { syncClient } = useSyncContext();

  useEffect(
    () =>
      subscribeBeforeServerSwitch(() => {
        setSyncing(false);
        setSyncingBooks(false);
        setSyncingConfigs(false);
        setSyncingNotes(false);
        setSyncError(null);
        setLastSyncedAtInited(false);
        setLastSyncedAtBooks(0);
        setLastSyncedAtConfigs(0);
        setLastSyncedAtNotes(0);
        setSyncResult(EMPTY_SYNC_RESULT);
        bookPull.current = null;
        setSyncedBooks(null);
        setSyncedConfigs(null);
        setSyncedNotes(null);
      }),
    [],
  );

  useEffect(() => {
    if (!bookKey) return;
    setIsSyncing(bookKey, syncing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey, syncing]);

  useEffect(() => {
    if (!settings.version) return;
    if (bookKey && !config?.location) return;
    if (stateGeneration === generation && lastSyncedAtInited) return;

    const lastSyncedBooksAt = settings.lastSyncedAtBooks ?? 0;
    const lastSyncedConfigsAt = config?.lastSyncedAtConfig ?? settings.lastSyncedAtConfigs ?? 0;
    const lastSyncedNotesAt = config?.lastSyncedAtNotes ?? settings.lastSyncedAtNotes ?? 0;
    const now = Date.now();
    setLastSyncedAtBooks(
      now - lastSyncedBooksAt > 3 * ONE_DAY_IN_MS ? 0 : lastSyncedBooksAt - ONE_DAY_IN_MS,
    );
    setLastSyncedAtConfigs(
      now - lastSyncedConfigsAt > 3 * ONE_DAY_IN_MS ? 0 : lastSyncedConfigsAt - ONE_DAY_IN_MS,
    );
    setLastSyncedAtNotes(
      now - lastSyncedNotesAt > 3 * ONE_DAY_IN_MS ? 0 : lastSyncedNotesAt - ONE_DAY_IN_MS,
    );
    setLastSyncedAtInited(true);
    setStateGeneration(generation);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey, settings, config, generation]);

  /** Newest change this device already had before a sync, from the live store. */
  const lastSeenAt = (type: SyncType, bookId?: string) => {
    const latest = useSettingsStore.getState().settings;
    // The live config: a push moments ago moved lastPushedAt, and a pull brings
    // this device's own push back, since the server doesn't tell devices apart.
    const book = bookId && bookKey ? getConfig(bookKey) : null;
    if (type === 'configs') {
      if (!bookId) return latest.lastSyncedAtConfigs ?? 0;
      return Math.max(book?.lastSyncedAtConfig ?? 0, book?.lastPushedAtConfig ?? 0);
    }
    if (!bookId) return latest.lastSyncedAtNotes ?? 0;
    return Math.max(book?.lastSyncedAtNotes ?? 0, book?.lastPushedAtNotes ?? 0);
  };

  const saveBookCursor = useCallback(
    (cursor: number) => {
      setLastSyncedAtBooks(cursor);
      const latest = useSettingsStore.getState().settings;
      setSettings({ ...latest, lastSyncedAtBooks: cursor });
      return saveSettings(envConfig, useSettingsStore.getState().settings, generation);
    },
    [generation, envConfig, setSettings, saveSettings],
  );

  const finishBookPull = useCallback(
    (books: Book[], retry: Book[] = []) => {
      const pending = bookPull.current;
      if (!isServerGenerationCurrent(generation) || pending?.books !== books) return;
      if (retry.length) {
        pending.retry = retry;
        return;
      }
      bookPull.current = null;
      void saveBookCursor(pending.cursor).catch((error) => {
        if (isServerGenerationCurrent(generation))
          console.error('Failed to save books cursor:', error);
      });
    },
    [generation, saveBookCursor],
  );

  // bookId is for configs and notes only, if bookId is provided, only pull changes for that book
  // and update the lastSyncedAt for that book in the book config
  const pullChanges = async (
    type: SyncType,
    since: number,
    setLastSyncedAt: React.Dispatch<React.SetStateAction<number>>,
    setSyncing: React.Dispatch<React.SetStateAction<boolean>>,
    bookId?: string,
    metaHash?: string,
  ) => {
    if (!isServerGenerationCurrent(generation)) return 0;
    // A second (even empty) pull must not overtake an outstanding write.
    const pending = type === 'books' ? bookPull.current : null;
    if (pending && !pending.retry) return 0;
    setSyncing(true);
    setSyncError(null);

    try {
      let records: BookDataRecord[] | null | undefined;
      if (type === 'books' && !bookId && !metaHash) {
        records = await pullBooksPaged(async (cursor, limit) => {
          if (!isServerGenerationCurrent(generation)) throw new Error('Server changed');
          const result = await syncClient.pullChanges(cursor, type, undefined, undefined, limit);
          if (!isServerGenerationCurrent(generation)) throw new Error('Server changed');
          return (result as unknown as Record<string, BookDataRecord[] | null | undefined>)[type];
        }, since);
      } else {
        const result = await syncClient.pullChanges(since, type, bookId, metaHash);
        records = (result as unknown as Record<string, BookDataRecord[] | null | undefined>)[type];
      }
      if (!isServerGenerationCurrent(generation)) return 0;
      setSyncResult({ ...syncResult, [type]: records });
      // A pull looks back further than the cursor, so it brings records again.
      const seenUpTo = lastSeenAt(type, bookId);
      const newRecords = records?.filter((rec) => computeMaxTimestamp([rec]) > seenUpTo);
      recordCloudFlow('pull', type, countSyncedRecords(type, newRecords));
      if (type === 'books' && (records?.length || pending)) {
        const delta = records ?? [];
        // Pull from the last committed cursor as usual, but don't replay
        // successful rows over local edits. Newer remote rows supersede retries.
        const books = toBooks(
          pending && since
            ? delta.filter((row) => computeMaxTimestamp([row]) > pending.cursor)
            : delta,
        );
        if (pending?.retry) {
          const fresh = new Set(books.map((book) => book.hash));
          for (const book of pending.retry) if (!fresh.has(book.hash)) books.push(book);
        }
        // A forced refresh can include rows older than the previous cursor.
        // A restart after a partial write must still fetch those rows.
        if (since === 0 && useSettingsStore.getState().settings.lastSyncedAtBooks) {
          await saveBookCursor(0);
          if (!isServerGenerationCurrent(generation)) return 0;
        }
        bookPull.current = {
          books,
          cursor: Math.max(pending?.cursor ?? 0, computeMaxTimestamp(delta)),
        };
        setSyncedBooks(books);
        return countSyncedRecords(type, records);
      }
      if (type === 'books' && records) setSyncedBooks([]);
      if (since > 1000 && !records?.length) return 0;
      // For since <= 1000, we set lastSyncedAt to now if no records returned
      const maxTime = records?.length ? computeMaxTimestamp(records) : Date.now();
      setLastSyncedAt(maxTime);

      // due to closures in React hooks the settings might be stale
      // we need to fetch the latest settings from store
      const settings = useSettingsStore.getState().settings;
      switch (type) {
        case 'books':
          settings.lastSyncedAtBooks = maxTime;
          setSettings(settings);
          break;
        case 'configs':
          if (!bookId) {
            settings.lastSyncedAtConfigs = maxTime;
            setSettings(settings);
          } else if (bookKey) {
            setConfig(bookKey, { lastSyncedAtConfig: maxTime });
          }
          break;
        case 'notes':
          if (!bookId) {
            settings.lastSyncedAtNotes = maxTime;
            setSettings(settings);
          } else if (bookKey) {
            setConfig(bookKey, { lastSyncedAtNotes: maxTime });
          }
          break;
      }
      return countSyncedRecords(type, records);
    } catch (err: unknown) {
      if (!isServerGenerationCurrent(generation)) return 0;
      console.error(err);
      recordCloudFlow(
        'pull',
        type,
        0,
        err instanceof Error ? err.message : `Error pulling ${type}`,
      );
      if (err instanceof Error) {
        // Read live store settings, not the stale hook closure (see below).
        const latest = useSettingsStore.getState().settings;
        if (err.message.includes('Not authenticated') && latest.keepLogin) {
          latest.keepLogin = false;
          setSettings(latest);
          navigateToLogin(router);
        }
        setSyncError(err.message || `Error pulling ${type}`);
      } else {
        setSyncError(`Error pulling ${type}`);
      }
      return 0;
    } finally {
      if (isServerGenerationCurrent(generation)) {
        setSyncing(false);
        // Persist the LIVE store settings, never the hook-closure `settings`
        // captured at this pull's render. On a slow connection a settings
        // change that lands mid-pull (notably a WebDAV connect, which is the
        // only integration not re-hydrated from the server replica) would be
        // silently overwritten on disk here and read back as "Not connected"
        // after the app is reopened. Issue #4780.
        if (type !== 'books' || !bookPull.current) {
          saveSettings(envConfig, useSettingsStore.getState().settings, generation);
        }
      }
    }
  };

  const pushChanges = async (payload: SyncData): Promise<boolean> => {
    if (!isServerGenerationCurrent(generation)) return false;
    setSyncing(true);
    setSyncError(null);
    const pushedTypes = (['books', 'configs', 'notes'] as const).filter((type) => payload[type]);

    try {
      const result = await syncClient.pushChanges(payload);
      if (!isServerGenerationCurrent(generation)) return false;
      setSyncResult(result);
      if (result.books && !bookPull.current) setSyncedBooks(toBooks(result.books));
      for (const type of pushedTypes) {
        const seenUpTo = lastSeenAt(type, bookKey);
        const rows = (payload[type] ?? []) as { updatedAt?: number }[];
        const changed = rows.filter((row) => (row.updatedAt ?? seenUpTo + 1) > seenUpTo);
        recordCloudFlow('push', type, changed.length);
      }
      return true;
    } catch (err: unknown) {
      if (!isServerGenerationCurrent(generation)) return false;
      console.error(err);
      const message = err instanceof Error ? err.message : 'Error pushing changes';
      for (const type of pushedTypes) recordCloudFlow('push', type, 0, message);
      if (err instanceof Error) {
        setSyncError(err.message || 'Error pushing changes');
      } else {
        setSyncError('Error pushing changes');
      }
      return false;
    } finally {
      if (isServerGenerationCurrent(generation)) setSyncing(false);
    }
  };

  const syncBooks = useCallback(
    async (books?: Book[], op: SyncOp = 'both', since?: number) => {
      if (stateGeneration !== generation || !lastSyncedAtInited) return;
      if (!isSyncCategoryEnabled('book')) return;
      if ((op === 'push' || op === 'both') && books?.length) {
        await pushChanges({ books });
      }
      if (op === 'pull' || op === 'both') {
        return await pullChanges(
          'books',
          since ?? lastSyncedAtBooks + 1,
          setLastSyncedAtBooks,
          setSyncingBooks,
        );
      }
      return;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lastSyncedAtInited, lastSyncedAtBooks, generation, stateGeneration],
  );

  const syncConfigs = useCallback(
    async (bookConfigs?: BookConfig[], bookId?: string, metaHash?: string, op: SyncOp = 'both') => {
      if (stateGeneration !== generation || (!bookId && !lastSyncedAtInited)) return;
      if (!isSyncCategoryEnabled('progress')) return;
      if ((op === 'push' || op === 'both') && bookConfigs?.length) {
        const pushed = await pushChanges({ configs: bookConfigs });
        if (pushed && bookId && bookKey) {
          setConfig(bookKey, { lastPushedAtConfig: Date.now() });
        }
      }
      if (op === 'pull' || op === 'both') {
        await pullChanges(
          'configs',
          lastSyncedAtConfigs,
          setLastSyncedAtConfigs,
          setSyncingConfigs,
          bookId,
          metaHash,
        );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lastSyncedAtInited, lastSyncedAtConfigs, generation, stateGeneration],
  );

  const syncNotes = useCallback(
    async (bookNotes?: BookNote[], bookId?: string, metaHash?: string, op: SyncOp = 'both') => {
      if (stateGeneration !== generation || !lastSyncedAtInited) return;
      if (!isSyncCategoryEnabled('note')) return;
      let pushed: boolean | undefined;
      if ((op === 'push' || op === 'both') && bookNotes?.length) {
        pushed = await pushChanges({ notes: bookNotes });
        if (pushed && bookId && bookKey) {
          setConfig(bookKey, { lastPushedAtNotes: Date.now() });
        }
      }
      if (op === 'pull' || op === 'both') {
        await pullChanges(
          'notes',
          lastSyncedAtNotes,
          setLastSyncedAtNotes,
          setSyncingNotes,
          bookId,
          metaHash,
        );
      }
      return pushed;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lastSyncedAtInited, lastSyncedAtNotes, generation, stateGeneration],
  );

  useEffect(() => {
    if (stateGeneration === generation && isServerGenerationCurrent(generation) && !syncing) {
      const { configs: dbBookConfigs, notes: dbBookNotes } = syncResult;
      const configs = dbBookConfigs?.map((dbBookConfig) =>
        transformsFromDB['configs'](dbBookConfig as unknown as DBBookConfig),
      );
      const notes = dbBookNotes?.map((dbBookNote) =>
        transformsFromDB['notes'](dbBookNote as unknown as DBBookNote),
      );
      if (configs) setSyncedConfigs(configs);
      if (notes) setSyncedNotes(notes);
    }
  }, [syncResult, syncing, generation, stateGeneration]);

  const current = stateGeneration === generation && isServerGenerationCurrent(generation);
  return {
    syncing: current && (syncingBooks || syncingConfigs || syncingNotes),
    syncError: current ? syncError : null,
    syncResult: current ? syncResult : EMPTY_SYNC_RESULT,
    syncedBooks: current ? syncedBooks : null,
    finishBookPull: current ? finishBookPull : undefined,
    syncedConfigs: current ? syncedConfigs : null,
    syncedNotes: current ? syncedNotes : null,
    lastSyncedAtBooks: current ? lastSyncedAtBooks : 0,
    lastSyncedAtNotes: current ? lastSyncedAtNotes : 0,
    lastSyncedAtConfigs: current ? lastSyncedAtConfigs : 0,
    useSyncInited: current && lastSyncedAtInited,
    pullChanges,
    pushChanges,
    syncBooks,
    syncConfigs,
    syncNotes,
  };
}
