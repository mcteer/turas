/**
 * Credential resolution for the protected operator host (feature 003).
 *
 * The host runs on the owner's machine where the Vercel CLI is already
 * authenticated. The SDK does not read the CLI store implicitly, so the host
 * resolves credentials explicitly:
 *   1. team/project scope from the repository's linked `.vercel/project.json`;
 *   2. the CLI's stored token from the SDK auth module (XDG `com.vercel.cli`
 *      store), refreshed through the CLI's OAuth refresh token when the stored
 *      token is within the safety margin of expiry.
 *
 * The token is never logged, written to the repository, or placed in the
 * environment; it is passed directly to SDK calls. No secret is generated:
 * an unauthenticated or expired-past-refresh host must run `vercel login`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAuth, OAuth, updateAuthConfig } from '@vercel/sandbox/dist/auth/index.js';

export type VercelCredentials = { token: string; teamId: string; projectId: string };

/** The CLI-store auth shape the SDK exposes (see @vercel/sandbox auth/file). */
type CliAuth = { token?: string; refreshToken?: string; expiresAt?: Date };

/** Runtime shape of the SDK TokenSet at the trust boundary: fields stay
 * unknown until validated, because the response is persisted to the shared
 * CLI store. */
export type TokenResponse = {
  access_token?: unknown;
  expires_in?: unknown;
  refresh_token?: unknown;
};

/** The slice of the SDK auth surface used here. Injectable so tests can drive
 * the refresh path without the live CLI store; the default binds the SDK. */
export type AuthPorts = {
  getAuth: () => CliAuth | null | undefined;
  oauthRefresh: (refreshToken: string) => Promise<TokenResponse>;
  updateAuthConfig: (config: { token: string; expiresAt: Date; refreshToken: string }) => void;
};

const sdkAuthPorts: AuthPorts = {
  getAuth,
  oauthRefresh: async (refreshToken: string) => (await OAuth()).refreshToken(refreshToken),
  updateAuthConfig,
};

/** Refuse a token with less than this much remaining life. A managed run is
 * bounded by plan.timeout (<= 30 min, see ops/review/ci.ts) and cleanup calls
 * (deny/stop/delete) reuse this same credential, so the margin must cover the
 * full run plus headroom — a 10-minute margin let tokens expire mid-run
 * (R183 finding #19). */
const EXPIRY_MARGIN_MS = 35 * 60 * 1000;

const UNAVAILABLE = 'Vercel credentials unavailable; run `vercel login`';
const REFRESH_FAILED = 'Vercel token refresh failed; run `vercel login`';

function isToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The SDK transforms numeric timestamps into Dates, including Invalid Date
 * for out-of-range values. Never treat an invalid expiry as non-expiring. */
function readAuth(ports: AuthPorts) {
  let auth: ReturnType<AuthPorts['getAuth']>;
  try {
    auth = ports.getAuth();
  } catch {
    throw Error(UNAVAILABLE);
  }
  const expiry = auth?.expiresAt;
  if (expiry !== undefined && (!(expiry instanceof Date) || !Number.isFinite(expiry.getTime())))
    throw Error(UNAVAILABLE);
  return auth;
}

/** Validate a refresh response at the trust boundary BEFORE it is persisted
 * to the shared CLI store: a malformed token must fail this call, not
 * silently corrupt the stored credentials (R183 finding #20). Field names are
 * reported, never values — the response carries secrets. */
function validateTokenResponse(response: TokenResponse, fallbackRefreshToken: string) {
  const {
    access_token: token,
    expires_in: expiresIn,
    refresh_token: refreshToken,
  } = response ?? {};
  if (!isToken(token)) throw Error('Vercel token refresh response invalid: access_token missing');
  const now = Date.now();
  const expiresAt = new Date(typeof expiresIn === 'number' ? now + expiresIn * 1000 : NaN);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now + EXPIRY_MARGIN_MS)
    throw Error('Vercel token refresh response invalid: expires_in invalid or too short');
  if (refreshToken !== undefined && !isToken(refreshToken))
    throw Error('Vercel token refresh response invalid: refresh_token malformed');
  return { token, expiresAt, refreshToken: refreshToken ?? fallbackRefreshToken };
}

export function readProjectScope(cwd: string) {
  const path = join(cwd, '.vercel', 'project.json');
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw Error(`Vercel project scope unavailable: ${path}`);
  }
  const { projectId, orgId, projectName } = (value ?? {}) as Record<string, unknown>;
  if (
    typeof projectId !== 'string' ||
    !/^prj_[\w-]{1,128}$/.test(projectId) ||
    typeof orgId !== 'string' ||
    !/^team_[\w-]{1,128}$/.test(orgId) ||
    typeof projectName !== 'string' ||
    !projectName
  )
    throw Error('Vercel project scope invalid; run `vercel link`');
  return { teamId: orgId, projectId, projectName };
}

/** Resolve live SDK credentials. Refreshes the CLI-stored token when it is
 * within the safety margin of expiry and persists the replacement so the CLI
 * and SDK stay aligned. The CLI store is shared with interactive `vercel`
 * usage and refresh tokens may rotate on use, so a failed refresh re-reads the
 * store once and retries at most once against a concurrently rotated token
 * (R183 finding #21); it never loops. */
export async function resolveCredentials(
  cwd: string,
  ports: AuthPorts = sdkAuthPorts,
): Promise<VercelCredentials> {
  const scope = readProjectScope(cwd);
  const auth = readAuth(ports);
  if (!isToken(auth?.token)) throw Error(UNAVAILABLE);
  let { token, refreshToken } = auth;
  const expiresAt = auth.expiresAt?.getTime();
  if (expiresAt !== undefined && expiresAt <= Date.now() + EXPIRY_MARGIN_MS) {
    if (!isToken(refreshToken)) throw Error('Vercel token expired; run `vercel login`');
    let tokens: TokenResponse;
    try {
      tokens = await ports.oauthRefresh(refreshToken);
    } catch {
      // A concurrent refresher may have consumed (and rotated) the token we
      // hold. Re-read the shared store: adopt a peer's healthy replacement,
      // or retry exactly once against a peer-rotated refresh token.
      const current = readAuth(ports);
      const currentExpiry = current?.expiresAt?.getTime();
      if (
        isToken(current?.token) &&
        currentExpiry !== undefined &&
        currentExpiry > Date.now() + EXPIRY_MARGIN_MS
      )
        return { token: current.token, ...scope };
      if (!isToken(current?.refreshToken) || current.refreshToken === refreshToken)
        throw Error(REFRESH_FAILED);
      // If OAuth omits refresh_token, retain the token that actually succeeded.
      refreshToken = current.refreshToken;
      try {
        tokens = await ports.oauthRefresh(refreshToken);
      } catch {
        throw Error(REFRESH_FAILED);
      }
    }
    const validated = validateTokenResponse(tokens, refreshToken);
    try {
      ports.updateAuthConfig(validated);
    } catch {
      throw Error(UNAVAILABLE);
    }
    token = validated.token;
  }
  return { token, ...scope };
}
