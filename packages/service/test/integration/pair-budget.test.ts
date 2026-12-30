/** An analysis whose similar groups would multiply into more pairs than the budget allows. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { generateSimilarGroups } from '../../../core/bench/syntheticCorpus.js';
import { unrelatedPrograms } from '../../../core/test/synthetic.js';
import { startTestHarness, waitForAnalysisStatus, type TestHarness } from './testHarness.js';
import { Pair } from '../../src/models/Pair.js';

let harness: TestHarness;
beforeAll(async () => {
  harness = await startTestHarness();
});
afterAll(async () => {
  await harness.teardown();
});

it('stores representative pairs in batches, links every member, and says so on the analysis', { timeout: 120_000 }, async () => {
  const insertMany = vi.spyOn(Pair, 'insertMany');
  const submissions = [
    ...[...generateSimilarGroups(12, 100, 40), ...unrelatedPrograms(20, 1)].map((s) => ({ ...s, problemRef: 'big' })),
    ...generateSimilarGroups(1, 3, 40).map((s) => ({ ...s, problemRef: 'small' })),
  ].map(({ id, ...s }) => ({ ...s, externalId: `${s.problemRef}-${id}`, userRef: id }));

  const get = (path: string) => request(harness.app).get(`/api/v1${path}`).set('X-Api-Key', 'test-api-key').expect(200);
  const res = await request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send({ submissions }).expect(202);
  const { analysisId } = res.body as { analysisId: string };
  const analysis = await waitForAnalysisStatus(analysisId, ['completed', 'failed'], 100_000);
  expect(analysis.status).toBe('completed');

  const reported = 12 * 99 + 66;
  expect(analysis.stats.candidatePairs).toBe(reported + 3);
  const reduced = [{ problemRef: 'big', language: 'cpp', possiblePairs: (1200 * 1199) / 2, reportedPairs: reported, omittedPairs: 0 }];
  expect((await get(`/analyses/${analysisId}`)).body).toMatchObject({ reducedPartitions: reduced });

  const pairs = await Pair.find({ analysisId, problemRef: 'big' }, { regions: 0 }).lean();
  expect(pairs).toHaveLength(reported);
  const linked = new Set(pairs.filter((p) => p.a.userRef.split('-')[0] === p.b.userRef.split('-')[0]).map((p) => p.b.userRef));
  expect(linked.size).toBe(12 * 99);
  expect(Math.max(...insertMany.mock.calls.map(([docs]) => (docs as unknown[]).length))).toBeLessThanOrEqual(1000);
});
