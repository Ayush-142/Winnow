# Benchmarks

Real numbers from actual runs, each labelled with the machine it ran on.
Nothing here is estimated: every figure came from running the named script.

## Matching engine: synthetic corpus (`bench/corpus.bench.ts`)

Machine: AMD Ryzen 5 7530U laptop (8 GB), Windows 11, Node 24.16.0,
single-threaded, 2026-12-30. Run with
`npx tsx packages/core/bench/corpus.bench.ts`.

The corpus is seeded (~200 lines per file, 5% copies, 30% template share), so
the counts repeat exactly; only time and memory vary. "Planted" pairs are
submissions generated from the same body.

| n | wall time | peak RSS | candidate pairs | all pairs (n·(n-1)/2) | planted pairs | planted caught | flagged pairs |
|---|---|---|---|---|---|---|---|
| 100 | 0.68s | 200 MB | 4,950 | 4,950 | 4 | 4 | 4,345 |
| 500 | 1.71s | 282 MB | 9,441 | 124,750 | 41 | 41 | 9,441 |
| 1,000 | 1.93s | 369 MB | 36,366 | 499,500 | 73 | **73 (100%)** | 36,366 |

**Read the flagged column as a property of the generator, not of the
detector.** It builds every body from six statement shapes, so unrelated
bodies share many 17-token runs and nearly all candidates flag. Real programs
are more varied: none of the 45 pairs among the fixture corpus's ten
independent solutions flags (`docs/detection-boundary.md`). This bench measures speed, memory and
whether planted copies are found; it says nothing about precision.

**Candidate pruning.** At n=1,000 the inverted index scores 36,366 pairs, 7.3%
of all pairs. This is a filter, not a free lunch: it is **not lossless**. A
pair is skipped if it shares fewer than `minSharedFingerprints` fingerprints
after common ones are dropped (in more than half of the groups, or in more
groups than the corpus cap).

**Against the previous algorithm**, on the same seeded corpora and machine:

| n | planted caught, before | planted caught, now | flagged, before | flagged, now |
|---|---|---|---|---|
| 100 | 4 of 4 | 4 of 4 | 4,227 | 4,345 |
| 500 | 35 of 41 | 41 of 41 | 9,435 | 9,441 |
| 1,000 | **9 of 73** | **73 of 73** | 60 | 36,366 |

The old fixed cap of 100 submissions per fingerprint got stricter as the
corpus grew, until at n=1,000 it had removed nearly everything, copies
included. Identical submissions now count as one group, and the cap is
max(100, 20% of the groups).

**150 differently edited copies among 1,000 submissions**
(`packages/core/test/groups.test.ts`). Copies of one 22-line solution, each
edited differently, among 850 unrelated programs. They form 11,175 pairs:

| edits per copy | flagged pairs, before | flagged pairs, now | copies in a flagged pair, before | now | median similarity now |
|---|---|---|---|---|---|
| 1 statement at the end | 1 | **11,175** | 2 | **150** | 0.81 |
| 1 at a random line | 4 | **11,175** | 7 | **150** | 0.68 |
| 2 at random lines | 49 | **10,872** | 34 | **150** | 0.48 |
| 3 at random lines | 96 | **5,426** | 72 | **150** | 0.35 |

No unrelated program was flagged in any run. Pairs weaken with more edits because
both sides were edited, each differently. Against the unedited original, every
one of the 150 copies flags on its own, even with three edits.

The project's acceptance gate (1,000 submissions in under 60s,
single-threaded) is met. Earlier versions of this page had numbers from the
deployment VM; they described the old algorithm and have been removed. The
current one has not been benchmarked there.

## Worker capacity (sets `MAX_PARTITION_SIZE` and `MAX_TOTAL_SUBMISSIONS`)

How many submissions one problem may have in one language, measured through the real worker: the
production image, a hard 577 MB limit without swap (`docker-compose.prod.yml`'s
`mem_limit`), a fresh container per run, MongoDB and Redis in their own
containers. Machine: AMD Ryzen 5 7530U with Radeon Graphics, Docker Desktop on Windows,
2026-12-30. Budget: at least 20% of memory free (peak ≤ 461 MB), and under
15s in the synchronous core call, because that blocks renewal of BullMQ's 30s
job lock.

| submissions | runs | pairs stored | peak RSS | core time | whole job | within budget |
|---|---|---|---|---|---|---|
| 1,000 | 1 | 36,366 | 286 MB | 7.2s | 15s | yes |
| **1,250** | 3 | 58,414 | 345–353 MB | 5.8–10.0s | 19–27s | **yes** |
| 1,500 | 3 | 87,550 | 370–393 MB | 11.8–20.1s | 30–43s | no, too slow |
| 1,750 | 1 | 116,543 | 396 MB | 16.3s | 42s | no, too slow |
| 2,000 | 1 | 150,623 | 425 MB | 21.4s | 44s | no, too slow |

