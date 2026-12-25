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

/** Refuse a token with less than this much remaining life; a managed run is
 * bounded by plan.timeout (<= 30 min), so the margin only needs to cover it. */
const EXPIRY_MARGIN_MS = 10 * 60 * 1000;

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

/** Resolve live SDK credentials. Refreshes the CLI-stored token at most once
 * per call and persists the replacement so the CLI and SDK stay aligned. */
export async function resolveCredentials(cwd: string): Promise<VercelCredentials> {
  const scope = readProjectScope(cwd);
  const auth = getAuth();
  if (!auth?.token) throw Error('Vercel credentials unavailable; run `vercel login`');
  let { token, refreshToken } = auth;
  const expiresAt = auth.expiresAt?.getTime();
  if (expiresAt !== undefined && expiresAt <= Date.now() + EXPIRY_MARGIN_MS) {
    if (!refreshToken) throw Error('Vercel token expired; run `vercel login`');
    const oauth = await OAuth();
    const tokens = await oauth.refreshToken(refreshToken);
    updateAuthConfig({
      token: tokens.access_token,
      expiresAt: new Date(Date.now() + tokens.expires_in * 1000),
      refreshToken: tokens.refresh_token ?? refreshToken,
    });
    token = tokens.access_token;
  }
  return { token, ...scope };
}