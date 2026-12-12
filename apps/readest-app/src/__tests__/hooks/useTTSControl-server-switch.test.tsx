import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useTTSControl } from '@/app/reader/hooks/useTTSControl';
import { saveCustomServerConfig } from '@/services/customServerConfig';
import { TTSController } from '@/services/tts/TTSController';
import { ttsSessionManager } from '@/services/tts/TTSSessionManager';
import { eventDispatcher } from '@/utils/event';
import { FakeAudioContext } from '../services/tts-fake-audio';
import { mockTTSServers, restoreTTSServers, signIn } from '../services/tts-server-switch';

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: { isIOSApp: false, isMobile: false }, envConfig: {} }),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'a' } }) }));
vi.mock('@/store/themeStore', () => ({ useThemeStore: () => ({ isDarkMode: false }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (s: string) => s }));
vi.mock('@/store/proofreadStore', () => ({
  useProofreadStore: () => ({ getMergedRules: () => [] }),
}));
vi.mock('@/services/tts/providers/bookCacheStore', () => ({
  createBookTTSCacheStore: () => ({ get: async () => null, put: async () => {} }),
}));
vi.mock('@/services/tts/ttsMediaBridge', () => ({
  unblockAudio: vi.fn(),
  releaseUnblockAudio: vi.fn(),
  ttsMediaBridge: { bind: vi.fn(), unbind: vi.fn() },
}));
vi.mock('@/services/statistics/ttsStatsRecorder', () => ({
  TtsStatsRecorder: class {
    onPlaybackState() {}
    onMark() {}
    async stop() {}
  },
}));

const bookKey = 'book-1';
const progress = { location: null, index: 0, range: null };
const startText = vi.fn();
const view = {
  isConnected: true,
  book: { primaryLanguage: 'en', sections: [{ id: 0 }] },
  renderer: { getContents: () => [{ index: 0, doc: document }], primaryIndex: 0 },
  getCFI: () => 'cfi',
  deselect: vi.fn(),
  tts: {
    start: startText,
    next: vi.fn(),
    prev: vi.fn(),
    setMark: vi.fn(),
    getLastRange: () => null,
    highlight: vi.fn(),
  },
};
const setTTSEnabled = vi.fn();
vi.mock('@/store/readerStore', () => {
  const state = {
    getView: () => view,
    getProgress: () => progress,
    getViewSettings: () => ({
      ttsRate: 1,
      ttsHighlightOptions: { style: 'highlight', color: '#ffff00' },
    }),
    setViewSettings: vi.fn(),
    setTTSEnabled: (...args: unknown[]) => setTTSEnabled(...args),
  };
  return { useReaderStore: <R,>(selector: (s: typeof state) => R) => selector(state) };
});
vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => progress,
  getBookProgress: () => progress,
}));
vi.mock('@/store/bookDataStore', () => {
  const state = { getBookData: () => ({ book: { primaryLanguage: 'en', title: 'T' } }) };
  return { useBookDataStore: <R,>(selector: (s: typeof state) => R) => selector(state) };
});

const signalAny = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
afterEach(async () => {
  await act(async () => ttsSessionManager.stopActive());
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  if (signalAny) Object.defineProperty(AbortSignal, 'any', signalAny);
  await restoreTTSServers();
});

