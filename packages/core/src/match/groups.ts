import type { Fingerprint, Language } from '../types.js';
import type { TokenSpans } from './spans.js';

export interface GroupMember {
  id: string;
  spans: TokenSpans;
}

/** Submissions in one language with the same normalized token stream. */
export interface SubmissionGroup {
  language: Language;
  tokenIds: Uint16Array;
  /** Shared by all members: identical token streams have identical fingerprints. */
  fingerprints: Fingerprint[];
  /** In input order; the first one is the representative. */
  members: GroupMember[];
}

/** FNV-1a. Only picks a bucket - membership is decided by comparing the streams. */
function streamHash(tokenIds: Uint16Array): number {
  let hash = 0x811c9dc5;
  for (const id of tokenIds) hash = Math.imul(hash ^ id, 0x01000193);
  return hash;
}

function sameStream(a: Uint16Array, b: Uint16Array): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

export class SubmissionGrouper {
  readonly groups: SubmissionGroup[] = [];
  private readonly buckets = new Map<string, SubmissionGroup[]>();

  add(language: Language, tokenIds: Uint16Array, member: GroupMember, computeFingerprints: () => Fingerprint[]): void {
    const key = `${language}:${tokenIds.length}:${streamHash(tokenIds)}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = [];
      this.buckets.set(key, bucket);
    }
    const existing = bucket.find((g) => sameStream(g.tokenIds, tokenIds));
    if (existing) {
      existing.members.push(member);
      return;
    }
    const group = { language, tokenIds, fingerprints: computeFingerprints(), members: [member] };
    bucket.push(group);
    this.groups.push(group);
  }
}
