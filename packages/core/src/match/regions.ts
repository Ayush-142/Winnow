import type { Fingerprint, MatchRegion, Token } from '../types.js';
import type { TokenSpans } from './spans.js';
import { toTokenSpans } from './spans.js';
import type { FingerprintTable } from './table.js';
import { FingerprintTableBuilder, forEachSharedHash } from './table.js';

const MAX_REGIONS_PER_PAIR = 200;

interface PositionPair {
  posA: number;
  posB: number;
}

/** A region in fingerprint positions: first and last matching k-gram start on each side. */
export interface TokenRegion {
  startA: number;
  endA: number;
  startB: number;
  endB: number;
}

/**
 * ARCHITECTURE.md's region-extraction spec: shared fingerprints carry token
 * positions in both docs; sort by position, merge runs within a gap
 * tolerance of w tokens in BOTH docs; map merged runs back through byte
 * offsets. Cap at 200 regions/pair; compute longestRegionTokens.
 *
 * Merge condition (B-side corrected per review): `nextPosA - lastPosA <= w`
 * AND `0 < nextPosB - lastPosB <= w`. Sorting primarily by posA guarantees
 * nextPosA >= lastPosA within the scan, but says nothing about posB's
 * direction - a crossed/reordered match (two matched fragments appearing
 * in a different relative order on side B than side A) can have
 * `nextPosB <= lastPosB` while still passing a bare `<= w` check (any
 * zero/negative delta is trivially <= w), which would silently stretch
 * the region's B-side byte span across code that isn't part of the match.
 * The strict `0 <` floor on the B-side forces a region break whenever B
 * goes backward or doesn't move forward. No equivalent floor is needed on
 * the A-side: `nextPosA == lastPosA` legitimately represents one
 * A-position matching multiple B-positions from a repeated hash, which
 * the sort's tie-break on posB keeps in increasing order.
 */
export function findTokenRegions(tableA: FingerprintTable, tableB: FingerprintTable, w: number): TokenRegion[] {
  const pairs: PositionPair[] = [];
  forEachSharedHash(tableA, tableB, (positionsA, positionsB) => {
    for (const posA of positionsA) {
      for (const posB of positionsB) {
        pairs.push({ posA, posB });
      }
    }
  });

  pairs.sort((x, y) => x.posA - y.posA || x.posB - y.posB);

  const rawRegions: TokenRegion[] = [];
  for (const { posA, posB } of pairs) {
    const current = rawRegions[rawRegions.length - 1];
    const bDelta = current ? posB - current.endB : NaN;
    if (current && posA - current.endA <= w && bDelta > 0 && bDelta <= w) {
      current.endA = posA;
      current.endB = posB;
    } else {
      rawRegions.push({ startA: posA, endA: posA, startB: posB, endB: posB });
    }
  }

  // endA - startA orders regions exactly as their token count does.
  rawRegions.sort((x, y) => y.endA - y.startA - (x.endA - x.startA) || x.startA - y.startA);
  return rawRegions.slice(0, MAX_REGIONS_PER_PAIR);
}

/** Maps token regions to one concrete pair of sources. Regions must be sorted longest first. */
export function toMatchRegions(
  tokenRegions: readonly TokenRegion[],
  spansA: TokenSpans,
  spansB: TokenSpans,
  k: number,
): { regions: MatchRegion[]; longestRegionTokens: number } {
  const regions = tokenRegions.map(({ startA, endA, startB, endB }): MatchRegion => {
    const lastA = endA + k - 1;
    const lastB = endB + k - 1;
    return {
      aStart: spansA.startByte[startA]!,
      aEnd: spansA.endByte[lastA]!,
      bStart: spansB.startByte[startB]!,
      bEnd: spansB.endByte[lastB]!,
      aLineStart: spansA.line[startA]!,
      aLineEnd: spansA.line[lastA]!,
      bLineStart: spansB.line[startB]!,
      bLineEnd: spansB.line[lastB]!,
      tokens: lastA - startA + 1,
    };
  });
  return { regions, longestRegionTokens: regions[0]?.tokens ?? 0 };
}

/** Convenience wrapper over findTokenRegions + toMatchRegions for a single pair. */
export function extractRegions(
  fingerprintsA: readonly Fingerprint[],
  fingerprintsB: readonly Fingerprint[],
  tokensA: readonly Token[],
  tokensB: readonly Token[],
  k: number,
  w: number,
): { regions: MatchRegion[]; longestRegionTokens: number } {
  const tables = new FingerprintTableBuilder();
  const tokenRegions = findTokenRegions(tables.build(fingerprintsA), tables.build(fingerprintsB), w);
  return toMatchRegions(tokenRegions, toTokenSpans(tokensA), toTokenSpans(tokensB), k);
}
