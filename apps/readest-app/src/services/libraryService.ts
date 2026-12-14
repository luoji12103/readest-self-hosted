import { FileSystem, SaveLibraryBooksOptions } from '@/types/system';
import { Book } from '@/types/book';
import { getLibraryFilename } from '@/utils/book';
import { pendingBookImports } from './bookImportChanges';
import { withLibraryLock } from './libraryLock';
import { loadJSONFile, safeLoadJSON, safeSaveJSON } from './persistence';

const COVER_CONCURRENCY = 20;

async function processInBatches<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn));
  }
}

export async function loadLibraryBooks(
  fs: FileSystem,
  generateCoverImageUrl: (book: Book) => Promise<string>,
): Promise<Book[]> {
  const libraryFilename = getLibraryFilename();

  if (!(await fs.exists('', 'Books'))) {
    await fs.createDir('', 'Books', true);
  }

  const books = await withLibraryLock(libraryFilename, () =>
    safeLoadJSON<Book[]>(fs, libraryFilename, 'Books', []),
  );

  await processInBatches(books, COVER_CONCURRENCY, async (book) => {
    book.coverImageUrl = await generateCoverImageUrl(book);
    book.updatedAt ??= book.lastUpdated || Date.now();
  });

  return books;
}

function sameVersion(stored?: Book, before?: Book): boolean {
  if (!stored || !before) return stored === before;
  return (
    stored.hash === before.hash &&
    (stored.deletedAt ?? null) === (before.deletedAt ?? null) &&
    (stored.updatedAt ?? stored.lastUpdated) === before.updatedAt &&
    stored.groupUpdatedAt === before.groupUpdatedAt &&
    stored.metadataUpdatedAt === before.metadataUpdatedAt &&
    stored.coverUpdatedAt === before.coverUpdatedAt &&
    stored.readingStatusUpdatedAt === before.readingStatusUpdatedAt
  );
}

// Loading the UI can recover from a backup or show an empty shelf. A merge
// must never use that fallback to overwrite an unreadable, newer index.
async function loadLibraryForMerge(
  fs: FileSystem,
  filename: string,
  assertCurrent?: () => void,
): Promise<Book[]> {
  for (const path of [filename, `${filename}.bak`]) {
    const result = await loadJSONFile(fs, path, 'Books');
    if (result.success) {
      if (!Array.isArray(result.data)) throw new Error(`Invalid library index: ${path}`);
      if (path !== filename) {
        // The main file is confirmed missing. Restore the committed shelf before
        // safeSaveJSON can truncate its only remaining copy.
        assertCurrent?.();
        await fs.writeFile(filename, 'Books', JSON.stringify(result.data));
      }
      return result.data;
    }
    if (await fs.exists(path, 'Books', { throwOnError: true })) throw result.error;
  }
  return [];
}

export async function saveLibraryBooks(
  fs: FileSystem,
  books: Book[],
  options?: SaveLibraryBooksOptions,
): Promise<void> {
  const changed = options?.changedHashes;
  const rows =
    changed && !options?.replace ? books.filter((book) => changed.has(book.hash)) : books;
  const imports = rows.map((book) => pendingBookImports.get(book));
  const incoming = rows.map(({ coverImageUrl: _coverImageUrl, ...rest }) => rest);

  const filename = getLibraryFilename();
  await withLibraryLock(filename, async () => {
    const check = options?.assertCurrent;
    check?.();
    const existing =
      options?.replace && !check ? [] : await loadLibraryForMerge(fs, filename, check);
    const guard = check && { assertCurrent: check, previous: existing };
    if (options?.replace) {
      await safeSaveJSON(fs, filename, 'Books', incoming, guard);
      return;
    }

    // Merge-floor: treat the on-disk library as a floor. A routine save may add
    // new books or modify existing rows (including setting `deletedAt`
    // tombstones), but it must never silently drop a book that exists on disk.
    // This stops a stale or partially-loaded in-memory library (e.g. the
    // cold-start "Open with" race) from wiping library.json. Deliberate removals
    // must go through `{ replace: true }`.
    const merged = new Map<string, Book>();
    for (const book of existing) merged.set(book.hash, book);
    for (const [index, book] of incoming.entries()) {
      const stored = merged.get(book.hash);
      const before = options?.original?.get(book.hash);
      if (options?.original && !sameVersion(stored, before)) {
        throw new Error('Library changed during import');
      }
      // Progress saves can be newer than a deletion. Only an import or sync
      // that observed this exact tombstone may deliberately replace it.
      const syncRestore = options?.restored?.get(book.hash);
      if (syncRestore && !sameVersion(stored, syncRestore)) {
        throw new Error('Library changed during sync');
      }
      const restored = imports[index]?.restored ?? syncRestore;
      if (stored?.deletedAt && !book.deletedAt && !before?.deletedAt) {
        if (!restored && !imports[index] && !options?.requirePersisted) continue;
        if (!sameVersion(stored, restored))
          throw new Error('Library changed during book restoration');
      }
      merged.set(book.hash, book);
    }
    await safeSaveJSON(fs, filename, 'Books', Array.from(merged.values()), guard);
  });
  for (const [index, book] of rows.entries()) {
    if (imports[index] && pendingBookImports.get(book) === imports[index])
      pendingBookImports.delete(book);
  }
}
