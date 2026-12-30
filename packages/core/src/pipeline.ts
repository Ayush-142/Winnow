import type { AnalysisResult, AnalysisStats, Fingerprint, Language, PairScore, SubmissionInput, Token } from './types.js';
import {
  DEFAULT_K,
  DEFAULT_W,
  DEFAULT_BASECODE_MAX_FREQ,
  DEFAULT_MIN_SHARED_FINGERPRINTS,
  DEFAULT_FLAG_THRESHOLD,
  DEFAULT_CORPUS_CAP,
  DEFAULT_CORPUS_CAP_FRACTION,
  MAX_FULLY_EXPANDED_GROUP,
  MAX_PAIRS_PER_PARTITION,
  MIN_GROUPS_FOR_BASECODE_FREQ,
} from './config.js';
import { cleanCppTokens } from './tokenize/cleanCpp.js';
import { tokenizeCpp } from './tokenize/cpp.js';
import { tokenizePython } from './tokenize/python.js';
import { internNorm } from './tokenize/normalize.js';
import { computeKGramHashes } from './fingerprint/rollingHash.js';
import { winnow } from './fingerprint/winnow.js';
import { buildExclusionSet, buildStarterCodeSet, filterFingerprints } from './match/basecode.js';
import { buildInvertedIndex } from './match/index.js';
import { generateCandidatePairs } from './match/candidates.js';
import type { DirectionalScore } from './match/score.js';
import { containment } from './match/score.js';
import type { FingerprintTable } from './match/table.js';
import { FingerprintTableBuilder } from './match/table.js';
import type { TokenRegion } from './match/regions.js';
import { findTokenRegions, toMatchRegions } from './match/regions.js';
import type { GroupMember, SubmissionGroup } from './match/groups.js';
import { SubmissionGrouper } from './match/groups.js';
import { toTokenSpans } from './match/spans.js';

export interface FingerprintParams {
  /** Overrides config.ts's DEFAULT_K for this call only. */
  k?: number;
  /** Overrides config.ts's DEFAULT_W for this call only. */
  w?: number;
}

/** The token stream that gets hashed: C++ has its no-effect tokens removed first, see cleanCpp.ts. */
function tokenize(source: string, language: Language): Token[] {
  return language === 'cpp' ? cleanCppTokens(tokenizeCpp(source), source) : tokenizePython(source);
}

function tokenIdsOf(tokens: readonly Token[]): number[] {
  return tokens.map((t) => internNorm(t.norm));
}

export function fingerprint(source: string, language: Language, params: FingerprintParams = {}): Fingerprint[] {
  const k = params.k ?? DEFAULT_K;
  const w = params.w ?? DEFAULT_W;

  return winnow(computeKGramHashes(tokenIdsOf(tokenize(source, language)), k), w);
}

export interface AnalyzeCorpusOptions {
  k?: number;
  w?: number;
  basecodeMaxFreq?: number;
  minSharedFingerprints?: number;
  flagThreshold?: number;
  /** Fixed cap, replacing the size-relative default - see config.ts's DEFAULT_CORPUS_CAP comment. */
  corpusCap?: number;
  /** The two parts of the size-relative default cap; ignored when corpusCap is set. */
  corpusCapMin?: number;
  corpusCapFraction?: number;
  /** Overrides config.ts's MAX_PAIRS_PER_PARTITION. */
  maxPairs?: number;
  /** Fingerprints subtracted outright, per ARCHITECTURE.md's base-code filter spec. */
  starterCode?: { language: Language; source: string }[];
}

/**
 * Starter code is fingerprinted both raw and cleaned: a variable it declares
 * for students to use is unused in the starter itself, so clean-up would
 * remove tokens that the submissions (which do use it) keep.
 */
function starterFingerprints(source: string, language: Language, k: number, w: number): Fingerprint[][] {
  const raw = language === 'cpp' ? tokenizeCpp(source) : tokenizePython(source);
  return [winnow(computeKGramHashes(tokenIdsOf(raw), k), w), fingerprint(source, language, { k, w })];
}

