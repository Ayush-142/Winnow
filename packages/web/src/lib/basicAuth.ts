export type AuthResult = 'allowed' | 'unauthorized' | 'misconfigured';

export interface AuthConfig {
  username: string | undefined;
  password: string | undefined;
  production: boolean;
}

/** The login as configured on the server; the same for the middleware and lib/api.ts. */
export function loginConfig(): AuthConfig {
  return {
    username: process.env.WINNOW_WEB_USERNAME,
    password: process.env.WINNOW_WEB_PASSWORD,
    production: process.env.NODE_ENV === 'production',
  };
}

/**
 * Compares SHA-256 digests without exiting early, so the time taken reveals
 * neither the length of the secret nor how much of it matched. Middleware
 * runs in Next's edge runtime, which has no crypto.timingSafeEqual.
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i]! ^ y[i]!;
  return difference === 0;
}

function parseHeader(header: string | null): { username: string; password: string } | undefined {
  const encoded = /^Basic +([A-Za-z0-9+/]+=*)$/i.exec(header ?? '')?.[1];
  if (encoded === undefined) return undefined;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
  const colon = decoded.indexOf(':');
  return colon < 0 ? undefined : { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

export async function checkBasicAuth(header: string | null, config: AuthConfig): Promise<AuthResult> {
  const { username, password, production } = config;
  if (!username || !password) {
    // Open only for local development with neither variable set; a half-finished setup is refused everywhere.
    return production || username || password ? 'misconfigured' : 'allowed';
  }
  const given = parseHeader(header);
  if (!given) return 'unauthorized';
  const [usernameOk, passwordOk] = await Promise.all([
    constantTimeEqual(given.username, username),
    constantTimeEqual(given.password, password),
  ]);
  return usernameOk && passwordOk ? 'allowed' : 'unauthorized';
}
