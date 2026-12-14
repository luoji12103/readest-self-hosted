// Library and reader windows share the same files. Older WebViews without
// Web Locks can still serialize callers within this window.
const pending = new Map<string, Promise<void>>();

export async function withLibraryLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) {
    return navigator.locks.request(`readest-library:${path}`, task);
  }
  const previous = pending.get(path);
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  pending.set(path, promise);
  try {
    await previous;
    return await task();
  } finally {
    release();
    if (pending.get(path) === promise) pending.delete(path);
  }
}
