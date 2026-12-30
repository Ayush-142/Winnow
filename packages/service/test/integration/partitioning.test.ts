/** How the worker splits an analysis into independent analyzeCorpus() calls, and what it passes to each. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Job } from 'bullmq';
import type { Types } from 'mongoose';
import { randomStatement, seededRandom } from '../../../core/test/synthetic.js';
import { startTestHarness, clearDatabase, type TestHarness } from './testHarness.js';
import { Analysis } from '../../src/models/Analysis.js';
import { SubmissionSnapshot } from '../../src/models/SubmissionSnapshot.js';
import { Pair } from '../../src/models/Pair.js';
import { processAnalyzeJob } from '../../src/queue/analysisWorker.js';
import type { AnalyzeJobData } from '../../src/queue/queues.js';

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
});
