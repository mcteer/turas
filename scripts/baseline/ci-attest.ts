import { execFileSync } from 'node:child_process';
import { fingerprint } from './evidence.ts';

const endpoint = 'https://turas-evidence-issuer.vercel.app/api/attest';

/** Route receipt delivery using the CI token's ref claim. This local decode
 * grants no authority: the issuer verifies the signature and exact ref, and
 * independently denies release without a current managed PR. */
export function requiresManagedReceipt(token: string): boolean {
  if (typeof token !== 'string' || token.length > 16_384) throw Error('CI identity unavailable');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part)))
    throw Error('CI identity unavailable');
  let ref: unknown;
  try {
    const payload = Buffer.from(parts[1], 'base64url');
    if (payload.toString('base64url') !== parts[1]) throw Error('Invalid encoding');
    ref = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(payload))?.ref;
  } catch {
    throw Error('CI identity unavailable');
  }
  if (typeof ref !== 'string' || !/^refs\/heads\/[A-Za-z0-9._/-]{1,160}$/.test(ref))
    throw Error('CI identity unavailable');
  if (!ref.startsWith('refs/heads/ci/managed/')) return false;
  if (!/^refs\/heads\/ci\/managed\/[a-f0-9]{64}$/.test(ref)) throw Error('CI identity unavailable');
  return true;
}

/** Deliver only a pending receipt from the last native task. The issuer still
 * requires the Vercel-owned GitHub status and independent release evidence. */
export async function sendCiAttestation(
  token: string,
  commitSha: string,
  projection: string,
  send: typeof fetch = fetch,
): Promise<void> {
  if (
    !token ||
    token.length > 16_384 ||
    /\s/.test(token) ||
    !/^[a-f0-9]{40}$/.test(commitSha) ||
    !fingerprint(projection)
  )
    throw Error('CI attestation inputs unavailable');
  const body = JSON.stringify({ version: 1, commitSha, projection });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await send(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body,
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 202 && !response.headers.has('location')) return;
      if (response.status !== 503) break;
    } catch {
      // A transient transport failure is safe to retry because the issuer
      // stores the same signed token under an idempotent content address.
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
  throw Error('CI attestation unavailable');
}

export async function attestCurrentRun(projection: string) {
  const token = process.env.VERCEL_OIDC_TOKEN ?? '';
  if (!requiresManagedReceipt(token)) return;
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 128,
  }).trim();
  await sendCiAttestation(token, sha, projection);
}
