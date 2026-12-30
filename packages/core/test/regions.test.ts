/** Region extraction on code that repeats itself. Hand-derived micro cases live in score.test.ts. */
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeCorpus } from '../src/pipeline.js';
import { cleanCppTokens } from '../src/tokenize/cleanCpp.js';
import { tokenizeCpp } from '../src/tokenize/cpp.js';
import { DEFAULT_W } from '../src/config.js';
import type { PairScore } from '../src/types.js';
import { corpusDir, cpp } from './synthetic.js';

const tokenCount = (source: string): number => cleanCppTokens(tokenizeCpp(source), source).length;

function compare(a: string, b: string, minSharedFingerprints?: number): PairScore {
  const { pairs } = analyzeCorpus([cpp('a', a), cpp('b', b)], { basecodeMaxFreq: 1.1, minSharedFingerprints });
  expect(pairs).toHaveLength(1);
  return pairs[0]!;
}

const files = [corpusDir, join(corpusDir, 'variants'), join(corpusDir, 'evasions')].flatMap((dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.cpp'))
    .map((f) => join(dir, f)),
);
const sources = files.map((path) => ({ name: basename(path), source: readFileSync(path, 'utf8') }));

describe('longest region of an identical copy', () => {
  it('finds all 18 corpus files', () => {
    expect(sources).toHaveLength(18);
  });

  // Winnowing may skip up to w-1 k-grams at either end; nothing else may be lost.
  it.each(sources)('$name: covers all but at most 2*(w-1) tokens', ({ source }) => {
    const pair = compare(source, source);
    expect(pair.longestRegionTokens).toBeGreaterThanOrEqual(tokenCount(source) - 2 * (DEFAULT_W - 1));
    expect(pair.longestRegionTokens).toBeLessThanOrEqual(tokenCount(source));
  });
});

describe('repetitive code', () => {
  const sol05 = sources.find((s) => s.name.startsWith('sol05'))!.source;

  it('an edit at the end does not fragment the rest of the match', () => {
    const extra = '\nint unrelated(int q) { return q * q - ~q; }\n';
    expect(compare(sol05, sol05 + extra).longestRegionTokens).toBeGreaterThanOrEqual(
      tokenCount(sol05) - 2 * (DEFAULT_W - 1),
    );
  });

  it('never reports a region nested inside a longer one on both sides', () => {
    const { regions } = compare(sol05, sol05);
    for (const inner of regions) {
      const containing = regions.filter(
        (outer) =>
          outer !== inner &&
          outer.aStart <= inner.aStart &&
          outer.aEnd >= inner.aEnd &&
          outer.bStart <= inner.bStart &&
          outer.bEnd >= inner.bEnd,
      );
      expect(containing).toEqual([]);
    }
  });

  it('stays fast and complete on 40,000 near-identical statements', () => {
    // One hash per statement position, each occurring ~10,000 times on both sides:
    // enumerating every (A, B) combination would take ~10^9 steps.
    const statements = (n: number): string => 'x = x + 1;\n'.repeat(n);
    const a = statements(40_000);
    const b = `f(x);\n${statements(40_000)}`;
    const start = performance.now();
    const pair = compare(a, b, 1); // the file only has a handful of distinct hashes
    expect(performance.now() - start).toBeLessThan(15_000);
    expect(pair.longestRegionTokens).toBeGreaterThanOrEqual(tokenCount(a) - 2 * (DEFAULT_W - 1) - 6);
    expect(pair.regions.length).toBeLessThanOrEqual(200);
  }, 30_000);
});
