import { FileSystem, SaveLibraryBooksOptions } from '@/types/system';
import { Book } from '@/types/book';
import { getBookChangedAt, getLibraryFilename } from '@/utils/book';
import { withLibraryLock } from './libraryLock';
import { safeLoadJSON, safeSaveJSON } from './persistence';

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

export async function saveLibraryBooks(
  fs: FileSystem,
  books: Book[],
  options?: SaveLibraryBooksOptions,
): Promise<void> {
  const changed = options?.changedHashes;
  const rows =
    changed && !options?.replace ? books.filter((book) => changed.has(book.hash)) : books;
  const incoming = rows.map(({ coverImageUrl: _coverImageUrl, ...rest }) => rest);

  const filename = getLibraryFilename();
  await withLibraryLock(filename, async () => {
    const check = options?.assertCurrent;
    check?.();
    if (options?.replace) {
      await safeSaveJSON(fs, filename, 'Books', incoming, check);
      return;
    }

    // Merge-floor: treat the on-disk library as a floor. A routine save may add
    // new books or modify existing rows (including setting `deletedAt`
    // tombstones), but it must never silently drop a book that exists on disk.
    // This stops a stale or partially-loaded in-memory library (e.g. the
    // cold-start "Open with" race) from wiping library.json. Deliberate removals
    // must go through `{ replace: true }`.
    const existing = await safeLoadJSON<Book[]>(fs, filename, 'Books', [], check);
    const merged = new Map<string, Book>();
    for (const book of existing) merged.set(book.hash, book);
    for (const book of incoming) {
      const stored = merged.get(book.hash);
      if (stored && options?.original) {
        const before = options.original.get(book.hash);
        if (
          !before ||
          getBookChangedAt(stored) > getBookChangedAt(before) ||
          (stored.deletedAt ?? null) !== (before.deletedAt ?? null)
        ) {
          throw new Error('Library changed during inbox import');
        }
      }
      // An unrelated save from a still-open reader can contain the pre-import
      // shelf. Only a newer edit/reimport may revive a retired hash.
      if (stored?.deletedAt && !book.deletedAt && stored.deletedAt > book.updatedAt) continue;
      merged.set(book.hash, book);
    }
    await safeSaveJSON(fs, filename, 'Books', Array.from(merged.values()), check);
  });
}
