/**
 * Mass copying: when many submissions share one solution, the copies must not
 * be mistaken for a template and filtered away. See pipeline.ts's grouping.
 */
import { describe, expect, it, vi } from 'vitest';
import { analyzeCorpus } from '../src/pipeline.js';
import type { AnalysisResult, PairScore, SubmissionInput } from '../src/types.js';
import { SOL02, cpp, randomStatement, seededRandom, unrelatedPrograms } from './synthetic.js';

// The corpus-scale cases take about a second each; leave room for slow CI machines.
vi.setConfig({ testTimeout: 60_000 });

const copies = (count: number, source = SOL02): SubmissionInput[] =>
  Array.from({ length: count }, (_, i) => cpp(`copy${i}`, source));

const amongCopies = (result: AnalysisResult): PairScore[] =>
  result.pairs.filter((p) => p.a.startsWith('copy') && p.b.startsWith('copy'));

function expectAllPerfect(pairs: PairScore[]): void {
  for (const p of pairs) {
    if (!p.flagged || p.simAtoB !== 1 || p.simBtoA !== 1 || p.regions.length === 0) {
      expect.fail(`not a perfect flagged pair: ${JSON.stringify({ ...p, regions: p.regions.length })}`);
    }
  }
}

describe('identical copies', () => {
  it('2 of 2 score 1.0', () => {
    const { pairs } = analyzeCorpus(copies(2));
    expect(pairs).toHaveLength(1);
    expectAllPerfect(pairs);
  });

  it('6 of 10 give all 15 pairs', () => {
    const result = analyzeCorpus([...copies(6), ...unrelatedPrograms(4, 1)]);
    expect(amongCopies(result)).toHaveLength(15);
    expectAllPerfect(amongCopies(result));
    expect(result.pairs.filter((p) => p.flagged)).toHaveLength(15);
  });

  it('100 of 1,000 are expanded into every member pair', () => {
    const result = analyzeCorpus([...unrelatedPrograms(900, 2), ...copies(100)]);
    expect(amongCopies(result)).toHaveLength((100 * 99) / 2);
    expectAllPerfect(amongCopies(result));
  });

  it('101 of 1,000 are reported as member-to-representative pairs', () => {
    const result = analyzeCorpus([...unrelatedPrograms(899, 3), ...copies(101)]);
    const pairs = amongCopies(result);
    expect(pairs).toHaveLength(100);
    expectAllPerfect(pairs);
    // The representative is the first copy in input order; every other copy appears once.
    expect(pairs.every((p) => p.a === 'copy0' || p.b === 'copy0')).toBe(true);
    expect(new Set(pairs.flatMap((p) => [p.a, p.b])).size).toBe(101);
  });

  it('report the size of the copy group, which the number of pairs does not show', () => {
    for (const [count, pairCount] of [[100, 4950], [101, 100]] as const) {
      const { pairs, stats } = analyzeCorpus([...copies(count), ...unrelatedPrograms(12, 6)]);
      expect(pairs).toHaveLength(pairCount);
      expect(pairs.every((p) => p.copiesA === count && p.copiesB === count)).toBe(true);
      expect(stats).toMatchObject({ copyGroups: 1, copiedSubmissions: count, largestCopyGroup: count });
    }
  });

  it('are not counted when nothing but starter code was handed in', () => {
    const { stats } = analyzeCorpus(copies(3), { starterCode: [{ language: 'cpp', source: SOL02 }] });
    expect(stats).toMatchObject({ copyGroups: 0, copiedSubmissions: 0, largestCopyGroup: 0 });
  });

  it('2,000 of 2,000 finish with a bounded number of pairs', () => {
    const start = performance.now();
    const result = analyzeCorpus(copies(2000));
    expect(result.pairs).toHaveLength(1999);
    expectAllPerfect(result.pairs);
    expect(performance.now() - start).toBeLessThan(15_000);
  });

  it('maps regions to each member\'s own byte offsets', () => {
    const padded = `// a long leading comment\n\n${SOL02}`;
    const { pairs } = analyzeCorpus([cpp('copy0', SOL02), cpp('copy1', padded)]);
    const shift = padded.length - SOL02.length;
    for (const r of pairs[0]!.regions) {
      expect(padded.slice(r.bStart, r.bEnd)).toBe(SOL02.slice(r.bStart - shift, r.bEnd - shift));
    }
    expect(pairs[0]!.regions[0]!.bStart).toBe(pairs[0]!.regions[0]!.aStart + shift);
  });

  it('still applies minSharedFingerprints, and still subtracts starter code', () => {
    expect(analyzeCorpus(copies(3), { minSharedFingerprints: 10_000 }).pairs).toEqual([]);
    expect(analyzeCorpus(copies(3), { starterCode: [{ language: 'cpp', source: SOL02 }] }).pairs).toEqual([]);
  });
});

