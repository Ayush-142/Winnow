import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Worker, UnrecoverableError, type Job, type WorkerOptions } from 'bullmq';
import mongoose, { type HydratedDocument } from 'mongoose';
import type { Logger } from 'pino';
import type { Language, PairScore, SubmissionInput } from '@winnow/core';
import { fingerprint, matchCorpus, tokenizeCpp, tokenizePython } from '@winnow/core';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { decodeSource } from '../lib/gzip.js';
import { connectMongo } from '../lib/mongo.js';
import { CorpusSizeCheck, MAX_SUBMISSION_SIZE_BYTES } from '../lib/limits.js';
import { storeSnapshots } from '../lib/snapshots.js';
import { fetchContestSubmissions } from '../integrations/codearena.js';
import { Analysis, type AnalysisDoc, type ReducedPartition } from '../models/Analysis.js';
import { SubmissionSnapshot } from '../models/SubmissionSnapshot.js';
import { Pair } from '../models/Pair.js';
import { deliverWebhook } from '../webhooks/notify.js';
import { ANALYZE_QUEUE_NAME, createAnalyzeQueue, createRedisConnection, type AnalyzeJobData } from './queues.js';
import { failAnalysis, startRecovery } from './recovery.js';

/** Submissions per metadata write and progress update; also how often the event loop gets to renew the job lock. */
const METADATA_BATCH = 25;

/** Pairs are built and written this many at a time. */
const PAIR_INSERT_BATCH = 1000;

/**
 * Pull mode: fetches submissions from CodeArena and stores them as
 * SubmissionSnapshot docs, page by page. Called only when `snapshotsComplete`
 * is false - which covers both "never fetched yet" and "a prior attempt was
 * interrupted, leaving an untrustworthy partial prefix" (trusting
 * `snapshots.length > 0` alone would risk silently analyzing a partial corpus
 * after a crash). Always wipes any existing docs for this analysisId first so a
 * partial prefix is never mixed with a fresh insert; only flips
 * `snapshotsComplete` to true once every page has been stored.
 */
async function fetchAndStorePullModeSnapshots(analysis: HydratedDocument<AnalysisDoc>, log: Logger): Promise<void> {
  const { contestId, problemIds } = analysis.contestRef!;

  await SubmissionSnapshot.deleteMany({ analysisId: analysis._id });

  const pages = fetchContestSubmissions(contestId, problemIds, (done, total) => {
    // Fire-and-forget atomic update (plan review FIX 1): analysis.save()
    // here would race the sequential *awaited* saves below - mongoose forbids
    // concurrent .save() calls on one loaded document (throws
    // ParallelSaveError). updateOne bypasses the loaded document entirely, so
    // it can safely run concurrently with anything else.
    void Analysis.updateOne({ _id: analysis._id }, { $set: { progress: Math.min(9, Math.round((done / total) * 10)) } });
  });

  const size = new CorpusSizeCheck();
  let stored = 0;
  let skipped = 0;
  for await (const page of pages) {
    const usable = page.filter((s) => Buffer.byteLength(s.source, 'utf8') <= MAX_SUBMISSION_SIZE_BYTES);
    for (const s of usable) {
      const tooLarge = size.add(s);
      if (tooLarge === undefined) continue;
      await SubmissionSnapshot.deleteMany({ analysisId: analysis._id });
      // Deterministic, not transient - retrying won't fix it, so skip
      // BullMQ's retry/backoff entirely (plan review FIX 3). Same below.
      throw new UnrecoverableError(tooLarge);
    }
    await storeSnapshots(analysis._id, usable);
    stored += usable.length;
    skipped += page.length - usable.length;
  }

  if (skipped > 0) log.warn({ skipped }, 'skipped oversized submissions from CodeArena pull');
  if (stored === 0) throw new UnrecoverableError('no analyzable submissions after filtering');

  analysis.snapshotsComplete = true;
  await analysis.save();
}

/** Submissions of one problem in one language: the unit that is loaded, matched and saved at a time. */
interface Partition {
  problemRef: string;
  language: Language;
  size: number;
}

