// Simulate a shared lock manager without replacing jsdom's Navigator instance.
export function installLocks(onBlocked?: () => void) {
  const active = new Map<string, Promise<unknown>>();
  const request = (name: string, task: () => Promise<unknown>) => {
    if (active.has(name)) onBlocked?.();
    const next = (active.get(name) ?? Promise.resolve()).then(task, task);
    active.set(name, next);
    return next.finally(() => {
      if (active.get(name) === next) active.delete(name);
    });
  };
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
}

export function removeLocks() {
  Reflect.deleteProperty(navigator, 'locks');
}
