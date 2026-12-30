/** Sources over 64 KB are stored gzipped; the worker and GET /pairs/:id both have to read them back. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import request from 'supertest';
import { SOL02 } from '../../../core/test/synthetic.js';
import { startTestHarness, waitForAnalysisStatus, type TestHarness } from './testHarness.js';
import { Pair } from '../../src/models/Pair.js';

let harness: TestHarness;
beforeAll(async () => {
  harness = await startTestHarness();
});
afterAll(async () => {
  await harness.teardown();
});

it('analyses and serves a source large enough to be stored compressed', async () => {
  const source = `${SOL02}\n// ${'x'.repeat(70 * 1024)}`;
  const submissions = ['e1', 'e2'].map((id) => ({ externalId: id, userRef: id, problemRef: 'p', language: 'cpp', source }));
  const res = await request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send({ submissions }).expect(202);
  const { analysisId } = res.body as { analysisId: string };
  expect((await waitForAnalysisStatus(analysisId, ['completed', 'failed'])).status).toBe('completed');

  const pair = (await Pair.findOne({ analysisId }).lean())!;
  const detail = await request(harness.app).get(`/api/v1/pairs/${String(pair._id)}`).set('X-Api-Key', 'test-api-key').expect(200);
  expect((detail.body as { a: { source: string } }).a.source).toBe(source);
});
