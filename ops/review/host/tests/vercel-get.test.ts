import assert from 'node:assert/strict';
import test from 'node:test';
import { candidate } from '../../tests/ci-fixture.ts';
import { vercelGet, verifyGitPreview } from '../vercel-get.ts';

const pin = { teamId: 'team_test', invocationId: 'inv_1', attempt: 2 };
const base = '/v1/vercel-ci/invocations/inv_1';
const tree = `${base}/tree?attempt=2`;
const runs = `${base}/attempts/2/job-definitions/jobd1_Turborepo/runs`;
const ok = Buffer.from('HTTP 200 OK\ncontent-type: application/json; charset=utf-8\n\n{"ok":1}\n');

test('CLI uses only authenticated GETs for the approved native invocation, attempt and team', async () => {
  const calls: string[][] = [];
  const signal = AbortSignal.timeout(1000);
  const get = vercelGet(pin, async (args, abort) => {
    assert.equal(abort, signal);
    calls.push(args);
    return ok;
  });
  for (const path of [
    `${base}/attempts`,
    tree,
    runs,
    `${runs}/1/task-runs`,
    `${runs}/1/task-definitions/tskd1_Ly8jY2k6Y2hlY2tz/runs/1/logs`,
    `${runs}/1/task-definitions/tskd1_Ly8jY2k6d2Via2l0/runs/1/logs`,
  ]) {
    assert.deepEqual(await get(path, signal), { ok: 1 });
    assert.deepEqual(calls.shift(), [
      'api',
      '--raw',
      '--include',
      '-X',
      'GET',
      '--scope',
      'team_test',
      path,
    ]);
    assert.equal(calls.length, 0);
  }
});

test('scope, invocation, attempts, path and cancellation are checked before invoking the CLI', async () => {
  let calls = 0;
  const send = async () => {
    calls++;
    return ok;
  };
  for (const invalid of [{ teamId: 'user_other' }, { invocationId: 'x/../y' }, { attempt: 0 }])
    assert.throws(() => vercelGet({ ...pin, ...invalid }, send));
  const get = vercelGet(pin, send);
  for (const path of [
    '',
    '//example.com',
    '/v1/x',
    `${base}/../attempts`,
    `${tree}&teamId=other`,
    tree.replace('inv_1', 'inv_2'),
    tree.replace('=2', '=3'),
    `${runs}/2/task-runs`,
    `${runs}/1/other`,
    `${runs}/1/task-definitions/other/runs/1/logs`,
  ])
    await assert.rejects(get(path, AbortSignal.timeout(1000)));
  await assert.rejects(get(tree, AbortSignal.abort()));
  assert.equal(calls, 0);
});

test('CLI failures, invalid or oversized bodies and incomplete responses fail without disclosing provider output', async () => {
  for (const bytes of [
    Buffer.alloc(4 * 1024 * 1024 + 1),
    Buffer.from([255]),
    Buffer.from('{}'),
    Buffer.from(ok.toString().replace('200 OK', '403 Forbidden')),
    Buffer.from(ok.toString().replace('200 OK', '302 Found')),
    Buffer.from(ok.toString().replace('content-type', 'link: <next>\ncontent-type')),
    Buffer.from(ok.toString().replace('application/json', 'text/plain')),
    Buffer.from(ok.toString().replace('{"ok":1}', 'private')),
  ]) {
    await assert.rejects(
      vercelGet(pin, async () => bytes)(tree, AbortSignal.timeout(1000)),
      /^Error: Vercel CI read unavailable$/,
    );
  }
  const get = vercelGet(pin, async () => {
    throw Error('private diagnostic');
  });
  await assert.rejects(get(tree, AbortSignal.timeout(1000)), /^Error: Vercel CI read unavailable$/);
});

const branch = `ci/managed/${'a'.repeat(64)}`;
const approval = {
  teamId: pin.teamId,
  ref: `refs/heads/${branch}`,
  candidate: { ...candidate, repository: 'mcteer/turas' },
};
const project = 'prj_test';
const preview = {
  id: 'dpl_test',
  head: candidate.head,
  source: 'git' as const,
  project,
  environment: 'preview',
  projection: candidate.projection,
  origin: 'https://turas-123456789-team.vercel.app',
  build: 'b'.repeat(64),
};
const gitSource = { type: 'github', repoId: 1504831682, ref: branch, sha: candidate.head };
const deployment = {
  id: preview.id,
  projectId: project,
  ownerId: pin.teamId,
  team: { id: pin.teamId },
  project: { id: project },
  url: 'turas-123456789-team.vercel.app',
  readyState: 'READY',
  target: null,
  source: 'git',
  gitSource,
  meta: { githubCommitRef: branch, githubCommitSha: candidate.head, githubRepoId: '1504831682' },
};
function response(value: unknown) {
  return Buffer.from(`HTTP 200 OK\ncontent-type: application/json\n\n${JSON.stringify(value)}`);
}