The spread between identical runs comes from the machine: an 8 GB laptop in
use, short on memory. The limit is the largest size that stayed within budget
on every run.

So `MAX_PARTITION_SIZE` is **1,250**. Time is the limit, not memory, and it has
not been measured on the deployment VM: check the `coreMs` field in the
worker's `matched` log line there.

**Several problems in one analysis.** Each (problem, language) partition is
loaded, matched and saved before the next one is loaded, so memory should
depend on the largest partition only. Same setup:

| partitions | submissions | pairs stored | peak RSS | longest core time | whole job |
|---|---|---|---|---|---|
| 1 × 1,250 | 1,250 | 58,414 | 346 MB | 4.1s | 16s |
| 8 × 1,250 | 10,000 | 464,646 | **352 MB** | 7.7s | 2 min 3s |

`MAX_TOTAL_SUBMISSIONS` is **10,000**, the largest size measured. What it
bounds is time and storage: the worker runs one job at a time, so others wait
those two minutes, and this run stored 204 MB of pairs (24 MB on disk) and
59 MB of sources. In direct mode the 50 MB request body limit is usually
reached first: in the API container's 160 MB, 7,500 of these files (44.7 MB)
were accepted, and 10,000 (59.5 MB) refused for their size.

The corpus is `bench/syntheticCorpus.ts` at ~200 lines per file. The limit
counts submissions, so files near the 256 KB per-file limit cost far more.

**Similar groups of copies** used to be the case that broke it: groups of up to
100 are paired member by member, also with each other, so their pairs
multiply. `MAX_PAIRS_PER_PARTITION` (100,000, `packages/core/src/config.ts`)
now caps that. The number of pairs is worked out from the group sizes first;
if it exceeds the budget, each copy is paired with its group's representative
only, and the analysis records it in `reducedPartitions`. Same container,
1,250 submissions including the groups:

| groups × copies | full expansion | before | now: pairs stored | peak RSS | core time | whole job |
|---|---|---|---|---|---|---|
| 12 × 100 | 719,400 | **out of memory** | 1,254 | 212–224 MB (2 runs) | 2.6–2.9s | 9–10s |
| 4 × 100 | 79,800 (within budget) | not run | 79,800 | 230 MB | 2.0s | 18s |
| 240 × 5 | 20,500 (within budget) | not run | 20,500 | 249 MB | 3.4s | 11s |

Pairs are also built and stored 1,000 at a time now, so the two tables above
measure slightly more than the current code: 1 × 1,250 takes 341 MB, and its
`coreMs` no longer includes building regions. The 8 × 1,250 run
repeated on the final code: 363 MB, longest core time 10.2s, 2 min 28 s.

**Kill and restart** (`packages/service/test/e2e/kill-restart.ts`, 300
submissions, real worker process, 2026-12-30): SIGKILLed with 1,000 pairs
stored, the restarted worker finished with 44,850 pairs, the same as an
uninterrupted run, and no duplicates. The previous algorithm gave 7,080 for this
corpus; its 300 files have only five distinct token streams, all alike, so all
300 · 299 / 2 pairs are now found.

To repeat: start `docker compose`'s mongo and redis, run the worker image with
`--memory 577m --memory-swap 577m`, then
`npx tsx packages/service/bench/worker-capacity.ts <scenario>` (`1250`,
`1250x8`, `similar:12x100`) with the same
`MONGO_URI`/`REDIS_URL`. Peak RSS is `VmHWM` in the worker's `/proc/1/status`.

## Inverted index key representation (`bench/index-key.bench.ts`)

Development machine, not re-run since the first version. 500,000 postings
across 50,000 distinct hash buckets, comparing a
string-concatenated key (`Map<string, Posting[]>`) against a nested
`Map<number, Map<number, Posting[]>>`:

| representation | time |
|---|---|
| String key | 319.5 ms |
| Nested Map | 199.7 ms |

**Nested Map wins — 1.60x faster than string concatenation.** This is the
opposite of the initial working assumption (that avoiding one
Map-object-per-`h1`-bucket would make string keys faster); measuring
overturned the assumption, so `match/index.ts` implements the nested Map,
per this project's "verify claims, don't assert them" discipline.

## Hash representation (`bench/hash-representation.bench.ts`)

A **micro-benchmark of the hash arithmetic only**: one multiply, add and
reduce per iteration, nothing else. It is why `config.ts` uses plain Numbers.
It does not mean an analysis is 4.5x faster; hashing is a small part of one.
Development machine, not re-run since the first version:

| representation | time (5,000,000 rolling-update iterations) |
|---|---|
| Number-based | 195.1 ms |
| BigInt-based | 881.4 ms |

BigInt took 4.52x as long as plain Number arithmetic.
