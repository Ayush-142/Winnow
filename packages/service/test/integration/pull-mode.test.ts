/**
 * Pull mode: worker-side fetch stage (queue/analysisWorker.ts's
 * fetchAndStorePullModeSnapshots, called from processAnalyzeJob). Covers
 * the three plan-review fixes directly:
 *  - FIX 1: progress callback doesn't throw ParallelSaveError (exercised
 *    implicitly by every test below actually reaching 'completed'/'failed'
 *    rather than crashing on a concurrent .save()).
 *  - FIX 2: a stray partial-insert snapshot left by a crashed prior attempt
 *    is wiped, not silently mixed into the final corpus.
 *  - FIX 3: deterministic failures (empty corpus) throw UnrecoverableError
 *    and reach 'failed' status without waiting out BullMQ's retry backoff.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { startTestHarness, clearDatabase, waitForAnalysisStatus, type TestHarness } from './testHarness.js';
import { Analysis } from '../../src/models/Analysis.js';
import { SubmissionSnapshot } from '../../src/models/SubmissionSnapshot.js';
import { MAX_TOTAL_SUBMISSIONS } from '../../src/lib/limits.js';
import { processAnalyzeJob } from '../../src/queue/analysisWorker.js';
import { enqueueAnalysis, type AnalyzeJobData } from '../../src/queue/queues.js';
import { CodeArenaFetchError, type CodeArenaSubmission } from '../../src/integrations/codearena.js';

const { fetchContestSubmissions } = vi.hoisted(() => ({ fetchContestSubmissions: vi.fn() }));
vi.mock('../../src/integrations/codearena.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/codearena.js')>();
  return { ...actual, fetchContestSubmissions };
});

function fakeJob(analysisId: string): Job<AnalyzeJobData> {
  return { data: { analysisId }, opts: { attempts: 3 }, attemptsMade: 0 } as unknown as Job<AnalyzeJobData>;
}

// Well over t = w+k-1 = 20 tokens at production defaults (see
// idempotency.test.ts's identical rationale) so a real pair is guaranteed.
const sharedBody = `
  int total = 0;
  for (int i = 0; i < n; i++) {
      total = total + i;
  }
  return total;
`;

const codeArenaSubmissions: CodeArenaSubmission[] = [
  { externalId: 'e1', userRef: 'u1', problemRef: 'p1', language: 'cpp', source: sharedBody },
  { externalId: 'e2', userRef: 'u2', problemRef: 'p1', language: 'cpp', source: sharedBody },
];

const pages = (...all: CodeArenaSubmission[][]) =>
  async function* () {
    yield* all;
  };

describe('pull-mode worker fetch stage', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await startTestHarness();
  });

  afterEach(async () => {
    await clearDatabase();
    fetchContestSubmissions.mockReset();
  });

  afterAll(async () => {
    await harness.teardown();
  });

  it('fetches, snapshots, and completes normally on success', async () => {
    fetchContestSubmissions.mockImplementation(pages(codeArenaSubmissions));

    const analysis = await Analysis.create({
      source: 'codearena',
      contestRef: { contestId: 'c1', problemIds: ['p1'] },
      params: { k: 17, w: 4, basecodeMaxFreq: 1.1, flagThreshold: 0.35 },
      status: 'queued',
    });

    await processAnalyzeJob(fakeJob(analysis._id.toString()));

    const completed = await Analysis.findById(analysis._id);
    expect(completed!.status).toBe('completed');
    expect(completed!.snapshotsComplete).toBe(true);
    expect(completed!.stats.submissions).toBe(2);

    const snapshots = await SubmissionSnapshot.find({ analysisId: analysis._id }).lean();
    expect(snapshots).toHaveLength(2);
    expect(new Set(snapshots.map((s) => s.externalId))).toEqual(new Set(['e1', 'e2']));
  });

  it('propagates CodeArenaFetchError instead of swallowing it, leaving the analysis non-terminal', async () => {
    fetchContestSubmissions.mockImplementation(async function* () {
      yield codeArenaSubmissions;
      throw new CodeArenaFetchError('all page attempts exhausted');
    });

    const analysis = await Analysis.create({
      source: 'codearena',
      contestRef: { contestId: 'c1', problemIds: ['p1'] },
      params: { k: 17, w: 4, basecodeMaxFreq: 1.1, flagThreshold: 0.35 },
      status: 'queued',
    });

    await expect(processAnalyzeJob(fakeJob(analysis._id.toString()))).rejects.toThrow(CodeArenaFetchError);

    // processAnalyzeJob rethrows for BullMQ to retry - it does not itself
    // flip status to 'failed' (that's the worker.on('failed') handler's
    // job, exercised for real in the UnrecoverableError test below via the
    // harness's actual BullMQ worker).
    const stillRunning = await Analysis.findById(analysis._id);
    expect(stillRunning!.status).toBe('running');
  });

  it('an empty fetched corpus is an UnrecoverableError, reaching failed without retry backoff', async () => {
    fetchContestSubmissions.mockImplementation(pages());

    const analysis = await Analysis.create({
      source: 'codearena',
      contestRef: { contestId: 'c1', problemIds: ['p1'] },
      params: { k: 17, w: 4, basecodeMaxFreq: 1.1, flagThreshold: 0.35 },
      status: 'queued',
    });
    const postAnalysisId = analysis._id.toString();

    await enqueueAnalysis(harness.queue, postAnalysisId);

    // If UnrecoverableError is not honored by the worker.on('failed') fix,
    // this would burn the full 5s/10s backoff before landing on 'failed'
    // (or never terminate at all - see analysisWorker.ts's comment on the
    // isTerminal check) - a tight timeout here is itself part of the
    // regression coverage for that fix.
    const failed = await waitForAnalysisStatus(postAnalysisId, ['failed'], 4_000);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('no analyzable submissions');
  });

  it('wipes a stray partial-insert snapshot before re-fetching (restart-safety, FIX 2)', async () => {
    fetchContestSubmissions.mockImplementation(pages(codeArenaSubmissions));

    const analysis = await Analysis.create({
      source: 'codearena',
      contestRef: { contestId: 'c1', problemIds: ['p1'] },
      params: { k: 17, w: 4, basecodeMaxFreq: 1.1, flagThreshold: 0.35 },
      status: 'queued',
      snapshotsComplete: false, // simulates a crash mid-insertMany on a prior attempt
    });

    // A leftover doc from the simulated crashed attempt - NOT part of
    // codeArenaSubmissions, so its survival into the final corpus would be
    // directly observable.
    await SubmissionSnapshot.create({
      analysisId: analysis._id,
      externalId: 'stray-partial-insert',
      userRef: 'u-stray',
      problemRef: 'p1',
      language: 'cpp',
      source: Buffer.from(sharedBody, 'utf8'),
      sourceEncoding: 'utf8',
    });

    await processAnalyzeJob(fakeJob(analysis._id.toString()));

    const snapshots = await SubmissionSnapshot.find({ analysisId: analysis._id }).lean();
    expect(snapshots.map((s) => s.externalId).sort()).toEqual(['e1', 'e2']);
  });

  const many = (problemRef: string, count: number): CodeArenaSubmission[] =>
    Array.from({ length: count }, (_, i) => ({ externalId: `${problemRef}-${i}`, userRef: `u${i}`, problemRef, language: 'cpp', source: 'x' }));
  const pullAnalysis = () =>
    Analysis.create({
      source: 'codearena',
      contestRef: { contestId: 'c1', problemIds: ['p1', 'p2'] },
      params: { k: 17, w: 4, basecodeMaxFreq: 1.1, flagThreshold: 0.35 },
      status: 'queued',
    });

  it('applies the size limit per problem and language, not to the contest', async () => {
    fetchContestSubmissions.mockImplementation(pages(many('p1', 1250), many('p2', 1250)));
    const ok = await pullAnalysis();
    await processAnalyzeJob(fakeJob(ok._id.toString()));
    expect((await Analysis.findById(ok._id))!.stats.submissions).toBe(2500);

    fetchContestSubmissions.mockImplementation(pages(many('p1', 1250), many('p2', 1251)));
    const tooLarge = await pullAnalysis();
    await enqueueAnalysis(harness.queue, tooLarge._id.toString());
    const failed = await waitForAnalysisStatus(tooLarge._id.toString(), ['failed'], 8_000);
    expect(failed.error).toMatch(/1250.*p2/);
    // Nothing will ever read these, so they are not kept.
    expect(await SubmissionSnapshot.countDocuments({ analysisId: tooLarge._id })).toBe(0);
  });

  it('stops fetching as soon as a limit is exceeded, storing page by page', async () => {
    let served = 0;
    fetchContestSubmissions.mockImplementation(async function* () {
      for (; served < 50; served++) yield many(`p${served}`, 1000);
    });
    const analysis = await pullAnalysis();
    await expect(processAnalyzeJob(fakeJob(analysis._id.toString()))).rejects.toThrow('in total');
    expect(served).toBe(Math.floor(MAX_TOTAL_SUBMISSIONS / 1000));
  });
});
