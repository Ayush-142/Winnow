import { NextResponse, type NextRequest } from 'next/server';
import { checkBasicAuth } from './lib/basicAuth';

/**
 * HTTP Basic Auth in front of everything this server sends. The pages fetch
 * with the server's own API key, so without this anyone who can reach the UI
 * can read every submission. Deliberately no `matcher`: a route added later
 * is protected by default.
 */
export async function middleware(request: NextRequest): Promise<NextResponse> {
  const result = await checkBasicAuth(request.headers.get('authorization'), {
    username: process.env.NAKALCHI_WEB_USERNAME,
    password: process.env.NAKALCHI_WEB_PASSWORD,
    production: process.env.NODE_ENV === 'production',
  });

  if (result === 'allowed') return NextResponse.next();
  if (result === 'misconfigured') {
    console.error('NAKALCHI_WEB_USERNAME and NAKALCHI_WEB_PASSWORD must both be set; refusing all requests.');
    return new NextResponse('Service unavailable: login is not configured.', { status: 503 });
  }
  return new NextResponse('Authentication required.', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="Nakalchi", charset="UTF-8"' },
  });
}
