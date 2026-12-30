/**
 * Queues one synthetic analysis for a separately started worker and waits for
 * it, to measure that worker's memory and time. Start a fresh worker per run;
 * docs/benchmarks.md has the full procedure.
 *
 * Usage: npx tsx packages/service/bench/worker-capacity.ts <scenario>   (MONGO_URI, REDIS_URL, ... as for the worker)
 *   1250          one problem with 1,250 mostly unrelated submissions
 *   1250x8        the same for 8 problems, 10,000 submissions in total
 *   similar:12x100  one problem, 12 similar groups of 100 identical submissions, filled up to 1,250 with unrelated ones
 */
import mongoose from 'mongoose';
import {
  DEFAULT_BASECODE_MAX_FREQ,
  DEFAULT_CORPUS_CAP,
  DEFAULT_CORPUS_CAP_FRACTION,
  DEFAULT_FLAG_THRESHOLD,
  DEFAULT_K,
  DEFAULT_MIN_SHARED_FINGERPRINTS,
  DEFAULT_W,
} from '@winnow/core';
import { generateCorpus, generateSimilarGroups } from '../../core/bench/syntheticCorpus.js';
import { unrelatedPrograms } from '../../core/test/synthetic.js';
import { MAX_PARTITION_SIZE } from '../src/lib/limits.js';
import { connectMongo } from '../src/lib/mongo.js';
import { storeSnapshots } from '../src/lib/snapshots.js';
import { Analysis } from '../src/models/Analysis.js';
import { createAnalyzeQueue, createRedisConnection, enqueueAnalysis } from '../src/queue/queues.js';

const TIMEOUT_MS = 570_000;
const scenario = process.argv[2] ?? '';
const [, similar, first, second] = /^(similar:)?(\d+)(?:x(\d+))?$/.exec(scenario) ?? [];
if (!first) throw new Error('usage: worker-capacity.ts <n>[x<problems>] | similar:<groups>x<size>');
const similarCorpus = (groups: number, size: number) => [
  ...generateSimilarGroups(groups, size),
  ...unrelatedPrograms(MAX_PARTITION_SIZE - groups * size, 1),
];
const problems = similar ? 1 : Number(second ?? 1);

await connectMongo();
const redis = createRedisConnection();
const queue = createAnalyzeQueue(redis);

const analysis = await Analysis.create({
  source: 'api',
  params: {
    k: DEFAULT_K,
    w: DEFAULT_W,
    basecodeMaxFreq: DEFAULT_BASECODE_MAX_FREQ,
    flagThreshold: DEFAULT_FLAG_THRESHOLD,
    minSharedFingerprints: DEFAULT_MIN_SHARED_FINGERPRINTS,
    corpusCapMin: DEFAULT_CORPUS_CAP,
    corpusCapFraction: DEFAULT_CORPUS_CAP_FRACTION,
  },
});
for (let p = 0; p < problems; p++) {
  const submissions = similar
    ? similarCorpus(Number(first), Number(second ?? 1))
    : generateCorpus(Number(first), { seed: p + 1 }).submissions;
  await storeSnapshots(
    analysis._id,
    submissions.map(({ id, language, source }) => ({ externalId: `${p}-${id}`, userRef: id, problemRef: `p${p}`, language, source })),
  );
}
await enqueueAnalysis(queue, analysis._id.toString());

const deadline = Date.now() + TIMEOUT_MS;
let final = await Analysis.findById(analysis._id);
while (final!.status !== 'completed' && final!.status !== 'failed' && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  final = await Analysis.findById(analysis._id);
}
console.log(JSON.stringify({ scenario, status: final!.status, error: final!.error, ...final!.toObject().stats }));

await queue.close();
redis.disconnect();
await mongoose.connection.close();
