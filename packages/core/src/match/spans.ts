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
  return {
    startByte: Uint32Array.from(tokens, (t) => t.startByte),
    endByte: Uint32Array.from(tokens, (t) => t.endByte),
    line: Uint32Array.from(tokens, (t) => t.line),
  };
}
