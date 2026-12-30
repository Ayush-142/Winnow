/** 101 copies give fewer pairs than 100 do, so the API has to say how large a group of copies is. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import request from 'supertest';
import { SOL02, unrelatedPrograms } from '../../../core/test/synthetic.js';
import { startTestHarness, waitForAnalysisStatus, type TestHarness } from './testHarness.js';
import { Analysis } from '../../src/models/Analysis.js';
import { Pair } from '../../src/models/Pair.js';

let harness: TestHarness;
beforeAll(async () => {
  harness = await startTestHarness();
});
afterAll(async () => {
  await harness.teardown();
});

const get = async (path: string) =>
  (await request(harness.app).get(`/api/v1${path}`).set('X-Api-Key', 'test-api-key').expect(200)).body;

const copies = (problemRef: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({ externalId: `${problemRef}-${i}`, userRef: `${problemRef}-${i}`, problemRef, language: 'cpp', source: SOL02 }));

it('returns copy-group sizes on the analysis, in the pair list and on a pair', async () => {
  const others = unrelatedPrograms(12, 1).map(({ id, ...s }) => ({ ...s, externalId: id, userRef: id, problemRef: 'large' }));
  const submissions = [...copies('large', 101), ...others, ...copies('small', 3)];
  const res = await request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send({ submissions }).expect(202);
  const { analysisId } = res.body as { analysisId: string };
  await waitForAnalysisStatus(analysisId, ['completed']);

  const sizes = { flaggedPairs: 100 + 3, copyGroups: 2, copiedSubmissions: 104, largestCopyGroup: 101 };
  expect((await get(`/analyses/${analysisId}`)).stats).toMatchObject(sizes);
  expect((await get('/analyses')).analyses[0].stats).toMatchObject(sizes);

  const { pairs } = await get(`/analyses/${analysisId}/pairs?problemRef=large`);
  expect(pairs[0]).toMatchObject({ a: { copies: 101 }, b: { copies: 101 } });
  expect(await get(`/pairs/${pairs[0].id}`)).toMatchObject({ a: { copies: 101 }, b: { copies: 101 } });
});

it('still serves results stored before group sizes were', async () => {
  const { _id } = (await Pair.findOne({ problemRef: 'small' }).lean())!;
  await Pair.collection.updateOne({ _id }, { $unset: { 'a.copies': 1, 'b.copies': 1 } });
  await Analysis.collection.updateMany({}, { $unset: { 'stats.largestCopyGroup': 1, 'stats.copyGroups': 1, 'stats.copiedSubmissions': 1 } });
  expect((await get(`/pairs/${String(_id)}`)).a).not.toHaveProperty('copies');
  expect((await get('/analyses')).analyses[0].stats).not.toHaveProperty('largestCopyGroup');
});
