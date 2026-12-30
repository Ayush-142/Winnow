import type { Fingerprint, MatchRegion, Token } from '../types.js';
import type { TokenSpans } from './spans.js';
import { toTokenSpans } from './spans.js';
import type { FingerprintTable } from './table.js';
import { FingerprintTableBuilder, forEachSharedHash } from './table.js';

const MAX_REGIONS_PER_PAIR = 200;

/**
 * A hash occurring m times in A and n times in B has m*n possible matches.
 * Up to this many, all are considered; beyond it, the hash still extends
 * regions that are already open but may only start new ones by pairing
 * occurrences in order (see seedPositions). This keeps repetitive files linear.
 */
const MAX_MATCHES_PER_HASH = 32 * 32;

/** Regions tracked at once; when exceeded, the shortest stop growing (they are still reported). */
const MAX_OPEN_REGIONS = 128;

/** A region in fingerprint positions: first and last matching k-gram start on each side. */
export interface TokenRegion {
  startA: number;
  endA: number;
  startB: number;
  endB: number;
}

/** One fingerprint of A whose hash also occurs in B. */
interface Occurrence {
  posA: number;
  /** Which occurrence of the hash in A this is, and how many there are. */
  ordinal: number;
  countA: number;
  /** Every position of the hash in B, ascending. */
  positionsB: Uint32Array;
}

/** Index of the first element greater than `value` in an ascending array. */
function firstAfter(sorted: Uint32Array, value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** B positions at which this occurrence may start a new region. */
function seedPositions({ ordinal, countA, positionsB }: Occurrence): Iterable<number> {
  const countB = positionsB.length;
  if (countA * countB <= MAX_MATCHES_PER_HASH) return positionsB;
  // Too many to try them all: pair the i-th from the start and the i-th from the end.
  const fromEnd = countB - countA + ordinal;
  return [ordinal, fromEnd].filter((i) => i >= 0 && i < countB).map((i) => positionsB[i]!);
}

/**
 * ARCHITECTURE.md's region-extraction spec: shared fingerprints carry token
 * positions in both docs; merge runs within a gap of w tokens in BOTH docs;
 * cap at 200 regions/pair. Returned longest first.
 *
 * Walks A's shared fingerprints in order, keeping every region open that can
 * still be extended. Several have to be open at once because repeated code
 * matches in more than one place: following only the latest match would
 * abandon the real copy whenever a repeat interrupts it.
 *
 * A match extends a region only if it moves forward on both sides by at most
 * w. So a crossed match (the same fragments in a different order on side B)
 * never merges, which would stretch the region over code that isn't matched.
 */
export function findTokenRegions(tableA: FingerprintTable, tableB: FingerprintTable, w: number): TokenRegion[] {
  const occurrences: Occurrence[] = [];
  forEachSharedHash(tableA, tableB, (positionsA, positionsB) => {
    positionsA.forEach((posA, ordinal) => occurrences.push({ posA, ordinal, countA: positionsA.length, positionsB }));
  });
  occurrences.sort((x, y) => x.posA - y.posA);

  const all: TokenRegion[] = [];
  let open: TokenRegion[] = [];

  for (const occurrence of occurrences) {
    const { posA, positionsB } = occurrence;
    open = open.filter((r) => posA - r.endA <= w);
    const taken = new Set<number>();

    // Matches advancing equally on both sides go first, so that a repeat
    // nearby can't pull a region off its alignment.
    const unaligned: TokenRegion[] = [];
    for (const region of open) {
      const posB = region.endB + (posA - region.endA);
      const aligned = positionsB[firstAfter(positionsB, posB) - 1] === posB;
      if (aligned && !taken.has(posB)) {
        region.endA = posA;
        region.endB = posB;
        taken.add(posB);
      } else {
        unaligned.push(region);
      }
    }

    for (const region of unaligned) {
      const posB = positionsB[firstAfter(positionsB, region.endB)];
      if (posB !== undefined && posB - region.endB <= w && !taken.has(posB)) {
        region.endA = posA;
        region.endB = posB;
        taken.add(posB);
      }
    }

    for (const posB of seedPositions(occurrence)) {
      if (taken.has(posB)) continue;
      const region = { startA: posA, endA: posA, startB: posB, endB: posB };
      open.push(region);
      all.push(region);
    }

    // Longest first: they get first pick of the next match, and survive the limit.
    open.sort(byLength);
    if (open.length > MAX_OPEN_REGIONS) open.length = MAX_OPEN_REGIONS;
  }

  return longestDistinct(all.sort(byLength));
}

/** Longest first (endA - startA orders regions exactly as their token count does), then by position. */
function byLength(x: TokenRegion, y: TokenRegion): number {
  return y.endA - y.startA - (x.endA - x.startA) || x.startA - y.startA || x.startB - y.startB;
}

/** The longest regions, leaving out any that lie within a longer one on both sides. */
function longestDistinct(sorted: readonly TokenRegion[]): TokenRegion[] {
  const kept: TokenRegion[] = [];
  for (const r of sorted) {
    if (kept.length === MAX_REGIONS_PER_PAIR) break;
    const nested = kept.some(
      (o) => o.startA <= r.startA && o.endA >= r.endA && o.startB <= r.startB && o.endB >= r.endB,
    );
    if (!nested) kept.push(r);
  }
  return kept;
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
