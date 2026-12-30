# Winnow

A source-code plagiarism detection engine for competitive programming
judges, based on the Stanford winnowing algorithm (the algorithm behind
MOSS), built as a standalone service and integrated with
CodeArena, an online judge in its own repository. (`ARCHITECTURE.md` and
`BUGLOG.md`, mentioned here and in code comments, are private design notes
that are not part of this repository.)

## The problem

Online judges face systematic cheating: contestants copy solutions from
friends, Telegram groups, or AI tools, then disguise them by renaming
variables, reformatting, reordering functions, or changing literal values.
Manual review doesn't scale — a single contest can produce hundreds of
submissions per problem.

Winnow answers one question efficiently and defensibly:

> Given all accepted submissions for a problem, which pairs are so similar
> that a human should review them — and exactly which regions match?

Design constraints: robust to trivial disguise (renaming, reformatting,
literal changes must not defeat detection), resistant to template noise
(shared boilerplate must not false-positive), scales to contest size
(~1,000 submissions analyzable in minutes, not hours), and explainable
(a flagged pair comes with side-by-side highlighted matched regions, not
just a bare "87% similar").

## Algorithm

Primary reference: *Schleimer, Wilkerson, Aiken — "Winnowing: Local
Algorithms for Document Fingerprinting"* (SIGMOD 2003), the algorithm
behind MOSS.

Per submission:

```
source code
   │  1. TOKENIZE (language-aware lexer)
   ▼
token stream          e.g.  int IDENT = NUM ; for ( int IDENT = NUM ; ...
   │  2. NORMALIZE (identifiers → IDENT, literals → NUM/STR, strip comments/whitespace)
   ▼
normalized stream
   │  3. K-GRAMS (sliding window of k consecutive tokens)
   ▼
k-gram sequence
   │  4. ROLLING HASH (each k-gram → hash, O(1) per step)
   ▼
hash sequence
   │  5. WINNOW (window of w hashes → select min; guarantees detection of
   │     any match ≥ t = w + k − 1 tokens while storing far fewer hashes)
   ▼
fingerprints  =  set of (hash, position) pairs
```

Across submissions:

```
all fingerprints ──► BASE-CODE FILTER (drop hashes present in starter code
                     or in > P% of distinct submissions — kills template noise)
                ──► INVERTED INDEX  hash → [ (submissionId, position), ... ]
                ──► CANDIDATE PAIRS (pairs sharing ≥ minShared hashes;
                     avoids O(n²) full comparison, but is not lossless)
                ──► PAIR SCORING
                       sim(A→B) = |FP(A) ∩ FP(B)| / |FP(A)|   (asymmetric, both directions)
                ──► REGION EXTRACTION (merge consecutive matching positions
                     into contiguous source ranges for the side-by-side UI)
```

Default parameters (`packages/core/src/config.ts`, single source of truth):
`k=17`, `w=4` (any shared run of ≥ 20 tokens yields a common fingerprint),
`basecodeMaxFreq=0.5`, `minSharedFingerprints=5`, `flagThreshold=0.35`.

That guarantee is about fingerprints, not about final results: the base-code
filter and the `minShared` cut-off come after it and can drop a real match.

These rules keep simple tricks and mass copying from defeating the filter:

- Submissions with identical normalized tokens form one group, which counts
  once. A solution handed in 200 times is not mistaken for a template. Groups
  over 100 are reported as pairs with one representative, not all pairs, so 101
  copies give 100 pairs where 100 give 4,950. Read `largestCopyGroup` and each
  side's `copies` for the extent of copying, not the number of pairs.
- At most 100,000 pairs are reported per problem and language. If there would be
  more, every group is reported through its representative, and the analysis
  says so (`reducedPartitions`).
- The frequency rule needs at least 10 distinct submissions, and a second cap
  drops fingerprints held by more than max(100, 20%) of them.
- In C++, empty statements and unused literal variables are removed first.

Similarity is asymmetric and reported both directions (`simAtoB`, `simBtoA`)
because a 30-line submission lifted wholesale into a 300-line one produces a
high score one way and a low score the other — exactly the signal a
reviewer wants ("A was lifted into B").

## Benchmarks

Seeded synthetic corpus, `packages/core/bench/corpus.bench.ts`, on an AMD
Ryzen 5 7530U laptop, Node 24, single-threaded:

