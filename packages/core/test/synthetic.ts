/** Deterministic synthetic sources for corpus-scale tests (not a test file itself). */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { SubmissionInput } from '../src/types.js';

export const corpusDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'corpus', 'two-sum-cpp');
export const SOL02 = readFileSync(join(corpusDir, 'sol02_hashmap_onepass.cpp'), 'utf8');

export function cpp(id: string, source: string): SubmissionInput {
  return { id, language: 'cpp', source };
}

/** mulberry32: small seeded PRNG, returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const OPS = ['+', '-', '*', '/', '%', '&', '|', '^'];

/**
 * An expression statement whose operator sequence depends on `rand`. Operators
 * survive normalization (names and numbers don't), so different draws give
 * structurally different token streams.
 */
export function randomStatement(rand: () => number, operators: number): string {
  let expr = 'v';
  for (let i = 0; i < operators; i++) expr += ` ${OPS[Math.floor(rand() * OPS.length)]!} v`;
  return `v = ${expr};`;
}

/** Unrelated programs: long random operator runs, so no two share a meaningful stretch. */
export function unrelatedPrograms(count: number, seed: number): SubmissionInput[] {
  const rand = seededRandom(seed);
  return Array.from({ length: count }, (_, i) => {
    const body = Array.from({ length: 6 }, () => `  ${randomStatement(rand, 14)}`).join('\n');
    return cpp(`other${i}`, `int main() {\n  int v = 1;\n${body}\n  return v;\n}\n`);
  });
}
