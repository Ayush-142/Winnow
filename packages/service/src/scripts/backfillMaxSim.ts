/**
 * One-off: sets maxSim on pairs stored before the field existed. Only touches
 * documents that lack it, so it is safe to re-run or to interrupt.
 *
 * Usage: node packages/service/dist/scripts/backfillMaxSim.js
 */
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { Pair } from '../models/Pair.js';

/** Returns the number of documents updated. */
export async function backfillMaxSim(): Promise<number> {
  const result = await Pair.collection.updateMany({ maxSim: { $exists: false } }, [
    { $set: { maxSim: { $max: ['$simAtoB', '$simBtoA'] } } },
  ]);
  return result.modifiedCount;
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  await mongoose.connect(env.MONGO_URI);
  try {
    logger.info({ updated: await backfillMaxSim() }, 'maxSim backfill finished');
  } finally {
    await mongoose.connection.close();
  }
}
