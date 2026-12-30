import type { Token } from '../types.js';

/**
 * Where each token sits in its source, as flat arrays. Token objects are by
 * far the largest thing the pipeline would otherwise hold per submission.
 */
export interface TokenSpans {
  startByte: Uint32Array;
  endByte: Uint32Array;
  line: Uint32Array;
}

export function toTokenSpans(tokens: readonly Token[]): TokenSpans {
  // Plain loop: Uint32Array.from with a mapper was the largest single cost in the pipeline.
  const spans = {
    startByte: new Uint32Array(tokens.length),
    endByte: new Uint32Array(tokens.length),
    line: new Uint32Array(tokens.length),
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    spans.startByte[i] = t.startByte;
    spans.endByte[i] = t.endByte;
    spans.line[i] = t.line;
  }
  return spans;
}
