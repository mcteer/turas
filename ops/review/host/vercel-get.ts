import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import type { CiApproval, CiPorts } from '../ci.ts';
import type { ActionPorts } from '../release.ts';

const limit = 4 * 1024 * 1024;
const run = promisify(execFile);

/** Only the installed CLI handles authentication. Do not load project config,
 * environment overrides or token arguments from the candidate checkout. */
async function cli(args: string[], signal: AbortSignal) {
  const { homedir } = userInfo();
  const { stdout } = await run('vercel', args, {
    cwd: homedir,
    env: { HOME: homedir, PATH: process.env.PATH },
    signal,
    timeout: 15000,
    killSignal: 'SIGKILL',
    maxBuffer: limit,
    encoding: 'buffer',
  });
  return stdout;
}

/** The protected reviewer can only GET the approved CI graph and its task logs.
 * `vercel api --include` prints HTTP status and headers even for JSON errors. */
export function vercelGet(
  { teamId, invocationId, attempt }: Pick<CiApproval, 'teamId' | 'invocationId' | 'attempt'>,
  send: typeof cli = cli,
): CiPorts['get'] {
  assert.match(teamId, /^team_[\w-]{1,128}$/);
  assert.match(invocationId, /^[\w-]{1,160}$/);
  assert.ok(Number.isSafeInteger(attempt) && attempt > 0);
  const base = `/v1/vercel-ci/invocations/${invocationId}`;
  const runs = `${base}/attempts/${attempt}/job-definitions/jobd1_Turborepo/runs`;
  const allowed = new Set([
    `${base}/attempts`,
    `${base}/tree?attempt=${attempt}`,
    runs,
    `${runs}/1/task-runs`,
    `${runs}/1/task-definitions/tskd1_Ly8jY2k6Y2hlY2tz/runs/1/logs`,
    `${runs}/1/task-definitions/tskd1_Ly8jY2k6d2Via2l0/runs/1/logs`,
  ]);
  return async (path, signal) => {
    assert.ok(allowed.has(path));
    return scopedGet(teamId, path, signal, send);
  };
}

async function scopedGet(teamId: string, path: string, signal: AbortSignal, send: typeof cli) {
  signal.throwIfAborted();
  try {
    const bytes = await send(
      ['api', '--raw', '--include', '-X', 'GET', '--scope', teamId, path],
      signal,
    );
    signal.throwIfAborted();
    assert.ok(bytes.length <= limit);
    const raw = new TextDecoder('utf8', { fatal: true }).decode(bytes);
    const end = raw.indexOf('\n\n');
    assert.ok(end > 0);
    const headers = raw.slice(0, end);
    assert.match(headers, /^HTTP 200(?: [^\n]*)?\n/);
    assert.match(headers, /^content-type: application\/json(?:;[^\n]*)?$/im);
    assert.doesNotMatch(headers, /^(?:link|location):/im);
    // As in the protected GitHub reader, compare wire and decoded member
    // counts so a duplicate (including an escaped spelling) cannot hide drift.
    const text = raw.slice(end + 2);
    let members = 0;
    const value = JSON.parse(text, (_, item: unknown) => {
      if (item && typeof item === 'object' && !Array.isArray(item))
        members += Object.keys(item).length;
      return item;
    });
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      if (quoted && text[i] === '\\') i++;
      else if (text[i] === '"') quoted = !quoted;
      else if (!quoted && text[i] === ':') members--;
    }
    assert.equal(members, 0);
    return value;
  } catch {
    // Subprocess errors may contain private diagnostics and response bytes.
    throw Error('Vercel CI read unavailable');
  }
}

type Deployment = NonNullable<Awaited<ReturnType<ActionPorts['read']>>['preview']>['deployment'];

/** Reconcile the approved Git Preview with the provider's unique deployment
 * hostname. `source` is only a hint, never proof of the repository or commit. */
