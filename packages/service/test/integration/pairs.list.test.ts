/** GET /analyses/:id/pairs: filtering, ordering and cursor pagination, against directly inserted pairs. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestHarness, clearDatabase, type TestHarness } from './testHarness.js';
import { Pair } from '../../src/models/Pair.js';

interface PairRow {
  id: string;
  simAtoB: number;
  simBtoA: number;
}

describe('GET /analyses/:id/pairs', () => {
  let harness: TestHarness;
  const analysisId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    harness = await startTestHarness();
  });
  afterEach(async () => {
    await clearDatabase();
  });
  afterAll(async () => {
    await harness.teardown();
  });

  function pairDoc(simAtoB: number, simBtoA: number) {
    const side = (userRef: string) => ({ snapshotId: new mongoose.Types.ObjectId(), userRef });
    return {
      analysisId,
      problemRef: 'p1',
      a: side('u1'),
      b: side('u2'),
      simAtoB,
      simBtoA,
      sharedFingerprints: 10,
      longestRegionTokens: 30,
      flagged: Math.max(simAtoB, simBtoA) >= 0.35,
      regions: [],
    };
  }

  /** Follows nextCursor to the end and returns every page. */
  async function fetchAllPages(query: Record<string, string | number>): Promise<PairRow[][]> {
    const pages: PairRow[][] = [];
    let cursor: string | null = null;
    do {
      const res = await request(harness.app)
        .get(`/api/v1/analyses/${analysisId.toString()}/pairs`)
        .set('X-Api-Key', 'test-api-key')
        .query(cursor === null ? query : { ...query, cursor })
        .expect(200);
      pages.push(res.body.pairs as PairRow[]);
      cursor = res.body.nextCursor as string | null;
    } while (cursor !== null && pages.length < 50);
    return pages;
  }

  it('applies minSim on every page, not just the first', async () => {
    // 10 pairs at or above 0.5 (with ties), 10 below.
    const above = [0.9, 0.9, 0.9, 0.8, 0.8, 0.7, 0.6, 0.6, 0.5, 0.5];
    const below = above.map((s) => s - 0.45);
    await Pair.insertMany([...above, ...below].map((s) => pairDoc(s, s)));

    const pages = await fetchAllPages({ minSim: 0.5, limit: 3 });

    expect(pages.map((p) => p.length)).toEqual([3, 3, 3, 1]);
    expect(pages.flat().map((p) => p.simAtoB)).toEqual(above);
    expect(new Set(pages.flat().map((p) => p.id)).size).toBe(10);
  });
});