interface PartitionTotals {
  fingerprints: number;
  candidatePairs: number;
  flaggedPairs: number;
  copyGroups: number;
  copiedSubmissions: number;
  largestCopyGroup: number;
}

interface PartitionResult extends PartitionTotals {
  /** Set if the pair budget cut the output down, see core's MAX_PAIRS_PER_PARTITION. */
  reduced?: ReducedPartition;
}

async function listPartitions(analysisId: mongoose.Types.ObjectId): Promise<Partition[]> {
  const rows = await SubmissionSnapshot.aggregate<{ _id: { problemRef: string; language: Language }; size: number }>([
    { $match: { analysisId } },
    { $group: { _id: { problemRef: '$problemRef', language: '$language' }, size: { $sum: 1 } } },
    { $sort: { '_id.problemRef': 1, '_id.language': 1 } },
  ]);
  return rows.map(({ _id, size }) => ({ problemRef: _id.problemRef, language: _id.language, size }));
}

/**
 * Loads, matches and saves one partition. Nothing it loads outlives the call,
 * so memory depends on the largest partition, not on the whole analysis.
 *
 * Fingerprints are never meaningfully compared across problems or languages,
 * and mixing them would skew the document frequencies that template filtering
 * relies on, which is why partitions are independent in the first place.
 */
async function analyzePartition(
  analysis: HydratedDocument<AnalysisDoc>,
  { problemRef, language, size }: Partition,
  log: Logger,
  onProgress: (fractionDone: number) => Promise<void>,
): Promise<PartitionResult> {
  const { params } = analysis;
  // _id order is insertion order, which decides who represents a group of copies.
  const snapshots = await SubmissionSnapshot.find({ analysisId: analysis._id, problemRef, language }).sort({ _id: 1 }).lean();
  const userRefs = new Map(snapshots.map((s) => [String(s._id), s.userRef]));

  // --- Stage 1: per-submission metadata (tokenCount/fingerprintCount) ---
  // Redundant with what core does internally (approved tradeoff, see
  // phase plan's "Core boundary check").
  const submissions: SubmissionInput[] = [];
  let fingerprintsTotal = 0;
  for (let i = 0; i < snapshots.length; i += METADATA_BATCH) {
    const updates = snapshots.slice(i, i + METADATA_BATCH).map((snap) => {
      const source = decodeSource(snap.source, snap.sourceEncoding);
      submissions.push({ id: String(snap._id), language, source });
      const tokenCount = (language === 'cpp' ? tokenizeCpp(source) : tokenizePython(source)).length;
      const fingerprintCount = fingerprint(source, language, { k: params.k, w: params.w }).length;
      fingerprintsTotal += fingerprintCount;
      return { updateOne: { filter: { _id: snap._id }, update: { $set: { tokenCount, fingerprintCount } } } };
    });
    await SubmissionSnapshot.bulkWrite(updates);
    await onProgress((submissions.length / snapshots.length) * 0.5);
  }

  // --- Stage 2: matching ---
  const coreStartedAt = performance.now();
  const { stats, pairs } = matchCorpus(submissions, {
    k: params.k,
    w: params.w,
    basecodeMaxFreq: params.basecodeMaxFreq,
    flagThreshold: params.flagThreshold,
    // Undefined on analyses from before these were stored; core's defaults apply then.
    minSharedFingerprints: params.minSharedFingerprints ?? undefined,
    corpusCapMin: params.corpusCapMin ?? undefined,
    corpusCapFraction: params.corpusCapFraction ?? undefined,
    starterCode: analysis.starterCode
      ?.filter((s) => s.problemRef === problemRef && s.language === language)
      .map((s) => ({ language: s.language as Language, source: s.source })),
  });

  // Synchronous, so it blocks BullMQ's lock renewal: must stay well under the 30s lock (see MAX_PARTITION_SIZE).
  const coreMs = Math.round(performance.now() - coreStartedAt);
  log.info({ problemRef, language, submissions: size, pairs: stats.candidatePairs, coreMs }, 'matched');

  const toPairDoc = (p: PairScore) => ({
    analysisId: analysis._id,
    problemRef,
    a: { snapshotId: new mongoose.Types.ObjectId(p.a), userRef: userRefs.get(p.a)!, copies: p.copiesA },
    b: { snapshotId: new mongoose.Types.ObjectId(p.b), userRef: userRefs.get(p.b)!, copies: p.copiesB },
    simAtoB: p.simAtoB,
    simBtoA: p.simBtoA,
    maxSim: Math.max(p.simAtoB, p.simBtoA),
    sharedFingerprints: p.sharedFingerprints,
    longestRegionTokens: p.longestRegionTokens,
    flagged: p.flagged,
    regions: p.regions,
  });
  let flaggedPairs = 0;
  let batch: ReturnType<typeof toPairDoc>[] = [];
  const saveBatch = async () => {
    // lean: these come straight from core, so skip building a Mongoose document for each.
    if (batch.length > 0) await Pair.insertMany(batch, { lean: true });
    batch = [];
  };
  // Core builds each pair as it is asked for, so only one batch is in memory at a time.
  for (const pair of pairs) {
    if (pair.flagged) flaggedPairs += 1;
    batch.push(toPairDoc(pair));
    if (batch.length === PAIR_INSERT_BATCH) await saveBatch();
  }
  await saveBatch();
  await onProgress(1);

  return {
    fingerprints: fingerprintsTotal,
    candidatePairs: stats.candidatePairs,
    flaggedPairs,
    copyGroups: stats.copyGroups,
    copiedSubmissions: stats.copiedSubmissions,
    largestCopyGroup: stats.largestCopyGroup,
    reduced: stats.representativesOnly
      ? {
          problemRef,
          language,
          possiblePairs: stats.possiblePairs,
          reportedPairs: stats.candidatePairs,
          omittedPairs: stats.omittedPairs,
        }
      : undefined,
  };
}

