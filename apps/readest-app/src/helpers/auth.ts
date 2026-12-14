import type { User } from '@supabase/supabase-js';
import { getAppAuthStorageKey } from '@/services/appAuthStorage';
import {
  getServerGeneration,
  isServerGenerationCurrent,
  subscribeBeforeServerSwitch,
} from '@/services/customServerConfig';
import type { ServerGeneration } from '@/services/customServerConfig';
import { getSupabaseClient } from '@/utils/supabase';

interface UseAuthCallbackOptions {
  accessToken?: string | null;
  refreshToken?: string | null;
  login: (accessToken: string, user: User) => void;
  navigate: (path: string) => void;
  type?: string | null;
  next?: string;
  error?: string | null;
  errorCode?: string | null;
  errorDescription?: string | null;
  generation?: ServerGeneration;
  callbackUrl?: string;
}

export interface OAuthCallbackParams {
  accessToken: string | null;
  refreshToken: string | null;
  type: string | null;
  next: string | null;
  error: string | null;
  errorCode: string | null;
  errorDescription: string | null;
}

const SERVER_AUTH_REDIRECT_PARAM = 'readest-server';

const getCallbackQuery = (url: string) =>
  new URLSearchParams(url.match(/^[^?#]*\?([^#]*)/)?.[1] ?? '');

export function bindAuthRedirect(url: string, generation: ServerGeneration) {
  if (!generation.authStorageId) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}${SERVER_AUTH_REDIRECT_PARAM}=${encodeURIComponent(generation.authStorageId)}`;
}

export function isAuthRedirectForGeneration(url: string, generation: ServerGeneration) {
  return getCallbackQuery(url).get(SERVER_AUTH_REDIRECT_PARAM) === generation.authStorageId;
}

// OAuth callbacks may carry data in the URL fragment (implicit flow tokens) or
// the query string (provider/GoTrue errors), so we read from both.
export function parseOAuthCallbackUrl(url: string): OAuthCallbackParams {
  const hashParams = new URLSearchParams(url.match(/#(.*)/)?.[1] ?? '');
  const queryParams = getCallbackQuery(url);
  const getParam = (key: string) => hashParams.get(key) ?? queryParams.get(key);
  return {
    accessToken: getParam('access_token'),
    refreshToken: getParam('refresh_token'),
    type: getParam('type'),
    next: getParam('next'),
    error: getParam('error'),
    errorCode: getParam('error_code'),
    errorDescription: getParam('error_description'),
  };
}

const APP_AUTH_STORAGE_KEYS = ['token', 'refresh_token', 'user', 'lastRedirectAt'] as const;
export const clearStoredAuthSession = () => {
  if (typeof window === 'undefined') return;

  for (const key of APP_AUTH_STORAGE_KEYS) {
    localStorage.removeItem(getAppAuthStorageKey(key));
  }
};

subscribeBeforeServerSwitch(clearStoredAuthSession);

export function handleAuthCallback({
  accessToken,
  refreshToken,
  login,
  navigate,
  type,
  next = '/',
  error,
  generation = getServerGeneration(),
  callbackUrl,
}: UseAuthCallbackOptions) {
  async function finalizeSession() {
    if (!isServerGenerationCurrent(generation)) return;
    if (
      callbackUrl &&
      process.env['NEXT_PUBLIC_APP_PLATFORM'] === 'tauri' &&
      !isAuthRedirectForGeneration(callbackUrl, generation)
    )
      return;
    if (error) {
      navigate('/auth/error');
      return;
    }

    if (!accessToken || !refreshToken) {
      navigate('/library');
      return;
    }

    const auth = getSupabaseClient().auth;
    const { error: err } = await auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    if (!isServerGenerationCurrent(generation)) return;

    if (err) {
      console.error('Error setting session:', err);
      navigate('/auth/error');
      return;
    }

    const {
      data: { user },
    } = await auth.getUser();
    if (!isServerGenerationCurrent(generation)) return;
    if (user) {
      login(accessToken, user);
      if (type === 'recovery') {
        navigate('/auth/recovery');
        return;
      }
      navigate(next);
    } else {
      console.error('Error fetching user data');
      navigate('/auth/error');
    }
  }

  void finalizeSession().catch((error: unknown) => {
    if (!isServerGenerationCurrent(generation)) return;
    console.error('Error completing sign-in:', error);
    navigate('/auth/error');
  });
}
