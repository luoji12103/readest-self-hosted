'use client';

import {
  createContext,
  useState,
  useContext,
  useCallback,
  useMemo,
  ReactNode,
  useEffect,
} from 'react';
import { User } from '@supabase/supabase-js';
import { getSupabaseClient } from '@/utils/supabase';
import { clearStoredAuthSession } from '@/helpers/auth';
import { useServerGeneration } from '@/hooks/useServerGeneration';
import {
  getServerGeneration,
  isServerGenerationCurrent,
  subscribeBeforeServerSwitch,
  subscribeServerSwitch,
} from '@/services/runtimeConfig';
import {
  setCachedCustomizationPurchased,
  setCachedUserPlan,
} from '@/services/sync/cloudSyncProvider';
import posthog from 'posthog-js';
import { getAppAuthStorageKey, getStoredAppUser } from '@/services/appAuthStorage';

interface AuthContextType {
  token: string | null;
  user: User | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  refresh: () => Promise<boolean>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const generation = useServerGeneration();
  const [account, setAccount] = useState<{
    token: string | null;
    user: User | null;
    generation: typeof generation;
  } | null>(() => {
    if (typeof window === 'undefined') return null;
    return {
      token: localStorage.getItem(getAppAuthStorageKey('token', generation)),
      user: getStoredAppUser(generation),
      generation,
    };
  });
  const active = account?.generation === generation && isServerGenerationCurrent(generation);
  const token = active ? account.token : null;
  const user = active ? account.user : null;

  const resetAccount = useCallback(() => {
    setCachedUserPlan(undefined);
    setCachedCustomizationPurchased(false);
    setAccount(null);
  }, []);

  useEffect(() => {
    let unbind: (() => void) | undefined;
    const bind = () => {
      const activeGeneration = getServerGeneration();
      if (!isServerGenerationCurrent(activeGeneration)) return;
      const auth = getSupabaseClient().auth;
      let listening = true;
      const syncSession = (
        session: { access_token: string; refresh_token: string; user: User } | null,
      ) => {
        if (!listening || !isServerGenerationCurrent(activeGeneration)) return;
        if (session) {
          const { access_token, refresh_token, user } = session;
          localStorage.setItem(getAppAuthStorageKey('token', activeGeneration), access_token);
          localStorage.setItem(
            getAppAuthStorageKey('refresh_token', activeGeneration),
            refresh_token,
          );
          localStorage.setItem(
            getAppAuthStorageKey('user', activeGeneration),
            JSON.stringify(user),
          );
          posthog.identify(user.id);
          setAccount({ token: access_token, user, generation: activeGeneration });
        } else {
          clearStoredAuthSession();
          resetAccount();
        }
      };

      const { data } = auth.onAuthStateChange((_, session) => syncSession(session));
      unbind = () => {
        listening = false;
        data.subscription.unsubscribe();
        unbind = undefined;
      };
      void auth.refreshSession().catch(() => syncSession(null));
    };
    const unsubscribeBefore = subscribeBeforeServerSwitch(() => {
      unbind?.();
      resetAccount();
      posthog.reset();
    });
    const unsubscribeAfter = subscribeServerSwitch(bind);
    bind();
    return () => {
      unbind?.();
      unsubscribeBefore();
      unsubscribeAfter();
    };
  }, [resetAccount]);

  const login = useCallback(
    (newToken: string, newUser: User) => {
      if (!isServerGenerationCurrent(generation)) return;
      setAccount({ token: newToken, user: newUser, generation });
      localStorage.setItem(getAppAuthStorageKey('token', generation), newToken);
      localStorage.setItem(getAppAuthStorageKey('user', generation), JSON.stringify(newUser));
    },
    [generation],
  );

  const logout = useCallback(async () => {
    if (!isServerGenerationCurrent(generation)) return;
    const auth = getSupabaseClient().auth;
    try {
      await auth.refreshSession();
    } catch {
      // Continue local sign-out if the refresh failed.
    }
    if (!isServerGenerationCurrent(generation)) return;
    await auth.signOut({ scope: 'local' });
    if (!isServerGenerationCurrent(generation)) return;
    clearStoredAuthSession();
    resetAccount();
  }, [generation, resetAccount]);

  const refresh = useCallback(async () => {
    if (!isServerGenerationCurrent(generation)) return false;
    try {
      const { data, error } = await getSupabaseClient().auth.refreshSession();
      return isServerGenerationCurrent(generation) && !error && !!data.session;
    } catch {
      return false;
    }
  }, [generation]);

  const value = useMemo(
    () => ({ token, user, login, logout, refresh }),
    [token, user, login, logout, refresh],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
};
