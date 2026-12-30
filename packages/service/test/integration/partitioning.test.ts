/** How the worker splits an analysis into independent analyzeCorpus() calls, and what it passes to each. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Job } from 'bullmq';
import type { Types } from 'mongoose';
import { randomStatement, seededRandom } from '../../../core/test/synthetic.js';
import { startTestHarness, clearDatabase, waitForAnalysisStatus, type TestHarness } from './testHarness.js';
import { Analysis } from '../../src/models/Analysis.js';
import { SubmissionSnapshot } from '../../src/models/SubmissionSnapshot.js';
import { Pair } from '../../src/models/Pair.js';
import { processAnalyzeJob } from '../../src/queue/analysisWorker.js';
import type { AnalyzeJobData } from '../../src/queue/queues.js';

const { fetchContestSubmissions } = vi.hoisted(() => ({ fetchContestSubmissions: vi.fn() }));
vi.mock('../../src/integrations/codearena.js', () => ({ fetchContestSubmissions }));

interface Submission {
  language: 'cpp' | 'python';
  source: string;
  problemRef?: string;
}

const PARAMS = { k: 17, w: 4, basecodeMaxFreq: 0.5, flagThreshold: 0.35 };

async function createAnalysis(submissions: Submission[], extra: Record<string, unknown> = {}): Promise<Types.ObjectId> {
  const analysis = await Analysis.create({ source: 'api', params: PARAMS, status: 'queued', ...extra });
  await SubmissionSnapshot.insertMany(
    submissions.map(({ language, source, problemRef = 'p1' }, i) => ({
      analysisId: analysis._id,
      externalId: `e${i}`,
      userRef: `${language}${i}`,
      problemRef,
      language,
      source: Buffer.from(source, 'utf8'),
      sourceEncoding: 'utf8',
    })),
  );
  return analysis._id;
}

async function run(analysisId: Types.ObjectId): Promise<void> {
  const data = { analysisId: analysisId.toString() };
  await processAnalyzeJob({ data, opts: { attempts: 3 }, attemptsMade: 0 } as unknown as Job<AnalyzeJobData>);
}

const BOILERPLATE = `
template <typename T> T readInt(T limit) {
  T value = 0; int c = getchar();
  while (c < 48 || c > 57) c = getchar();
  for (; c >= 48 && c <= 57 && value < limit; c = getchar()) value = value * 10 + (c - 48);
  return value;
}
`;

/** Independent solutions that all start with the same helper, which makes up most of each file. */
function cppWithBoilerplate(count: number): Submission[] {
  const rand = seededRandom(7);
  return Array.from({ length: count }, () => ({
    language: 'cpp',
    source: `${BOILERPLATE}int main() { int v = 1; ${randomStatement(rand, 20)} return v; }`,
  }));
}

function unrelatedPython(count: number): Submission[] {
  const rand = seededRandom(8);
  return Array.from({ length: count }, () => ({
    language: 'python',
    source: Array.from({ length: 6 }, () => randomStatement(rand, 14).replace(';', '')).join('\n'),
  }));
}

