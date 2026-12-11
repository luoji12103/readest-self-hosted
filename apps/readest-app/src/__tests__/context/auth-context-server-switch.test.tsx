import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session, User } from '@supabase/supabase-js';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { saveCustomServerConfig } from '@/services/customServerConfig';
import { getAppAuthStorageKey } from '@/services/appAuthStorage';
import {
  getCachedCustomizationPurchased,
  getCachedUserPlan,
  setCachedCustomizationPurchased,
  setCachedUserPlan,
} from '@/services/sync/cloudSyncProvider';

const { clients, currentClient } = vi.hoisted(() => {
  const makeClient = () => {
    const unsubscribe = vi.fn();
    return {
      unsubscribe,
      auth: {
        onAuthStateChange: vi.fn((_event: (name: string, session: Session | null) => void) => ({
          data: { subscription: { unsubscribe } },
        })),
        refreshSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
      },
    };
  };
  return { clients: [makeClient(), makeClient()], currentClient: { index: 0 } };
});

vi.mock('@/utils/supabase', () => ({
  supabase: clients[0],
  getSupabaseClient: () => clients[currentClient.index],
}));

vi.mock('posthog-js', () => ({ default: { identify: vi.fn(), reset: vi.fn() } }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllEnvs();
});

const session = (id: string): Session => ({
  access_token: `access-${id}`,
  refresh_token: `refresh-${id}`,
  token_type: 'bearer',
  expires_in: 600,
  user: { id } as User,
});

it('detaches the old auth listener and ignores its late events and login callback', async () => {
  vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
  const { result } = renderHook(useAuth, { wrapper: AuthProvider });
  const oldCallback = clients[0]!.auth.onAuthStateChange.mock.calls[0]![0];
  const oldLogin = result.current.login;
  act(() => oldCallback('SIGNED_IN', session('a')));
  expect(result.current.user?.id).toBe('a');
  setCachedUserPlan('pro');
  setCachedCustomizationPurchased(true);

  currentClient.index = 1;
  await act(async () => {
    await saveCustomServerConfig({
      serverBaseUrl: 'https://new.example.test',
      apiBaseUrl: 'https://new.example.test',
      supabaseUrl: 'https://auth.new.example.test',
      supabaseAnonKey: 'anon-key',
      fetchedAt: 1,
    });
  });

  expect(clients[0]!.unsubscribe).toHaveBeenCalledOnce();
  expect(result.current.user).toBeNull();
  expect(localStorage.getItem('refresh_token')).toBeNull();
  expect(getCachedUserPlan()).toBe('free');
  expect(getCachedCustomizationPurchased()).toBe(false);
  const newCallback = clients[1]!.auth.onAuthStateChange.mock.calls[0]![0];
  act(() => {
    newCallback('SIGNED_IN', session('b'));
    oldCallback('TOKEN_REFRESHED', session('a'));
    oldCallback('SIGNED_OUT', null);
    oldLogin('late-a', session('a').user);
  });
  expect(result.current.user?.id).toBe('b');
  expect(localStorage.getItem(getAppAuthStorageKey('token'))).toBe('access-b');
  expect(localStorage.getItem(getAppAuthStorageKey('refresh_token'))).toBe('refresh-b');
});
