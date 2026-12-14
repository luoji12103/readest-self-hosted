import { getServerGeneration, isServerGenerationCurrent } from '@/services/customServerConfig';
import { fetchForServer } from '@/utils/serverFetch';
import { getAPIBaseUrl } from '@/services/environment';
import { getAccessToken } from './access';

export const fetchWithTimeout = (url: string, options: RequestInit = {}, timeout = 10000) => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort('Request timed out'), timeout);

  return fetchForServer(controller.signal, url, options).finally(() => clearTimeout(id));
};

export const fetchWithSession = async (
  url: string,
  options: RequestInit,
  timeout?: number,
  expectedUserId?: string,
) => {
  const generation = getServerGeneration();
  // Timers and long-poll loops can retain a URL computed before a switch.
  if (process.env['NEXT_PUBLIC_APP_PLATFORM'] === 'tauri') {
    const target = new URL(url);
    const api = new URL(getAPIBaseUrl());
    if (
      target.origin !== api.origin ||
      (target.pathname !== api.pathname && !target.pathname.startsWith(`${api.pathname}/`))
    ) {
      throw new Error('Request belongs to a different server');
    }
  }
  const token = await getAccessToken(expectedUserId);
  if (!isServerGenerationCurrent(generation))
    throw new DOMException('Server changed', 'AbortError');
  if (!token) {
    throw new Error('Not authenticated');
  }
  const headers = {
    ...options.headers,
    Authorization: `Bearer ${token}`,
  };

  const init: RequestInit = { ...options, headers, redirect: 'error' };
  if (timeout === undefined) return fetchForServer(generation.signal, url, init);
  return fetchForServer(generation.signal, url, init, (input, options) =>
    fetchWithTimeout(String(input), options, timeout),
  );
};

export const fetchWithAuth = async (url: string, options: RequestInit) => {
  const response = await fetchWithSession(url, options);

  if (!response.ok) {
    const errorData = await response.json();
    console.error('Error:', errorData.error || response.statusText);
    throw new Error(errorData.error || 'Request failed');
  }

  return response;
};
