/** An analysis must reach a final status and send its webhook even if workers keep dying on it. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { UnrecoverableError, Worker, type Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { Analysis } from '../../src/models/Analysis.js';
import { startAnalysisWorker } from '../../src/queue/analysisWorker.js';
import { ANALYZE_QUEUE_NAME, createAnalyzeQueue, createRedisConnection, enqueueAnalysis, type AnalyzeJobData } from '../../src/queue/queues.js';
import { waitForAnalysisStatus } from './testHarness.js';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const MINUTE = 60_000;

let mongoServer: MongoMemoryServer;
let redis: Redis;
let queue: Queue<AnalyzeJobData>;
/** Stands in for CodeArena: accepts the worker's request and never answers, so the job stays in progress. */
let silent: Server;
let receiver: Server;
let webhooks: Record<string, unknown>[];
const cleanups: (() => Promise<unknown>)[] = [];

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const urlOf = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  redis = createRedisConnection();
  queue = createAnalyzeQueue(redis);
  silent = createServer(() => {});
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      webhooks.push(JSON.parse(body) as Record<string, unknown>);
      res.end();
    });
  });
  await Promise.all([listen(silent), listen(receiver), queue.waitUntilReady()]);
});
beforeEach(() => {
  webhooks = [];
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await Analysis.deleteMany({});
});
afterAll(async () => {
  silent.closeAllConnections();
  receiver.closeAllConnections();
  await queue.close();
  redis.disconnect();
  await mongoose.disconnect();
  await mongoServer.stop();
});

const createAnalysis = (fields: Record<string, unknown> = {}, webhook: Record<string, unknown> = {}) =>
  Analysis.create({
    source: 'codearena',
    contestRef: { contestId: 'c1', problemIds: ['p1'] },
    params: { k: 17, w: 4, basecodeMaxFreq: 0.5, flagThreshold: 0.35 },
    webhook: { url: urlOf(receiver), attempts: 0, delivered: false, ...webhook },
    ...fields,
  });

function startWorkerProcess(): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', fixture('worker.ts')], {
    env: {
      ...process.env,
      TSX_TSCONFIG_PATH: fixture('tsconfig.json'),
      MONGO_URI: mongoServer.getUri(),
      QUEUE_PREFIX: env.QUEUE_PREFIX,
      CODEARENA_BASE_URL: urlOf(silent),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null && child.kill('SIGKILL')) await once(child, 'exit');
  });
  return child;
}

function startWorker(): void {
  const worker = startAnalysisWorker();
  cleanups.push(() => worker.close());
}

async function waitForWebhook(analysisId: string): Promise<Record<string, unknown>> {
  await expect.poll(() => webhooks.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await Analysis.findById(analysisId))!.webhook!.delivered, { timeout: 5_000 }).toBe(true);
  expect(webhooks).toHaveLength(1);
  return webhooks[0]!;
}

it('fails an analysis whose worker is SIGKILLed every time, and sends the webhook', { timeout: MINUTE }, async () => {
  const id = String((await createAnalysis())._id);
  await enqueueAnalysis(queue, id);

  // BullMQ allows one stall; the second marks the job, and the next worker to pick it up fails it.
  for (let kill = 1; kill <= 2; kill++) {
    const inProgress = once(silent, 'request');
    const child = startWorkerProcess();
    await inProgress;
    expect((await Analysis.findById(id))!.status).toBe('running');
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
  startWorkerProcess();

  const analysis = await waitForAnalysisStatus(id, ['failed', 'completed'], 20_000);
  expect(analysis.status).toBe('failed');
  expect(analysis.error).toMatch(/worker .*(killed|stopped).* repeatedly/);
  expect(analysis.completedAt).toBeTruthy();
  expect(await waitForWebhook(id)).toEqual({ analysisId: id, status: 'failed', error: analysis.error });
});

it('catches up when the worker died after BullMQ recorded the failure but before the analysis was updated', async () => {
  const id = String((await createAnalysis({ status: 'running' }))._id);
  await enqueueAnalysis(queue, id);
  // Fails the job without our 'failed' handler ever running.
  const dying = new Worker(ANALYZE_QUEUE_NAME, () => Promise.reject(new UnrecoverableError('corpus too large')), {
    connection: createRedisConnection(),
    prefix: env.QUEUE_PREFIX,
  });
  await once(dying, 'failed');
  await dying.close();
  expect((await Analysis.findById(id))!.status).toBe('running');

  startWorker();
  expect((await waitForAnalysisStatus(id, ['failed'], 5_000)).error).toBe('corpus too large');
  expect(await waitForWebhook(id)).toEqual({ analysisId: id, status: 'failed', error: 'corpus too large' });
});

it('sends a webhook that a dying worker left unsent', async () => {
  const finished = { status: 'failed', error: 'x', completedAt: new Date(Date.now() - 5 * MINUTE) };
  const id = String((await createAnalysis(finished, { attempts: 1 }))._id);
  startWorker();
  expect(await waitForWebhook(id)).toMatchObject({ analysisId: id });
});

it('leaves alone what is still in progress, was given up on, or is long past', async () => {
  const ago = (ms: number) => new Date(Date.now() - ms);
  const waiting = await createAnalysis({ status: 'running' }); // no failed job
  await createAnalysis({ status: 'failed', completedAt: ago(5 * MINUTE) }, { attempts: 3 });
  await createAnalysis({ status: 'failed', completedAt: ago(48 * 60 * MINUTE) });
  await createAnalysis({ status: 'completed', completedAt: ago(1000) }); // may still be being delivered
  // The sweep handles this one after the others would have been.
  const last = await createAnalysis({ status: 'failed', completedAt: ago(3 * MINUTE) });

  startWorker();
  expect(await waitForWebhook(String(last._id))).toMatchObject({ analysisId: String(last._id) });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(webhooks).toHaveLength(1);
  expect((await Analysis.findById(waiting._id))!.status).toBe('running');
});
