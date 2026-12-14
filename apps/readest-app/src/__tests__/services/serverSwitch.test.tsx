import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ServerSettingsPanel from '@/components/settings/ServerSettingsPanel';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { SyncClient } from '@/libs/sync';
import { getAppAuthStorageKey } from '@/services/appAuthStorage';
import {
  getCustomServerConfigStorageKey,
  getServerGeneration,
  subscribeServerSwitchCleanup,
  loadCustomServerConfig,
} from '@/services/customServerConfig';
import { getAPIBaseUrl } from '@/services/environment';
import { getSupabaseClient, supabase } from '@/utils/supabase';

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (input: RequestInfo | URL, options?: RequestInit) => fetch(input, options),
}));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));
vi.mock('posthog-js', () => ({ default: { identify: vi.fn(), reset: vi.fn() } }));

const server = (id: string) => ({
  api: `https://readest-${id}.example.test`,
  supabase: `https://supa-${id}.example.test`,
  key: `sb_publishable_key_from_server_${id}`,
  credentials: { email: `reader-${id}@example.test`, password: `password-from-server-${id}` },
  session: {
    access_token: `access-from-server-${id}`,
    refresh_token: `refresh-from-server-${id}`,
    token_type: 'bearer',
    expires_in: 3600,
    user: {
      id: `user-from-server-${id}`,
      aud: 'authenticated',
      app_metadata: {},
      user_metadata: {},
    },
  },
});
const a = server('a');
const b = server('b');
type TestServer = typeof a;

const syncResult = { books: [], notes: [], configs: [] };
const syncPayload = { books: [{ title: 'New local book' }] };
const discovery = (s: TestServer) => `${s.api}/.well-known/readest-client-config.json`;
const password = (s: TestServer) => `${s.supabase}/auth/v1/token?grant_type=password`;
const refresh = (s: TestServer) => `${s.supabase}/auth/v1/token?grant_type=refresh_token`;
const logout = (s: TestServer) => `${s.supabase}/auth/v1/logout?scope=local`;
const sync = (s: TestServer) => `${s.api}/api/sync`;
const pull = (s: TestServer) => `${sync(s)}?since=7&type=books&book=&meta_hash=`;

type Http = {
  url: string;
  method: string;
  authorization: string | null;
  apikey: string | null;
  body: unknown;
};
const requests: {
  http: Http;
  headers: Headers;
  rawBody: string;
  signal: AbortSignal | null;
  redirect: RequestRedirect;
}[] = [];
const hold = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const responses = new Map<string, () => Promise<Response>>();
const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
  const request = new Request(input, init);
  const rawBody = await request.text();
  const { url, method, headers } = request;
  let body: unknown = rawBody || null;
  if (rawBody && headers.get('content-type')?.includes('application/json')) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      // Preserve malformed JSON too, so any unexpected payload still fails the wire assertion.
    }
  }
  requests.push({
    http: {
      url,
      method,
      authorization: headers.get('authorization'),
      apikey: headers.get('apikey'),
      body,
    },
    headers,
    rawBody,
    signal: init?.signal ?? (input instanceof Request ? input.signal : null),
    redirect: request.redirect,
  });
  const reply = responses.get(url);
  if (reply) return reply();
  for (const s of [a, b]) {
    if (url === discovery(s)) {
      return Response.json({ apiBaseUrl: s.api, supabaseUrl: s.supabase, supabaseAnonKey: s.key });
    }
    if (url === password(s) || url === refresh(s)) return Response.json(s.session);
    if (url === logout(s)) return new Response(null, { status: 204 });
    if (url === sync(s)) return Response.json(syncResult);
  }
  throw new Error(`Unexpected request: ${method} ${url}`);
});

