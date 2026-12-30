/** GET /analyses/:id/pairs: filtering, ordering and cursor pagination, against directly inserted pairs. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { startTestHarness, clearDatabase, type TestHarness } from './testHarness.js';
import { Pair } from '../../src/models/Pair.js';
import { Analysis } from '../../src/models/Analysis.js';
import { deliverWebhook } from '../../src/webhooks/notify.js';
import { backfillMaxSim } from '../../src/scripts/backfillMaxSim.js';

interface PairRow {
  id: string;
  simAtoB: number;
  simBtoA: number;
  maxSim: number;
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
      maxSim: Math.max(simAtoB, simBtoA),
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

  /** Inserts pairs the way they were stored before maxSim existed. */
  async function insertWithoutMaxSim(docs: ReturnType<typeof pairDoc>[]): Promise<void> {
    await Pair.collection.insertMany(
      docs.map((doc) => {
        const old: Partial<typeof doc> = { ...doc };
        delete old.maxSim;
        return old;
      }),
    );
  }

  const sims = (pages: PairRow[][]): number[][] => pages.flat().map((p) => [p.simAtoB, p.simBtoA]);

  it('ranks by the higher of the two directions, so a 0.1/1.0 pair comes first', async () => {
    await Pair.insertMany([pairDoc(0.6, 0.6), pairDoc(0.1, 1.0), pairDoc(0.7, 0.2), pairDoc(0.3, 0.3)]);

    const pages = await fetchAllPages({ limit: 1 });

    expect(sims(pages)).toEqual([[0.1, 1.0], [0.7, 0.2], [0.6, 0.6], [0.3, 0.3]]);
    expect(pages[0]![0]!.maxSim).toBe(1);
  });

  it('still lists every pair, with a computed maxSim, when some documents predate the field', async () => {
    await Pair.insertMany([pairDoc(0.4, 0.5), pairDoc(0.5, 0.5)]);
    await insertWithoutMaxSim([pairDoc(0.1, 1.0), pairDoc(0.6, 0.6), pairDoc(0.2, 0.3)]);

    const pages = await fetchAllPages({ limit: 1 });

    expect(new Set(pages.flat().map((p) => p.id)).size).toBe(5);
    expect(pages.flat().every((p) => p.maxSim === Math.max(p.simAtoB, p.simBtoA))).toBe(true);
  });

  it.each(['with maxSim', 'without maxSim'])('reports 1.0 as the webhook topSimilarity (documents %s)', async (kind) => {
    const docs = [pairDoc(0.6, 0.6), pairDoc(0.1, 1.0)];
    await (kind === 'with maxSim' ? Pair.insertMany(docs) : insertWithoutMaxSim(docs));
    const analysis = await Analysis.create({
      _id: analysisId,
      source: 'api',
      params: { k: 17, w: 4, basecodeMaxFreq: 0.5, flagThreshold: 0.35 },
      status: 'completed',
      webhook: { url: 'http://receiver.invalid', attempts: 0, delivered: false },
    });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await deliverWebhook(analysis);
    } finally {
      vi.unstubAllGlobals();
    }
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ topSimilarity: 1 });
  });

  it('the backfill fills in missing maxSim values, and changes nothing the second time', async () => {
    await Pair.insertMany([pairDoc(0.5, 0.4)]);
    await insertWithoutMaxSim([pairDoc(0.1, 1.0), pairDoc(0.6, 0.2)]);

    expect(await backfillMaxSim()).toBe(2);
    const docs = await Pair.find().lean();
    expect(docs.map((d) => d.maxSim).sort()).toEqual([0.5, 0.6, 1]);
    expect(await backfillMaxSim()).toBe(0);
  });
});
