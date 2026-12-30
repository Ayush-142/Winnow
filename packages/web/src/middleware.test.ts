import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import * as middlewareModule from './middleware';

const basic = (credentials: string): string => `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;

async function visit(path: string, authorization?: string): Promise<Response> {
  const headers = authorization === undefined ? undefined : { authorization };
  return middlewareModule.middleware(new NextRequest(`http://web.internal${path}`, { headers }));
}

/** NextResponse.next() marks a request as passed on to the page. */
const passedThrough = (res: Response): boolean => res.headers.get('x-middleware-next') === '1';

describe('Basic Auth middleware', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NAKALCHI_WEB_USERNAME', 'reviewer');
    vi.stubEnv('NAKALCHI_WEB_PASSWORD', 'pä:ss word');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('runs on every path (no matcher that could leave one out)', () => {
    expect(middlewareModule).not.toHaveProperty('config');
  });

  it.each(['/', '/admin', '/analyses/abc', '/pairs/abc'])('asks for a login on %s', async (path) => {
    const res = await visit(path);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Basic realm=/);
    expect(passedThrough(res)).toBe(false);
  });

  it('accepts the right credentials, including a colon and non-ASCII in the password', async () => {
    expect(passedThrough(await visit('/', basic('reviewer:pä:ss word')))).toBe(true);
  });

  it.each([
    ['wrong password', basic('reviewer:nope')],
    ['wrong username', basic('someone:pä:ss word')],
    ['a prefix of the password', basic('reviewer:pä:ss')],
    ['empty credentials', basic(':')],
    ['no colon', basic('reviewer')],
    ['invalid base64', 'Basic %%%'],
    ['another scheme', 'Bearer abc'],
  ])('rejects %s', async (_, header) => {
    expect((await visit('/', header)).status).toBe(401);
  });

  it.each(['NAKALCHI_WEB_USERNAME', 'NAKALCHI_WEB_PASSWORD'])('refuses everyone in production if %s is missing', async (name) => {
    vi.stubEnv(name, '');
    expect((await visit('/')).status).toBe(503);
    expect((await visit('/', basic('reviewer:pä:ss word'))).status).toBe(503);
    expect((await visit('/', basic(':'))).status).toBe(503);
  });

  it('is open in development only while neither variable is set', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect((await visit('/')).status).toBe(401);
    vi.stubEnv('NAKALCHI_WEB_PASSWORD', '');
    expect((await visit('/')).status).toBe(503);
    vi.stubEnv('NAKALCHI_WEB_USERNAME', '');
    expect(passedThrough(await visit('/'))).toBe(true);
  });
});
