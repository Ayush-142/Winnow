/** The pair budget: what is reported when listing every member pair would be too much. */
import { describe, expect, it } from 'vitest';
import { generateSimilarGroups } from '../bench/syntheticCorpus.js';
import { MAX_PAIRS_PER_PARTITION } from '../src/config.js';
import { analyzeCorpus, matchCorpus } from '../src/pipeline.js';
import type { PairScore } from '../src/types.js';
import { unrelatedPrograms } from './synthetic.js';

/** Similar groups among enough unrelated programs that what they share is not taken for a template. */
const similarGroups = (groups: number, size: number) => [
  ...generateSimilarGroups(groups, size, 40),
  ...unrelatedPrograms(groups + 10, 1),
];

const groupOf = (id: string) => id.split('-')[0]!;
const maxSim = (p: PairScore) => Math.max(p.simAtoB, p.simBtoA);

describe('pair budget', () => {
  it('reports 12 similar groups of 100 through their representatives', { timeout: 60_000 }, () => {
    const { pairs, stats } = analyzeCorpus(similarGroups(12, 100));
    const everyPair = (1200 * 1199) / 2;
    expect(everyPair).toBeGreaterThan(MAX_PAIRS_PER_PARTITION);
    expect(stats).toMatchObject({ candidatePairs: 12 * 99 + 66, possiblePairs: everyPair, representativesOnly: true, omittedPairs: 0 });

    // Every member is linked to the first member of its group ...
    const within = pairs.filter((p) => groupOf(p.a) === groupOf(p.b));
    expect(within.map((p) => [p.a, p.b])).toEqual(
      Array.from({ length: 12 }, (_, g) => Array.from({ length: 99 }, (_, i) => [`g${g}-0`, `g${g}-${i + 1}`])).flat(),
    );
    // ... and every pair of groups is linked once, by those first members.
    const across = pairs.filter((p) => groupOf(p.a) !== groupOf(p.b));
    expect(new Set(across.map((p) => [groupOf(p.a), groupOf(p.b)].sort().join())).size).toBe(66);
    expect(across.every((p) => p.a.endsWith('-0') && p.b.endsWith('-0'))).toBe(true);
    expect(pairs.every((p) => p.flagged && p.regions.length > 0)).toBe(true);
  });

  it('switches over only when the full expansion exceeds the budget', () => {
    const corpus = generateSimilarGroups(3, 4); // 12 submissions, all similar: 66 pairs
    const full = analyzeCorpus(corpus, { maxPairs: 66 });
    expect(full.pairs).toHaveLength(66);
    expect(full.stats).toMatchObject({ possiblePairs: 66, representativesOnly: false, omittedPairs: 0 });

    const reduced = analyzeCorpus(corpus, { maxPairs: 65 });
    expect(reduced.pairs).toHaveLength(3 * 3 + 3);
    expect(reduced.stats).toMatchObject({ possiblePairs: 66, representativesOnly: true, omittedPairs: 0 });
  });

  it('drops the least similar cross-group pairs when even the representatives exceed it, never a member link', () => {
    const distinct = similarGroups(30, 1);
    const corpus = [...distinct, ...Array.from({ length: 5 }, (_, i) => ({ ...distinct[0]!, id: `g0-copy${i}` }))];
    const all = analyzeCorpus(corpus).pairs;
    const links = (pairs: PairScore[]) => pairs.filter((p) => groupOf(p.a) === groupOf(p.b));

    const { pairs, stats } = analyzeCorpus(corpus, { maxPairs: 100 });
    expect(pairs).toHaveLength(100);
    expect(links(pairs)).toHaveLength(5);
    expect(stats).toMatchObject({ representativesOnly: true, omittedPairs: (30 * 29) / 2 - 95 });
    const across = (ps: PairScore[]) => ps.filter((p) => groupOf(p.a) !== groupOf(p.b));
    const representatives = across(all).filter((p) => !p.a.includes('copy') && !p.b.includes('copy'));
    const strongest = representatives.map(maxSim).sort((x, y) => y - x).slice(0, 95);
    expect(across(pairs).map(maxSim).sort((x, y) => y - x)).toEqual(strongest);

    // The links alone are over this budget; losing one would hide a submission entirely.
    const tight = analyzeCorpus(corpus, { maxPairs: 2 });
    expect(links(tight.pairs)).toHaveLength(5);
    expect(tight.pairs).toHaveLength(5);
  });

  it('decides before building any pair, and builds them one at a time', () => {
    const { stats, pairs } = matchCorpus(similarGroups(12, 100));
    expect(stats.candidatePairs).toBe(12 * 99 + 66);
    const iterator = pairs[Symbol.iterator]();
    expect(iterator.next().value).toMatchObject({ a: 'g0-0', b: 'g0-1' });
    expect(iterator.next().value).toMatchObject({ a: 'g0-0', b: 'g0-2' });
  });
});