/**
 * Job handler - idempotency guard, one partition after another, restart-safe
 * finalize. See the phase plan's
 * "Queue design" section for the full reasoning.
 */
export async function processAnalyzeJob(job: Job<AnalyzeJobData>): Promise<void> {
  const { analysisId } = job.data;
  const log = logger.child({ analysisId });

  const analysis = await Analysis.findById(analysisId);
  if (!analysis) {
    log.error('analysis document not found - not retrying');
    return;
  }

  if (analysis.status === 'completed') {
    log.info('stale re-delivery of an already-completed analysis - skipping recomputation');
    // Required fix from plan review: a blanket no-op here would create a
    // crash hole (finalize succeeded, webhook never sent) - still attempt
    // delivery if it hasn't succeeded yet. See webhooks/notify.ts for the
    // at-least-once semantics this implies.
    if (analysis.webhook && !analysis.webhook.delivered) {
      await deliverWebhook(analysis);
    }
    return;
  }

  analysis.status = 'running';
  analysis.progress = 0;
  analysis.startedAt = analysis.startedAt ?? new Date();
  await analysis.save();

  const startedAt = performance.now();

  try {
    if (analysis.source === 'codearena' && !analysis.snapshotsComplete) {
      await fetchAndStorePullModeSnapshots(analysis, log);
    }

    const partitions = await listPartitions(analysis._id);
    if (partitions.length === 0) {
      throw new Error('no submission snapshots found for this analysis');
    }
    const submissionsTotal = partitions.reduce((sum, p) => sum + p.size, 0);

    // Clears whatever a previous, interrupted attempt stored. Status only
    // becomes 'completed' after every partition is in, so this is restart-safe
    // without a Mongo transaction (the single-node mongo:7.0 container isn't
    // a replica set anyway).
    await Pair.deleteMany({ analysisId: analysis._id });

    const totals: PartitionTotals = {
      fingerprints: 0,
      candidatePairs: 0,
      flaggedPairs: 0,
      copyGroups: 0,
      copiedSubmissions: 0,
      largestCopyGroup: 0,
    };
    const reducedPartitions: ReducedPartition[] = [];
    let submissionsDone = 0;
    for (const partition of partitions) {
      const result = await analyzePartition(analysis, partition, log, async (fraction) => {
        analysis.progress = Math.min(99, Math.round(((submissionsDone + fraction * partition.size) / submissionsTotal) * 99));
        await analysis.save();
      });
      submissionsDone += partition.size;
      totals.fingerprints += result.fingerprints;
      totals.candidatePairs += result.candidatePairs;
      totals.flaggedPairs += result.flaggedPairs;
      totals.copyGroups += result.copyGroups;
      totals.copiedSubmissions += result.copiedSubmissions;
      totals.largestCopyGroup = Math.max(totals.largestCopyGroup, result.largestCopyGroup);
      if (result.reduced) reducedPartitions.push(result.reduced);
    }

    // Every partition is stored by now; flip the status last.
    const wallMs = Math.round(performance.now() - startedAt);

    analysis.status = 'completed';
    analysis.progress = 100;
    analysis.stats = { submissions: submissionsTotal, ...totals, wallMs };
    analysis.set('reducedPartitions', reducedPartitions);
    analysis.completedAt = new Date();
    await analysis.save();

    log.info({ wallMs, ...totals }, 'analysis completed');

    if (analysis.webhook) {
      await deliverWebhook(analysis);
    }
  } catch (err) {
    log.error({ err }, 'analysis attempt failed');
    throw err; // BullMQ retries; the 'failed' handler below takes over once attempts are exhausted
  }
}