describe('copies across groups', () => {
  // One extra statement each, so every copy is its own group.
  function variantCopies(count: number): SubmissionInput[] {
    const rand = seededRandom(4);
    return Array.from({ length: count }, (_, i) =>
      cpp(`copy${i}`, SOL02.replace(/ {4}return 0;\s*\}\s*$/, `    ${randomStatement(rand, 10)}\n    return 0;\n}\n`)),
    );
  }

  it('150 slightly different copies among 1,000 all flag against each other', () => {
    const sources = variantCopies(150);
    expect(new Set(sources.map((s) => s.source)).size).toBe(150);
    const result = analyzeCorpus([...unrelatedPrograms(850, 5), ...sources]);
    const pairs = amongCopies(result);
    expect(pairs.filter((p) => p.flagged)).toHaveLength((150 * 149) / 2);
  });

  // Statements of random length at random lines of main(): no two copies are alike, and the edits interrupt matches.
  function heavilyEditedCopies(count: number, edits: number): SubmissionInput[] {
    const rand = seededRandom(4);
    return Array.from({ length: count }, (_, i) => {
      const lines = SOL02.trimEnd().split('\n');
      const end = lines.length - 1;
      const start = lines.findIndex((line) => line.includes('main(')) + 1;
      for (let e = 0; e < edits; e++) {
        const at = start + Math.floor(rand() * (end - start));
        lines.splice(at, 0, `    ${randomStatement(rand, 3 + Math.floor(rand() * 8))}`);
      }
      return cpp(`copy${i}`, `${lines.join('\n')}\n`);
    });
  }

  // Exact counts, as reported in docs/benchmarks.md. Fewer pairs flag as edits add up, but no copy escapes altogether.
  it.each([
    [1, 11_175],
    [2, 10_872],
    [3, 5_426],
  ])('150 copies with %i edits each among 1,000: %i of 11,175 pairs flag, covering every copy', (edits, expected) => {
    const result = analyzeCorpus([...unrelatedPrograms(850, 5), ...heavilyEditedCopies(150, edits)]);
    const flagged = result.pairs.filter((p) => p.flagged);
    expect(amongCopies(result).filter((p) => p.flagged)).toHaveLength(expected);
    expect(flagged).toHaveLength(expected); // no unrelated program is accused
    expect(new Set(flagged.flatMap((p) => [p.a, p.b])).size).toBe(150);
  });

  it('an explicit corpusCap still overrides the size-relative default', () => {
    const result = analyzeCorpus([...unrelatedPrograms(850, 5), ...variantCopies(150)], { corpusCap: 1 });
    expect(amongCopies(result)).toEqual([]); // no hash held by two groups survives a cap of 1
  });

  it('the size-relative cap can be set through its two parts', () => {
    const near = variantCopies(12);
    expect(analyzeCorpus(near, { basecodeMaxFreq: 1 }).pairs).toHaveLength((12 * 11) / 2);
    expect(analyzeCorpus(near, { basecodeMaxFreq: 1, corpusCapMin: 1, corpusCapFraction: 0 }).pairs).toEqual([]);
  });

  it('uses only the representative of a group over 100 in cross-group pairs, but every member of a smaller one', () => {
    const [variant] = variantCopies(1);
    const near = cpp('near', variant!.source);
    const crossPairs = (n: number) =>
      analyzeCorpus([...copies(n), near]).pairs.filter((p) => p.a === 'near' || p.b === 'near');
    expect(crossPairs(100)).toHaveLength(100);
    expect(crossPairs(100).every((p) => (p.a === 'near' ? [p.copiesA, p.copiesB] : [p.copiesB, p.copiesA]).join() === '1,100')).toBe(true);
    const large = crossPairs(101);
    expect(large).toHaveLength(1);
    expect([large[0]!.a, large[0]!.b].sort()).toEqual(['copy0', 'near']);
  });
});
