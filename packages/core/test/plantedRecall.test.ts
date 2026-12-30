import { expect, it } from 'vitest';
import { generateCorpus } from '../bench/syntheticCorpus.js';
import { analyzeCorpus } from '../src/pipeline.js';

it('flags every planted copy among 1,000 synthetic submissions', () => {
  const { submissions, plantedPairs } = generateCorpus(1000);
  expect(plantedPairs.length).toBeGreaterThan(50);

  const flagged = new Set(analyzeCorpus(submissions).pairs.filter((p) => p.flagged).flatMap((p) => [`${p.a}~${p.b}`, `${p.b}~${p.a}`]));
  expect(plantedPairs.filter(([a, b]) => !flagged.has(`${a}~${b}`))).toEqual([]);
}, 60_000);