export async function verifyGitPreview(
  pin: Pick<CiApproval, 'teamId' | 'ref' | 'candidate'>,
  projectId: string,
  deployment: Deployment,
  signal: AbortSignal,
  send: typeof cli = cli,
): Promise<void> {
  try {
    const {
      teamId,
      ref,
      candidate: { repository, head, projection, pr },
    } = pin;
    const { id, origin } = deployment;
    assert.match(teamId, /^team_[\w-]{1,128}$/);
    assert.match(projectId, /^prj_[\w-]{1,128}$/);
    assert.match(id, /^dpl_[\w-]{1,160}$/);
    assert.match(ref, /^refs\/heads\/[^\s]+$/);
    assert.match(head, /^[a-f0-9]{40}$/);
    assert.match(projection, /^[a-f0-9]{64}$/);
    assert.ok(
      repository === 'mcteer/turas' &&
        deployment.source === 'git' &&
        deployment.environment === 'preview' &&
        deployment.project === projectId &&
        deployment.head === head &&
        deployment.projection === projection,
    );
    // Match the same commit URL form as the WebKit task, never a branch alias.
    assert.match(
      origin,
      /^https:\/\/(?=[a-z0-9-]{1,63}\.)[a-z0-9][a-z0-9-]*-[a-z0-9]{9}-[a-z0-9-]*[a-z0-9]\.vercel\.app$/,
    );
    assert.ok(!origin.includes('-git-'));
    const row = await scopedGet(teamId, `/v13/deployments/${id}`, signal, send);
    signal.throwIfAborted();
    assert.ok(
      row.id === id &&
        row.projectId === projectId &&
        row.ownerId === teamId &&
        (!('teamId' in row) || row.teamId === teamId) &&
        (!('project' in row) || row.project.id === projectId) &&
        (!('team' in row) || row.team.id === teamId),
    );
    // Vercel v13 defines exactly null as Preview, not an omitted target or staging.
    assert.ok(
      row.readyState === 'READY' &&
        row.target === null &&
        !('customEnvironment' in row) &&
        !('customEnvironmentId' in row) &&
        row.url === origin.slice('https://'.length),
    );
    const { gitSource: git, meta } = row;
    const branch = ref.slice('refs/heads/'.length);
    const repoId = 1504831682;
    assert.ok(
      git.type === 'github' &&
        (git.repoId === repoId || git.repoId === String(repoId)) &&
        git.ref === branch &&
        git.sha === head,
    );
    assert.ok(
      meta.githubRepoId === String(repoId) &&
        meta.githubCommitRef === branch &&
        meta.githubCommitSha === head &&
        (!('githubCommitRepoId' in meta) || meta.githubCommitRepoId === String(repoId)) &&
        (!('githubPrId' in meta) || meta.githubPrId === String(pr)) &&
        (!('githubOrg' in meta) || meta.githubOrg === 'mcteer') &&
        (!('githubRepo' in meta) || meta.githubRepo === 'turas'),
    );
  } catch {
    throw Error('Vercel Preview unavailable');
  }
}

/** Resolve the actual production alias through the authenticated team API.
 * Independently match the immutable deployment, Git origin and protected revision. */
export async function productionAssignment(
  scope: { teamId: string; projectId: string },
  binding: { deployment: string; project: string; revision: string },
  signal: AbortSignal,
  send: typeof cli = cli,
) {
  try {
    const { teamId, projectId } = scope;
    const { revision, project, deployment } = binding;
    assert.match(teamId, /^team_[\w-]{1,128}$/);
    assert.match(projectId, /^prj_[\w-]{1,128}$/);
    assert.match(deployment, /^dpl_[\w-]{1,128}$/);
    assert.match(revision, /^[a-f0-9]{40}$/);
    assert.equal(projectId, project);
    const alias = 'www.turas.dev';
    const row = await scopedGet(teamId, `/v13/deployments/${alias}`, signal, send);
    signal.throwIfAborted();
    assert(
      row.id === deployment &&
        row.projectId === project &&
        row.ownerId === teamId &&
        row.name === 'turas' &&
        (!('teamId' in row) || row.teamId === teamId) &&
        (!('team' in row) || row.team.id === teamId) &&
        (!('project' in row) || row.project.id === project) &&
        row.target === 'production' &&
        row.readyState === 'READY' &&
        !('customEnvironment' in row) &&
        !('customEnvironmentId' in row) &&
        row.aliasAssigned === true &&
        row.aliasError === null &&
        Array.isArray(row.alias) &&
        row.alias.includes(alias),
    );
    const { gitSource: git, meta } = row;
    assert(
      git.type === 'github' &&
        git.repoId === 1504831682 &&
        git.ref === 'main' &&
        git.sha === revision &&
        meta.githubCommitSha === revision &&
        meta.githubCommitRef === 'main' &&
        meta.githubRepoId === '1504831682' &&
        meta.githubOrg === 'mcteer' &&
        meta.githubRepo === 'turas',
    );
    return {
      project,
      revision,
      deployment,
      ready: true,
      assigned: true,
      target: 'production',
      main: true,
      observedAt: Date.now(),
    };
  } catch {
    throw Error('Production assignment unavailable');
  }
}