| n | wall time | peak RSS | candidate pairs | all pairs | planted caught | flagged pairs |
|---|---|---|---|---|---|---|
| 100 | 0.68s | 200 MB | 4,950 | 4,950 | 4 of 4 | 4,345 |
| 500 | 1.71s | 282 MB | 9,441 | 124,750 | 41 of 41 | 9,441 |
| 1,000 | 1.93s | 369 MB | 36,366 | 499,500 | 73 of 73 | 36,366 |

This measures speed and memory, not precision: the generator only knows six
statement shapes, so most unrelated files look alike and flag too. Each
problem is limited to 1,250 submissions per language, the largest size measured
to fit the production worker's memory and time budget, and an analysis to
10,000 in total. Details, including the comparison
with the previous algorithm: [docs/benchmarks.md](docs/benchmarks.md).

**Detection behaviour** (`packages/core/test/pipeline.test.ts`): on the
fixture corpus `corpus/two-sum-cpp`, which is **AI-generated** and so says
nothing about accuracy on real student code, all 6 disguise variants of a
solution flag against it, none of the 10 independently structured solutions
flag against each other, and the two "evasion" variants that deliberately
exceed the disguise spec do *not* flag against it (0.33 and 0.24 against a
threshold of 0.35).

**Property tests** (`packages/core/test/properties.test.ts`): 10,000 random
trials check the winnowing guarantee itself. That renaming identifiers changes
nothing is checked with 1,000 trials per language.

What gets past the detector, with measured examples:
[docs/detection-boundary.md](docs/detection-boundary.md).

## Limitations

