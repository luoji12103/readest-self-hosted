import type { Book } from '@/types/book';

// Single-file callers pass only the returned Book to updateBooks; batch callers
// checkpoint the shelf directly. Carry the other rows to either caller without
// serializing them into books or granting future reader snapshots restore rights.
export const pendingBookImports = new WeakMap<Book, { retired: Book[]; restored?: Book }>();
