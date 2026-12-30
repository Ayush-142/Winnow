/** Outbound calls to a peer that accepts the connection and then goes silent. */
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HydratedDocument } from 'mongoose';
import { env } from '../../src/config/env.js';
import { fetchContestSubmissions } from '../../src/integrations/codearena.js';
import type { AnalysisDoc } from '../../src/models/Analysis.js';
import { deliverWebhook } from '../../src/webhooks/notify.js';

describe('outbound request timeouts', () => {
  let server: Server;
  let requests: number;
  let timeouts: number[];
  const originalBaseUrl = env.CODEARENA_BASE_URL;

  /** Handles each request with the next handler; the last one repeats. */
  async function serve(...handlers: RequestListener[]): Promise<string> {
    server = createServer((req, res) => {
      const handler = handlers[Math.min(requests, handlers.length - 1)]!;
      requests++;
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const silent: RequestListener = () => {};
  const stalledBody: RequestListener = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"submissions":[');
  };
  const page: RequestListener = (_req, res) => {
    res.end(JSON.stringify({ submissions: [], nextCursor: null }));
  };

  beforeEach(() => {
    requests = 0;
    timeouts = [];
    // Records the requested timeout. Only the first request, which gets no answer,
    // is cut short: the retry must have time to succeed on a busy machine.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      timeouts.push(ms);
      return realTimeout(timeouts.length === 1 ? 500 : ms);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    env.CODEARENA_BASE_URL = originalBaseUrl;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it.each([
    ['never responds', silent],
    ['stalls in the middle of the body', stalledBody],
  ])('CodeArena page fetch: retries after 10s when the server %s', async (_, handler) => {
    env.CODEARENA_BASE_URL = await serve(handler, page);

    const pages: unknown[] = [];
    for await (const page of fetchContestSubmissions('c1', ['p1'])) pages.push(page);
    expect(pages).toEqual([[]]);

    expect(requests).toBe(2);
    expect(timeouts).toEqual([10_000, 10_000]);
  });

  it('webhook: retries after 10s when the receiver never responds', async () => {
    const url = await serve(silent, (_req, res) => res.end());
    const webhook = { url, attempts: 0, delivered: false };
    const analysis = { _id: 'a1', status: 'failed', webhook, save: vi.fn() };

    await deliverWebhook(analysis as unknown as HydratedDocument<AnalysisDoc>);

    expect(webhook).toMatchObject({ attempts: 2, delivered: true, lastStatus: 200 });
    expect(timeouts).toEqual([10_000, 10_000]);
  });
});
