import type { Fingerprint } from '../types.js';
import { fingerprintKey } from './index.js';

/**
 * One submission's fingerprints as flat arrays sorted by (hash id, position),
 * so two submissions can be matched with a linear merge instead of building
 * lookup structures for every pair.
 */
export interface FingerprintTable {
  hashIds: Uint32Array;
  positions: Uint32Array;
  /** Number of distinct hashes, i.e. |FP|. */
  distinct: number;
}

/** Assigns each distinct hash a small integer. Tables are comparable only if built by the same instance. */
export class FingerprintTableBuilder {
  private readonly ids = new Map<string, number>();

  build(fingerprints: readonly Fingerprint[]): FingerprintTable {
    const rows = fingerprints.map((f) => {
      const key = fingerprintKey(f.hash);
      let id = this.ids.get(key);
      if (id === undefined) {
        id = this.ids.size;
        this.ids.set(key, id);
      }
      return { id, position: f.position };
    });
    rows.sort((x, y) => x.id - y.id || x.position - y.position);
    return {
      hashIds: Uint32Array.from(rows, (r) => r.id),
      positions: Uint32Array.from(rows, (r) => r.position),
      distinct: rows.filter((r, i) => r.id !== rows[i - 1]?.id).length,
    };
  }
}

/** Calls `visit` once per hash present in both tables, with its (ascending) positions on each side. */
export function forEachSharedHash(
  a: FingerprintTable,
  b: FingerprintTable,
  visit: (positionsA: Uint32Array, positionsB: Uint32Array) => void,
): void {
  let i = 0;
  let j = 0;
  while (i < a.hashIds.length && j < b.hashIds.length) {
    const id = a.hashIds[i]!;
    const other = b.hashIds[j]!;
    if (id < other) {
      i++;
    } else if (id > other) {
      j++;
    } else {
      const startA = i;
      const startB = j;
      while (a.hashIds[i] === id) i++;
      while (b.hashIds[j] === id) j++;
      visit(a.positions.subarray(startA, i), b.positions.subarray(startB, j));
    }
  }
}
