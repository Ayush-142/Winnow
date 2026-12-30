import { gzipSync, gunzipSync } from 'node:zlib';
import type { mongo } from 'mongoose';

/** ARCHITECTURE.md §4.1: "gzip if > 64KB (utility in service)". */
export const GZIP_THRESHOLD_BYTES = 64 * 1024;

export type SourceEncoding = 'utf8' | 'gzip';

export function encodeSource(source: string): { buffer: Buffer; encoding: SourceEncoding } {
  const raw = Buffer.from(source, 'utf8');
  if (raw.byteLength > GZIP_THRESHOLD_BYTES) {
    return { buffer: gzipSync(raw), encoding: 'gzip' };
  }
  return { buffer: raw, encoding: 'utf8' };
}

/** Takes a source as read from Mongo: a Buffer on a Mongoose document, the driver's Binary on a lean one. */
export function decodeSource(stored: Buffer | mongo.Binary, encoding: SourceEncoding): string {
  const buffer = Buffer.isBuffer(stored) ? stored : Buffer.from(stored.value());
  return encoding === 'gzip' ? gunzipSync(buffer).toString('utf8') : buffer.toString('utf8');
}
