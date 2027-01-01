import { createHash, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { checkRateLimit } from '@vercel/firewall';
import { createRemoteJWKSet, type JWTPayload, jwtVerify, SignJWT } from 'jose';

const derive = promisify(pbkdf2);
const id = (name: string) => createHash('sha256').update(name).digest('hex');
const key = (password: string, salt: string) =>
  derive(password, Buffer.from(salt, 'hex'), 600_000, 32, 'sha256');
type Account = { name: string; password: string };

// Vercel supplies x-real-ip. Never let a request choose the SDK destination
// or forward its cookies. Missing rules can return rateLimited=false with an
// error, and the SDK skips enforcement in development.
export async function passwordLimit(headers: Headers): Promise<200 | 429 | 503> {
  const ip = headers.get('x-real-ip');
  if (process.env.NODE_ENV !== 'production' || !ip || !isIP(ip)) return 503;
  try {
    const result = await checkRateLimit('turas-password', {
      headers: { host: 'www.turas.dev', 'x-real-ip': ip },
      rateLimitKey: ip,
      timeout: 2000,
    });
    if (result.error !== undefined) return 503;
    return result.rateLimited === false ? 200 : 429;
  } catch {
    return 503;
  }
}

// Temporary build-site gate only. No account maps to a domain principal.
export async function provision(accounts: Account[]) {
  if (accounts.length !== 3 || new Set(accounts.map((a) => a.name)).size !== 3)
    throw Error('Three distinct accounts required');
  return (
    await Promise.all(
      accounts.map(async ({ name, password }) => {
        if (
          !name ||
          !password ||
          name.includes(':') ||
          [...(name + password)].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
          Buffer.byteLength(name + ':' + password) > 1024
        )
          throw Error('Invalid build account');
        const salt = randomBytes(16).toString('hex');
        return [id(name), salt, (await key(password, salt)).toString('hex')].join(':');
      }),
    )
  ).join(',');
}

export function localAccounts() {
  return ['ADMIN', 'USER', 'PARTNER'].map((role) => ({
    name: process.env[role + '_USERNAME'] ?? '',
    password: process.env[role + '_PASSWORD'] ?? '',
  }));
}

function accountEntries(config: string | undefined) {
  if (!config || config.length > 512) return null;
  const records = config.split(',');
  if (
    records.length !== 3 ||
    !records.every(
      (row) => row.length === 162 && /^[a-f0-9]{64}:[a-f0-9]{32}:[a-f0-9]{64}$/.test(row),
    )
  )
    return null;
  const entries = records.map((row) => row.split(':'));
  if (new Set(entries.map(([name]) => name)).size !== 3) return null;
  return entries;
}

export async function allowed({ name, password }: Account, config: string | undefined) {
  if (!name || !password || name.includes(':') || Buffer.byteLength(name + ':' + password) > 1024)
    return false;
  const entries = accountEntries(config);
  if (!entries) return false;
  const user = id(name);
  const match = entries.find(([name]) => name === user);
  // Unknown accounts still perform a full derivation.
  const [, salt, digest] = match ?? entries[0];
  const actual = await key(password, salt);
  return timingSafeEqual(actual, Buffer.from(digest, 'hex')) && !!match;
}

export const lifetime = 8 * 60 * 60;
export const cookieName = process.env.VERCEL ? '__Host-turas-session' : 'turas-session';
const issuer = 'turas-build';
const clock = () => Math.floor(Date.now() / 1000);
const configured = (secret: string | undefined): secret is string =>
  !!secret && /^[a-f0-9]{64}$/.test(secret);

// Production only uses the two provisioned secrets. Development sessions
// are process-local and are discarded on restart.
export async function configuration() {
  if (process.env.NODE_ENV === 'development' && !process.env.VERCEL) {
    const local = globalThis as typeof globalThis & {
      turasDevelopment?: Promise<{ bundle: string; secret: string }>;
    };
    local.turasDevelopment ??= provision(localAccounts())
      .then((bundle) => ({
        bundle,
        secret: randomBytes(32).toString('hex'),
      }))
      .catch((error) => {
        delete local.turasDevelopment;
        throw error;
      });
    return local.turasDevelopment;
  }
  return { bundle: process.env.TURAS_BUILD_ACCESS, secret: process.env.TURAS_SESSION_KEY };
}

// A site admission ticket has no domain identity. Rotation of either secret
// invalidates every outstanding ticket.
export async function startSession(
  account: Account,
  bundle: string | undefined,
  secret: string | undefined,
  now = clock(),
) {
  if (!configured(secret) || !bundle || !(await allowed(account, bundle))) return null;
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(now)
    .setIssuer(issuer)
    .setSubject(id(account.name))
    .setAudience(id(bundle))
    .setJti(randomBytes(16).toString('hex'))
    .setExpirationTime(now + lifetime)
    .sign(Buffer.from(secret, 'hex'));
}
// The exchanged CI assertion is restricted to this immutable Preview. It is
// never a build account and cannot resolve a history or customer identity.
const previewKeys = createRemoteJWKSet(new URL('https://oidc.vercel.com/.well-known/jwks'), {
  timeoutDuration: 4000,
});
export function previewClaims(p: JWTPayload, branch: string) {
  return Boolean(
    branch &&
      branch !== 'main' &&
      p.owner_id === 'team_0749UEimtvZX3pzATqdf9gLx' &&
      p.repository_id === 'github:1504831682' &&
      p.ref === 'refs/heads/' + branch &&
      p.task === '//#ci:webkit' &&
      typeof p.invocation_id === 'string' &&
      /^invo1_[a-zA-Z0-9_-]+$/.test(p.invocation_id),
  );
}

export async function previewSession(value: string | undefined, host: string | undefined) {
  const {
    VERCEL,
    VERCEL_ENV,
    VERCEL_PROJECT_ID,
    VERCEL_URL,
    VERCEL_GIT_COMMIT_REF,
    VERCEL_GIT_REPO_ID,
  } = process.env;
  if (
    VERCEL !== '1' ||
    VERCEL_ENV !== 'preview' ||
    VERCEL_PROJECT_ID !== 'prj_QA7qjF0H4M9rwVb4sPJlgsK7IQc0' ||
    VERCEL_GIT_REPO_ID !== '1504831682' ||
    !VERCEL_GIT_COMMIT_REF ||
    !host ||
    host !== VERCEL_URL ||
    !/^turas-[a-z0-9]{9}-turas-6e414af3[.]vercel[.]app$/.test(host) ||
    !value ||
    value.length > 3600
  )
    return false;
  try {
    const audience = 'https://' + host;
    const { payload } = await jwtVerify(value, previewKeys, {
      algorithms: ['RS256'],
      issuer: 'https://oidc.vercel.com/~vercel-ci',
      audience,
      requiredClaims: ['iat', 'exp', 'sub', 'act'],
      maxTokenAge: 900,
    });
    return payload.aud === audience && previewClaims(payload, VERCEL_GIT_COMMIT_REF);
  } catch {
    return false;
  }
}

export async function sessionSubject(
  value: string | undefined,
  bundle: string | undefined,
  secret: string | undefined,
  now = clock(),
) {
  if (process.env.VERCEL_ENV === 'preview') return null;
  if (!value || value.length > 1024 || !bundle || !configured(secret)) return null;
  try {
    const { payload } = await jwtVerify(value, Buffer.from(secret, 'hex'), {
      algorithms: ['HS256'],
      typ: 'JWT',
      issuer,
      audience: id(bundle),
      maxTokenAge: lifetime,
      requiredClaims: ['exp', 'iat', 'jti', 'sub'],
      currentDate: new Date(now * 1000),
    });
    return payload.sub &&
      configured(payload.sub) &&
      bundle.split(',').some((row) => row.startsWith(payload.sub + ':'))
      ? payload.sub
      : null;
  } catch {
    return null;
  }
}

export async function validSession(...args: Parameters<typeof sessionSubject>) {
  return Boolean(await sessionSubject(...args));
}

// Registry order is provisioned separately from sign-in order. No client-supplied role.
export function historyAccount(
  subject: string | null,
  bundle: string | undefined,
  raw = process.env.TURAS_BUILD_HISTORY,
) {
  if (!subject || !raw || raw.length > 1024) return null;
  // Reject partial rotations before exposing any saved conversation or review action.
  const current = accountEntries(bundle);
  if (!current) return null;
  try {
    const entries = JSON.parse(raw);
    if (
      !Array.isArray(entries) ||
      entries.length !== 3 ||
      !entries.every(
        (e) =>
          typeof e?.subject === 'string' &&
          configured(e.subject) &&
          current.some(([id]) => id === e.subject) &&
          typeof e.password === 'string' &&
          configured(e.password),
      ) ||
      new Set(entries.map((e) => e.subject)).size !== 3 ||
      new Set(entries.map((e) => e.password)).size !== 3
    )
      return null;
    const index = entries.findIndex((e) => e.subject === subject);
    if (index < 0) return null;
    return {
      user: ['turas_build_reviewer', 'turas_build_member1', 'turas_build_member2'][index],
      password: entries[index].password as string,
      reviewer: index === 0,
    };
  } catch {
    return null;
  }
}

// Reject a stale tab after another account signs in using the same browser.
// This public fingerprint cannot authenticate a request without the signed cookie.
export const sessionBinding = (ticket: string) => id('chat:' + ticket);
