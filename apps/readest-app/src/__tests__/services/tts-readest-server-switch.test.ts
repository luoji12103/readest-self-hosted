import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveCustomServerConfig } from '@/services/customServerConfig';
import { ReadestVoiceProvider } from '@/services/tts/providers/readest';
import { getSupabaseClient } from '@/utils/supabase';

const sentence = { lang: 'en', voice: 'kokoro:af_heart', text: 'A-only sentence', pitch: 1 };
const jobs = '/api/tts/readest/jobs';
const requests: string[] = [];
let provider: ReadestVoiceProvider;
let respond: (request: Request) => Promise<Response>;

const signIn = async (id: string, api: string) => {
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

beforeEach(() => {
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
    const body = request.method === 'POST' ? (await request.json()).segments[0].text : '';
    requests.push(
      `${request.method} ${request.url} ${request.headers.get('authorization')} ${body}`.trim(),
    );
    return respond(request);
  });
  provider = new ReadestVoiceProvider();
});

afterEach(async () => {
  await provider.shutdown();
  vi.useRealTimers();
  await getSupabaseClient().auth.stopAutoRefresh();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  requests.length = 0;
});

it('drops BUSY retries and queued sentences on switch, but accepts a fresh download', async () => {
  await signIn('a', 'https://a.example.test');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  respond = async () => Response.json({ error: 'BUSY' }, { status: 429 });
  const caller = new AbortController();
  provider.prefetch(
    [sentence, { ...sentence, lang: 'fr', text: 'Encore' }],
    'download',
    caller.signal,
  );
  await vi.advanceTimersByTimeAsync(0);
  await signIn('b', 'https://b.example.test');
  respond = async (request) =>
    request.method === 'POST' ? Response.json({ jobId: 'b-job' }) : new Response('{"done":true}\n');
  await vi.advanceTimersByTimeAsync(5100);
  const first = `POST https://a.example.test${jobs} Bearer session-a A-only sentence`;
  expect(requests).toEqual([first]);
  // An outer playback retry still belongs to A even if it arrives after B signed in.
  await expect(provider.synthesize(sentence, caller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  provider.prefetch(
    [{ ...sentence, text: 'B sentence' }],
    'download',
    new AbortController().signal,
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toEqual([
    first,
    `POST https://b.example.test${jobs} Bearer session-b B sentence`,
    `GET https://b.example.test${jobs}/b-job Bearer session-b`,
  ]);
});

it.each(['/b', '/a'])('does not collect a late job after switching from /a to %s', async (path) => {
  await signIn('a', 'https://example.test/a');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const body = Promise.withResolvers<{ jobId: string }>();
  const reading = Promise.withResolvers<void>();
  respond = async () =>
    Object.assign(Response.json({}), {
      json: () => {
        reading.resolve();
        return body.promise;
      },
    });
  provider.prefetch([sentence], 'download', new AbortController().signal);
  await reading.promise;
  await signIn('b', `https://example.test${path}`);
  respond = async () => new Response('{"done":true}\n');
  body.resolve({ jobId: 'a-job' });
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toEqual([`POST https://example.test/a${jobs} Bearer session-a A-only sentence`]);
});

it('does not cancel a pending A job with B credentials at the same API', async () => {
  await signIn('a', 'https://example.test');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const poll = Promise.withResolvers<Response>();
  respond = async (request) =>
    request.method === 'POST' ? Response.json({ jobId: 'a-job' }) : poll.promise;
  const caller = new AbortController();
  provider.prefetch([sentence], 'download', caller.signal);
  await vi.advanceTimersByTimeAsync(0);
  await signIn('b', 'https://example.test');
  caller.abort();
  poll.resolve(new Response(null, { status: 202 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toEqual([
    `POST https://example.test${jobs} Bearer session-a A-only sentence`,
    `GET https://example.test${jobs}/a-job Bearer session-a`,
  ]);
});
