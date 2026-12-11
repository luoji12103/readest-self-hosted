import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  getServerGeneration,
  isServerGenerationCurrent,
  subscribeServerSwitchCleanup,
} from '@/services/customServerConfig';
import { getRuntimeConfig } from '@/services/runtimeConfig';
import { fetchForServer } from './serverFetch';

const decodeRequiredBase64 = (value: string | undefined) => (value ? atob(value) : '');

// supabase-js persists the session under a key derived from the URL's first
// host label. Readest Cloud keeps the key from its original host so moving the
// client to another of its hosts doesn't sign everyone out.
const READEST_CLOUD_HOSTS = [
  'readest.supabase.co',
  'vbsyxfusjjqdxkjqlysc.supabase.co',
  'auth.readest.com',
];

// Some ISPs block *.supabase.co (#6416), so Readest Cloud sends password sign-in
// and the calls that keep such a session alive through a Worker on readest.com
// (workers/auth-proxy). OAuth and email links stay on the Supabase host: their
// callbacks land there, and a proxy can't change that.
const AUTH_PROXY_URL = 'https://auth-cf.readest.com';

const isProxiedAuthRequest = ({ pathname, searchParams }: URL) =>
  pathname === '/auth/v1/logout' ||
  (pathname === '/auth/v1/token' &&
    ['password', 'refresh_token'].includes(searchParams.get('grant_type') ?? ''));

const proxyAuthFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  return isProxiedAuthRequest(url)
    ? fetch(`${AUTH_PROXY_URL}${url.pathname}${url.search}`, init)
    : fetch(input, init);
};

const getSupabasePublicConfig = () => {
  const runtimeConfig = getRuntimeConfig();
  return {
    supabaseUrl:
      runtimeConfig?.supabaseUrl ||
      process.env['SUPABASE_URL'] ||
      process.env['NEXT_PUBLIC_SUPABASE_URL'] ||
      decodeRequiredBase64(process.env['NEXT_PUBLIC_DEFAULT_SUPABASE_URL_BASE64']),
    supabaseAnonKey:
      runtimeConfig?.supabaseAnonKey ||
      process.env['SUPABASE_ANON_KEY'] ||
      process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY'] ||
      decodeRequiredBase64(process.env['NEXT_PUBLIC_DEFAULT_SUPABASE_KEY_BASE64']),
  };
};

let cachedPublicClient: SupabaseClient | null = null;
let cachedPublicClientKey = '';
let retirePublicClient: (() => void) | undefined;

const getAuthStorageKey = (hostname: string, authStorageId: string | null) => {
  const project = READEST_CLOUD_HOSTS.includes(hostname) ? 'readest' : hostname.split('.')[0];
  return `sb-${project}${authStorageId ? `-${authStorageId}` : ''}-auth-token`;
};

const removeAuthStorage = (key: string) => {
  for (const suffix of ['', '-code-verifier', '-user']) {
    localStorage.removeItem(`${key}${suffix}`);
  }
};