type Frame = [string | null, string | null, string, string, Record<string, unknown>];
class Socket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static opened: Socket[] = [];
  readyState = Socket.CONNECTING;
  bufferedAmount = 0;
  frames: Frame[] = [];
  onopen?: () => void;
  onmessage?: (message: MessageEvent<string>) => void;
  onclose?: (event: CloseEvent) => void;

  constructor(public url: string) {
    Socket.opened.push(this);
  }

  send(data: string) {
    const frame: Frame = JSON.parse(data);
    this.frames.push(frame);
    const [joinRef, ref, topic, event] = frame;
    if (event === 'phx_join' || event === 'phx_leave') {
      queueMicrotask(() => {
        this.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify([
              joinRef,
              ref,
              topic,
              'phx_reply',
              { status: 'ok', response: {} },
            ]),
          }),
        );
      });
    }
  }

  open() {
    this.readyState = Socket.OPEN;
    this.onopen?.();
  }

  close(code = 1000, reason = '') {
    this.readyState = Socket.CLOSED;
    this.onclose?.(new CloseEvent('close', { code, reason, wasClean: true }));
  }
}

const get = (url: string, authorization: string | null = null): Http => ({
  url,
  method: 'GET',
  authorization,
  apikey: null,
  body: null,
});
const post = (url: string, authorization: string, apikey: string | null, body: unknown): Http => ({
  url,
  method: 'POST',
  authorization,
  apikey,
  body,
});
const passwordRequest = (s: TestServer, email = s.credentials.email) =>
  post(password(s), `Bearer ${s.key}`, s.key, {
    ...s.credentials,
    email,
    gotrue_meta_security: {},
  });
const logoutRequest = (s: TestServer) =>
  post(logout(s), `Bearer ${s.session.access_token}`, s.key, null);
const syncRequest = (s: TestServer) =>
  post(sync(s), `Bearer ${s.session.access_token}`, null, syncPayload);

const expectTraffic = (expected: Http[]) => {
  expect(requests.map(({ http }) => http)).toEqual(expected);
  const authRequests = requests.filter(({ http }) =>
    new URL(http.url).pathname.startsWith('/auth/v1/'),
  );
  expect(authRequests.map(({ redirect }) => redirect)).toEqual(authRequests.map(() => 'error'));
  for (const owner of [a, b]) {
    const foreign = owner === a ? b : a;
    const http = requests.filter(({ http }) =>
      [owner.api, owner.supabase].includes(new URL(http.url).origin),
    );
    const websocket = Socket.opened.filter(
      ({ url }) => new URL(url).host === new URL(owner.supabase).host,
    );
    expect(http.length).toBeGreaterThan(0);
    const wire = JSON.stringify([
      http.map(({ http, headers, rawBody }) => ({ ...http, headers: [...headers], rawBody })),
      websocket.map(({ url, frames }) => ({ url, frames })),
    ]);
    for (const secret of [
      foreign.key,
      foreign.session.access_token,
      foreign.session.refresh_token,
      foreign.session.user.id,
    ]) {
      expect(wire).not.toContain(secret);
    }
  }
};

function Account() {
  const { token, user } = useAuth();
  return (
    <output data-testid='account'>{token && user ? `${user.id}:${token}` : 'signed out'}</output>
  );
}

const mountApp = () => {
  render(
    <AuthProvider>
      <Account />
      <ServerSettingsPanel />
    </AuthProvider>,
  );
};

const signIn = async (s: TestServer) => {
  const client = getSupabaseClient();
  // Wait for the mounted provider's initial SDK session read before signing in.
  expect((await client.auth.getSession()).data.session).toBeNull();
  await act(async () => {
    const { data, error } = await supabase.auth.signInWithPassword(s.credentials);
    expect(error).toBeNull();
    expect(data.session?.access_token).toBe(s.session.access_token);
  });
  expectAccount(s);
  return client;
};

const expectAccount = (s: TestServer) => {
  expect(screen.getByTestId('account').textContent).toBe(
    `${s.session.user.id}:${s.session.access_token}`,
  );
  expect(localStorage.getItem(getAppAuthStorageKey('token'))).toBe(s.session.access_token);
  expect(localStorage.getItem(getAppAuthStorageKey('refresh_token'))).toBe(s.session.refresh_token);
  expect(JSON.parse(localStorage.getItem(getAppAuthStorageKey('user')) ?? 'null')).toEqual(
    s.session.user,
  );
};

