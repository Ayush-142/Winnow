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
 * Submissions per analysis, across all its problems. Measured through the
 * worker in a 577 MB container (docs/benchmarks.md, "Worker capacity"): at
 * this size it peaks at 353 MB and spends up to 10s in core, which is
 * synchronous and so blocks renewal of BullMQ's 30s job lock. 1,500 went over
 * the 15s budget. Re-measure before raising it.
 */
export const MAX_CORPUS_SIZE = 1250;

/**
 * For each webhook POST and CodeArena page fetch, body included. fetch() has
 * no timeout of its own, so a silent peer would hold the worker's only slot
 * indefinitely. An expired timeout rejects like any network error and is retried.
 */
export const OUTBOUND_TIMEOUT_MS = 10_000;
