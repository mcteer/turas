import { NextResponse } from 'next/server';
import {
  configuration,
  cookieName,
  lifetime,
  passwordLimit,
  previewSession,
  startSession,
} from '../../access';

const noStore = { 'Cache-Control': 'private, no-store' };
function finish(location: string, local: boolean, ticket?: string) {
  const response = new NextResponse(null, {
    status: 303,
    headers: { ...noStore, Location: location },
  });
  response.cookies.set(cookieName, ticket ?? '', {
    httpOnly: true,
    secure: !local,
    sameSite: 'lax',
    path: '/',
    maxAge: ticket ? (process.env.VERCEL_ENV === 'preview' ? 300 : lifetime) : 0,
  });
  return response;
}

// Vercel Firewall enforces 10 POST /session requests per IP per 60 seconds
// before dispatch to any function. Verify the live project rule at release
// (docs/baseline/runbook.md). These counters only bound work on this instance.
const attempts: number[] = [];
let active = 0;

// Only the native same-origin form is accepted. Bound the body before parsing.
export async function POST(request: Request) {
  const reject = (status: number) => new Response(null, { status, headers: noStore });
  // Keep the accepted form destination aligned with the exact edge rule.
  const url = new URL(request.url);
  if (url.pathname !== '/session' || url.search) return reject(400);
  const host = request.headers.get('host');
  const local = !process.env.VERCEL && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host ?? '');
  if (!host || request.headers.get('origin') !== (local ? 'http://' : 'https://') + host)
    return reject(403);
  if (request.headers.get('content-type') !== 'application/x-www-form-urlencoded' || !request.body)
    return reject(400);
  const reader = request.body.getReader();
  const body = Buffer.alloc(4096);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > body.length) return reject(413);
      body.set(value, size);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const form = new URLSearchParams(body.toString('utf8', 0, size));
  if (form.size === 1 && form.get('action') === 'logout') return finish('/login', local);
  if (!local && form.size === 1 && form.has('assertion')) {
    const assertion = form.get('assertion') ?? '';
    return (await previewSession(assertion, host)) ? finish('/', false, assertion) : reject(403);
  }
  if (form.size !== 2 || !form.has('username') || !form.has('password')) return reject(400);
  // Only accept password work on loopback or the Production project whose
  // shared rate limit is checked by ops/review/sign-in-firewall.py before release.
  if (
    !local &&
    (process.env.VERCEL !== '1' ||
      process.env.VERCEL_ENV !== 'production' ||
      process.env.VERCEL_PROJECT_ID !== 'prj_QA7qjF0H4M9rwVb4sPJlgsK7IQc0')
  )
    return reject(403);
  if (!local) {
    const status = await passwordLimit(request.headers);
    if (status !== 200) return reject(status);
  }
  const now = Date.now();
  while (attempts.length && attempts[0] <= now - 60000) attempts.shift();
  if (active >= 4 || attempts.length >= 30) return reject(429);
  attempts.push(now);
  active++;
  try {
    const { bundle, secret } = await configuration();
    const ticket = await startSession(
      { name: form.get('username') ?? '', password: form.get('password') ?? '' },
      bundle,
      secret,
    );
    return ticket ? finish('/', local, ticket) : finish('/login?error=1', local);
  } finally {
    active--;
  }
}
