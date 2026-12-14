import type { User } from '@supabase/supabase-js';
import { getServerGeneration, isServerGenerationCurrent } from '@/services/runtimeConfig';

type AuthKey = 'token' | 'refresh_token' | 'user' | 'lastRedirectAt';

export const getAppAuthStorageKey = (key: AuthKey, generation = getServerGeneration()) =>
  generation.authStorageId ? `readest-auth:${generation.authStorageId}:${key}` : key;

export const getStoredAppUser = (generation = getServerGeneration()): User | null => {
  if (typeof window === 'undefined' || !isServerGenerationCurrent(generation)) return null;
  const json = localStorage.getItem(getAppAuthStorageKey('user', generation));
  return json ? (JSON.parse(json) as User) : null;
};
