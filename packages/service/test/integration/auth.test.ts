import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { startTestHarness, clearDatabase, type TestHarness } from './testHarness.js';

describe('API key auth', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await startTestHarness();
  });

  afterEach(async () => {
    await clearDatabase();
  });

  afterAll(async () => {
    await harness.teardown();
  });

  it('rejects a request with no X-Api-Key header', async () => {
    const res = await request(harness.app).get('/api/v1/analyses/000000000000000000000000').expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('rejects a request with an invalid X-Api-Key', async () => {
    const res = await request(harness.app)
      .get('/api/v1/analyses/000000000000000000000000')
      .set('X-Api-Key', 'not-the-right-key')
      .expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('accepts a request with the configured X-Api-Key (matches error envelope on the not-found path, not 401)', async () => {
    const res = await request(harness.app).get('/api/v1/analyses/000000000000000000000000').set('X-Api-Key', 'test-api-key');
    expect(res.status).not.toBe(401);
  });

  it('health endpoints are unauthenticated', async () => {
    await request(harness.app).get('/healthz').expect((res) => {
      expect([200, 503]).toContain(res.status);
    });
  });

  // Parsing costs far more memory than the body's own size, so it is only done for callers with a key.
  const postMalformed = (path: string) =>
    request(harness.app).post(path).set('Content-Type', 'application/json').send('{"submissions": [');

  it.each([
    ['no key', undefined],
    ['a wrong key', 'not-the-right-key'],
  ])('answers 401 to a request with %s without parsing its body', async (_, key) => {
    for (const path of ['/api/v1/analyses', '/api/v1/no-such-route']) {
      const req = postMalformed(path);
      if (key !== undefined) req.set('X-Api-Key', key);
      const res = await req.expect(401);
      expect(res.body.error.code).toBe('unauthorized');
    }
  });

  it('does not parse bodies outside /api/v1 either, where no key is asked for', async () => {
    await postMalformed('/healthz').expect(404);
    await postMalformed('/anything').expect(404);
  });

  it('still parses the body of a request with a valid key', async () => {
    const res = await request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send({ submissions: 'x' }).expect(422);
    expect(res.body.error.details.fieldErrors).toHaveProperty('submissions');
  });
});
