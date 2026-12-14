import { useCallback, useEffect, useRef } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useSettingsStore } from '@/store/settingsStore';
import { useLibraryStore } from '@/store/libraryStore';
import { fetchWithAuth } from '@/utils/fetch';
import { getAPIBaseUrl } from '@/services/environment';
import { isTauriAppPlatform } from '@/services/environment';
import { ingestFile } from '@/services/ingestService';
import { drainInbox, DEFAULT_MAX_ITEMS_PER_PASS } from '@/services/send/inboxDrainer';
import { recordFlow } from '@/services/sync/dataFlow/log';
import { isInboxDrainEnabled } from '@/services/send/devicePrefs';
import { isServerGenerationCurrent, type ServerGeneration } from '@/services/runtimeConfig';
import { useServerGeneration } from './useServerGeneration';
import {
  convertToEpubWithWorker,
  convertFileIfNeeded,
} from '@/services/send/conversion/conversionWorker';
import type { DBSendInboxItem } from '@/types/sendRecords';

// Each pass costs an auth check plus the claim RPC on Supabase, even with an
// empty inbox, so the background poll stays slow; returning to the window
// drains sooner, throttled to once a minute.
const DRAIN_INTERVAL_MS = 5 * 60_000;
const DRAIN_THROTTLE_MS = 60_000;
const DEVICE_ID_KEY = 'readest-send-device-id';

// Module-level so the throttle survives the library page remounting (e.g.
// opening a book and coming back), which would otherwise claim again at once.
let lastDrain: { generation: ServerGeneration; at: number } | undefined;

function getDeviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

const INBOX_PULL = { connector: 'send', direction: 'pull', kind: 'books' } as const;

/**
 * Background controller that drains the Send to Readest inbox. Mounted once in
 * the library/app shell — runs when the app returns to the foreground and on a
 * 5-minute interval while visible, whenever a user is signed in. Not part of
 * useBooksSync: this does network downloads and CPU-bound conversion that must
 * stay off the throttled cover-sync path.
 */