const legacyKeys = ['token', 'refresh_token', 'user', 'lastRedirectAt'] as const;
const activeKeys = () => legacyKeys.map((key) => getAppAuthStorageKey(key));
const expectSignedOut = async (s: TestServer, previousKeys: string[] = []) => {
  expect(getAPIBaseUrl()).toBe(`${s.api}/api`);
  expect(screen.getByTestId('account').textContent).toBe('signed out');
  expect((await supabase.auth.getSession()).data.session).toBeNull();
  for (const key of [...legacyKeys, ...previousKeys, ...activeKeys()]) {
    expect(localStorage.getItem(key)).toBeNull();
  }
  const stored = JSON.stringify(Object.entries(localStorage));
  for (const old of [a, b]) {
    expect(stored).not.toContain(old.session.access_token);
    expect(stored).not.toContain(old.session.refresh_token);
  }
  expect(localStorage.getItem('local-reading-progress')).toBe('page-42');
  await expect(new SyncClient().pushChanges(syncPayload)).rejects.toThrow('Not authenticated');
};

const saveB = async () => {
  fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: b.api } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findAllByText('Server saved. Please sign in again.');
  expect(loadCustomServerConfig()?.serverBaseUrl).toBe(b.api);
};

const subscribe = async (s: TestServer) => {
  const received = vi.fn();
  const subscribed = vi.fn();
  supabase
    .channel('sync', { config: { private: true } })
    .on('broadcast', { event: 'changed' }, received)
    .subscribe(subscribed);
  const socket = Socket.opened.at(-1)!;
  const url = new URL(socket.url);
  expect(`${url.protocol}//${url.host}${url.pathname}`).toBe(
    s.supabase.replace('https:', 'wss:') + '/realtime/v1/websocket',
  );
  expect(Object.fromEntries(url.searchParams)).toEqual({ apikey: s.key, vsn: '2.0.0' });
  socket.open();
  await waitFor(() => expect(subscribed).toHaveBeenCalledWith('SUBSCRIBED'));
  const [join] = socket.frames.filter(([, , , event]) => event === 'phx_join');
  expect(join).toBeDefined();
  expect(join?.slice(2)).toEqual([
    'realtime:sync',
    'phx_join',
    expect.objectContaining({ access_token: s.session.access_token }),
  ]);
  const deliver = socket.onmessage!;
  const broadcast = (sequence: number) =>
    deliver(
      new MessageEvent('message', {
        data: JSON.stringify([
          join?.[0],
          null,
          'realtime:sync',
          'broadcast',
          { type: 'broadcast', event: 'changed', payload: { sequence } },
        ]),
      }),
    );
  broadcast(1);
  expect(received.mock.calls.map(([message]) => message)).toEqual([
    { type: 'broadcast', event: 'changed', payload: { sequence: 1 } },
  ]);
  return { socket, received, broadcast };
};

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('WebSocket', Socket);
  window.__READEST_RUNTIME_CONFIG = {
    apiBaseUrl: a.api,
    supabaseUrl: a.supabase,
    supabaseAnonKey: a.key,
  };
  localStorage.setItem('local-reading-progress', 'page-42');
});

afterEach(async () => {
  cleanup();
  const client = getSupabaseClient();
  await client.realtime.disconnect();
  await client.auth.stopAutoRefresh();
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
  delete window.__READEST_RUNTIME_CONFIG;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  responses.clear();
  requests.length = 0;
  Socket.opened.length = 0;
});