// Run the real controller, session manager, buffering, cache and Readest client.
// Only engine availability and the point where opening the chapter pauses are controlled.
const openReader = async (phase: string) => {
  const calls: string[] = [];
  mockTTSServers(async (request) => {
    const { segments } = await request.json();
    calls.push(`${request.url} ${request.headers.get('authorization')} ${segments[0].text}`);
    return new Response('{"id":"s0","error":"no audio"}\n{"done":true}\n');
  });
  await signIn('a');
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('speechSynthesis', { cancel: vi.fn() });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  if (phase === 'legacy')
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let first = true;
  const pause = () => {
    if (!first) return Promise.resolve();
    first = false;
    paused.resolve();
    return resume.promise;
  };
  const init = TTSController.prototype.init;
  vi.spyOn(TTSController.prototype, 'init').mockImplementation(async function (
    this: TTSController,
  ) {
    this.ttsWebClient.init = async () => false;
    this.ttsCustomClient.init = async () => false;
    this.ttsWebClient.getAllVoices = async () => [];
    this.ttsEdgeClient.getAllVoices = async () => [];
    this.ttsEdgeClient.init = async () => {
      if (phase === 'engine') await pause();
      return false;
    };
    this.ttsReadestClient.init = async () => {
      if (phase === 'late engine') {
        await pause();
        this.ttsReadestClient.initialized = true;
      }
      return true;
    };
    this.ttsReadestClient.getAllVoices = async () => [
      { id: 'kokoro:af_heart', name: 'Heart', lang: 'en' },
    ];
    this.ttsReadestClient.getVoiceIdFromLang = async () => 'kokoro:af_heart';
    await init.call(this);
  });
  const open = vi
    .spyOn(TTSController.prototype, 'initViewTTS')
    .mockImplementation(async (index) => {
      if (index !== undefined && phase !== 'engine') await pause();
    });
  const speak = vi.spyOn(TTSController.prototype, 'speak');
  const hide = vi.fn();
  const { result } = renderHook(() => useTTSControl({ bookKey, onRequestHidePanel: hide }));
  startText.mockReturnValue('<speak><mark name="0"/>A-only sentence.</speak>');
  const range = document.createRange();
  range.selectNodeContents(document.createTextNode('A-only sentence.'));
  let start!: Promise<void>;
  await act(async () => {
    start = eventDispatcher.dispatch(
      'tts-speak',
      phase === 'normal' ? { bookKey } : { bookKey, range, oneTime: true },
    );
    await Promise.race([paused.promise, start]);
  });
  expect(ttsSessionManager.getActiveSession()?.bookKey).toBe(bookKey);
  return { result, calls, open, speak, hide, resume, start };
};

it.each([
  'normal',
  'selection',
  'engine',
  'legacy',
])('does not send the first click on A to B during %s startup', async (phase) => {
  const { result, calls, open, speak, hide, resume, start } = await openReader(phase);
  await act(async () => {
    await signIn('b');
    resume.resolve();
    await start;
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(calls).toEqual([]);
  if (phase === 'engine') expect(open).not.toHaveBeenCalled();
  expect(speak).not.toHaveBeenCalled();
  expect(ttsSessionManager.getActiveSession()).toBeNull();
  expect(hide).toHaveBeenCalled();
  expect(setTTSEnabled).toHaveBeenLastCalledWith(bookKey, false);
  expect(result.current).toMatchObject({
    isPlaying: false,
    isTTSActive: false,
    showIndicator: false,
  });
});

it('releases an initializing player immediately and lets a new login at the same API start', async () => {
  const { calls, resume, start, speak } = await openReader('engine');
  await act(async () => {
    await signIn('b', 'https://a.example.test');
    startText.mockReturnValue('<speak><mark name="0"/>B-only sentence.</speak>');
    await eventDispatcher.dispatch('tts-speak', { bookKey });
    resume.resolve();
    await start;
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(calls).toEqual([
    'https://a.example.test/api/tts/readest/stream Bearer session-b B-only sentence.',
  ]);
  expect(speak).toHaveBeenCalledTimes(1);
});

it('shuts down an engine that finishes initializing after the player was released', async () => {
  const { result, resume, start } = await openReader('late engine');
  const client = result.current.getController()!.ttsReadestClient;
  await act(async () => {
    await signIn('b');
    expect(ttsSessionManager.getActiveSession()).toBeNull();
    resume.resolve();
    await start;
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(client.initialized).toBe(false);
});

it('checks the activation again if a playback listener switches before handoff', async () => {
  const { result, resume, start, speak } = await openReader('normal');
  const switchOnPlay = ({ detail }: CustomEvent) => {
    if (detail.state !== 'playing') return;
    const api = 'https://other.example.test';
    saveCustomServerConfig({
      serverBaseUrl: api,
      apiBaseUrl: api,
      supabaseUrl: 'https://auth-b.example.test',
      supabaseAnonKey: 'sb_publishable_key_b',
      fetchedAt: 1,
    });
  };
  eventDispatcher.on('tts-playback-state', switchOnPlay);
  try {
    await act(async () => {
      resume.resolve();
      await start;
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(speak).not.toHaveBeenCalled();
    expect(ttsSessionManager.getActiveSession()).toBeNull();
    expect(result.current.isPlaying).toBe(false);
  } finally {
    eventDispatcher.off('tts-playback-state', switchOnPlay);
  }
});

it('rejects an external switch even before the storage event arrives in the reader', async () => {
  const { resume, start, speak, open } = await openReader('engine');
  const key = 'readest_custom_server_config_v1';
  const previous = localStorage.getItem(key)!;
  try {
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(previous), authStorageId: 'other-login' }),
    );
    await act(async () => {
      resume.resolve();
      await start;
    });
    expect(open).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(ttsSessionManager.getActiveSession()).toBeNull();
  } finally {
    localStorage.setItem(key, previous);
  }
});
