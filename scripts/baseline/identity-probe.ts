import { execFileSync } from 'node:child_process';
import { decodeJwt } from 'jose';

// Diagnostic comparison only. Decoding a claim grants no authority.
let match = false;
let result = 'NO_IDENTITY';
try {
  const sha = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], {
    env: { NODE_ENV: 'production', PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const claims = decodeJwt(process.env.VERCEL_OIDC_TOKEN ?? '');
  result = 'NO_INVOCATION';
  const raw = claims.invocation_id;
  const id = typeof raw === 'string' ? raw.replace(/^invo1_/, '') : undefined;
  if (/^[0-9a-f]{40}$/.test(sha) && typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)) {
    result = 'NO_STATUS_READ';
    const response = await fetch(
      `https://api.github.com/repos/mcteer/turas/commits/${sha}/statuses`,
      {
        headers: { 'User-Agent': 'turas-ci-identity' },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      },
    );
    if (response.ok) {
      const rows = await response.json();
      const status = rows.find((row: { context: string }) => row.context === 'Vercel CI');
      result = !status
        ? 'NO_CI_STATUS'
        : status.creator?.id !== 35613825
          ? 'WRONG_SOURCE'
          : status.target_url !== `https://vercel.com/turas-6e414af3/~/ci/${id}`
            ? raw === id
              ? 'NO_PREFIX_MISMATCH'
              : 'PREFIX_MISMATCH'
            : status.state !== 'pending'
              ? 'MATCH_INACTIVE'
              : 'MATCH_REPOSITORY_MISMATCH';
      match =
        claims.repository_id === 'github:1504831682' &&
        status?.creator?.id === 35613825 &&
        status.state === 'pending' &&
        status.target_url === `https://vercel.com/turas-6e414af3/~/ci/${id}`;
    }
  }
} catch {
  match = false;
}
console.log(match ? 'IDENTITY_MATCH' : 'IDENTITY_' + result);
process.exitCode = match ? 0 : 1;
