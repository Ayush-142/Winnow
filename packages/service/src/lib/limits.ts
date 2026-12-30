/**
 * Per ARCHITECTURE.md. Shared between routes/analyses.ts (direct-mode
 * validation, at request time) and queue/analysisWorker.ts (pull-mode
 * validation, at fetch time) since pull mode no
 * longer validates corpus size synchronously in the route handler.
 */
export const MAX_SUBMISSION_SIZE_BYTES = 256 * 1024;
/** All starterCode sources together; they are stored inside the analysis document (16 MB BSON limit). */
export const MAX_STARTER_CODE_TOTAL_BYTES = 1024 * 1024;
/**
 * Submissions of one problem in one language. Each such partition is analysed
 * on its own, so this is what bounds the worker's memory and its longest
 * synchronous stretch, which must stay well under BullMQ's 30s job lock.
 * Measured in a 577 MB container (docs/benchmarks.md, "Worker capacity").
 * Re-measure before raising it.
 */
export const MAX_PARTITION_SIZE = 1250;
/**
 * Submissions in the whole analysis. Partitions run one after another, so this
 * bounds job duration and storage rather than memory. Measured, same place.
 */
export const MAX_TOTAL_SUBMISSIONS = 10_000;
/** Enough for one starterCode entry per language for each of MAX_PROBLEM_IDS problems. */
export const MAX_STARTER_CODE_ENTRIES = 200;
export const MAX_PROBLEM_IDS = 100;

const totalTooLarge = `corpus too large: more than ${MAX_TOTAL_SUBMISSIONS} submissions in total`;

const ARRAY_LIMITS = [
  { field: 'submissions', max: MAX_TOTAL_SUBMISSIONS, message: totalTooLarge },
  { field: 'starterCode', max: MAX_STARTER_CODE_ENTRIES, message: `starterCode has more than ${MAX_STARTER_CODE_ENTRIES} entries` },
  { field: 'problemIds', max: MAX_PROBLEM_IDS, message: `problemIds has more than ${MAX_PROBLEM_IDS} entries` },
];

/**
 * Which arrays of an unvalidated request body are too long, as messages by
 * field. Checked before zod, which visits every entry and keeps an issue for
 * each bad one: 300,000 of them exhausted a 100 MB heap.
 */
export function findOverlongArrays(body: unknown): Record<string, string[]> | undefined {
  const fields = (body ?? {}) as Record<string, unknown>;
  const tooLong = ARRAY_LIMITS.filter(({ field, max }) => {
    const value = fields[field];
    return Array.isArray(value) && value.length > max;
  });
  return tooLong.length > 0 ? Object.fromEntries(tooLong.map(({ field, message }) => [field, [message]])) : undefined;
}

/** Counts submissions as they arrive, so an oversized corpus is refused without collecting all of it first. */
export class CorpusSizeCheck {
  private total = 0;
  private readonly partitions = new Map<string, number>();

  /** Returns why the corpus is too large, once it is. */
  add({ problemRef, language }: { problemRef: string; language: string }): string | undefined {
    const key = JSON.stringify([problemRef, language]);
    const size = (this.partitions.get(key) ?? 0) + 1;
    this.partitions.set(key, size);
    this.total += 1;
    if (size > MAX_PARTITION_SIZE) {
      return `corpus too large: more than ${MAX_PARTITION_SIZE} ${language} submissions for problem ${problemRef}`;
    }
    if (this.total > MAX_TOTAL_SUBMISSIONS) return totalTooLarge;
    return undefined;
  }
}

/**
 * For each webhook POST and CodeArena page fetch, body included. fetch() has
 * no timeout of its own, so a silent peer would hold the worker's only slot
 * indefinitely. An expired timeout rejects like any network error and is retried.
 */
export const OUTBOUND_TIMEOUT_MS = 10_000;
