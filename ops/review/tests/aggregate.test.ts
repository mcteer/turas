import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tools } from '../../../scripts/baseline/ci-summary.ts';
import { candidateId } from '../records.ts';
import { aggregateReview, nativeSecurity } from '../release.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const candidate = {
  repository: 'example/application',
  pr: 3,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  tree: 'c'.repeat(40),
  inventory: hash('inventory'),
  policy: hash('policy'),
  projection: hash('projection'),
  generation: 1,
};
function fixture() {
  const id = candidateId(candidate),
    input = hash('package');
  const run = { teamId: 'team_fixture', invocationId: 'inv_fixture', attempt: 2 };
  const attempt = hash([
    2,
    run.teamId,
    run.invocationId,
    run.attempt,
    'Turborepo',
    1,
    '//#ci:checks',
    1,
  ]);
  const binding = {
    version: 2 as const,
    candidate: id,
    attempt,
    projection: candidate.projection,
    policy: candidate.policy,
  };
  const controls = hash('controls'),
    suite = 'tests/unit/check.test.ts';
  const summary = {
    version: 3 as const,
    projection: candidate.projection,
    controls,
    tools,
    steps: ['lint', 'typecheck', 'test', 'security'].map((name) => ({
      name,
      exit: 0,
    })),
    suites: [{ id: suite, passed: 3, failed: 0, skipped: 0, todo: 0, cancelled: 0 }],
  };
  const execution = {
    state: 'passed' as const,
    reason: 'execution verified' as const,
    candidateId: id,
    teamId: run.teamId,
    invocationId: run.invocationId,
    attempt: 2,
    summary,
    deepsecEnded: 100,
    prerequisitesEnded: 95,
    browserStarted: 115,
    expires: 190,
  };
  const proof = { ...binding, issued: 100, expires: 180 };
  const bundle = {
    ...binding,
    input,
    task: 'ci:checks' as const,
    summary: structuredClone(summary),
    deepsec: nativeSecurity(binding, execution.deepsecEnded, execution.expires),
    prompt: {
      ...proof,
      issuer: 'independent-review' as const,
      status: 'not-applicable' as const,
      reference: hash('unchanged'),
      expires: 170,
    },
  };
  const approval = {
    ...binding,
    input,
    controls,
    tools,
    suites: { [suite]: 3 },
    approvedDigest: hash(bundle),
    validUntil: 200,
    withdrawn: [] as string[],
    changed: false,
  };
  const ports = {
    now: () => 150,
    execution: async () => structuredClone(execution),
    review: async () => structuredClone({ run, approval, bundle }),
  };
  return {
    ports,
    approval,
    bundle,
    execution,
    run,
    inspect: () => aggregateReview(candidate, ports),
  };
}

test('protected aggregate binds exact provider observation and independent decisions without a deployment', async () => {
  const f = fixture();
  const result = await f.inspect();
  assert.equal(result.state, 'passed');
  if (result.state === 'passed') {
    assert.equal(result.expires, 170);
    assert.equal(result.revoked, false);
    assert.deepEqual(result.decision, {
      version: 2,
      candidate: candidateId(candidate),
      revision: candidate.head,
      input: f.approval.input,
      attempt: f.approval.attempt,
      state: 'passed',
      reference: hash(f.bundle),
    });
  }
  for (const change of [
    (f: ReturnType<typeof fixture>) => f.execution.attempt++,
    (f) => (f.execution.teamId = 'team_other'),
    (f) => (f.run.teamId = 'team_other'),
    (f) => (f.execution.summary.controls = hash('other')),
    (f) => f.approval.withdrawn.push(f.bundle.deepsec.reference),
    (f) => f.execution.deepsecEnded--,
    (f) => {
      f.bundle.deepsec.issuer = 'vercel-labs-deepsec';
      f.approval.approvedDigest = hash(f.bundle);
    },
    (f) => (f.execution.expires = 150),
    (f) => (f.approval.changed = true),
  ] as ((f: ReturnType<typeof fixture>) => unknown)[]) {
    const x = fixture();
    change(x);
    assert.equal((await x.inspect()).state, 'blocked');
  }
});

test('withdrawal while reading, unavailable operator and same-head reassignment cannot pass', async () => {
  const f = fixture();
  f.ports.execution = async () => {
    f.approval.withdrawn.push(f.bundle.prompt.reference);
    return f.execution;
  };
  assert.equal((await f.inspect()).state, 'blocked');
  const g = fixture();
  g.ports.review = async () => {
    throw Error('private operator error');
  };
  const unavailable = await g.inspect();
  assert.equal(unavailable.state, 'blocked');
  assert.doesNotMatch(JSON.stringify(unavailable), /private operator error/);
  assert.equal((await aggregateReview({ ...candidate, pr: 4 }, fixture().ports)).state, 'blocked');
});

test('verified adverse decision dominates missing checks; unverified failures do not', async () => {
  const f = fixture();
  f.bundle.deepsec.status = 'fail';
  assert.equal((await f.inspect()).state, 'blocked');
  f.approval.approvedDigest = hash(f.bundle);
  assert.equal((await f.inspect()).state, 'failed');
  f.ports.execution = async () => {
    throw Error('provider down');
  };
  assert.equal((await f.inspect()).state, 'failed');
  const missing = fixture();
  missing.ports.review = async () => {
    throw Error('operator down');
  };
  assert.equal(
    (
      await aggregateReview(candidate, {
        ...missing.ports,
        execution: async () => ({
          ...missing.execution,
          state: 'failed' as const,
          reason: 'execution failed' as const,
        }),
      })
    ).state,
    'failed',
  );
});

test('checkout gate never reruns application checks or accepts the retired file transport', () => {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../../../scripts/baseline/ci-gate.ts', import.meta.url))],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  assert.equal(child.status, 2);
  assert.match(child.stdout, /authenticated Vercel CI/);
  assert.doesNotMatch(child.stdout, /offline=|check: \{/);
});

test('pending remains nonterminal, never a pass or a substitute for adverse evidence', async () => {
  const f = fixture();
  const inspect = () =>
    aggregateReview(candidate, {
      ...f.ports,
      execution: async () => ({
        ...f.execution,
        state: 'pending' as const,
        reason: 'execution running' as const,
      }),
    });
  assert.deepEqual(await inspect(), { state: 'pending' });
  f.bundle.deepsec.status = 'fail';
  f.approval.approvedDigest = hash(f.bundle);
  assert.deepEqual(await inspect(), { state: 'failed' });
});

test('re-approval cannot transfer a verdict across provider teams or a stale candidate generation', async () => {
  const f = fixture();
  f.run.teamId = 'team_other';
  const attempt = hash([2, f.run.teamId, f.run.invocationId, 2, 'Turborepo', 1, '//#ci:checks', 1]);
  for (const row of [f.approval, f.bundle, f.bundle.deepsec, f.bundle.prompt])
    row.attempt = attempt;
  f.approval.approvedDigest = hash(f.bundle);
  assert.deepEqual(await f.inspect(), { state: 'blocked' });
  assert.deepEqual(await aggregateReview({ ...candidate, generation: 2 }, fixture().ports), {
    state: 'blocked',
  });
});

test('a later verdict cannot retroactively qualify WebKit', async () => {
  for (const [security, prompt] of [
    [105, 100],
    [90, 94],
    [101, 116],
    [117, 118],
  ]) {
    const f = fixture();
    f.bundle.deepsec.issued = security;
    f.bundle.prompt.issued = prompt;
    f.approval.approvedDigest = hash(f.bundle);
    assert.equal((await f.inspect()).state, 'blocked');
  }
});
