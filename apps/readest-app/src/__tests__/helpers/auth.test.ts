import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { User, AuthError } from '@supabase/supabase-js';

// Mock supabase before importing the module under test
const mockSetSession = vi.fn();
const mockGetUser = vi.fn();

vi.mock('@/utils/supabase', () => ({
  getSupabaseClient: () => ({
    auth: {
      setSession: (...args: unknown[]) => mockSetSession(...args),
      getUser: () => mockGetUser(),
    },
  }),
}));

import {
  bindAuthRedirect,
  handleAuthCallback,
  isAuthRedirectForGeneration,
  parseOAuthCallbackUrl,
} from '@/helpers/auth';
import {
  clearCustomServerConfig,
  getServerGeneration,
  saveCustomServerConfig,
  setCustomServerConfigStorageAdapter,
} from '@/services/customServerConfig';

describe('parseOAuthCallbackUrl', () => {
  it('should extract error params from a failed deeplink callback', () => {
    // Real-world failing callback from issue #4881
    const url =
      'readest://auth-callback?error=server_error&error_code=unexpected_failure&error_description=Unable+to+exchange+external+code%3A+c578' +
      '#error=server_error&error_code=unexpected_failure&error_description=Unable+to+exchange+external+code%253A+c578&sb=';

    const params = parseOAuthCallbackUrl(url);

    expect(params.error).toBe('server_error');
    expect(params.errorCode).toBe('unexpected_failure');
    expect(params.errorDescription).toContain('Unable to exchange external code');
    expect(params.accessToken).toBeNull();
    expect(params.refreshToken).toBeNull();
  });

  it('should extract tokens from a successful implicit-flow callback', () => {
    const url =
      'readest://auth-callback#access_token=abc123&refresh_token=def456&type=magiclink&next=/user';

    const params = parseOAuthCallbackUrl(url);

    expect(params.accessToken).toBe('abc123');
    expect(params.refreshToken).toBe('def456');
    expect(params.type).toBe('magiclink');
    expect(params.next).toBe('/user');
    expect(params.error).toBeNull();
  });

  it('should extract error params when present only in the query string', () => {
    const url =
      'readest://auth-callback?error=access_denied&error_code=denied&error_description=nope';

    const params = parseOAuthCallbackUrl(url);

    expect(params.error).toBe('access_denied');
    expect(params.errorCode).toBe('denied');
    expect(params.accessToken).toBeNull();
  });

  it('should return all-null params for a callback with no data', () => {
    const params = parseOAuthCallbackUrl('readest://auth-callback');

    expect(params.accessToken).toBeNull();
    expect(params.error).toBeNull();
  });
});
describe('handleAuthCallback', () => {
  let mockLogin: ReturnType<typeof vi.fn<(accessToken: string, user: User) => void>>;
  let mockNavigate: ReturnType<typeof vi.fn<(path: string) => void>>;

  const fakeUser: User = {
    id: 'user-123',
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2024-01-01T00:00:00Z',
  } as User;

  beforeEach(() => {
    mockLogin = vi.fn<(accessToken: string, user: User) => void>();
    mockNavigate = vi.fn<(path: string) => void>();
    mockSetSession.mockReset();
    mockGetUser.mockReset();
    window.localStorage.clear();
    setCustomServerConfigStorageAdapter(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('should navigate to /auth/error when error is present', async () => {
    handleAuthCallback({
      accessToken: 'token',
      refreshToken: 'refresh',
      login: mockLogin,
      navigate: mockNavigate,
      error: 'some_error',
    });

    // Wait for the async finalizeSession to complete
    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/auth/error');
    });

    expect(mockLogin).not.toHaveBeenCalled();
    expect(mockSetSession).not.toHaveBeenCalled();
  });

  it('should navigate to /library when accessToken is missing', async () => {
    handleAuthCallback({
      accessToken: null,
      refreshToken: 'refresh',
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/library');
    });

    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('should navigate to /library when refreshToken is missing', async () => {
    handleAuthCallback({
      accessToken: 'token',
      refreshToken: null,
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/library');
    });

    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('should navigate to /library when both tokens are missing', async () => {
    handleAuthCallback({
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/library');
    });
  });

  it('should navigate to /auth/error when setSession fails', async () => {
    const sessionError: AuthError = {
      message: 'Invalid token',
      name: 'AuthError',
      status: 401,
    } as AuthError;

    mockSetSession.mockResolvedValue({ error: sessionError });

    handleAuthCallback({
      accessToken: 'bad-token',
      refreshToken: 'bad-refresh',
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/auth/error');
    });

    expect(mockSetSession).toHaveBeenCalledWith({
      access_token: 'bad-token',
      refresh_token: 'bad-refresh',
    });
    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('should login and navigate to next URL on successful auth', async () => {
    mockSetSession.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: fakeUser } });

    handleAuthCallback({
      accessToken: 'good-token',
      refreshToken: 'good-refresh',
      login: mockLogin,
      navigate: mockNavigate,
      next: '/reader',
    });

    await vi.waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith('good-token', fakeUser);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/reader');
  });

  it('should default next to "/" when not specified', async () => {
    mockSetSession.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: fakeUser } });

    handleAuthCallback({
      accessToken: 'token',
      refreshToken: 'refresh',
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/');
    });
  });

  it('should navigate to /auth/recovery when type is "recovery"', async () => {
    mockSetSession.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: fakeUser } });

    handleAuthCallback({
      accessToken: 'token',
      refreshToken: 'refresh',
      login: mockLogin,
      navigate: mockNavigate,
      type: 'recovery',
      next: '/some-page',
    });

    await vi.waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith('token', fakeUser);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/auth/recovery');
    // Should NOT navigate to next when type is recovery
    expect(mockNavigate).not.toHaveBeenCalledWith('/some-page');
  });

  it('should navigate to /auth/error when getUser returns null user', async () => {
    mockSetSession.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: null } });

    handleAuthCallback({
      accessToken: 'token',
      refreshToken: 'refresh',
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/auth/error');
    });

    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('should not call login when user is undefined from getUser', async () => {
    mockSetSession.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: undefined } });

    handleAuthCallback({
      accessToken: 'token',
      refreshToken: 'refresh',
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/auth/error');
    });

    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('should pass the correct session parameters to setSession', async () => {
    mockSetSession.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: fakeUser } });

    handleAuthCallback({
      accessToken: 'my-access-token',
      refreshToken: 'my-refresh-token',
      login: mockLogin,
      navigate: mockNavigate,
    });

    await vi.waitFor(() => {
      expect(mockSetSession).toHaveBeenCalledWith({
        access_token: 'my-access-token',
        refresh_token: 'my-refresh-token',
      });
    });
  });

  it('clears app auth storage when changing servers and preserves other local data', () => {
    window.localStorage.setItem('token', 'access-token');
    window.localStorage.setItem('refresh_token', 'refresh-token');
    window.localStorage.setItem('user', '{"id":"user-123"}');
    window.localStorage.setItem('lastRedirectAt', '123');
    window.localStorage.setItem('unrelated', 'keep');

    saveCustomServerConfig({
      serverBaseUrl: 'https://new.example.com',
      apiBaseUrl: 'https://new.example.com',
      fetchedAt: 1,
    });

    expect(window.localStorage.getItem('token')).toBeNull();
    expect(window.localStorage.getItem('refresh_token')).toBeNull();
    expect(window.localStorage.getItem('user')).toBeNull();
    expect(window.localStorage.getItem('lastRedirectAt')).toBeNull();
    expect(window.localStorage.getItem('unrelated')).toBe('keep');
  });

  it('allows both native GoTrue redirects in Docker while binding callbacks to the active server', () => {
    const env = readFileSync('../../docker/.env.example', 'utf8');
    const rules = env.match(/^ADDITIONAL_REDIRECT_URLS=(.*)$/m)?.[1]?.split(',');
    const bare = 'readest://auth-callback';
    expect(bindAuthRedirect(bare, getServerGeneration())).toBe(bare);
    expect(rules).toContain(bare);
    const server = 'https://custom.example.test';
    saveCustomServerConfig({ serverBaseUrl: server, apiBaseUrl: server, fetchedAt: 1 });
    for (const reset of [false, true]) {
      if (reset) clearCustomServerConfig();
      const generation = getServerGeneration();
      const redirect = bindAuthRedirect(bare, generation);
      expect(redirect).toMatch(/^readest:\/\/auth-callback\?readest-server=[a-f0-9-]+$/);
      // GoTrue uses gobwas/glob: escape the literal query separator, wildcard only the UUID.
      expect(rules).toContain(redirect.replace('?', '\\?').replace(generation.authStorageId!, '*'));
      expect(isAuthRedirectForGeneration(`${redirect}#access_token=example`, generation)).toBe(
        true,
      );
      expect(isAuthRedirectForGeneration(bare, generation)).toBe(false);
    }
  });

  it('rejects a delayed Tauri OAuth callback from a previous server, even without its original generation in memory', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
    const activate = (url: string) =>
      saveCustomServerConfig({ serverBaseUrl: url, apiBaseUrl: url, fetchedAt: 1 });
    activate('https://old.example.com');
    const callbackUrl = `${bindAuthRedirect('readest://auth-callback', getServerGeneration())}#access_token=old-token&refresh_token=old-refresh`;
    activate('https://new.example.com');
    setCustomServerConfigStorageAdapter(null);

    handleAuthCallback({
      ...parseOAuthCallbackUrl(callbackUrl),
      next: '/',
      callbackUrl,
      login: mockLogin,
      navigate: mockNavigate,
    });

    expect(mockSetSession).not.toHaveBeenCalled();
    expect(mockLogin).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    const currentUrl = bindAuthRedirect('readest://auth-callback', getServerGeneration());
    mockSetSession.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: fakeUser } });
    handleAuthCallback({
      callbackUrl: currentUrl,
      accessToken: 'new-token',
      refreshToken: 'new-refresh',
      login: mockLogin,
      navigate: mockNavigate,
    });
    await vi.waitFor(() => expect(mockLogin).toHaveBeenCalledWith('new-token', fakeUser));
    expect(mockSetSession).toHaveBeenCalledExactlyOnceWith({
      access_token: 'new-token',
      refresh_token: 'new-refresh',
    });
  });

  it('discards an OAuth session result that finishes after switching servers', async () => {
    let completeSignIn!: (value: { error: null }) => void;
    const signIn = new Promise<{ error: null }>((resolve) => {
      completeSignIn = resolve;
    });
    mockSetSession.mockReturnValue(signIn);
    handleAuthCallback({
      accessToken: 'old-token',
      refreshToken: 'old-refresh',
      login: mockLogin,
      navigate: mockNavigate,
    });
    expect(mockSetSession).toHaveBeenCalledTimes(1);

    saveCustomServerConfig({
      serverBaseUrl: 'https://new.example.com',
      apiBaseUrl: 'https://new.example.com',
      fetchedAt: 1,
    });
    completeSignIn({ error: null });
    await signIn;

    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockLogin).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});
