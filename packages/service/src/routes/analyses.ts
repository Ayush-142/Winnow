import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Queue } from 'bullmq';
import {
  DEFAULT_K,
  DEFAULT_W,
  DEFAULT_BASECODE_MAX_FREQ,
  DEFAULT_FLAG_THRESHOLD,
  DEFAULT_MIN_SHARED_FINGERPRINTS,
  DEFAULT_CORPUS_CAP,
  DEFAULT_CORPUS_CAP_FRACTION,
} from '@winnow/core';
import { Analysis } from '../models/Analysis.js';
import { Pair, maxSimOf } from '../models/Pair.js';
import { storeSnapshots } from '../lib/snapshots.js';
import { ApiError } from '../lib/errors.js';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  buildSeekQuery,
  decodeCursor,
  encodeCursor,
  buildAnalysisSeekQuery,
  decodeAnalysisCursor,
  encodeAnalysisCursor,
} from '../lib/pagination.js';
import { enqueueAnalysis, type AnalyzeJobData } from '../queue/queues.js';
import { MAX_SUBMISSION_SIZE_BYTES, CorpusSizeCheck, MAX_STARTER_CODE_TOTAL_BYTES, findOverlongArrays } from '../lib/limits.js';

const languageSchema = z.enum(['cpp', 'python']);
const sourceSchema = z
  .string()
  .min(1)
  .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_SUBMISSION_SIZE_BYTES, {
    message: `source exceeds the ${MAX_SUBMISSION_SIZE_BYTES}-byte per-submission cap`,
  });

const submissionSchema = z.object({
  externalId: z.string().min(1),
  userRef: z.string().min(1),
  problemRef: z.string().min(1),
  language: languageSchema,
  source: sourceSchema,
});

const starterCodeSchema = z
  .array(z.object({ problemRef: z.string().min(1), language: languageSchema, source: sourceSchema }))
  .refine((all) => all.reduce((sum, s) => sum + Buffer.byteLength(s.source, 'utf8'), 0) <= MAX_STARTER_CODE_TOTAL_BYTES, {
    message: `starterCode exceeds ${MAX_STARTER_CODE_TOTAL_BYTES} bytes in total`,
  })
  .optional();

const paramsOverrideSchema = z
  .object({
    k: z.number().int().positive().optional(),
    w: z.number().int().positive().optional(),
    basecodeMaxFreq: z.number().min(0).max(1).optional(),
    flagThreshold: z.number().min(0).max(1).optional(),
  })
  .optional();

