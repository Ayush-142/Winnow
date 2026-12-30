import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The headers of the page request being rendered. */
const incoming = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(incoming.headers) }));

describe('lib/api.ts', () => {
  beforeEach(() => {
    vi.resetModules();
    incoming.headers = new Headers();
    process.env.WINNOW_API_BASE_URL = 'http://service.internal:3000';
    process.env.WINNOW_API_KEY = 'the-secret-key';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.WINNOW_API_BASE_URL;
    delete process.env.WINNOW_API_KEY;
  });

  it('attaches X-Api-Key on every request and hits the right URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ analyses: [], nextCursor: null }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { listAnalyses } = await import('./api');
    await listAnalyses({ status: 'completed', limit: 10 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe('http://service.internal:3000/api/v1/analyses?status=completed&limit=10');
    expect((init.headers as Record<string, string>)['X-Api-Key']).toBe('the-secret-key');
    expect(init.cache).toBe('no-store');
  });

  it('parses the {error:{code,message,details?}} envelope into a typed ApiClientError', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: { code: 'not_found', message: 'Pair not found.' } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { getPair, ApiClientError } = await import('./api');

    await expect(getPair('abc123')).rejects.toMatchObject(
      expect.objectContaining({
        status: 404,
        code: 'not_found',
        message: 'Pair not found.',
      }),
    );
    await expect(getPair('abc123')).rejects.toBeInstanceOf(ApiClientError);
  });

  it('omits undefined query params rather than sending "undefined" literally', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ pairs: [], nextCursor: null }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { listPairs } = await import('./api');
    await listPairs('analysis-1', { flaggedOnly: undefined, minSim: 0.5 });

    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(url.searchParams.has('flaggedOnly')).toBe(false);
    expect(url.searchParams.get('minSim')).toBe('0.5');
  });

  it('throws a clear error if server env vars are missing', async () => {
    delete process.env.WINNOW_API_BASE_URL;
    const { getAnalysis } = await import('./api');
    await expect(getAnalysis('x')).rejects.toThrow(/WINNOW_API_BASE_URL/);
  });
});

// These call the API client directly, as a page would if middleware had not run at all.
describe('lib/api.ts without middleware', () => {
  const basic = (credentials: string) => `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('WINNOW_API_BASE_URL', 'http://service.internal:3000');
    vi.stubEnv('WINNOW_API_KEY', 'the-secret-key');
    vi.stubEnv('WINNOW_WEB_USERNAME', 'reviewer');
    vi.stubEnv('WINNOW_WEB_PASSWORD', 'secret');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const requestWith = async (authorization?: string) => {
    incoming.headers = new Headers(authorization === undefined ? {} : { authorization });
    const api = await import('./api');
    return [
      () => api.listAnalyses(),
      () => api.getAnalysis('a'),
      () => api.listPairs('a'),
      () => api.getPair('p'),
      () => api.getAdminStats(),
    ];
  };

  it.each([
    ['no credentials', undefined],
    ['a wrong password', basic('reviewer:nope')],
    ['a wrong username', basic('someone:secret')],
    ['another scheme', 'Bearer secret'],
  ])('makes no API call with %s', async (_, authorization) => {
    for (const call of await requestWith(authorization)) {
      await expect(call()).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['WINNOW_WEB_USERNAME', 'WINNOW_WEB_PASSWORD'])('makes no API call in production if %s is missing', async (name) => {
    vi.stubEnv(name, '');
    for (const call of await requestWith(basic('reviewer:secret'))) {
      await expect(call()).rejects.toMatchObject({ status: 503, code: 'login_not_configured' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('calls the API with the right credentials, and does not pass them on', async () => {
    for (const call of await requestWith(basic('reviewer:secret'))) await call();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const [, init] of fetchMock.mock.calls as [URL, RequestInit][]) {
      expect(init.headers).toEqual({ 'X-Api-Key': 'the-secret-key' });
    }
  });

  it('is open in development only while neither variable is set', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    await expect((await requestWith())[0]!()).rejects.toMatchObject({ status: 401 });
    vi.stubEnv('WINNOW_WEB_PASSWORD', '');
    await expect((await requestWith())[0]!()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv('WINNOW_WEB_USERNAME', '');
    await (await requestWith())[0]!();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
