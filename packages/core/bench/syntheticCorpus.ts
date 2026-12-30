/**
 * Seeded synthetic corpus shared by corpus.bench.ts and the service's
 * worker-capacity bench. Same (n, options) always gives the same corpus.
 * For measuring speed and memory, not detection accuracy.
 */
import type { SubmissionInput } from '../src/types.js';

const TEMPLATE_LINES = [
  '#include <bits/stdc++.h>',
  'using namespace std;',
  'int main() {',
  'ios::sync_with_stdio(false);',
  'cin.tie(nullptr);',
];

// Different statement SHAPES, not just different literals: numbers normalize
// to NUM, so varying only those would give every submission the same tokens.
const STATEMENT_SHAPES: ((i: number, a: number, b: number) => string)[] = [
  (i, a, b) => `    int x${i} = ${a} + ${b} * ${i};`,
  (i, a, b) => `    int x${i} = ${a} - ${b};`,
  (i, a, b) => `    if (x${i} > ${a}) { x${i} = ${b}; }`,
  (i, a) => `    for (int j = 0; j < ${a}; j++) { x${i} += j; }`,
  (i, a, b) => `    x${i} = (${a} * ${b}) % 7;`,
  (i, a) => `    while (x${i} < ${a}) { x${i}++; }`,
];

/** mulberry32: small seeded PRNG, returns floats in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function generateSource(bodySeed: number, templateShare: number, totalLines: number): string {
  const rand = seededRandom(bodySeed);
  const templateLineCount = Math.round(totalLines * templateShare);
  const template = Array.from({ length: templateLineCount }, (_, i) => TEMPLATE_LINES[i % TEMPLATE_LINES.length]!);
  const body = Array.from({ length: totalLines - templateLineCount }, (_, i) => {
    const shape = STATEMENT_SHAPES[Math.floor(rand() * STATEMENT_SHAPES.length)]!;
    return shape(i, Math.floor(rand() * 97), Math.floor(rand() * 53));
  });
  return [...template, ...body, '    return 0;', '}'].join('\n');
}

export interface SyntheticCorpus {
  submissions: SubmissionInput[];
  /** Every pair of submissions built from the same body, i.e. the copies a detector must find. */
  plantedPairs: [string, string][];
}

export function generateCorpus(
  n: number,
  { seed = 1, plagiarismRate = 0.05, templateShare = 0.3, totalLines = 200 } = {},
): SyntheticCorpus {
  const rand = seededRandom(seed);
  const bodySeeds: number[] = [];
  const submissions: SubmissionInput[] = [];
  const plantedPairs: [string, string][] = [];

  for (let i = 0; i < n; i++) {
    const copies = i > 0 && rand() < plagiarismRate;
    const bodySeed = copies ? bodySeeds[Math.floor(rand() * i)]! : i + 1;
    bodySeeds.forEach((other, j) => {
      if (other === bodySeed) plantedPairs.push([`s${j}`, `s${i}`]);
    });
    bodySeeds.push(bodySeed);
    submissions.push({ id: `s${i}`, language: 'cpp', source: generateSource(bodySeed, templateShare, totalLines) });
  }

  return { submissions, plantedPairs };
}

/**
 * `groups` different edits of one program, each submitted `size` times. The
 * edits are small, so every group resembles every other: the costliest shape
 * for pair output. Mix with unrelated programs: on their own, what the groups
 * share counts as a template.
 */
export function generateSimilarGroups(groups: number, size: number, totalLines = 200): SubmissionInput[] {
  const base = generateSource(1, 0, totalLines);
  const digits = Math.max(1, Math.ceil(Math.log(groups) / Math.log(STATEMENT_SHAPES.length)));
  return Array.from({ length: groups }, (_, g) => {
    // g written in base 6, one statement shape per digit: a different token stream for every group.
    const edit = Array.from({ length: digits }, (_, d) =>
      STATEMENT_SHAPES[Math.floor(g / STATEMENT_SHAPES.length ** d) % STATEMENT_SHAPES.length]!(totalLines + d, 1, 2),
    );
    const source = [...edit, base].join('\n');
    return Array.from({ length: size }, (_, i) => ({ id: `g${g}-${i}`, language: 'cpp' as const, source }));
  }).flat();
}
