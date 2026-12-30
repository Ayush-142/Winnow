import type { AnalysisResult, Fingerprint, Language, PairScore, SubmissionInput, Token } from './types.js';
import {
  DEFAULT_K,
  DEFAULT_W,
  DEFAULT_BASECODE_MAX_FREQ,
  DEFAULT_MIN_SHARED_FINGERPRINTS,
  DEFAULT_FLAG_THRESHOLD,
  DEFAULT_CORPUS_CAP,
  DEFAULT_CORPUS_CAP_FRACTION,
  MAX_FULLY_EXPANDED_GROUP,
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

/** Members to pair with other groups: all of a small group, only the representative of a large one. */
function crossGroupMembers(group: SubmissionGroup): readonly GroupMember[] {
  return group.members.length > MAX_FULLY_EXPANDED_GROUP ? group.members.slice(0, 1) : group.members;
}

/**
 * ARCHITECTURE.md §4's pipeline.ts: analyzeCorpus(submissions, opts) -> AnalysisResult.
 * Zero I/O - submissions/starterCode are raw strings the caller already
 * has in memory; core never reads files itself.
 *
 * Identical submissions (same language, same normalized token stream) are
 * collapsed into a group first. Frequency filtering, indexing and scoring
 * all work on groups, so a solution copied N times counts once and cannot
 * look like a template. Pairs are expanded back to members at the end.
 */
export function analyzeCorpus(submissions: SubmissionInput[], opts: AnalyzeCorpusOptions = {}): AnalysisResult {
  const k = opts.k ?? DEFAULT_K;
  const w = opts.w ?? DEFAULT_W;
  const minSharedFingerprints = opts.minSharedFingerprints ?? DEFAULT_MIN_SHARED_FINGERPRINTS;
  const flagThreshold = opts.flagThreshold ?? DEFAULT_FLAG_THRESHOLD;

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

  const pairs: PairScore[] = [];
  const emit = (
    a: GroupMember,
    b: GroupMember,
    score: DirectionalScore,
    tokenRegions: readonly TokenRegion[],
  ): void => {
    const { regions, longestRegionTokens } = toMatchRegions(tokenRegions, a.spans, b.spans, k);
    pairs.push({
      a: a.id,
      b: b.id,
      ...score,
      longestRegionTokens,
      flagged: Math.max(score.simAtoB, score.simBtoA) >= flagThreshold,
      regions,
    });
  };

  // Within a group: identical by construction, so scored on everything except
  // starter code. Frequency filtering would only hide how alike they are.
  const tables = new FingerprintTableBuilder();
  const starterCode = buildStarterCodeSet(starterCodeFingerprints);
  for (const { members, fingerprints } of groups) {
    if (members.length < 2) continue;
    const own = tables.build(filterFingerprints(fingerprints, starterCode));
    if (own.distinct === 0 || own.distinct < minSharedFingerprints) continue;
    const score = containment(own.distinct, own.distinct, own.distinct);

    const tokenRegions = findTokenRegions(own, own, w);
    const firsts = members.length > MAX_FULLY_EXPANDED_GROUP ? 1 : members.length - 1;
    for (let i = 0; i < firsts; i++) {
      for (let j = i + 1; j < members.length; j++) emit(members[i]!, members[j]!, score, tokenRegions);
    }
  }

  // Across groups: index-driven, one representative per group.
  const groupById = new Map(groups.map((g) => [g.members[0]!.id, g]));
  const fingerprintsByGroup = new Map(groups.map((g) => [g.members[0]!.id, g.fingerprints]));
  const exclusion = buildExclusionSet(fingerprintsByGroup, { basecodeMaxFreq, corpusCap, starterCodeFingerprints });
  const filteredByGroup = new Map(
    [...fingerprintsByGroup].map(([id, fingerprints]) => [id, filterFingerprints(fingerprints, exclusion)]),
  );
  const tableByGroup = new Map([...filteredByGroup].map(([id, fingerprints]) => [id, tables.build(fingerprints)]));

  for (const candidate of generateCandidatePairs(buildInvertedIndex(filteredByGroup), minSharedFingerprints)) {
    const tableA = tableByGroup.get(candidate.a)!;
    const tableB = tableByGroup.get(candidate.b)!;
    const score = containment(candidate.sharedFingerprints, tableA.distinct, tableB.distinct);
    const tokenRegions = findTokenRegions(tableA, tableB, w);
    for (const a of crossGroupMembers(groupById.get(candidate.a)!)) {
      for (const b of crossGroupMembers(groupById.get(candidate.b)!)) emit(a, b, score, tokenRegions);
    }
  }

  const n = submissions.length;
  return {
    pairs,
    stats: {
      submissions: n,
      candidatePairs: pairs.length,
      fullPairCount: (n * (n - 1)) / 2,
    },
  };
}
