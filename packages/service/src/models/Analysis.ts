import { Schema, model, type InferSchemaType } from 'mongoose';

const paramsSchema = new Schema(
  {
    k: { type: Number, required: true },
    w: { type: Number, required: true },
    basecodeMaxFreq: { type: Number, required: true },
    flagThreshold: { type: Number, required: true },
    // Optional because older documents don't have them; for those the worker
    // falls back to core's defaults.
    minSharedFingerprints: { type: Number, required: false },
    corpusCapMin: { type: Number, required: false },
    corpusCapFraction: { type: Number, required: false },
  },
  { _id: false },
);

const starterCodeSchema = new Schema(
  {
    problemRef: { type: String, required: true },
    language: { type: String, enum: ['cpp', 'python'], required: true },
    source: { type: String, required: true },
  },
  { _id: false },
);

const contestRefSchema = new Schema(
  {
    contestId: { type: String, required: true },
    problemIds: { type: [String], required: true },
  },
  { _id: false },
);

const statsSchema = new Schema(
  {
    submissions: { type: Number, required: true, default: 0 },
    // Sum of RAW per-submission fingerprint() counts at frozen params,
    // computed BEFORE base-code/corpusCap filtering - a corpus-wide raw
    // total, not expected to reconcile with any pair's sharedFingerprints
    // (which is post-filtering, computed inside core's analyzeCorpus).
    fingerprints: { type: Number, required: true, default: 0 },
    candidatePairs: { type: Number, required: true, default: 0 },
    flaggedPairs: { type: Number, required: true, default: 0 },
    // Groups of identical submissions, summed over partitions. flaggedPairs alone
    // misleads: 100 copies give 4,950 pairs, 101 only 100. Absent on older analyses.
    copyGroups: { type: Number, required: false },
    copiedSubmissions: { type: Number, required: false },
    largestCopyGroup: { type: Number, required: false },
    wallMs: { type: Number, required: true, default: 0 },
  },
  { _id: false },
);

// A partition whose pairs would have exceeded core's MAX_PAIRS_PER_PARTITION,
// so that members of a copy group are paired with its representative only.
const reducedPartitionSchema = new Schema(
  {
    problemRef: { type: String, required: true },
    language: { type: String, enum: ['cpp', 'python'], required: true },
    possiblePairs: { type: Number, required: true },
    reportedPairs: { type: Number, required: true },
    // Representative pairs dropped as well, least similar first.
    omittedPairs: { type: Number, required: true },
  },
  { _id: false },
);

export type ReducedPartition = InferSchemaType<typeof reducedPartitionSchema>;

// Implied addition beyond §4.1's literal schema text - needed because
// ARCHITECTURE.md requires webhook delivery outcomes to be "logged on
// the analysis doc" and there's nowhere else to put that. Delivery is
// at-least-once, not exactly-once: see queue/analysisWorker.ts's
// idempotency guard and webhooks/notify.ts.
const webhookSchema = new Schema(
  {
    url: { type: String, required: true },
    attempts: { type: Number, required: true, default: 0 },
    lastStatus: { type: Number, required: false },
    lastAttemptAt: { type: Date, required: false },
    delivered: { type: Boolean, required: true, default: false },
  },
  { _id: false },
);

const analysisSchema = new Schema({
  source: { type: String, enum: ['codearena', 'api'], required: true },
  contestRef: { type: contestRefSchema, required: false },
  // Resolved (defaults filled in) and frozen at analysis-creation time -
  // §4.1: "frozen per analysis". Never re-resolved later, so a future
  // change to core's defaults can't retroactively change what an
  // already-created analysis says it ran with.
  params: { type: paramsSchema, required: true },
  // Code given to every contestant; its fingerprints are subtracted before matching.
  starterCode: { type: [starterCodeSchema], required: false, default: undefined },
  status: { type: String, enum: ['queued', 'running', 'completed', 'failed'], required: true, default: 'queued' },
  progress: { type: Number, required: true, default: 0, min: 0, max: 100 },
  error: { type: String, required: false },
  stats: { type: statsSchema, required: true, default: () => ({}) },
  reducedPartitions: { type: [reducedPartitionSchema], required: true, default: [] },
  // Pull-mode idempotency marker (plan review FIX 2): SubmissionSnapshot.insertMany
  // is not atomic, so a crash mid-insert can persist a partial prefix of docs. The worker's
  // pull-mode fetch stage (queue/analysisWorker.ts) only trusts existing snapshots as complete
  // when this is true; otherwise it wipes and re-fetches. Direct mode never sets this (its
  // snapshots always exist in full before the analysis is even enqueued), so it's irrelevant
  // to that path.
  snapshotsComplete: { type: Boolean, required: true, default: false },
  webhook: { type: webhookSchema, required: false },
  createdAt: { type: Date, required: true, default: () => new Date() },
  startedAt: { type: Date, required: false },
  completedAt: { type: Date, required: false },
});

// Exact match to §4.1: { status: 1, createdAt: -1 } - dashboard "list
// analyses by status, most recent first" query pattern.
analysisSchema.index({ status: 1, createdAt: -1 });

export type AnalysisDoc = InferSchemaType<typeof analysisSchema>;

// Explicit collection name ('analyses') rather than Mongoose's default
// pluralization guess, to match §4.1 exactly.
export const Analysis = model('Analysis', analysisSchema, 'analyses');