describe('authenticated server switching between two origins', () => {
  it('keeps A signed in and reports a failed save when storage rejects B', async () => {
    mountApp();
    const client = await signIn(a);
    const generation = getServerGeneration();
    const setItem = Storage.prototype.setItem;
    const signOut = vi.spyOn(client.auth, 'signOut');
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === getCustomServerConfigStorageKey()) {
        throw new DOMException('Storage full', 'QuotaExceededError');
      }
      setItem.call(this, key, value);
    });
    fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: b.api } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(writes).toHaveBeenCalledWith(
        getCustomServerConfigStorageKey(),
        expect.stringContaining(b.api),
      ),
    );
    expect(generation.signal.aborted).toBe(false);
    expect(getServerGeneration()).toBe(generation);
    expect(getAPIBaseUrl()).toBe(`${a.api}/api`);
    expect(getSupabaseClient()).toBe(client);
    expect(signOut).not.toHaveBeenCalled();
    expectAccount(a);
    expect((await client.auth.getSession()).data.session?.access_token).toBe(
      a.session.access_token,
    );
    expect(screen.getAllByText('Failed to save server settings').length).toBeGreaterThan(0);
    expect(screen.queryByText('Server saved. Please sign in again.')).toBeNull();
  });

  it('saves and resets through settings, rebinding auth and realtime and discarding late A work', async () => {
    const oldClient = getSupabaseClient();
    const authSubscribe = vi.spyOn(oldClient.auth, 'onAuthStateChange');
    mountApp();
    await signIn(a);
    expect(authSubscribe).toHaveBeenCalledTimes(1);
    const oldSub = authSubscribe.mock.results[0]!.value.data.subscription;
    const unsubscribe = vi.spyOn(oldSub, 'unsubscribe');
    const realtimeA = await subscribe(a);
    const {
      data: { session: oldSession },
      error: refreshError,
    } = await act(() => oldClient.auth.refreshSession());
    expect(refreshError).toBeNull();
    if (!oldSession) throw new Error('Server A did not return a refresh session');
    expect(oldSession.access_token).toBe(a.session.access_token);
    localStorage.setItem('lastRedirectAt', '123');

    // Leave one request on the wire, and another suspended before it can choose its API URL.
    const latePull = hold<Response>();
    responses.set(pull(a), () => latePull.promise);
    const oldPull = new SyncClient().pullChanges(7, 'books').catch((error: unknown) => error);
    await waitFor(() =>
      expect(requests.at(-1)?.http).toEqual(get(pull(a), `Bearer ${a.session.access_token}`)),
    );
    const oldPullSignal = requests.at(-1)?.signal;
    const tokenRead = hold<Awaited<ReturnType<typeof oldClient.auth.getSession>>>();
    const readSession = vi
      .spyOn(oldClient.auth, 'getSession')
      .mockReturnValueOnce(tokenRead.promise);
    const oldPush = new SyncClient().pushChanges(syncPayload).catch((error: unknown) => error);
    await waitFor(() => expect(readSession).toHaveBeenCalledTimes(1));
    readSession.mockRestore();

    // The transport deliberately ignores AbortSignal so an old SDK response still arrives.
    const lateSignIn = hold<Response>();
    responses.set(password(a), () => lateSignIn.promise);
    const lateEmail = 'late-reader-a@example.test';
    const oldSignIn = oldClient.auth
      .signInWithPassword({ ...a.credentials, email: lateEmail })
      .catch((error: unknown) => error);
    await waitFor(() => expect(requests.at(-1)?.http).toEqual(passwordRequest(a, lateEmail)));
    const oldAuthSignal = requests.at(-1)?.signal;

    const signOut = vi.spyOn(oldClient.auth, 'signOut');
    const beforePublish: unknown[] = [];
    const stopWatching = subscribeServerSwitchCleanup(() => {
      beforePublish.push({
        persisted: JSON.parse(localStorage.getItem(getCustomServerConfigStorageKey()) ?? 'null')
          ?.serverBaseUrl,
        api: getAPIBaseUrl(),
        authUnsubscribed: unsubscribe.mock.calls.length,
        socket: realtimeA.socket.readyState,
        logout: [...signOut.mock.calls],
        session: localStorage.getItem('token'),
        cancelled: [oldPullSignal?.aborted, oldAuthSignal?.aborted],
      });
    });
    try {
      await saveB();
    } finally {
      stopWatching();
    }
    expect(beforePublish).toEqual([
      {
        persisted: b.api,
        api: `${a.api}/api`,
        authUnsubscribed: 1,
        socket: Socket.CLOSED,
        logout: [[{ scope: 'local' }]],
        session: null,
        cancelled: [true, true],
      },
    ]);
    expect(oldClient.getChannels()).toHaveLength(0);
    expect(getSupabaseClient()).not.toBe(oldClient);
    await expectSignedOut(b);
    const clientB = await signIn(b);
    const keysB = activeKeys();
    localStorage.setItem(getAppAuthStorageKey('lastRedirectAt'), '456');
    const realtimeB = await subscribe(b);

    await act(async () => {
      await oldSub.callback('TOKEN_REFRESHED', oldSession);
      realtimeA.broadcast(2);
      tokenRead.resolve({ data: { session: oldSession }, error: null });
      latePull.resolve(Response.json({ ...syncResult, books: [{ title: 'Late A book' }] }));
      lateSignIn.resolve(Response.json(a.session));
      expect(await oldPush).toMatchObject({ name: 'AbortError' });
      expect(await oldPull).toMatchObject({ name: 'AbortError' });
      await oldSignIn;
    });
    expect(realtimeA.received).toHaveBeenCalledTimes(1);
    expectAccount(b);
    expect((await supabase.auth.getSession()).data.session?.access_token).toBe(
      b.session.access_token,
    );
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(a.session.access_token);
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain(a.session.refresh_token);
    expect(await new SyncClient().pushChanges(syncPayload)).toEqual(syncResult);

    fireEvent.click(screen.getByRole('button', { name: 'Reset to default' }));
    await screen.findByText('Server settings reset. Please sign in again.');
    expect(loadCustomServerConfig()).toBeNull();
    expect(realtimeB.socket.readyState).toBe(Socket.CLOSED);
    expect(clientB.getChannels()).toHaveLength(0);
    await expectSignedOut(a, keysB);
    expect(await signIn(a)).not.toBe(oldClient);
    await subscribe(a);
    expect(await new SyncClient().pushChanges(syncPayload)).toEqual(syncResult);
    expect(Socket.opened.map(({ url }) => new URL(url).host)).toEqual([
      new URL(a.supabase).host,
      new URL(b.supabase).host,
      new URL(a.supabase).host,
    ]);
    expectTraffic([
      passwordRequest(a),
      post(refresh(a), `Bearer ${a.key}`, a.key, { refresh_token: a.session.refresh_token }),
      get(pull(a), `Bearer ${a.session.access_token}`),
      passwordRequest(a, lateEmail),
      get(discovery(b)),
      logoutRequest(a),
      passwordRequest(b),
      syncRequest(b),
      logoutRequest(b),
      passwordRequest(a),
      syncRequest(a),
    ]);
  });

  it.each([
    'offline',
    'unresponsive',
  ] as const)('saves the new server when the old logout is %s', async (mode) => {
    const completed = hold<Response>();
    responses.set(logout(a), async () => {
      if (mode === 'offline') throw new TypeError('Old server offline');
      return completed.promise;
    });
    const oldClient = getSupabaseClient();
    const signOut = vi.spyOn(oldClient.auth, 'signOut');
    mountApp();
    await signIn(a);
    try {
      await saveB();
      expect(signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
      await expectSignedOut(b);
      await signIn(b);
      expect(await new SyncClient().pushChanges(syncPayload)).toEqual(syncResult);
      expectTraffic([
        passwordRequest(a),
        get(discovery(b)),
        logoutRequest(a),
        passwordRequest(b),
        syncRequest(b),
      ]);
    } finally {
      completed.resolve(new Response(null, { status: 204 }));
    }
    await act(async () => {
      await Promise.allSettled(signOut.mock.results.map(({ value }) => value));
    });
    expectAccount(b);
    expect((await supabase.auth.getSession()).data.session?.access_token).toBe(
      b.session.access_token,
    );
  });
});
