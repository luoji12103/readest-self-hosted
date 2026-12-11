import type { BookConfig } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { getServerGeneration } from '@/services/runtimeConfig';

// Cursors belong to one server activation; book content and preferences do not.
export const syncSettingsForCurrentServer = (settings: SystemSettings): SystemSettings => {
  const { authStorageId } = getServerGeneration();
  if ((settings.cloudSyncServerId ?? null) === authStorageId) return settings;
  return {
    ...settings,
    cloudSyncServerId: authStorageId ?? undefined,
    keepLogin: false,
    lastSyncedAtBooks: 0,
    lastSyncedAtConfigs: 0,
    lastSyncedAtNotes: 0,
    lastSyncedAtReplicas: {},
  };
};

export const syncBookConfigForCurrentServer = (config: BookConfig): BookConfig => {
  const { authStorageId } = getServerGeneration();
  if ((config.cloudSyncServerId ?? null) === authStorageId) return config;
  return {
    ...config,
    cloudSyncServerId: authStorageId ?? undefined,
    lastSyncedAtConfig: 0,
    lastSyncedAtNotes: 0,
    lastPushedAtConfig: 0,
    lastPushedAtNotes: 0,
  };
};