describe('worker partitioning', () => {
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

  it('analyses each language of a problem separately, so one cannot dilute the other\'s template filter', async () => {
    // The helper is in all 12 C++ files, but only in 12 of 27 submissions overall (< basecodeMaxFreq).
    const id = await createAnalysis([...cppWithBoilerplate(12), ...unrelatedPython(15)]);
    await run(id);

    expect((await Analysis.findById(id))!.status).toBe('completed');
    expect(await Pair.countDocuments({ analysisId: id, flagged: true })).toBe(0);
  });

  const post = (body: object) =>
    request(harness.app).post('/api/v1/analyses').set('X-Api-Key', 'test-api-key').send(body);

  // Too few submissions for frequency filtering, so only starter code can explain the shared helper.
  const wireSubmissions = (problemRef: string) =>
    cppWithBoilerplate(3).map((s, i) => ({
      ...s,
      problemRef,
      externalId: `${problemRef}-${i}`,
      userRef: `${problemRef}-user${i}`,
    }));

  it.each(['direct', 'pull'])('%s mode subtracts starterCode, only for its own problem and language', async (mode) => {
    const submissions = [...wireSubmissions('with'), ...wireSubmissions('without')];
    const starterCode = [
      { problemRef: 'with', language: 'cpp', source: BOILERPLATE },
      { problemRef: 'without', language: 'python', source: 'pass' },
    ];
    fetchContestSubmissions.mockImplementation(async function* () { yield submissions; });

    const res = await post(
      mode === 'direct'
        ? { submissions, starterCode }
        : { source: 'codearena', contestId: 'c1', problemIds: ['with', 'without'], starterCode },
    ).expect(202);
    const id = (res.body as { analysisId: string }).analysisId;
    const analysis = await waitForAnalysisStatus(id, ['completed', 'failed']);

    expect(analysis.status).toBe('completed');
    expect(analysis.toObject().starterCode).toEqual(starterCode);
    expect(await Pair.countDocuments({ analysisId: id, problemRef: 'with', flagged: true })).toBe(0);
    expect(await Pair.countDocuments({ analysisId: id, problemRef: 'without', flagged: true })).toBe(3);

    const detail = await request(harness.app).get(`/api/v1/analyses/${id}`).set('X-Api-Key', 'test-api-key').expect(200);
    expect(detail.body).not.toHaveProperty('starterCode');
  });

  /** Two copies in each of three partitions. */
  const threePartitions = () => [
    ...['p1', 'p2'].flatMap((problemRef) => cppWithBoilerplate(2).map((s) => ({ ...s, problemRef }))),
    ...unrelatedPython(1).flatMap((s) => [s, s]).map((s) => ({ ...s, problemRef: 'p1' })),
  ];

  it('reads the sources of one partition at a time', async () => {
    const id = await createAnalysis(threePartitions());
    const find = vi.spyOn(SubmissionSnapshot, 'find');
    await run(id);
    const filters = find.mock.calls.map(([filter]) => filter!);
    find.mockRestore();

    const loaded = await Promise.all(filters.map((filter) => SubmissionSnapshot.find(filter).lean()));
    expect(loaded.map((docs) => new Set(docs.map((d) => `${d.problemRef} ${d.language}`)).size)).toEqual([1, 1, 1]);
  });

  it('completes only once every partition is saved, and a retry leaves no duplicates', async () => {
    const pairsOf = async (id: Types.ObjectId) =>
      (await Pair.find({ analysisId: id }).lean()).map((p) => `${p.problemRef} ${p.a.userRef} ${p.b.userRef} ${p.maxSim}`).sort();
    const reference = await createAnalysis(threePartitions());
    await run(reference);
    const expected = await pairsOf(reference);
    expect(expected).toHaveLength(3);

    const id = await createAnalysis(threePartitions());
    // The first two partitions are written, then the connection fails.
    let calls = 0;
    const original = Pair.insertMany.bind(Pair) as (...args: unknown[]) => Promise<unknown>;
    const failing = vi.spyOn(Pair, 'insertMany').mockImplementation(((...args: unknown[]) => {
      calls += 1;
      return calls === 3 ? Promise.reject(new Error('connection lost')) : original(...args);
    }) as never);
    try {
      await expect(run(id)).rejects.toThrow('connection lost');
    } finally {
      failing.mockRestore();
    }
    const interrupted = (await Analysis.findById(id))!;
    expect(interrupted.status).toBe('running');
    expect(interrupted.progress).toBeLessThan(100);
    expect(await pairsOf(id)).toHaveLength(2);

    await run(id);
    const final = (await Analysis.findById(id))!;
    expect(final.status).toBe('completed');
    expect(final.stats).toMatchObject({ submissions: 6, candidatePairs: 3, flaggedPairs: 3 });
    expect(await pairsOf(id)).toEqual(expected);
  });

  it.each([
    ['one source over the per-file limit', [{ problemRef: 'p', language: 'cpp', source: 'x'.repeat(256 * 1024 + 1) }]],
    [
      'sources over the total limit',
      Array.from({ length: 5 }, (_, i) => ({ problemRef: `p${i}`, language: 'cpp', source: 'x'.repeat(250 * 1024) })),
    ],
    ['an unknown language', [{ problemRef: 'p', language: 'rust', source: 'x' }]],
    ['a missing problemRef', [{ language: 'cpp', source: 'x' }]],
  ])('rejects starterCode with %s in both modes', async (_, starterCode) => {
    await post({ submissions: wireSubmissions('p'), starterCode }).expect(422);
    await post({ source: 'codearena', contestId: 'c1', problemIds: ['p'], starterCode }).expect(422);
    expect(await Analysis.countDocuments()).toBe(0);
  });

  it('freezes the effective matching settings on the analysis, and runs with the stored values', async () => {
    const res = await post({ submissions: wireSubmissions('p') }).expect(202);
    const id = (res.body as { analysisId: string }).analysisId;
    expect((await waitForAnalysisStatus(id, ['completed'])).toObject().params).toEqual({
      ...PARAMS,
      minSharedFingerprints: 5,
      corpusCapMin: 100,
      corpusCapFraction: 0.2,
    });

    const strict = await createAnalysis(cppWithBoilerplate(3), { params: { ...PARAMS, minSharedFingerprints: 10_000 } });
    await run(strict);
    expect(await Pair.countDocuments({ analysisId: strict })).toBe(0);
  });

  it('still processes and serves an analysis stored before these settings existed', async () => {
    const id = await createAnalysis(cppWithBoilerplate(3)); // PARAMS has only the original four
    await run(id);
    expect((await Analysis.findById(id))!.status).toBe('completed');
    expect(await Pair.countDocuments({ analysisId: id, flagged: true })).toBe(3);
    await request(harness.app).get(`/api/v1/analyses/${id.toString()}`).set('X-Api-Key', 'test-api-key').expect(200);
  });
});