// SSRF trust assumption, documented not hidden: deliberately NOT blocking
// localhost/private-network targets - POST /analyses is authenticated
// (X-Api-Key), and CodeArena's pull-mode integration needs to be able to
// point callbackUrl at a local CodeArena instance. The webhook target is
// attacker-controlled only to the extent an already-trusted API key
// holder controls it.
const callbackUrlSchema = z
  .string()
  .url()
  .refine(
    (url) => {
      try {
        const protocol = new URL(url).protocol;
        return protocol === 'http:' || protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'callbackUrl must be an http(s) URL' },
  )
  .optional();

const directModeBodySchema = z.object({
  params: paramsOverrideSchema,
  // Implied addition beyond §4.2's literal body shape - see phase plan.
  callbackUrl: callbackUrlSchema,
  starterCode: starterCodeSchema,
  submissions: z
    .array(submissionSchema)
    .min(1)
    .superRefine((submissions, ctx) => {
      const size = new CorpusSizeCheck();
      for (const s of submissions) {
        const message = size.add(s);
        if (message === undefined) continue;
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        return;
      }
    }),
});

// Pull mode validates shape only and enqueues immediately - it does
// NOT fetch from CodeArena or create SubmissionSnapshot docs here. Per
// ARCHITECTURE.md §3.2, "fetch submissions" is worker-side work; doing it in
// this handler would turn a large contest's POST /analyses into a
// long-blocking call that defeats the 202 semantics. See
// queue/analysisWorker.ts for where the actual fetch happens.
const pullModeBodySchema = z.object({
  params: paramsOverrideSchema,
  callbackUrl: callbackUrlSchema,
  starterCode: starterCodeSchema,
  source: z.literal('codearena'),
  contestId: z.string().min(1),
  problemIds: z.array(z.string().min(1)).min(1),
});

function resolveParams(paramsOverride: z.infer<typeof paramsOverrideSchema>) {
  // Resolved and FROZEN on the analysis doc (§4.1: "frozen per analysis") -
  // immune to any future change to core's defaults.
  return {
    k: paramsOverride?.k ?? DEFAULT_K,
    w: paramsOverride?.w ?? DEFAULT_W,
    basecodeMaxFreq: paramsOverride?.basecodeMaxFreq ?? DEFAULT_BASECODE_MAX_FREQ,
    flagThreshold: paramsOverride?.flagThreshold ?? DEFAULT_FLAG_THRESHOLD,
    // Not overridable per request, but recorded so the result stays explainable.
    minSharedFingerprints: DEFAULT_MIN_SHARED_FINGERPRINTS,
    corpusCapMin: DEFAULT_CORPUS_CAP,
    corpusCapFraction: DEFAULT_CORPUS_CAP_FRACTION,
  };
}

export function createAnalysesRouter(queue: Queue<AnalyzeJobData>): Router {
  const router = Router();

  router.post('/analyses', (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const body = req.body as Record<string, unknown>;

        const overlong = findOverlongArrays(body);
        if (overlong) {
          // Same shape as zod's flatten() below.
          throw new ApiError(422, 'validation_error', 'Invalid request body.', { formErrors: [], fieldErrors: overlong });
        }

        if (body?.source === 'codearena') {
          const parsed = pullModeBodySchema.safeParse(req.body);
          if (!parsed.success) {
            throw new ApiError(422, 'validation_error', 'Invalid request body.', parsed.error.flatten());
          }
          const { params: paramsOverride, callbackUrl, starterCode, contestId, problemIds } = parsed.data;

          const analysis = await Analysis.create({
            source: 'codearena',
            contestRef: { contestId, problemIds },
            params: resolveParams(paramsOverride),
            starterCode,
            status: 'queued',
            webhook: callbackUrl ? { url: callbackUrl, attempts: 0, delivered: false } : undefined,
          });

          await enqueueAnalysis(queue, analysis._id.toString());

          res.status(202).json({ analysisId: analysis._id.toString() });
          return;
        }

        const parsed = directModeBodySchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ApiError(422, 'validation_error', 'Invalid request body.', parsed.error.flatten());
        }
        const { params: paramsOverride, callbackUrl, starterCode, submissions } = parsed.data;

        const analysis = await Analysis.create({
          source: 'api',
          params: resolveParams(paramsOverride),
          starterCode,
          status: 'queued',
          webhook: callbackUrl ? { url: callbackUrl, attempts: 0, delivered: false } : undefined,
        });

        // Snapshot + gzip only - tokenCount/fingerprintCount are filled in
        // by the worker, keeping this handler fast (§3.1: queue-based
        // ingestion exists specifically so long-running work is async).
        await storeSnapshots(analysis._id, submissions);

        await enqueueAnalysis(queue, analysis._id.toString());

        res.status(202).json({ analysisId: analysis._id.toString() });
      } catch (err) {
        next(err);
      }
    })();
  });

  const analysesQuerySchema = z.object({
    cursor: z.string().optional(),
    limit: z.coerce.number().int().positive().max(MAX_PAGE_SIZE).optional(),
    status: z.enum(['queued', 'running', 'completed', 'failed']).optional(),
  });

  // Sanctioned gap-fill: §4.2 never lists an endpoint to list
  // analyses, but the dashboard needs one, and models/Analysis.ts's
  // { status: 1, createdAt: -1 } index exists for exactly this query
  // ("dashboard ... list analyses by status, most recent first"). Added
  // as a scoped exception to the otherwise-frozen service surface; same
  // auth, same pagination conventions as GET /analyses/:id/pairs below.
  router.get('/analyses', (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const query = analysesQuerySchema.safeParse(req.query);
        if (!query.success) {
          throw new ApiError(422, 'validation_error', 'Invalid query parameters.', query.error.flatten());
        }
        const { cursor, limit, status } = query.data;

        const filter: Record<string, unknown> = {};
        if (status !== undefined) filter.status = status;

        if (cursor !== undefined) {
          let decoded;
          try {
            decoded = decodeAnalysisCursor(cursor);
          } catch {
            throw new ApiError(422, 'validation_error', 'Invalid cursor.');
          }
          Object.assign(filter, buildAnalysisSeekQuery(decoded));
        }

        const pageSize = limit ?? DEFAULT_PAGE_SIZE;

        // Summary projection only - never `params` (frozen algorithm
        // params, not a dashboard concern) and never `webhook` (can carry
        // a callback URL).
        const rows = await Analysis.find(filter, {
          _id: 1,
          source: 1,
          status: 1,
          progress: 1,
          createdAt: 1,
          startedAt: 1,
          completedAt: 1,
          stats: 1,
          error: 1,
        })
          .sort({ createdAt: -1, _id: 1 })
          .limit(pageSize + 1)
          .lean();

        const hasMore = rows.length > pageSize;
        const page = hasMore ? rows.slice(0, pageSize) : rows;
        const nextCursor =
          hasMore && page.length > 0
            ? encodeAnalysisCursor({
                createdAt: page[page.length - 1]!.createdAt.toISOString(),
                id: String(page[page.length - 1]!._id),
              })
            : null;

        res.json({
          analyses: page.map((a) => ({
            analysisId: String(a._id),
            source: a.source,
            status: a.status,
            progress: a.progress,
            stats: a.stats,
            error: a.error,
            createdAt: a.createdAt,
            startedAt: a.startedAt,
            completedAt: a.completedAt,
          })),
          nextCursor,
        });
      } catch (err) {
        next(err);
      }
    })();
  });

  router.get('/analyses/:id', (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const analysis = await Analysis.findById(req.params.id, { starterCode: 0 }).lean();
        if (!analysis) {
          throw new ApiError(404, 'not_found', 'Analysis not found.');
        }
        res.json({
          analysisId: String(analysis._id),
          status: analysis.status,
          progress: analysis.progress,
          stats: analysis.stats,
          // Absent on analyses from before the pair budget existed.
          reducedPartitions: analysis.reducedPartitions ?? [],
          error: analysis.error,
          createdAt: analysis.createdAt,
          startedAt: analysis.startedAt,
          completedAt: analysis.completedAt,
        });
      } catch (err) {
        next(err);
      }
    })();
  });

  const pairsQuerySchema = z.object({
    cursor: z.string().optional(),
    limit: z.coerce.number().int().positive().max(MAX_PAGE_SIZE).optional(),
    minSim: z.coerce.number().min(0).max(1).optional(),
    flaggedOnly: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
    problemRef: z.string().optional(),
  });

  router.get('/analyses/:id/pairs', (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const query = pairsQuerySchema.safeParse(req.query);
        if (!query.success) {
          throw new ApiError(422, 'validation_error', 'Invalid query parameters.', query.error.flatten());
        }
        const { cursor, limit, minSim, flaggedOnly, problemRef } = query.data;

        const filter: Record<string, unknown> = { analysisId: req.params.id };
        if (flaggedOnly) filter.flagged = true;
        if (minSim !== undefined) filter.$or = [{ simAtoB: { $gte: minSim } }, { simBtoA: { $gte: minSim } }];
        if (problemRef !== undefined) filter.problemRef = problemRef;

        if (cursor !== undefined) {
          let decoded;
          try {
            decoded = decodeCursor(cursor);
          } catch {
            throw new ApiError(422, 'validation_error', 'Invalid cursor.');
          }
          // $and, not a merge: minSim's filter and the cursor's both use $or.
          filter.$and = [buildSeekQuery(decoded)];
        }

        const pageSize = limit ?? DEFAULT_PAGE_SIZE;

        // List rows are summary fields only - `regions` is projected out
        // (can be up to 200/pair, and pairs can number in the thousands;
        // full region detail is only ever returned by GET /pairs/:id, a
        // single bounded resource fetch). This is the actual answer to
        // "how are large report payloads paginated or truncated."
        const rows = await Pair.find(filter, { regions: 0 })
          .sort({ maxSim: -1, _id: 1 })
          .limit(pageSize + 1)
          .lean();

        const hasMore = rows.length > pageSize;
        const page = hasMore ? rows.slice(0, pageSize) : rows;
        const last = page.at(-1);
        // The stored value, not maxSimOf(): the cursor has to match what Mongo sorted by.
        const nextCursor =
          hasMore && last ? encodeCursor({ maxSim: last.maxSim ?? null, id: String(last._id) }) : null;

        res.json({
          pairs: page.map((p) => ({
            id: String(p._id),
            a: p.a,
            b: p.b,
            simAtoB: p.simAtoB,
            simBtoA: p.simBtoA,
            maxSim: maxSimOf(p),
            sharedFingerprints: p.sharedFingerprints,
            longestRegionTokens: p.longestRegionTokens,
            flagged: p.flagged,
          })),
          nextCursor,
        });
      } catch (err) {
        next(err);
      }
    })();
  });

  return router;
}
