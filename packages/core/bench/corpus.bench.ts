/**
 * ARCHITECTURE.md's synthetic corpus performance bench: wall time, RSS and
 * pair counts for n in {100, 500, 1000}, plus the 60s acceptance gate at
 * n=1,000. The corpus is seeded, so counts are identical on every run; only
 * time and memory depend on the machine.
 *
 * "Planted" pairs are submissions generated from the same body. Finding all
 * of them is a sanity check, not an accuracy claim. The remaining flagged
 * pairs come from the generator's six statement shapes, which make unrelated
 * bodies share long runs.
 *
 * RSS is the process's peak so far, across all sizes up to and including
 * this one.
 */
import { cpus } from 'node:os';
import { analyzeCorpus } from '../src/pipeline.js';
import { generateCorpus } from './syntheticCorpus.js';

interface Row {
  n: number;
  seconds: number;
  peakRssMB: number;
  candidatePairs: number;
  fullPairCount: number;
  planted: number;
  plantedCaught: number;
  flagged: number;
}

function bench(n: number): Row {
  const { submissions, plantedPairs } = generateCorpus(n); // 5% plagiarism rate, 30% template share

  const start = performance.now();
  const { pairs, stats } = analyzeCorpus(submissions);
  const seconds = (performance.now() - start) / 1000;

  const key = (a: string, b: string): string => [a, b].sort().join('~');
  const flagged = new Set(pairs.filter((p) => p.flagged).map((p) => key(p.a, p.b)));
  return {
    n,
    seconds: Number(seconds.toFixed(2)),
    peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
    candidatePairs: stats.candidatePairs,
    fullPairCount: stats.fullPairCount,
    planted: plantedPairs.length,
    plantedCaught: plantedPairs.filter(([a, b]) => flagged.has(key(a, b))).length,
    flagged: flagged.size,
  };
}

const rows = [100, 500, 1000].map(bench);
console.log(`${cpus()[0]?.model.trim()}, ${process.platform}, Node ${process.version}`);
console.table(rows);

const at1000 = rows.at(-1)!;
const failures = [
  at1000.seconds >= 60 && `n=1,000 took ${at1000.seconds}s, over the 60s gate`,
  at1000.plantedCaught !== at1000.planted && `n=1,000 caught ${at1000.plantedCaught} of ${at1000.planted} planted pairs`,
].filter(Boolean);
console.log(failures.length === 0 ? 'PASS: planted recall 100% and under 60s at n=1,000' : `FAIL: ${failures.join('; ')}`);
process.exitCode = failures.length === 0 ? 0 : 1;