/** A group whose members are identical, or two groups that share enough: everything needed to build its pairs. */
interface WithinGroup {
  members: readonly GroupMember[];
  table: FingerprintTable;
}
interface AcrossGroups {
  a: SubmissionGroup;
  b: SubmissionGroup;
  tableA: FingerprintTable;
  tableB: FingerprintTable;
  score: DirectionalScore;
}

/** Above this size a group is only ever reported through its representative. */
const isLarge = (members: readonly GroupMember[]): boolean => members.length > MAX_FULLY_EXPANDED_GROUP;

/** How many members of a group are paired with everyone who follows them in it. */
const pairedInFull = (members: readonly GroupMember[]): number => (isLarge(members) ? 1 : members.length - 1);

/** How many members of a group are paired with other groups. */
const pairedAcross = ({ members }: SubmissionGroup): number => (isLarge(members) ? 1 : members.length);

const maxSimOf = (score: DirectionalScore): number => Math.max(score.simAtoB, score.simBtoA);

export interface CorpusMatches {
  stats: AnalysisStats;
  /** Built one at a time while iterating, so they never all have to be in memory. Can be iterated once. */
  pairs: Iterable<PairScore>;
}

/** matchCorpus() with all pairs collected - ARCHITECTURE.md §4's analyzeCorpus(submissions, opts) -> AnalysisResult. */
export function analyzeCorpus(submissions: SubmissionInput[], opts: AnalyzeCorpusOptions = {}): AnalysisResult {
  const { stats, pairs } = matchCorpus(submissions, opts);
  return { pairs: [...pairs], stats };
}

/**
 * Zero I/O - submissions/starterCode are raw strings the caller already
 * has in memory; core never reads files itself.
 *
 * Identical submissions (same language, same normalized token stream) are
 * collapsed into a group first. Frequency filtering, indexing and scoring
 * all work on groups, so a solution copied N times counts once and cannot
 * look like a template. Pairs are expanded back to members at the end, within
 * the maxPairs budget: how many to report is settled from the group sizes
 * alone, before any pair or region is built.
 */
