import type { StatisticsDb } from './statisticsDb';
import type { SyncClient, StatPageRecord, StatBookRecord } from '@/libs/sync';
import type { PageStatEvent, StatBook } from '@/types/statistics';
import { getAPIBaseUrl } from '@/services/environment';
import { getUserID } from '@/utils/access';
import {
  getRuntimeConfig,
  getServerGeneration,
  isServerGenerationCurrent,
} from '@/services/runtimeConfig';

type PushClient = Pick<SyncClient, 'pushChanges'>;
type PullClient = Pick<SyncClient, 'pullChanges'>;

const toWirePage = (e: PageStatEvent): StatPageRecord => ({
  book_hash: e.bookMd5,
  page: e.page,
  start_time: e.startTime,
  duration: e.duration,
  total_pages: e.totalPages,
});

const toWireBook = (b: StatBook): StatBookRecord => ({
  book_hash: b.bookMd5,
  title: b.title,
  authors: b.authors,
});

/** Events per push request — bounds request size for a large offline backlog. */
const PUSH_CHUNK = 500;
/** Page events per pull request — bounds the receiving device's memory. */
const PULL_PAGE = 1000;

/**
 * Push local events newer than the push cursor, in bounded chunks. The cursor
 * advances per successful chunk, so an interrupted push (e.g. a 1000-event
 * backlog over flaky network) resumes from the last chunk rather than restarting.
 */
export async function pushStats(stats: StatisticsDb, client: PushClient): Promise<void> {
  const generation = getServerGeneration();
  if (!isServerGenerationCurrent(generation)) return;
  const userId = await getUserID();
  if (!userId || !isServerGenerationCurrent(generation)) return;
  // A new activation gets a fresh authStorageId. Only the destination and
  // account survive a round trip; the generation still guards in-flight work.
  const server = JSON.stringify([getAPIBaseUrl(), getRuntimeConfig()?.supabaseUrl]);
  const owner = { server, userId };
  const isCurrent = async () =>
    isServerGenerationCurrent(generation) &&
    (await getUserID()) === userId &&
    isServerGenerationCurrent(generation);
  const pending = await stats.prepareReadestPush(owner, isCurrent);
  if (!pending || pending.events.length === 0) return;
  const { events, books, ids } = pending;
  const bookByHash = new Map(books.map((b) => [b.bookMd5, b]));
  let i = 0;
  while (i < events.length) {
    if ((await getUserID()) !== userId || !isServerGenerationCurrent(generation)) return;
    let end = Math.min(i + PUSH_CHUNK, events.length);
    // Never split a start_time across chunks — advancing the push cursor past it
    // would drop the remaining same-second events (e.g. split-view) on resume.
    const lastStart = events[end - 1]!.startTime;
    while (end < events.length && events[end]!.startTime === lastStart) end++;
    const chunk = events.slice(i, end);
    const seen = new Set<string>();
    const chunkBooks: StatBookRecord[] = [];
    for (const e of chunk) {
      if (seen.has(e.bookMd5)) continue;
      seen.add(e.bookMd5);
      const b = bookByHash.get(e.bookMd5);
      if (b) chunkBooks.push(toWireBook(b));
    }
    // The client checks the owner against the same session it uses for the POST.
    await client.pushChanges({ statBooks: chunkBooks, statPages: chunk.map(toWirePage) }, userId);
    if (!isServerGenerationCurrent(generation)) return;
    await stats.acknowledgeReadestPush(owner, ids.slice(i, end), lastStart, isCurrent);
    i = end;
  }
}

/**
 * Pull events since the pull cursor in bounded pages, applying each before
 * fetching the next so memory stays flat and a fresh-device backfill is
 * resumable (the cursor persists between pages). The server completes the
 * trailing millisecond of each page, so a strict `> cursor` next pull never
 * skips rows that share an `updated_at`.
 */
export async function pullStats(stats: StatisticsDb, client: PullClient): Promise<void> {
  const generation = getServerGeneration();
  const isCurrent = () => isServerGenerationCurrent(generation);
  const key = generation.authStorageId
    ? (`readest:${generation.authStorageId}:pull` as const)
    : 'pull';
  while (isCurrent()) {
    const since = await stats.getCursor(key);
    if (!isCurrent()) return;
    const res = await client.pullChanges(since, 'stats', undefined, undefined, PULL_PAGE);
    if (!isCurrent()) return;
    const wireBooks = (res.statBooks ?? []) as StatBookRecord[];
    const wirePages = (res.statPages ?? []) as StatPageRecord[];
    if (wireBooks.length === 0 && wirePages.length === 0) break;
    const books: StatBook[] = wireBooks.map((b) => ({
      bookMd5: b.book_hash,
      title: b.title,
      authors: b.authors,
    }));
    const events: PageStatEvent[] = wirePages.map((p) => ({
      bookMd5: p.book_hash,
      page: p.page,
      startTime: p.start_time,
      duration: p.duration,
      totalPages: p.total_pages,
    }));
    await stats.applyRemoteEvents(books, events, isCurrent);
    if (!isCurrent()) return;
    // Advance the cursor to the newest page-event updated_at_ms. Stop when a
    // page yields no further page-event progress (covers the empty-pages and
    // the all-books-no-pages cases, and guards against a stalled cursor).
    const newest = wirePages.reduce((m, p) => Math.max(m, p.updated_at_ms ?? 0), since);
    if (newest <= since) break;
    await stats.setCursor(key, newest);
  }
}
