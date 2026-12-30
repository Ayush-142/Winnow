import { createHmac } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { HydratedDocument } from 'mongoose';
import { env } from '../../src/config/env.js';
import type { AnalysisDoc } from '../../src/models/Analysis.js';
import { deliverWebhook } from '../../src/webhooks/notify.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

// CodeArena still verifies the old header; drop it only once CodeArena reads the new one.
it.each(['X-Winnow-Signature', 'X-Nakalchi-Signature'])('signs the webhook body in %s', async (header) => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const webhook = { url: 'http://receiver.invalid', attempts: 0, delivered: false };

  await deliverWebhook({ _id: 'a1', status: 'failed', webhook, save: vi.fn() } as unknown as HydratedDocument<AnalysisDoc>);

  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const expected = createHmac('sha256', env.WEBHOOK_SECRET).update(init.body as string).digest('hex');
  expect(new Headers(init.headers).get(header)).toBe(expected);
});