const createSwitchableClient = (supabaseUrl: string, supabaseAnonKey: string) => {
  const generation = getServerGeneration();
  const hostname = new URL(supabaseUrl).hostname;
  const storageKey = getAuthStorageKey(hostname, generation.authStorageId);
  const authUrl = new URL('auth/v1/logout', `${supabaseUrl.replace(/\/$/, '')}/`);
  const transport: typeof fetch = READEST_CLOUD_HOSTS.includes(hostname)
    ? proxyAuthFetch
    : (input, init) => fetch(input, init);
  let retiredSession: string | null = null;

  const client = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      storageKey,
      detectSessionInUrl: false,
      storage: {
        getItem: (key) =>
          isServerGenerationCurrent(generation)
            ? localStorage.getItem(key)
            : key === storageKey
              ? retiredSession
              : null,
        setItem: (key, value) => {
          if (isServerGenerationCurrent(generation)) localStorage.setItem(key, value);
        },
        removeItem: (key) => {
          if (isServerGenerationCurrent(generation)) localStorage.removeItem(key);
          else if (key === storageKey) retiredSession = null;
        },
      },
    },
    global: {
      fetch: async (input, init) => {
        if (isServerGenerationCurrent(generation)) {
          return fetchForServer(
            generation.signal,
            input,
            { ...init, redirect: 'error' },
            transport,
          );
        }
        const url = new URL(input instanceof Request ? input.url : input);
        // Scope 'local' still makes a network request in supabase-js. Permit only
        // that captured client's logout endpoint while the retired session exists.
        if (
          retiredSession &&
          url.origin === authUrl.origin &&
          url.pathname === authUrl.pathname &&
          url.searchParams.get('scope') === 'local'
        ) {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 8_000);
          try {
            return await fetchForServer(
              controller.signal,
              input,
              { ...init, redirect: 'error' },
              transport,
            );
          } finally {
            clearTimeout(timeout);
          }
        }
        throw new DOMException('Server changed', 'AbortError');
      },
    },
  });

  retirePublicClient = () => {
    void client.auth.stopAutoRefresh();
    void client.removeAllChannels();
    void client.realtime.disconnect();

    retiredSession = localStorage.getItem(storageKey);
    removeAuthStorage(storageKey);
    void client.auth
      .signOut({ scope: 'local' })
      .then(({ error }) => {
        if (error) console.warn('Could not sign out from the previous server:', error);
      })
      .catch((error: unknown) => {
        console.warn('Could not sign out from the previous server:', error);
      })
      .finally(() => {
        retiredSession = null;
        // Initialization may have installed a visibility listener after the first stop.
        void client.auth.stopAutoRefresh();
      });
  };
  return client;
};

subscribeServerSwitchCleanup(() => {
  const retire = retirePublicClient;
  retirePublicClient = undefined;
  cachedPublicClient = null;
  cachedPublicClientKey = '';
  if (retire) {
    retire();
  } else {
    const { supabaseUrl } = getSupabasePublicConfig();
    if (supabaseUrl) {
      const hostname = new URL(supabaseUrl).hostname;
      removeAuthStorage(getAuthStorageKey(hostname, getServerGeneration().authStorageId));
    }
  }
});

export const getSupabaseClient = () => {
  const { supabaseUrl, supabaseAnonKey } = getSupabasePublicConfig();
  const cacheKey = `${supabaseUrl}\n${supabaseAnonKey}`;
  if (!cachedPublicClient || cachedPublicClientKey !== cacheKey) {
    cachedPublicClient =
      typeof window !== 'undefined' && process.env['NEXT_PUBLIC_APP_PLATFORM'] === 'tauri'
        ? createSwitchableClient(supabaseUrl, supabaseAnonKey)
        : createClient(
            supabaseUrl,
            supabaseAnonKey,
            READEST_CLOUD_HOSTS.includes(new URL(supabaseUrl).hostname)
              ? { auth: { storageKey: 'sb-readest-auth-token' }, global: { fetch: proxyAuthFetch } }
              : undefined,
          );
    cachedPublicClientKey = cacheKey;
  }
  return cachedPublicClient;
};

export const supabase = new Proxy({} as SupabaseClient, {
  get(_target, property, receiver) {
    const client = getSupabaseClient();
    const value = Reflect.get(client, property, receiver);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});

export const createSupabaseClient = (accessToken?: string) => {
  const { supabaseUrl, supabaseAnonKey } = getSupabasePublicConfig();
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: {
      headers: accessToken
        ? {
            Authorization: `Bearer ${accessToken}`,
          }
        : {},
    },
  });
};

export const createSupabaseAdminClient = () => {
  const { supabaseUrl } = getSupabasePublicConfig();
  const supabaseAdminKey = process.env['SUPABASE_ADMIN_KEY'] || '';
  return createClient(supabaseUrl, supabaseAdminKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
};
