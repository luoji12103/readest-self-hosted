import { useSyncExternalStore } from 'react';
import { getServerGeneration, subscribeServerSwitch } from '@/services/runtimeConfig';

export const useServerGeneration = () =>
  useSyncExternalStore(subscribeServerSwitch, getServerGeneration, getServerGeneration);
