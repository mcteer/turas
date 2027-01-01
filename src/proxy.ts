import { type NextRequest, NextResponse } from 'next/server';

import { cookieName } from './access';

// Redirect anonymous page requests before rendering. The page validates the
// signature and expiry independently, even if a future route omits this matcher.
export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname !== '/login' && !request.cookies.has(cookieName)) {
    return new NextResponse(null, {
      status: 303,
      headers: {
        Location: new URL('/login', request.url).href,
        'Cache-Control': 'private, no-store',
      },
    });
  }
  const nonce = btoa(crypto.randomUUID());
  const policy = `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
export const config = {
  matcher: [
    '/login',
    '/',
    '/current-engagements',
    '/engagement-details',
    '/customer-profiles',
    '/customer-profile-details',
  ],
};
