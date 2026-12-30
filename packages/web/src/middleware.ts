import { NextResponse, type NextRequest } from 'next/server';
import { checkBasicAuth, loginConfig } from './lib/basicAuth';

/**
 * HTTP Basic Auth in front of everything this server sends. The pages fetch
 * with the server's own API key, so without this anyone who can reach the UI
 * can read every submission. Deliberately no `matcher`: a route added later
 * is protected by default.
 *
 * This makes the browser ask for the login. It is not the only check:
 * lib/api.ts verifies it again before fetching any data.
 */
export async function middleware(request: NextRequest): Promise<NextResponse> {
  const result = await checkBasicAuth(request.headers.get('authorization'), loginConfig());

  if (result === 'allowed') return NextResponse.next();
  if (result === 'misconfigured') {
    console.error('WINNOW_WEB_USERNAME and WINNOW_WEB_PASSWORD must both be set; refusing all requests.');
    return new NextResponse('Service unavailable: login is not configured.', { status: 503 });
  }
  return new NextResponse('Authentication required.', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="Winnow", charset="UTF-8"' },
  });
}