- **Cheap no-op edits can still evade it.** Empty statements and unused
  literal variables are handled, but six well-placed `{ }`, `int zz;` or
  `(void)0;` still take a copy below the threshold
  ([measurements](docs/detection-boundary.md#what-still-evades-detection)).
- **Small corpora need starter code.** With fewer than 10 distinct
  submissions, a shared template is only removed if passed as `starterCode`.
- **A caller with a valid key can exhaust the API's memory.** The body limit is
  50 MB, which direct mode needs, and a crafted body (e.g. millions of `{}`)
  takes many times its size once parsed. The array limits below apply only
  after that. Requests without a valid key are refused before parsing, so give
  keys only to callers you trust.
- **Single-language matching only.** No cross-language detection (e.g. a
  C++ solution copied into Python) — out of scope for v1.
- **Token-level matching can be evaded by real control-flow restructuring.**
  `docs/detection-boundary.md` demonstrates this directly: splitting a
  matched loop into a helper function drops similarity from a clean flag to
  0.33; a partial copy with even one edited line inside the matched region
  fragments it enough to drop to 0.24 — both below the 0.35 threshold,
  despite region-extraction still locating the actual copied block. AST-level
  structural fingerprinting (ARCHITECTURE.md, stretch goal) is the intended
  countermeasure — not built in v1; widening the winnowing window or
  lowering the threshold to catch these would also raise false-positive risk
  against genuine solutions sharing ordinary idioms (`sol01~sol10` in the
  fixture corpus already sits at 0.30, a near-miss).
- **No AI-generated-code detection.** Winnow detects textual/structural
  similarity between submissions; it makes no claim about whether any given
  submission was AI-generated.
- **CodeArena integration has three narrow, documented race windows** — all
  accepted as known at-least-once edges rather than bugs, none silent
  (every one logs on at least one side), verified against the actual
  handler code in both repos, not summarized from memory:
  1. **Enqueue window.** Contest finalization never depends on Winnow
     being reachable (verified for real with Winnow's
     containers stopped — CodeArena's finalization completed normally, the
     enqueue retried 3× with backoff and gave up cleanly). But finalization
     is a one-time atomic event: if the *enqueue itself* fails (e.g. Redis
     unreachable at that exact moment), nothing re-attempts it later —
     there's no admin "re-run integrity analysis" action.
  2. **Adapter window.** CodeArena's `worker/src/integrity.ts` POSTs to
     Winnow, receives an `analysisId`, then writes
     `contest.integrityAnalysis = {analysisId, ...}` and calls
     `contest.save()` with no intervening `await` between receiving the id
     and starting the write. If that worker process crashes in the
     sub-millisecond window between the 202 response and `save()`
     completing, BullMQ's retry re-runs the same job from scratch; the
     job's own duplicate-analysis guard (`if
     (contest.integrityAnalysis?.analysisId) skip`) only protects a retry
     *after* the save landed, so a crash before it causes the retry to
     re-POST and creates one orphaned Winnow analysis whose id is never
     attached to any contest.
  3. **Webhook window** (the mirror image). CodeArena's webhook receiver
     (`api/src/routes/internalWebhooks.ts`) looks up the contest by
     `analysisId` and deliberately returns `404` (not `503`) on no match —
     Winnow's `webhooks/notify.ts` retries on any non-2xx response (3
     attempts total, 2s then 4s backoff between them, verified against its
     source), so a 404 gives window 2's race a second and third chance to
     resolve if the write is merely slow. But if window 2's write never
     lands at all, all 3 retries eventually 404 and the completed (or
     failed) analysis stays permanently unattached to any contest — logged
     (`nakalchi webhook: no contest pending this analysisId (yet)`) on
     CodeArena's side each time, never surfaced as a hard error.

  Full narrative and real log output: [docs/e2e-codearena.md](docs/e2e-codearena.md)'s "Failure
  isolation" section.
- **Very short solutions look artificially similar.** No dedicated minimum
  token-count floor is enforced yet; extremely short problems (e.g. A+B)
  will tend to score high against each other regardless of authorship. Known
  property, not a bug (ARCHITECTURE.md §6).

## API reference (`/api/v1`, auth via `X-Api-Key`)

```
POST /analyses
  body: { submissions: [{ externalId, userRef, problemRef,
          language, source }] }                        # direct mode
     or { source: "codearena", contestId, problemIds } # pull mode
  both also take: params?, callbackUrl?,
          starterCode?: [{ problemRef, language, source }]  # max 1 MB in total
  limits: 1,250 submissions per problem and language, 10,000 in total;
          200 starterCode entries; 100 problemIds; 50 MB body
  → 202 { analysisId }

GET  /analyses                    → paginated list; ?status=&cursor=&limit=
GET  /analyses/:id                → status, progress, stats (incl. largestCopyGroup),
                                    reducedPartitions
GET  /analyses/:id/pairs          → paginated, highest maxSim first; a.copies and
                                    b.copies: size of each side's copy group;
                                    ?minSim=&flaggedOnly=&problemRef=
GET  /pairs/:id                   → pair + regions + both full sources
GET  /admin/stats                 → analyses/day, p50/p95 analysis wall time
GET  /healthz | /readyz           → unauthenticated, outside /api/v1
```

Error envelope everywhere: `{ error: { code, message, details? } }`. Cursor
pagination (`?cursor=&limit=`), not offset.

## Local setup (~7 min)

Actually run end-to-end from a clean clone (not assumed —
real timings below, from this machine, network-dependent so treat as an
order of magnitude, not a guarantee):

```bash
git clone <this-repo> winnow && cd winnow
docker compose up -d          # mongo, redis, api, worker, web
```
Real result: **~5m30s** from `docker compose up -d` to both `api`
(`/healthz`) and `web` (`/`) responding, on a fresh clone with no cached
Docker volumes — most of that is `npm ci` running inside each container
(including `mongodb-memory-server`'s own MongoDB-binary download for the
service package's devDependencies), not application startup itself. On a
machine with warm Docker layer/volume caches this is much faster.

`scripts/seed-demo.ts` runs on the **host**, not in a container — it needs
its own `npm ci` first (a real gap found during this verification: the
Docker stack alone isn't sufficient to run it):
```bash
npm ci                                            # ~1m40s, fresh clone
npm run seed-demo --workspace=@winnow/service
```
Real output:
```
Loaded 16 submissions from .../corpus/two-sum-cpp
Analysis created: 6a5bd8c18bbf5b5796e71a34
  status=queued progress=0%
  status=completed progress=100%
Analysis completed: {
  submissions: 16,
  fingerprints: 955,
  candidatePairs: 23,
  flaggedPairs: 17,
  wallMs: 333
}
```
Then open `http://localhost:3001` for the dashboard. Total, start to a
browsable report: **~7 minutes** on this machine from a genuinely cold
clone — closer to the original "5 minutes" once Docker's layer/volume
caches are warm (a `docker compose up -d` re-run reuses the named
`*_node_modules` volumes and is well under a minute).

## Repo layout

Monorepo via npm workspaces: `packages/core` (pure algorithm library, zero
I/O), `packages/service` (Express API + BullMQ worker), `packages/web`
(Next.js report UI, behind HTTP Basic Auth in production).

## Production deployment

`docker-compose.prod.yml` + `docs/deploy-runbook.md` (exact VM commands) +
`docs/demo-script.md` (recording shot list). The project was formerly called
Nakalchi; [docs/rename-migration.md](docs/rename-migration.md) covers moving the
live deployment to the new name.
