/**
 * Queues one synthetic analysis of the given size for a separately started
 * worker and waits for it, to measure that worker's memory and time. Start a
 * fresh worker per size; docs/benchmarks.md has the full procedure.
 *
 * Usage: npx tsx packages/service/bench/worker-capacity.ts <n>   (MONGO_URI, REDIS_URL, ... as for the worker)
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
} from '@nakalchi/core';
import { generateCorpus } from '../../core/bench/syntheticCorpus.js';
import { encodeSource } from '../src/lib/gzip.js';
import { connectMongo } from '../src/lib/mongo.js';
import { Analysis } from '../src/models/Analysis.js';
import { SubmissionSnapshot } from '../src/models/SubmissionSnapshot.js';
import { createAnalyzeQueue, createRedisConnection, enqueueAnalysis } from '../src/queue/queues.js';

const TIMEOUT_MS = 180_000;
const n = Number(process.argv[2]);
if (!Number.isInteger(n) || n < 1) throw new Error('usage: worker-capacity.ts <n>');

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
await SubmissionSnapshot.insertMany(
  generateCorpus(n).submissions.map(({ id, language, source }) => {
    const { buffer, encoding } = encodeSource(source);
    return { analysisId: analysis._id, externalId: id, userRef: id, problemRef: 'p', language, source: buffer, sourceEncoding: encoding };
  }),
);
await enqueueAnalysis(queue, analysis._id.toString());

const deadline = Date.now() + TIMEOUT_MS;
let final = await Analysis.findById(analysis._id);
while (final!.status !== 'completed' && final!.status !== 'failed' && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  final = await Analysis.findById(analysis._id);
}
console.log(JSON.stringify({ n, status: final!.status, error: final!.error, ...final!.toObject().stats }));

await queue.close();
redis.disconnect();
await mongoose.connection.close();