export function matchCorpus(submissions: SubmissionInput[], opts: AnalyzeCorpusOptions = {}): CorpusMatches {
  const k = opts.k ?? DEFAULT_K;
  const w = opts.w ?? DEFAULT_W;
  const minSharedFingerprints = opts.minSharedFingerprints ?? DEFAULT_MIN_SHARED_FINGERPRINTS;
  const flagThreshold = opts.flagThreshold ?? DEFAULT_FLAG_THRESHOLD;
  const maxPairs = opts.maxPairs ?? MAX_PAIRS_PER_PARTITION;

  const grouper = new SubmissionGrouper();
  for (const s of submissions) {
    const tokens = tokenize(s.source, s.language);
    const tokenIds = tokenIdsOf(tokens);
    grouper.add(s.language, Uint16Array.from(tokenIds), { id: s.id, spans: toTokenSpans(tokens) }, () =>
      winnow(computeKGramHashes(tokenIds, k), w),
    );
  }
  const { groups } = grouper;

  const basecodeMaxFreq =
    groups.length < MIN_GROUPS_FOR_BASECODE_FREQ ? Infinity : (opts.basecodeMaxFreq ?? DEFAULT_BASECODE_MAX_FREQ);
  const corpusCap =
    opts.corpusCap ??
    Math.max(
      opts.corpusCapMin ?? DEFAULT_CORPUS_CAP,
      Math.ceil((opts.corpusCapFraction ?? DEFAULT_CORPUS_CAP_FRACTION) * groups.length),
    );
  const starterCodeFingerprints = opts.starterCode?.flatMap((sc) => starterFingerprints(sc.source, sc.language, k, w));

  // Within a group: identical by construction, so scored on everything except
  // starter code. Frequency filtering would only hide how alike they are.
  const tables = new FingerprintTableBuilder();
  const starterCode = buildStarterCodeSet(starterCodeFingerprints);
  const within: WithinGroup[] = [];
  for (const { members, fingerprints } of groups) {
    if (members.length < 2) continue;
    const table = tables.build(filterFingerprints(fingerprints, starterCode));
    if (table.distinct > 0 && table.distinct >= minSharedFingerprints) within.push({ members, table });
  }

  // Across groups: index-driven, one representative per group.
  const groupById = new Map(groups.map((g) => [g.members[0]!.id, g]));
  const fingerprintsByGroup = new Map(groups.map((g) => [g.members[0]!.id, g.fingerprints]));
  const exclusion = buildExclusionSet(fingerprintsByGroup, { basecodeMaxFreq, corpusCap, starterCodeFingerprints });
  const filteredByGroup = new Map(
    [...fingerprintsByGroup].map(([id, fingerprints]) => [id, filterFingerprints(fingerprints, exclusion)]),
  );
  const tableByGroup = new Map([...filteredByGroup].map(([id, fingerprints]) => [id, tables.build(fingerprints)]));
  const allAcross = generateCandidatePairs(buildInvertedIndex(filteredByGroup), minSharedFingerprints).map(
    ({ a, b, sharedFingerprints }): AcrossGroups => {
      const tableA = tableByGroup.get(a)!;
      const tableB = tableByGroup.get(b)!;
      const score = containment(sharedFingerprints, tableA.distinct, tableB.distinct);
      return { a: groupById.get(a)!, b: groupById.get(b)!, tableA, tableB, score };
    },
  );

  // Budget. Links from a representative to its members are never dropped: for a
  // member they are the only trace of the copy. They are fewer than the submissions.
  const possiblePairs =
    within.reduce((sum, { members }) => {
      const firsts = pairedInFull(members);
      return sum + firsts * members.length - (firsts * (firsts + 1)) / 2;
    }, 0) + allAcross.reduce((sum, { a, b }) => sum + pairedAcross(a) * pairedAcross(b), 0);
  const representativesOnly = possiblePairs > maxPairs;

  let across = allAcross;
  let candidatePairs = possiblePairs;
  if (representativesOnly) {
    const links = within.reduce((sum, { members }) => sum + members.length - 1, 0);
    const room = Math.max(0, maxPairs - links);
    if (across.length > room) {
      across = [...across].sort((x, y) => maxSimOf(y.score) - maxSimOf(x.score)).slice(0, room);
    }
    candidatePairs = links + across.length;
  }

  const toPair = (
    a: GroupMember,
    b: GroupMember,
    copiesA: number,
    copiesB: number,
    score: DirectionalScore,
    tokenRegions: readonly TokenRegion[],
  ): PairScore => {
    const { regions, longestRegionTokens } = toMatchRegions(tokenRegions, a.spans, b.spans, k);
    const flagged = maxSimOf(score) >= flagThreshold;
    return { a: a.id, b: b.id, copiesA, copiesB, ...score, longestRegionTokens, flagged, regions };
  };

  function* pairs(): Generator<PairScore> {
    for (const { members, table } of within) {
      const score = containment(table.distinct, table.distinct, table.distinct);
      const tokenRegions = findTokenRegions(table, table, w);
      const firsts = representativesOnly ? 1 : pairedInFull(members);
      for (let i = 0; i < firsts; i++) {
        for (let j = i + 1; j < members.length; j++) {
          yield toPair(members[i]!, members[j]!, members.length, members.length, score, tokenRegions);
        }
      }
    }
    for (const { a, b, tableA, tableB, score } of across) {
      const tokenRegions = findTokenRegions(tableA, tableB, w);
      const membersA = a.members.slice(0, representativesOnly ? 1 : pairedAcross(a));
      const membersB = b.members.slice(0, representativesOnly ? 1 : pairedAcross(b));
      for (const memberA of membersA) {
        for (const memberB of membersB) {
          yield toPair(memberA, memberB, a.members.length, b.members.length, score, tokenRegions);
        }
      }
    }
  }

  const n = submissions.length;
  return {
    pairs: pairs(),
    stats: {
      submissions: n,
      candidatePairs,
      fullPairCount: (n * (n - 1)) / 2,
      possiblePairs,
      representativesOnly,
      omittedPairs: representativesOnly ? allAcross.length - across.length : 0,
      copyGroups: within.length,
      copiedSubmissions: within.reduce((sum, { members }) => sum + members.length, 0),
      largestCopyGroup: within.reduce((max, { members }) => Math.max(max, members.length), 0),
    },
  };
}
