import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { startTestHarness, clearDatabase, type TestHarness } from './testHarness.js';
import { Analysis } from '../../src/models/Analysis.js';
import { SubmissionSnapshot } from '../../src/models/SubmissionSnapshot.js';
import { MAX_PARTITION_SIZE, MAX_PROBLEM_IDS, MAX_STARTER_CODE_ENTRIES, MAX_TOTAL_SUBMISSIONS } from '../../src/lib/limits.js';

// testHarness starts a real BullMQ worker, which will pick up the pull-mode
// job enqueued below in the background regardless of what this test file
// asserts. Mocked to yield nothing rather than hit the real (invalid)
// CODEARENA_BASE_URL placeholder - an empty result is a fast, deterministic
// UnrecoverableError (see analysisWorker.ts), not a slow/flaky DNS failure.
vi.mock('../../src/integrations/codearena.js', () => ({
  fetchContestSubmissions: vi.fn(async function* () {}),
}));

const validSubmission = { externalId: 'e1', userRef: 'u1', problemRef: 'p1', language: 'cpp', source: 'int main() { return 0; }' };

describe('POST /analyses validation', () => {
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

  it('rejects a malformed body (missing submissions)', async () => {
    const res = await request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send({}).expect(422);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('rejects a per-submission source over the 256KB cap', async () => {
    const oversized = { ...validSubmission, source: 'x'.repeat(256 * 1024 + 1) };
    const res = await request(harness.app)
      .post('/api/v1/analyses')
      .set('X-Api-Key', 'test-api-key')
      .send({ submissions: [oversized] })
      .expect(422);
    expect(res.body.error.code).toBe('validation_error');
  });

  // `size` submissions for each [problemRef, language].
  const submissionsFor = (partitions: [string, string][], size: number) =>
    partitions.flatMap(([problemRef, language]) =>
      Array.from({ length: size }, (_, i) => ({ ...validSubmission, externalId: `${problemRef}-${language}-${i}`, problemRef, language })),
    );
  const post = (submissions: object[]) =>
    request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send({ submissions });

  it('limits each (problemRef, language) to 1,250 submissions', async () => {
    expect(MAX_PARTITION_SIZE).toBe(1250); // measured, see docs/benchmarks.md - re-measure before raising it
    const res = await post(submissionsFor([['p1', 'cpp']], 1251)).expect(422);
    expect(JSON.stringify(res.body.error)).toContain('p1');
    expect(await Analysis.countDocuments()).toBe(0);
  });

  it('accepts more than 1,250 in total when no single partition exceeds it', async () => {
    // Only what the route stores matters here; nothing needs to analyse it.
    await harness.worker.pause();
    try {
      const res = await post(submissionsFor([['p1', 'cpp'], ['p1', 'python'], ['p2', 'cpp']], 1250)).expect(202);
      expect(await SubmissionSnapshot.countDocuments({ analysisId: res.body.analysisId })).toBe(3750);
      await harness.queue.remove(res.body.analysisId);
    } finally {
      harness.worker.resume();
    }
  });

  it('limits the total as well', async () => {
    const problems = Array.from({ length: Math.ceil(MAX_TOTAL_SUBMISSIONS / 1000) + 1 }, (_, i): [string, string] => [`p${i}`, 'cpp']);
    const res = await post(submissionsFor(problems, 1000)).expect(422);
    expect(JSON.stringify(res.body.error)).toContain('in total');
    expect(await Analysis.countDocuments()).toBe(0);
  });

  describe('array lengths', () => {
    const postBody = (body: object) => request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send(body);
    const pullBody = (problemIds: unknown[]) => ({ source: 'codearena', contestId: 'c1', problemIds });
    const cases = [
      {
        field: 'submissions',
        limit: 10_000,
        message: 'corpus too large: more than 10000 submissions in total',
        // 1,250 per problem, the most one partition may hold
        entry: (i: number): unknown => ({ ...validSubmission, externalId: `e${i}`, problemRef: `p${Math.floor(i / 1250)}` }),
        body: (submissions: unknown[]) => ({ submissions }),
      },
      {
        field: 'starterCode',
        limit: 200,
        message: 'starterCode has more than 200 entries',
        entry: (i: number): unknown => ({ problemRef: `p${i}`, language: 'cpp', source: 'int main() {}' }),
        body: (starterCode: unknown[]) => ({ submissions: [validSubmission], starterCode }),
      },
      {
        field: 'problemIds',
        limit: 100,
        message: 'problemIds has more than 100 entries',
        entry: (i: number): unknown => `p${i}`,
        body: pullBody,
      },
    ];

    it('are the documented ones', () => {
      expect([MAX_TOTAL_SUBMISSIONS, MAX_STARTER_CODE_ENTRIES, MAX_PROBLEM_IDS]).toEqual(cases.map((c) => c.limit));
    });

    it.each(cases)('accepts $limit $field', async ({ limit, entry, body }) => {
      await harness.worker.pause(); // only the route's answer matters here
      try {
        const res = await postBody(body(Array.from({ length: limit }, (_, i) => entry(i)))).expect(202);
        await harness.queue.remove(res.body.analysisId);
      } finally {
        harness.worker.resume();
      }
    });

    // zod collects an issue for every bad entry, however many there are. A
    // single message for a list of bad entries shows that it never saw them.
    it.each(cases)('rejects one more than $limit $field without validating the entries', async ({ field, limit, message, entry, body }) => {
      for (const makeEntry of [entry, () => 0]) {
        const res = await postBody(body(Array.from({ length: limit + 1 }, (_, i) => makeEntry(i)))).expect(422);
        expect(res.body.error).toEqual({
          code: 'validation_error',
          message: 'Invalid request body.',
          details: { formErrors: [], fieldErrors: { [field]: [message] } },
        });
      }
      expect(await Analysis.countDocuments()).toBe(0);
    });

    it('limits starterCode in pull mode too', async () => {
      const res = await postBody({ ...pullBody(['p1']), starterCode: new Array(201).fill(0) }).expect(422);
      expect(res.body.error.details.fieldErrors).toEqual({ starterCode: ['starterCode has more than 200 entries'] });
    });
  });

  it('rejects a pull-mode body missing contestId/problemIds', async () => {
    const res = await request(harness.app)
      .post('/api/v1/analyses')
      .set('X-Api-Key', 'test-api-key')
      .send({ source: 'codearena' })
      .expect(422);
    expect(res.body.error.code).toBe('validation_error');
  });

  // Pull mode validates shape and enqueues immediately - it must
  // NOT fetch from CodeArena or create SubmissionSnapshot docs in the route
  // handler (that's worker-side work, see queue/analysisWorker.ts). This is
  // what makes POST /analyses's 202 semantics hold regardless of contest
  // size - proven here by asserting zero snapshots exist right after the
  // response comes back, not by mocking the fetch (there's nothing to mock
  // at this layer since it's never called).
  it('pull mode returns 202 immediately with contestRef set and no snapshots created yet', async () => {
    const res = await request(harness.app)
      .post('/api/v1/analyses')
      .set('X-Api-Key', 'test-api-key')
      .send({ source: 'codearena', contestId: 'c1', problemIds: ['p1', 'p2'] })
      .expect(202);
    expect(res.body.analysisId).toBeTruthy();

    const analysis = await Analysis.findById(res.body.analysisId);
    expect(analysis!.source).toBe('codearena');
    expect(analysis!.contestRef?.contestId).toBe('c1');
    expect(analysis!.contestRef?.problemIds).toEqual(['p1', 'p2']);
    expect(analysis!.status).toBe('queued');
    expect(analysis!.snapshotsComplete).toBe(false);

    const snapshotCount = await SubmissionSnapshot.countDocuments({ analysisId: analysis!._id });
    expect(snapshotCount).toBe(0);
  });

  it('rejects an invalid callbackUrl', async () => {
    const res = await request(harness.app)
      .post('/api/v1/analyses')
      .set('X-Api-Key', 'test-api-key')
      .send({ submissions: [validSubmission], callbackUrl: 'not-a-url' })
      .expect(422);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('accepts a well-formed direct-mode request', async () => {
    const res = await request(harness.app)
      .post('/api/v1/analyses')
      .set('X-Api-Key', 'test-api-key')
      .send({ submissions: [validSubmission] })
      .expect(202);
    expect(res.body.analysisId).toBeTruthy();
  });
});
