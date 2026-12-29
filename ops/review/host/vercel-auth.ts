import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Nonsecret scope only. Authentication stays inside the installed Vercel CLI. */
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
