import { execFileSync } from 'node:child_process';
import { fingerprint } from './evidence.ts';

const endpoint = 'https://turas-evidence-issuer.vercel.app/api/attest';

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
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 128,
  }).trim();
  await sendCiAttestation(process.env.VERCEL_OIDC_TOKEN ?? '', sha, projection);
}
