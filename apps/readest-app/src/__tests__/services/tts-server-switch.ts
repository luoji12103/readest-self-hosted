import { expect, vi } from 'vitest';
import { saveCustomServerConfig } from '@/services/customServerConfig';
import { getSupabaseClient } from '@/utils/supabase';

// Keep the real Supabase client, session storage, and authenticated requests.
export const mockTTSServers = (respond: (request: Request) => Response | Promise<Response>) => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
    if (url.pathname === '/auth/v1/token') {
      const id = url.hostname.split('.')[0]!.slice(-1);
      return Response.json({
        access_token: `session-${id}`,
        refresh_token: `refresh-${id}`,
        expires_in: 3600,
        token_type: 'bearer',
        user: { id },
      });
    }
    return respond(request);
  });
};

export const signIn = async (id: string, api = `https://${id}.example.test`) => {
  saveCustomServerConfig({
    serverBaseUrl: api,
    apiBaseUrl: api,
    supabaseUrl: `https://auth-${id}.example.test`,
    supabaseAnonKey: `sb_publishable_key_${id}`,
    fetchedAt: 1,
  });
  const { error } = await getSupabaseClient().auth.signInWithPassword({
    email: 'test@example.test',
    password: 'sample',
  });
  expect(error).toBeNull();
};

export const restoreTTSServers = async () => {
  await getSupabaseClient().auth.stopAutoRefresh();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
};
