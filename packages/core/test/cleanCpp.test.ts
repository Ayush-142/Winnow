/** Edits that cost a cheater nothing must not change the fingerprinted token stream. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { analyzeCorpus, fingerprint } from '../src/pipeline.js';
import { tokenizeCpp } from '../src/tokenize/cpp.js';
import { cleanCppTokens } from '../src/tokenize/cleanCpp.js';
import { SOL02, cpp } from './synthetic.js';

const clean = (source: string) => cleanCppTokens(tokenizeCpp(source), source);
const norms = (source: string): string => clean(source).map((t) => t.norm).join(' ');

const lines = SOL02.split('\n');
const statementEnds = lines.flatMap((line, i) => (line.trim().endsWith(';') ? [i] : []));
/** Lines after which a new statement may start. */
const statementStarts = lines.flatMap((line, i) => (/[;{}]\s*$/.test(line) ? [i] : []));

function appendToLines(edits: ReadonlyMap<number, string>): string {
  return lines.map((line, i) => line + (edits.get(i) ?? '')).join('\n');
}

function expectPerfectMatch(edited: string): void {
  const { pairs } = analyzeCorpus([cpp('sol02', SOL02), cpp('edited', edited)]);
  expect(pairs).toHaveLength(1);
  expect(pairs[0]).toMatchObject({ simAtoB: 1, simBtoA: 1, flagged: true });
}

describe('evasions by inserting dead tokens', () => {
  it('";" after six lines of sol02 still scores 1.0', () => {
    const picked = Array.from({ length: 6 }, (_, k) => statementEnds[Math.floor((k * statementEnds.length) / 6)]!);
    expect(new Set(picked).size).toBe(6);
    expectPerfectMatch(appendToLines(new Map(picked.map((i) => [i, ';']))));
  });

  it('eleven unused "int zzN = 0;" lines in sol02 still score 1.0', () => {
    const picked = statementStarts.slice(0, 11);
    expect(picked).toHaveLength(11);
    expectPerfectMatch(appendToLines(new Map(picked.map((i, n) => [i, `\nint zz${n} = 0;`]))));
  });

  it('property: such edits at random statement boundaries never change the fingerprints', () => {
    const original = fingerprint(SOL02, 'cpp');
    const type = fc.constantFrom('int', 'long long', 'unsigned', 'char', 'bool', 'double', 'auto');
    const literal = fc.constantFrom('0', '-1', '3.5', "'x'", 'true', '"s"');
    const edit = fc.oneof(
      fc.constantFrom(';', ';;', ' ; ;'),
      fc.tuple(type, literal).map(([t, value]) => `\n${t} @ = ${value};`),
    );
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.constantFrom(...statementStarts), edit), { minLength: 1, maxLength: 20 }), (edits) => {
        const byLine = new Map<number, string>();
        edits.forEach(([line, text], n) => byLine.set(line, (byLine.get(line) ?? '') + text.replace('@', `zz${n}`)));
        expect(fingerprint(appendToLines(byLine), 'cpp')).toEqual(original);
      }),
      { numRuns: 1000 },
    );
  });
});

describe('cleanCppTokens keeps everything that matters', () => {
  it.each([
    'for ( ; ; ) { }',
    'while ( IDENT ) ;',
    'if ( IDENT ) ; else ;',
    'do IDENT ++ ; while ( IDENT ) ;',
  ])('%s', (stream) => {
    expect(norms(stream.replaceAll('IDENT', 'x'))).toBe(stream);
  });

  it('removes empty statements in a lambda body inside a call, but not the for-header there', () => {
    expect(norms('f([]{ g();; for(;;) h(); });')).toBe(norms('f([]{ g(); for(;;) h(); });'));
    expect(norms('f([]{ for(;;) h(); });')).toContain('for ( ; ; )');
  });

  it.each([
    ['used later', 'int n = 0; n++;'],
    ['used only in a macro', '#define NEXT n\nint n = 0;'],
    ['not a literal', 'int n = f();'],
    ['several declarators', 'int n = 0, m = 1;'],
    ['qualified', 'const int n = 0;'],
    ['a for-loop variable', 'for (int n = 0; ; ) { }'],
  ])('keeps a declaration that is %s', (_, source) => {
    expect(norms(source)).toBe(tokenizeCpp(source).map((t) => t.norm).join(' '));
  });

  it('removes a whole multi-keyword type, and a declaration after a directive', () => {
    expect(norms('f(); unsigned long long n = 0; g();')).toBe(norms('f(); g();'));
    expect(norms('#define N 5\nint n = 0;\nf();')).toBe(norms('#define N 5\nf();'));
  });

  it('preserves the byte offsets of the remaining tokens, also after non-ASCII text', () => {
    const source = '/* é漢 */ f();; int n = 0; g("é");';
    const bytes = Buffer.from(source);
    const text = clean(source).map((t) => bytes.subarray(t.startByte, t.endByte).toString());
    expect(text).toEqual(['f', '(', ')', ';', 'g', '(', '"é"', ')', ';']);
  });
});