/**
 * If a worker dies mid-job, its lock on the job runs out (30s) and the next
 * stalled check (every 30s) hands the job to a live worker. The second time that
 * happens to a job, BullMQ marks it, and whichever worker picks it up next fails
 * it with an UnrecoverableError instead of processing it - so a corpus that
 * kills the worker ends in the 'failed' handler below, not in a crash loop.
 */
export function startAnalysisWorker(
  timing: Pick<WorkerOptions, 'lockDuration' | 'stalledInterval'> = {},
): Worker<AnalyzeJobData> {
  const connection = createRedisConnection();
  const worker = new Worker<AnalyzeJobData>(ANALYZE_QUEUE_NAME, processAnalyzeJob, {
    connection,
    prefix: env.QUEUE_PREFIX,
    concurrency: env.WORKER_CONCURRENCY,
    ...timing,
  });

  // Terminal failure (§3.2 step 7): BullMQ's own failed-job set is the
  // dead-letter store - once attempts are exhausted, flip status, record
  // the error, and fire the failure webhook.
  worker.on('failed', (job, err) => {
    void (async () => {
      if (!job) return;
      const attemptsMax = job.opts.attempts ?? 1;
      // UnrecoverableError (pull-mode deterministic failures - see
      // fetchAndStorePullModeSnapshots) short-circuits BullMQ's own retry
      // decision regardless of attempts remaining (shouldRetryJob checks
      // `!(err instanceof UnrecoverableError)` before ever consulting
      // attemptsMade < attempts - see node_modules/bullmq's job.js). Without
      // this check, a job that dies unrecoverably on attempt 1 of 3 would
      // hit the early return below (1 < 3) and never flip the analysis to
      // 'failed' - it'd sit in 'running' forever with no webhook fired.
      const isTerminal = job.attemptsMade >= attemptsMax || err instanceof UnrecoverableError;
      if (!isTerminal) return; // will be retried, not terminal yet

      await failAnalysis(job.data.analysisId, err instanceof Error ? err.message : String(err));
    })().catch((error: unknown) => {
      logger.error({ analysisId: job?.data.analysisId, err: error }, 'could not record the failure, leaving it to recovery');
    });
  });

  const stopRecovery = startRecovery(createAnalyzeQueue(connection));
  worker.on('closing', stopRecovery);

  return worker;
}

/**
 * Graceful shutdown (ARCHITECTURE.md): stop accepting new jobs, let the
 * in-flight one finish (or let BullMQ requeue it), close connections.
 */
async function shutdown(worker: Worker<AnalyzeJobData>): Promise<void> {
  logger.info('worker received shutdown signal, closing');
  await worker.close();
  await mongoose.connection.close();
  logger.info('worker shutdown complete');
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  await connectMongo();
  const worker = startAnalysisWorker();
  logger.info({ concurrency: env.WORKER_CONCURRENCY }, 'analysis worker started');

  process.on('SIGTERM', () => {
    void shutdown(worker).then(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    void shutdown(worker).then(() => process.exit(0));
  });
}
