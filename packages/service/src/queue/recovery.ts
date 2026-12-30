import type { Queue } from 'bullmq';
import { logger } from '../lib/logger.js';
import { Analysis } from '../models/Analysis.js';
import { deliverWebhook, MAX_ATTEMPTS } from '../webhooks/notify.js';
import type { AnalyzeJobData } from './queues.js';

const SWEEP_INTERVAL_MS = 60_000;
/** All delivery attempts with their timeouts and pauses take at most 36s; after this, nobody is still at it. */
const WEBHOOK_ABANDONED_AFTER_MS = 2 * 60_000;
/** Older results are history; sending them now would only confuse the receiver. */
const WEBHOOK_EXPIRES_AFTER_MS = 24 * 60 * 60_000;

/** What BullMQ (5.80) records on a job once it has stalled more often than maxStalledCount. */
const STALLED_REASON = 'job stalled more than allowable limit';

/** Ends the analysis as failed and sends its webhook. Does nothing if it has already ended. */
export async function failAnalysis(analysisId: string, reason: string): Promise<void> {
  const error = reason.includes(STALLED_REASON)
    ? 'the worker processing this analysis was killed or stopped responding repeatedly, possibly out of memory'
    : reason;
  // Atomic, so that of several callers only one sends the webhook.
  const analysis = await Analysis.findOneAndUpdate(
    { _id: analysisId, status: { $nin: ['completed', 'failed'] } },
    { $set: { status: 'failed', error, completedAt: new Date() } },
    { new: true },
  );
  if (!analysis) return;
  logger.error({ analysisId, reason }, 'analysis permanently failed');
  await deliverWebhook(analysis);
}

/**
 * BullMQ announces a job's final failure once, to the worker that recorded it.
 * If that worker dies before the analysis is updated, or before the webhook is
 * out, nothing else would ever finish the work. This does.
 */
export async function recoverAbandoned(queue: Queue<AnalyzeJobData>): Promise<void> {
  for (const { _id } of await Analysis.find({ status: { $in: ['queued', 'running'] } }, { _id: 1 }).lean()) {
    const job = await queue.getJob(String(_id));
    // Only final failures count as failed; a job awaiting its retry is 'delayed'.
    if (job && (await job.isFailed())) await failAnalysis(String(_id), job.failedReason);
  }

  const now = Date.now();
  const unsent = await Analysis.find({
    status: { $in: ['completed', 'failed'] },
    'webhook.delivered': false,
    'webhook.attempts': { $lt: MAX_ATTEMPTS },
    completedAt: { $gt: new Date(now - WEBHOOK_EXPIRES_AFTER_MS), $lt: new Date(now - WEBHOOK_ABANDONED_AFTER_MS) },
  });
  for (const analysis of unsent) await deliverWebhook(analysis);
}

/** Runs recoverAbandoned() now and every minute. Returns a function that stops it. */
export function startRecovery(queue: Queue<AnalyzeJobData>): () => void {
  let stopped = false;
  let running = false;
  const sweep = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await recoverAbandoned(queue);
    } catch (err) {
      if (!stopped) logger.error({ err }, 'recovery sweep failed, will run again');
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
