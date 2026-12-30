/**
 * ARCHITECTURE.md's own test: "inject a shared fast-IO
 * template into all fixture solutions; assert zero flagged pairs among
 * genuine solutions, while planted plagiarism pairs still flag."
 *
 * These are hand-written SYNTHETIC test fixtures, not real corpus data -
 * this is a mechanism test (does elimination correctly drop an
 * over-frequent hash while genuine matches still flag), not an evaluative
 * claim about real-world detection accuracy, so synthetic snippets are
 * legitimate here (unlike the blocked corpus-level test in
 * test/pipeline.test.ts, which needs real independently-authored
 * solutions and is deferred until that corpus exists).
 *
 * k/w are overridden small (5/2) so the shared template's ~9-token prefix
 * ("using namespace std ; int main ( ) {" - note #include is dropped
 * entirely by the tokenizer, contributing zero tokens) forms several
 * complete k-grams on its own, making the elimination mechanism's effect
 * observable without needing very long fixtures.
 */
import { describe, expect, it } from 'vitest';
import { analyzeCorpus } from '../src/pipeline.js';
import type { SubmissionInput } from '../src/types.js';

const TEMPLATE_HEADER = `#include <bits/stdc++.h>\nusing namespace std;\nint main() {`;
const TEMPLATE_FOOTER = `    return 0;\n}`;

function wrap(body: string): string {
  return `${TEMPLATE_HEADER}\n${body}\n${TEMPLATE_FOOTER}`;
}

// Three genuinely different, independently-written short solutions,
// all sharing the identical template header/footer.
const genuineA = wrap('    int a = 5;\n    int b = 10;\n    cout << a + b;');
const genuineB = wrap('    int x = 1;\n    while (x < 100) { x = x * 2; }\n    cout << x;');
const genuineC = wrap('    int sum = 0;\n    for (int i = 0; i < 3; i++) { sum += i; }\n    cout << sum;');

// A planted plagiarism pair: genuineA's body copied with renamed
// identifiers (a->p, b->q). Normalization collapses identifier names
// regardless (rename-invariance), so this produces the same
// normalized token stream as genuineA's body.
const plagiarized = wrap('    int p = 5;\n    int q = 10;\n    cout << p + q;');

const submissions: SubmissionInput[] = [
  { id: 'genuineA', language: 'cpp', source: genuineA },
  { id: 'genuineB', language: 'cpp', source: genuineB },
  { id: 'genuineC', language: 'cpp', source: genuineC },
  { id: 'plagiarized', language: 'cpp', source: plagiarized },
];

describe('base-code elimination mechanism (synthetic fixtures)', () => {
  it('WITHOUT elimination, the shared template alone can falsely inflate genuine-pair similarity', () => {
    // basecodeMaxFreq > 1 is impossible to exceed (docFreq/N <= 1 always),
    // and a huge corpusCap - effectively disables frequency filtering, to
    // demonstrate the problem the filter exists to solve.
    const unfiltered = analyzeCorpus(submissions, {
      k: 5,
      w: 2,
      basecodeMaxFreq: 1.1,
      corpusCap: 1_000_000,
      minSharedFingerprints: 1,
      flagThreshold: 0.35,
    });

    const genuinePairs = unfiltered.pairs.filter((p) => p.a.startsWith('genuine') && p.b.startsWith('genuine'));
    const anyFalselyFlagged = genuinePairs.some((p) => p.flagged);
    expect(anyFalselyFlagged).toBe(true); // demonstrates the template alone can cause a false flag
  });

  // Unlike the four fixtures above, these exist only to reach the 10 distinct
  // submissions (genuineA and plagiarized normalize to the same stream, so count as one) below which basecodeMaxFreq is not applied. They open with a
  // declaration like the others do, so that opening is part of the template.
  const moreGenuine: SubmissionInput[] = [
    '    int c = 0;\n    for (string s; getline(cin, s); ) puts(s.c_str() + c);',
    '    int c = 2;\n    if (double r = 2.5; r > c) printf("%.2f", 3.14 * r * r);',
    '    int c = 3;\n    do { cin.get(); } while (!cin.eof() && --c);',
    '    int c = 4;\n    auto twice = [](long q) -> long { return q << 1; };\n    exit(twice(c));',
    '    int c = 5;\n    switch (getchar()) { case 1: abort(); break; default: putchar(c); }',
    '    int c = 6;\n    long long f[50] = {1, 1};\n    f[2] = f[1] + f[0];\n    assert(f[2] != c && f[1] == 1);',
    '    int c = 7;\n    goto end;\n    end: throw c;',
  ].map((body, i) => ({ id: `genuine${i + 4}`, language: 'cpp', source: wrap(body) }));

  it.each([
    // The template is in every submission (docFreq/N = 1.0 > 0.5), so it is
    // excluded automatically once there are enough submissions to tell.
    { name: 'by frequency, with 10 distinct submissions', corpus: [...submissions, ...moreGenuine], starterCode: undefined },
    // Four submissions are too few for frequency to mean anything; the
    // template has to be given as starter code instead.
    {
      name: 'as starter code, with 4 submissions',
      corpus: submissions,
      starterCode: [{ language: 'cpp' as const, source: wrap('    int n = 0;') }],
    },
  ])('WITH elimination ($name), zero genuine pairs flag while the planted pair still does', ({ corpus, starterCode }) => {
    const result = analyzeCorpus(corpus, { k: 5, w: 2, minSharedFingerprints: 1, flagThreshold: 0.35, starterCode });

    const genuinePairs = result.pairs.filter((p) => p.a.startsWith('genuine') && p.b.startsWith('genuine'));
    expect(genuinePairs.filter((p) => p.flagged)).toEqual([]);

    const plagiarismPair = result.pairs.find((p) => p.a === 'genuineA' && p.b === 'plagiarized');
    expect(plagiarismPair).toBeDefined();
    expect(plagiarismPair!.flagged).toBe(true);
  });
});
