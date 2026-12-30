import type { Types } from 'mongoose';
import { SubmissionSnapshot } from '../models/SubmissionSnapshot.js';
import { encodeSource } from './gzip.js';

const INSERT_BATCH = 500;

export interface SnapshotInput {
  externalId: string;
  userRef: string;
  problemRef: string;
  language: string;
  source: string;
}

/** Not atomic: a crash can leave part of them stored. */
export async function storeSnapshots(analysisId: Types.ObjectId, submissions: readonly SnapshotInput[]): Promise<void> {
  for (let i = 0; i < submissions.length; i += INSERT_BATCH) {
    const docs = submissions.slice(i, i + INSERT_BATCH).map(({ externalId, userRef, problemRef, language, source }) => {
      const { buffer, encoding } = encodeSource(source);
      return { analysisId, externalId, userRef, problemRef, language, source: buffer, sourceEncoding: encoding };
    });
    // lean: callers have validated these already, so skip building a Mongoose document for each.
    await SubmissionSnapshot.insertMany(docs, { lean: true });
  }
}