test('Preview verification reads one exact deployment by ID with the approved team and caller signal', async () => {
  for (const repoId of [1504831682, '1504831682']) {
    const signal = AbortSignal.timeout(1000);
    const calls: string[][] = [];
    const result = await verifyGitPreview(
      approval,
      project,
      preview,
      signal,
      async (args, abort) => {
        assert.equal(abort, signal);
        calls.push(args);
        return response({ ...deployment, gitSource: { ...gitSource, repoId } });
      },
    );
    assert.equal(result, undefined);
    assert.deepEqual(calls, [
      [
        'api',
        '--raw',
        '--include',
        '-X',
        'GET',
        '--scope',
        pin.teamId,
        '/v13/deployments/dpl_test',
      ],
    ]);
  }
});

test('invalid Preview pins, mutable origins, drift and cancellation never reach the CLI', async () => {
  let calls = 0;
  const send = async () => {
    calls++;
    return response(deployment);
  };
  const signal = AbortSignal.timeout(1000);
  for (const change of [
    { teamId: 'user_invalid' },
    { ref: 'refs/tags/release' },
    { candidate: { ...approval.candidate, repository: 'other/repo' } },
    { candidate: { ...approval.candidate, head: 'f'.repeat(40) } },
  ])
    await assert.rejects(
      verifyGitPreview({ ...approval, ...change }, project, preview, signal, send),
    );
  for (const change of [
    { id: 'dpl_1?other' },
    { id: 'dpl_1/../x' },
    { environment: 'production' },
    { project: 'prj_other' },
    { source: 'manual' as const },
    { projection: 'f'.repeat(64) },
    { origin: 'https://turas-git-123456789-team.vercel.app' },
    { origin: 'https://turas.vercel.app' },
    { origin: `${preview.origin}/` },
  ])
    await assert.rejects(
      verifyGitPreview(approval, project, { ...preview, ...change }, signal, send),
    );
  await assert.rejects(verifyGitPreview(approval, project, preview, AbortSignal.abort(), send));
  assert.equal(calls, 0);
});

test('a matching alias, another owner, a custom environment or incomplete readiness never proves Preview', async () => {
  for (const change of [
    { id: 'dpl_other' },
    { ownerId: 'team_other' },
    { teamId: 'team_other' },
    { team: { id: 'team_other' } },
    { projectId: 'prj_other' },
    { project: { id: 'prj_other' } },
    { url: 'private-marker', alias: [deployment.url] },
    { url: `${deployment.url}.invalid` },
    { target: undefined },
    { target: 'production' },
    { target: 'staging' },
    { target: 'preview' },
    { customEnvironment: { id: 'env_other' } },
    { customEnvironmentId: 'env_other' },
    { readyState: 'BUILDING' },
    { readyState: undefined },
  ])
    await assert.rejects(
      verifyGitPreview(approval, project, preview, AbortSignal.timeout(1000), async () =>
        response({ ...deployment, ...change }),
      ),
      /^Error: Vercel Preview unavailable$/,
    );
});

test('GitHub identity requires the exact repository ID, branch and commit, not a source label or conflicting metadata', async () => {
  for (const change of [
    { gitSource: undefined },
    ...[
      { type: 'github-custom-host' },
      { repoId: undefined },
      { repoId: '01504831682' },
      { repoId: 1 },
      { sha: 'b'.repeat(40) },
      { ref: 'main' },
    ].map((fields) => ({ gitSource: { ...gitSource, ...fields } })),
    ...[
      { githubCommitRef: 'main' },
      { githubCommitSha: 'b'.repeat(40) },
      { githubRepoId: '1' },
      { githubCommitRepoId: '1' },
      { githubPrId: '55' },
      { githubOrg: 'other' },
      { githubRepo: 'other' },
    ].map((fields) => ({ meta: { ...deployment.meta, ...fields } })),
  ])
    await assert.rejects(
      verifyGitPreview(approval, project, preview, AbortSignal.timeout(1000), async () =>
        response({ ...deployment, ...change }),
      ),
      /^Error: Vercel Preview unavailable$/,
    );
});

test('Preview transport errors and late cancellation never expose the response or diagnostics', async () => {
  const controller = new AbortController();
  for (const send of [
    async () => {
      throw Error('private-marker');
    },
    async () =>
      Buffer.from(response(deployment).toString().replace('{', '{"targ\\u0065t":"production",')),
    async () => Buffer.from('HTTP 302 Found\ncontent-type: application/json\n\n{}'),
    async () => {
      controller.abort('private-marker');
      return response(deployment);
    },
  ])
    await assert.rejects(
      verifyGitPreview(approval, project, preview, controller.signal, send),
      /^Error: Vercel Preview unavailable$/,
    );
});