export function useInboxDrainer(): void {
  const { envConfig, appService } = useEnv();
  const { user } = useAuth();
  const { settings } = useSettingsStore();
  const generation = useServerGeneration();
  const runningRef = useRef<ServerGeneration | null>(null);

  const runDrain = useCallback(async () => {
    const isCurrent = () => isServerGenerationCurrent(generation);
    const assertCurrent = () => {
      if (!isCurrent()) throw new DOMException('Server changed', 'AbortError');
    };
    if (!user || !appService || !isCurrent() || runningRef.current === generation) return;
    // Per-device opt-out: this device does not claim/process inbox items.
    if (!isInboxDrainEnabled()) return;
    // Throttle: focus, visibility and remounts fire in bursts, so drain (and so
    // claim_inbox_item) at most once a minute.
    if (lastDrain?.generation === generation && Date.now() - lastDrain.at < DRAIN_THROTTLE_MS)
      return;
    lastDrain = { generation, at: Date.now() };
    runningRef.current = generation;
    try {
      const device = getDeviceId();
      const apiBase = getAPIBaseUrl();

      // All inbox state changes route through /api/send/* rather than calling
      // Supabase directly.
      const postJSON = async (path: string, body: object) => {
        assertCurrent();
        const res = await fetchWithAuth(`${apiBase}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return res.json();
      };

      const claimRow = async (): Promise<DBSendInboxItem | null> => {
        const { item } = (await postJSON('/send/inbox/claim', { device })) as {
          item: DBSendInboxItem | null;
        };
        return item;
      };

      const resolvePayload = async (item: DBSendInboxItem): Promise<File> => {
        assertCurrent();
        if (item.kind === 'url') {
          const html = await fetchUrlHtml(item.url!, apiBase, generation.signal);
          assertCurrent();
          const book = await convertToEpubWithWorker({
            kind: 'article',
            html,
            url: item.url!,
          });
          return book.file;
        }
        // file / html: download the R2 payload via the signed-URL endpoint.
        const res = await fetchWithAuth(`${apiBase}/send/inbox/${item.id}/payload`, {
          method: 'GET',
        });
        if (!res.ok) throw new Error(`Payload download failed (${res.status})`);
        const { downloadUrl } = (await res.json()) as { downloadUrl: string };
        assertCurrent();
        const fileRes = await fetch(downloadUrl, { signal: generation.signal });
        if (!fileRes.ok) throw new Error(`Payload fetch failed (${fileRes.status})`);
        const bytes = await fileRes.arrayBuffer();
        assertCurrent();
        const filename = item.filename ?? 'document';

        if (item.kind === 'html') {
          // A captured page from the bookmarklet / browser extension carries
          // `url` (the source); run Readability so the EPUB is just the
          // article body, not the surrounding page chrome. A standalone
          // .html attachment (no url) gets converted as a document.
          if (item.url) {
            const html = new TextDecoder('utf-8').decode(bytes);
            const book = await convertToEpubWithWorker({
              kind: 'article',
              html,
              url: item.url,
            });
            return book.file;
          }
          const book = await convertToEpubWithWorker({
            kind: 'html',
            bytes,
            fileName: filename,
          });
          return book.file;
        }
        // file kind: convert documents to EPUB, import native formats as-is.
        return convertFileIfNeeded(new File([bytes], filename));
      };

      const importItem = async (file: File, item: DBSendInboxItem): Promise<void> => {
        assertCurrent();
        // Dedup against the real library and finish any cold-start load before
        // the generation check that publishes the import via updateBooks.
        if (!useLibraryStore.getState().libraryLoaded) {
          const loaded = await appService.loadLibraryBooks();
          assertCurrent();
          const state = useLibraryStore.getState();
          if (!state.libraryLoaded) state.setLibrary(loaded);
        }
        const { library } = useLibraryStore.getState();
        const book = await ingestFile(
          {
            file,
            books: library,
            subjectTag: item.subject_tag ?? undefined,
            forceUpload: true,
          },
          {
            appService,
            settings,
            isLoggedIn: true,
            serverGeneration: generation,
            commitBooks: (changes, original) => {
              const check = () => {
                assertCurrent();
                const state = useLibraryStore.getState();
                for (const { hash } of changes) {
                  if (state.getBookByHash(hash) !== original.get(hash)) {
                    throw new Error('Library changed during inbox import');
                  }
                }
              };
              return useLibraryStore.getState().updateBooks(envConfig, changes, {
                requirePersisted: true,
                assertCurrent: check,
                original,
              });
            },
          },
        );
        assertCurrent();
        if (!book) throw new Error('Import produced no book');
      };

      const { processed, failed } = await drainInbox(
        {
          claimItem: claimRow,
          renewClaim: async (id) => {
            if (!isCurrent()) return false;
            const { ok } = (await postJSON(`/send/inbox/${id}/transition`, {
              action: 'renew',
              device,
            })) as { ok: boolean };
            return ok;
          },
          completeItem: async (id) => {
            const { ok } = (await postJSON(`/send/inbox/${id}/transition`, {
              action: 'complete',
              device,
            })) as { ok: boolean };
            return ok;
          },
          failItem: async (id, error) => {
            if (!isCurrent()) return false;
            const { ok } = (await postJSON(`/send/inbox/${id}/transition`, {
              action: 'fail',
              device,
              error: error.slice(0, 500),
            })) as { ok: boolean };
            return ok;
          },
          resolvePayload,
          importItem,
        },
        DEFAULT_MAX_ITEMS_PER_PASS,
        generation.signal,
      );
      if (!isCurrent()) return;
      recordFlow({ ...INBOX_PULL, count: processed });
      if (failed > 0) recordFlow({ ...INBOX_PULL, error: `${failed} failed` });
    } catch (err) {
      if (!isCurrent()) return;
      console.warn('Inbox drain pass failed:', err);
      const error = err instanceof Error ? err.message : String(err);
      // At startup the drain can beat the session. A session that's really
      // gone fails the connection check, so this isn't a broken inbox.
      if (error !== 'Not authenticated') recordFlow({ ...INBOX_PULL, error });
    } finally {
      if (runningRef.current === generation) runningRef.current = null;
    }
  }, [user, appService, settings, envConfig, generation]);

  useEffect(() => {
    if (!user) return;
    void runDrain();
    const isVisible = () => document.visibilityState !== 'hidden';
    const interval = setInterval(() => {
      if (isVisible()) void runDrain();
    }, DRAIN_INTERVAL_MS);
    const onFocus = () => void runDrain();
    const onVisibilityChange = () => {
      if (isVisible()) void runDrain();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [user, runDrain]);
}

/**
 * Fetch a page's HTML for article extraction. The browser cannot fetch
 * cross-origin pages, so web goes through the SSRF-guarded proxy; the Tauri
 * apps fetch directly.
 */
async function fetchUrlHtml(url: string, apiBase: string, signal: AbortSignal): Promise<string> {
  if (isTauriAppPlatform()) {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Could not fetch URL (${res.status})`);
    return res.text();
  }
  const res = await fetchWithAuth(`${apiBase}/send/fetch-url?url=${encodeURIComponent(url)}`, {
    method: 'GET',
  });
  if (!res.ok) throw new Error(`Could not fetch URL (${res.status})`);
  const { html } = (await res.json()) as { html: string };
  return html;
}
