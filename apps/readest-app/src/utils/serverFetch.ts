import { anySignal } from '@/services/reedy/runtime/abort';

// Older native WebViews implement AbortController without throwIfAborted or AbortSignal.any.
export const checkAbort = (signal: AbortSignal): void => {
  if (signal.aborted) throw signal.reason ?? new DOMException('Request aborted', 'AbortError');
};

/** A request belongs to the server that was active when the operation began. */
export async function fetchForServer(
  server: AbortSignal,
  input: RequestInfo | URL,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const caller = init.signal ?? (input instanceof Request ? input.signal : undefined);
  const combined =
    caller && caller !== server
      ? typeof AbortSignal.any === 'function'
        ? { signal: AbortSignal.any([server, caller]) }
        : anySignal(server, caller)
      : { signal: server };
  let cleanup = 'cleanup' in combined ? combined.cleanup : undefined;
  try {
    checkAbort(combined.signal);
    const response = await fetchImpl(input, { ...init, signal: combined.signal });
    checkAbort(combined.signal); // Some native transports still resolve after cancellation.
    if (cleanup && response.body) {
      // fetch resolves at headers. Keep forwarding both signals while a stream
      // or download is still being read, even on WebViews without native any().
      const stream = new TransformStream<Uint8Array, Uint8Array>();
      void response.body.pipeTo(stream.writable).then(cleanup, cleanup);
      cleanup = undefined;
      return Object.defineProperties(new Response(stream.readable, response), {
        url: { value: response.url },
        redirected: { value: response.redirected },
        type: { value: response.type },
      });
    }
    return response;
  } finally {
    cleanup?.();
  }
}
