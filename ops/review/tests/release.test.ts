import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { operator } from '../main.ts';
import { type Candidate, candidateId } from '../records.ts';
import {
  type ActionPorts,
  attemptId,
  automaticPreviewQualified,
  releaseDecision,
  strictReleaseChecks,
} from '../release.ts';
import { controlledGitPreview, controlledReview } from './rehearsal.ts';

// These are already authenticated observations supplied by the protected reader,
// not evidence which a caller can submit to the public CI task. No release port.
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const candidate: Candidate = {
  repository: 'example/turas',
  pr: 7,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  tree: 'c'.repeat(40),
  inventory: hash('frozen'),
  projection: hash('clean export'),
  policy: hash('policy'),
  generation: 3,
};
const id = candidateId(candidate);
const path = 'specs/003-enforce-ci-gates/tasks.md';
const frozen =
  '# Private tasks\n\n- [X] T001 Verify inputs\n\n## Follow-ups\n- [ ] T044 Verify cleanup\n';
const complete = frozen.replace('[ ]', '[X]');
const app = 'prj_app';
const deployment = {
  id: 'dpl_7',
  source: 'manual' as 'manual' | 'git',
  head: candidate.head,
  project: app,
  environment: 'preview',
  projection: candidate.projection,
  origin: 'https://immutable-7.example.invalid',
  build: hash('preview build'),
};
const smoke = {
  deploymentId: deployment.id,
  origin: deployment.origin,
  build: deployment.build,
  browser: 'webkit',
  state: 'passed',
  cleanup: true,
  redirected: false,
};
type Action = 'preview' | 'merge';

function fixture() {
  const approvedRun = { teamId: 'team_release', invocationId: 'inv_release', attempt: 2 };
  const attempt = attemptId(approvedRun);
  const input = hash('handoff package');
  const reference = hash('protected aggregate');
  // The aggregate can finish without an action grant, task list or deployment.
  const review = {
    state: 'passed' as 'passed' | 'failed' | 'pending' | 'blocked',
    expires: 200,
    revoked: false,
    decision: {
      version: 2,
      candidate: id,
      attempt,
      revision: candidate.head,
      input,
      state: 'passed',
      reference,
    },
  };
  const live = {
    candidate: { ...candidate },
    openPRs: [candidate.pr],
    ready: true,
    attempt,
    input,
    reference,
    nativeStatus: {
      context: 'Vercel CI',
      appId: 8329,
      head: candidate.head,
      invocationId: approvedRun.invocationId,
      state: 'success',
    },
    operatorAvailable: true,
    project: {
      id: app,
      deployments: 2,
      automaticPaths: [] as string[],
      gitPreview: undefined as Awaited<ReturnType<ActionPorts['read']>>['project']['gitPreview'],
      manifest: candidate.projection,
    },
    approvedProject: app,
    protection: {
      strictBase: true,
      exclusiveUpdate: true,
      bypass: false,
      autoMerge: false,
      required_status_checks: {
        strict: true,
        checks: [{ context: 'Vercel CI', app_id: 8329 }],
      },
    },
    mergeTree: candidate.tree,
    preview: null as null | { deployment: typeof deployment; smoke: typeof smoke | null },
  };
  // Definitions are the exact UTF-8 suffix after the checkbox and one space,
  // including the task ID. Proofs are for definitions, not a future final file.
  const tasks = {
    inventory: candidate.inventory,
    path,
    activePath: path,
    frozen,
    current: complete,
    proofs: [
      { task: 'T001', definition: hash('T001 Verify inputs'), reference: 'receipt-1' },
      { task: 'T044', definition: hash('T044 Verify cleanup'), reference: 'receipt-44' },
    ],
  };
  const authority = { now: 150, granted: 'preview' as Action, withdrawn: '', baseline: 0 };
  const ports = {
    approvedRun,
    now: () => authority.now,
    read: async () => structuredClone(live),
    aggregate: async () =>
      review.state === 'passed' ? structuredClone(review) : { state: review.state },
    tasks: async () => structuredClone(tasks),
    frozenMember: (inventory: string, file: string, digest: string) =>
      inventory === candidate.inventory && file === path && digest === hash(frozen),
    proof: (subject: string, task: string, definition: string, reference: string) =>
      subject === id &&
      reference !== authority.withdrawn &&
      ((task === 'T001' &&
        definition === hash('T001 Verify inputs') &&
        reference === 'receipt-1') ||
        (task === 'T044' &&
          definition === hash('T044 Verify cleanup') &&
          reference === 'receipt-44')),
    // Protected verifier reports the actual invocation, not just its exit code.
    verifyBaseline: async (subject: string) => ({
      decision: structuredClone(review.decision),
      status: subject === id ? authority.baseline : 2,
      version: 2,
      args: [] as string[],
    }),
    grant: (action: Action, subject: string) => action === authority.granted && subject === id,
  };
  const decide = (action: Action) => releaseDecision(action, candidate, ports);
  function preview() {
    live.preview = structuredClone({ deployment, smoke });
    authority.granted = 'merge';
    return live.preview;
  }
  return { live, review, tasks, authority, ports, decide, preview };
}

test('manual Preview fingerprints completed tasks; isolated Git Preview can coexist with open tasks but cannot grant merge', async () => {
  const f = fixture();
  const result = await f.decide('preview');
  assert.equal(result.state, 'passed');
  assert.equal(result.taskDigest, hash(complete));
  assert.equal(f.tasks.frozen, frozen);
  assert.equal(result.guard.status, 'in_progress');
  assert.equal(result.guard.conclusion, null);
  assert.equal(result.guard.summary.next, 'Preview eligible');
  assert.equal(result.guard.summary.check, 'Merge eligibility');
  assert.deepEqual(Object.keys(result.guard.summary).sort(), [
    'check',
    'elapsed',
    'next',
    'owner',
    'state',
  ]);
  assert.equal((await f.decide('merge')).state, 'blocked');
  f.authority.granted = 'merge';
  assert.notEqual((await f.decide('merge')).state, 'passed');
  f.preview();
  const merge = await f.decide('merge');
  assert.equal(merge.state, 'passed');
  assert.equal(merge.guard.conclusion, 'success');

  // An independently qualified Git route is not a third release action.
  const auto = fixture();
  auto.tasks.current = frozen;
  auto.live.ready = false;
  auto.review.state = 'pending';
  const route = controlledGitPreview(auto.live, auto.authority.now);
  const qualified = () => automaticPreviewQualified(candidate, auto.live, auto.authority.now);
  assert.equal(qualified(), true);
  const existing = auto.preview();
  existing.deployment.source = 'git';
  route.deploymentId = existing.deployment.id;
  assert.equal(qualified(), true);
  assert.equal((await auto.decide('merge')).state, 'pending');
  auto.review.state = 'passed';
  assert.equal((await auto.decide('merge')).state, 'blocked');
  auto.live.ready = true;
  assert.equal((await auto.decide('merge')).state, 'blocked');
  auto.tasks.current = complete;
  auto.live.ready = false;
  assert.equal((await auto.decide('merge')).state, 'blocked');
  auto.live.ready = true;
  auto.authority.granted = 'preview';
  assert.equal((await auto.decide('merge')).state, 'blocked');
  auto.authority.granted = 'merge';
  assert.equal((await auto.decide('merge')).state, 'passed');
  auto.authority.withdrawn = 'receipt-44';
  assert.equal((await auto.decide('merge')).state, 'blocked');
  auto.authority.withdrawn = '';
  auto.ports.verifyBaseline = async () => {
    route.revoked = true;
    return { decision: auto.review.decision, status: 0, version: 2, args: [] };
  };
  assert.equal((await auto.decide('merge')).state, 'blocked');
});

test('unfinished or unsuccessful independent review never grants either action', async () => {
  for (const state of ['pending', 'failed', 'blocked'] as const) {
    const f = fixture();
    f.review.state = state;
    for (const action of ['preview', 'merge'] as const) {
      if (action === 'merge') f.preview();
      const result = await f.decide(action);
      assert.equal(result.state, state);
      assert.equal(result.guard.status, state === 'pending' ? 'in_progress' : 'completed');
      assert.equal(result.guard.conclusion, state === 'pending' ? null : 'failure');
      assert.notEqual(result.guard.summary.next, 'Preview eligible');
    }
  }
});

test('the entire active file and every independent proof are reread, including follow-ups', async () => {
  for (const change of [
    (f) => {
      f.tasks.frozen = complete.split('## Follow-ups')[0];
      f.tasks.current = f.tasks.frozen;
      f.tasks.proofs.pop();
    },
    (f) => {
      f.tasks.path = 'specs/004-unrelated/tasks.md';
      f.tasks.activePath = f.tasks.path;
    },
    (f) => (f.tasks.current = ''),
    (f) => (f.tasks.current = frozen),
    (f) => (f.tasks.current = complete.replace('[X]', '[ ]')),
    (f) => (f.tasks.current = complete.replace('[X]', '[?]')),
    (f) => (f.tasks.current = complete.replace('cleanup', 'cleanup ')),
    (f) => (f.tasks.current = complete.replace('Private tasks', 'Other list')),
    (f) => (f.tasks.current = complete.split('## Follow-ups')[0]),
    (f) => (f.tasks.current += '\n## Late work\n- [ ] T045 Repair\n'),
    (f) => (f.tasks.current += '- [X] T045 Added after review\n'),
    (f) => (f.tasks.activePath = 'specs/other/tasks.md'),
    (f) => (f.tasks.inventory = hash('substituted')),
    (f) => f.tasks.proofs.pop(),
    (f) => f.tasks.proofs.push(f.tasks.proofs[0]),
    (f) => (f.tasks.proofs[1].definition = hash('T044 Other definition')),
    (f) => (f.tasks.proofs[1].reference = 'receipt-1'),
    (f) => (f.authority.withdrawn = 'receipt-44'),
    (f) =>
      (f.ports.tasks = async () => {
        throw Error('private list unavailable');
      }),
  ] as ((f: ReturnType<typeof fixture>) => unknown)[]) {
    const f = fixture();
    assert.equal((await f.decide('preview')).state, 'passed');
    change(f);
    assert.equal((await f.decide('preview')).state, 'blocked', String(change));
    f.preview();
    assert.equal((await f.decide('merge')).state, 'blocked', String(change));
  }
});

test('a stale green on the same head, unsafe project or unavailable operator cannot authorize either action', async () => {
  for (const invalid of [
    { source: 'fork' },
    { source: 'bot' },
    { source: 'unapproved' },
    { isolated: false },
    { source: 'high-risk-control-change' },
    { source: 'unknown' },
    { privileged: undefined },
    { privileged: true },
    { resources: 'production' },
    { environment: 'production' },
    { approved: false },
    { qualified: false },
    { revoked: true },
    { expires: 150 },
    { issued: 151 },
    { subject: candidateId({ ...candidate, pr: 8 }) },
    { project: 'prj_other' },
    { deploymentId: 'dpl_other' },
    { unexpected: true },
  ]) {
    const f = fixture();
    const route = controlledGitPreview(f.live, f.authority.now);
    assert.equal((await f.decide('preview')).state, 'blocked');
    const p = f.preview();
    p.deployment.source = 'git';
    route.deploymentId = p.deployment.id;
    Object.assign(route, invalid);
    assert.equal(
      automaticPreviewQualified(candidate, f.live, f.authority.now),
      false,
      JSON.stringify(invalid),
    );
    assert.equal((await f.decide('merge')).state, 'blocked', JSON.stringify(invalid));
  }
  for (const paths of [[], ['git', 'git'], ['git', 'hook'], ['other']]) {
    const f = fixture();
    const route = controlledGitPreview(f.live, f.authority.now);
    f.live.project.automaticPaths = paths;
    const p = f.preview();
    p.deployment.source = 'git';
    route.deploymentId = p.deployment.id;
    assert.equal(automaticPreviewQualified(candidate, f.live, f.authority.now), false);
    assert.equal((await f.decide('merge')).state, 'blocked');
  }
  for (const change of [
    (f) => f.live.candidate.pr++,
    (f) => f.live.candidate.generation++,
    (f) => (f.live.candidate.base = 'd'.repeat(40)),
    (f) => (f.live.candidate.policy = hash('new policy')),
    (f) => f.live.openPRs.push(8),
    (f) => (f.live.ready = false),
    (f) => (f.review.decision.candidate = candidateId({ ...candidate, pr: 8 })),
    (f) => (f.review.decision.version = 1),
    (f) => (f.review.decision.revision = 'f'.repeat(40)),
    (f) => (f.review.decision.input = hash('different input')),
    (f) => (f.review.decision.reference = hash('previous aggregate')),
    (f) => (f.review.decision.state = 'pending'),
    (f) => (f.live.attempt = hash('newer task run')),
    (f) => (f.authority.now = f.review.expires),
    (f) => (f.review.revoked = true),
    (f) => (f.live.operatorAvailable = false),
    (f) => (f.live.project.id = 'prj_other'),
    (f) => (f.live.project.deployments = 0),
    (f) => f.live.project.automaticPaths.push('git'),
    (f) => f.live.project.automaticPaths.push('alternate-project-hook'),
    (f) => (f.live.project.manifest = hash('working tree')),
    (f) => (f.authority.baseline = 2),
    (f) =>
      (f.ports.read = async () => {
        throw Error('private provider detail');
      }),
    (f) =>
      (f.ports.aggregate = async () => {
        throw Error('private provider detail');
      }),
    (f) => (f.ports.grant = () => false),
  ] as ((f: ReturnType<typeof fixture>) => unknown)[]) {
    const f = fixture();
    change(f);
    for (const action of ['preview', 'merge'] as const) {
      if (action === 'merge') f.preview();
      const result = await f.decide(action);
      assert.equal(result.state, 'blocked', String(change));
      assert.equal(result.guard.conclusion, 'failure');
      assert.doesNotMatch(
        JSON.stringify(result.guard.summary),
        /private provider detail|receipt-44|tasks\.md/,
      );
    }
  }
});

test('a successful baseline for a different attempt or review cannot authorize a current action', async () => {
  for (const key of ['candidate', 'attempt', 'reference', 'revision', 'input', 'state']) {
    const f = fixture();
    const verify = f.ports.verifyBaseline;
    f.ports.verifyBaseline = async (subject) => {
      const result = await verify(subject);
      return { ...result, decision: { ...f.review.decision, [key]: hash('other') } };
    };
    assert.equal((await f.decide('preview')).state, 'blocked', key);
  }
});

test('only default CLI v2 supports release, even if history or local verification exits zero', async () => {
  for (const evidence of [
    { version: 1, args: [] },
    { version: 1, args: ['--history-v1'] },
    { version: 1, args: ['--local-001'] },
    { version: 2, args: ['--history-v1'] },
    { version: 2, args: ['--local-001'] },
  ]) {
    const f = fixture();
    f.ports.verifyBaseline = async () => ({
      ...evidence,
      decision: structuredClone(f.review.decision),
      status: 0,
    });
    for (const action of ['preview', 'merge'] as const) {
      if (action === 'merge') f.preview();
      const result = await f.decide(action);
      assert.equal(result.state, 'blocked', JSON.stringify(evidence));
      assert.equal(result.guard.conclusion, 'failure');
    }
  }
});

test('rerun default baseline and recheck task and grant authority after verification, never reuse a prior decision', async () => {
  for (const issue of ['grant', 'tasks', 'review', 'base', 'baseline']) {
    const f = fixture();
    assert.equal((await f.decide('preview')).state, 'passed');
    let verified = false;
    f.ports.verifyBaseline = async () => {
      verified = true;
      if (issue === 'grant') f.authority.granted = 'merge';
      if (issue === 'tasks') f.tasks.current = frozen;
      if (issue === 'review') f.review.revoked = true;
      if (issue === 'base') f.live.candidate.base = 'e'.repeat(40);
      return {
        decision: structuredClone(f.review.decision),
        status: issue === 'baseline' ? 1 : 0,
        version: 2,
        args: [],
      };
    };
    const result = await f.decide('preview');
    assert.ok(verified);
    assert.equal(result.state, issue === 'baseline' ? 'failed' : 'blocked', issue);
  }
});

test('merge requires actual immutable Preview WebKit, the tested prospective tree and strict exclusive update authority', async () => {
  for (const change of [
    (_f, p) => (p.smoke = null),
    (_f, p) => {
      assert.ok(p.smoke);
      p.smoke.browser = 'chromium';
    },
    (_f, p) => {
      assert.ok(p.smoke);
      p.smoke.cleanup = false;
    },
    (_f, p) => {
      assert.ok(p.smoke);
      p.smoke.redirected = true;
    },
    (_f, p) => {
      assert.ok(p.smoke);
      p.smoke.origin = 'https://alias.example.invalid';
    },
    (_f, p) => {
      assert.ok(p.smoke);
      p.smoke.build = hash('different');
    },
    (_f, p) => (p.deployment.head = 'e'.repeat(40)),
    (_f, p) => (p.deployment.source = p.deployment.source === 'git' ? 'manual' : 'git'),
    (_f, p) => (p.deployment.id = 'dpl_other'),
    (_f, p) => (p.deployment.project = 'prj_other'),
    (_f, p) => (p.deployment.environment = 'production'),
    (_f, p) => (p.deployment.projection = hash('other')),
    (f) => (f.live.mergeTree = 'd'.repeat(40)),
    (f) => (f.live.protection.strictBase = false),
    (f) => Reflect.deleteProperty(f.live.protection, 'required_status_checks'),
    (f) => (f.live.protection.required_status_checks.strict = false),
    (f) => f.live.protection.required_status_checks.checks.pop(),
    (f) => (f.live.protection.required_status_checks.checks[0].app_id = -1),
    (f) => (f.live.protection.required_status_checks.checks[0].context = 'vercel ci'),
    (f) =>
      f.live.protection.required_status_checks.checks.push({ context: 'Vercel CI', app_id: 8329 }),
    (f) =>
      f.live.protection.required_status_checks.checks.push({
        context: 'Turas / release',
        app_id: 101,
      }),
    (f) => Reflect.deleteProperty(f.live, 'nativeStatus'),
    (f) => (f.live.nativeStatus.head = candidate.base),
    (f) => (f.live.nativeStatus.appId = 101),
    (f) => (f.live.nativeStatus.invocationId = 'inv_another_same_head'),
    (f) => f.ports.approvedRun.attempt++,
    (f) => {
      f.live.attempt = f.review.decision.attempt = attemptId({
        ...f.ports.approvedRun,
        attempt: 1,
      });
    },
    (f) => (f.live.protection.exclusiveUpdate = false),
    (f) => (f.live.protection.bypass = true),
    (f) => (f.live.protection.autoMerge = true),
  ] as ((
    f: ReturnType<typeof fixture>,
    p: { deployment: typeof deployment; smoke: typeof smoke | null },
  ) => unknown)[]) {
    const f = fixture();
    const p = f.preview();
    change(f, p);
    assert.notEqual((await f.decide('merge')).state, 'passed', String(change));
    const auto = fixture();
    const git = auto.preview();
    git.deployment.source = 'git';
    controlledGitPreview(auto.live, auto.authority.now);
    change(auto, git);
    assert.notEqual((await auto.decide('merge')).state, 'passed', String(change));
  }
  const f = fixture();
  const p = f.preview();
  assert.ok(p.smoke);
  p.smoke.state = 'failed';
  const result = await f.decide('merge');
  assert.equal(result.state, 'failed');
  assert.equal(result.guard.conclusion, 'failure');
});

test('invalid frozen checkbox syntax or unrecognized task lines are not proof', async () => {
  for (const line of [
    '- [ ] T045',
    '* [ ] T045 late',
    '- [x] T044 duplicate',
    '- [ ]T045 malformed',
    '> - [ ] T045 hidden',
    '[ ] T045 missing bullet',
    '- [X] T044 Verify cleanup',
  ]) {
    const f = fixture();
    f.tasks.frozen += `${line}\n`;
    f.tasks.current += `${line}\n`;
    // Exercise syntax independently of inventory membership.
    const signedDigest = hash(f.tasks.frozen);
    f.ports.frozenMember = (inventory, file, digest) =>
      inventory === candidate.inventory && file === path && digest === signedDigest;
    assert.equal((await f.decide('preview')).state, 'blocked', line);
  }
});

test('no alias credentials, noncanonical URL or alternate origin can stand in for Preview', async () => {
  for (const origin of [
    'https://user@example.invalid',
    'http://example.invalid',
    'https://example.invalid:8443',
    'https://example.invalid/?access=example',
  ]) {
    const f = fixture();
    const p = f.preview();
    p.deployment.origin = origin;
    assert.ok(p.smoke);
    p.smoke.origin = origin;
    assert.equal((await f.decide('merge')).state, 'blocked');
  }
});

test('strict protection requires exactly one Vercel CI check pinned to App 8329', () => {
  const native = { context: 'Vercel CI', app_id: 8329 };
  const obsolete = { context: 'Turas / release', app_id: 101 };
  const policy = { strict: true, checks: [native] };
  assert.equal(strictReleaseChecks(policy), true);
  assert.equal(strictReleaseChecks({ ...policy, contexts: ['Vercel CI'] }), true);
  for (const invalid of [
    null,
    {},
    { strict: true, contexts: ['Vercel CI'] },
    { ...policy, strict: false },
    { ...policy, contexts: ['Vercel CI', 'Turas / release'] },
    { ...policy, contexts: ['Vercel CI', 'Vercel CI'] },
    ...[
      [],
      [obsolete],
      [native, obsolete],
      [native, native],
      [native, { context: 'other', app_id: 1 }],
      [{ ...native, context: 'vercel ci' }],
      [{ ...native, app_id: null }],
      [{ ...native, app_id: -1 }],
      [{ ...native, app_id: 101 }],
      [{ ...native, app_id: '8329' }],
      [{ context: native.context }],
      [null],
    ].map((checks) => ({ strict: true, checks })),
  ])
    assert.equal(strictReleaseChecks(invalid), false, JSON.stringify(invalid));
});

test('only merge requires the exact current native success; Preview has no status prerequisite', async () => {
  // The real operator must use its approved run, not an ID supplied by the status reader.
  const c = controlledReview();
  const live = await c.ports.read(new AbortController().signal);
  const current = {
    ...deployment,
    project: live.project.id,
    head: c.candidate.head,
    projection: c.candidate.projection,
  };
  live.preview = { deployment: current, smoke };
  c.ports.read = async () => structuredClone(live);
  c.ports.grant = (action, subject) => action === 'merge' && subject === c.id;
  const service = operator(c.f.approved, c.ports, c.candidate.generation);
  assert.ok(live.nativeStatus);
  assert.equal((await service.decide('merge')).state, 'passed');
  live.nativeStatus.invocationId = 'inv_another_same_head';
  Object.assign(c.ports, {
    approvedRun: { ...c.f.approved, invocationId: live.nativeStatus.invocationId },
  });
  assert.equal((await service.decide('merge')).state, 'blocked');
  Reflect.deleteProperty(live.nativeStatus, 'invocationId');
  assert.equal((await service.decide('merge')).state, 'blocked');

  const { nativeStatus } = fixture().live;
  for (const status of [
    undefined,
    null,
    {},
    { ...nativeStatus, context: 'Turas / release' },
    { ...nativeStatus, context: 'vercel ci' },
    { ...nativeStatus, appId: 101 },
    { ...nativeStatus, appId: '8329' },
    { ...nativeStatus, head: candidate.base },
    { ...nativeStatus, unexpected: true },
    { ...nativeStatus, invocationId: 'inv_other' },
    { ...nativeStatus, invocationId: null },
    { ...nativeStatus, invocationId: '' },
    { context: 'Vercel CI', appId: 8329, head: candidate.head, state: 'success' },
    ...['pending', 'failure', 'error', 'succeeded'].map((state) => ({ ...nativeStatus, state })),
  ]) {
    const f = fixture();
    if (status === undefined) Reflect.deleteProperty(f.live, 'nativeStatus');
    else Object.assign(f.live, { nativeStatus: status });
    assert.equal((await f.decide('preview')).state, 'passed', JSON.stringify(status));
    f.preview();
    assert.equal((await f.decide('merge')).state, 'blocked', JSON.stringify(status));
  }
});

test('merge rereads native success and pinned protection after the private baseline', async () => {
  for (const issue of ['status', 'invocation', 'pin', 'withdrawn', 'unchanged']) {
    const f = fixture();
    f.preview();
    const verify = f.ports.verifyBaseline;
    let checked = false;
    f.ports.verifyBaseline = async (subject) => {
      checked = true;
      if (issue === 'status') f.live.nativeStatus.state = 'failure';
      if (issue === 'invocation') f.live.nativeStatus.invocationId = 'inv_superseding';
      if (issue === 'pin') f.live.protection.required_status_checks.checks[0].app_id = 101;
      if (issue === 'withdrawn') f.authority.withdrawn = 'receipt-44';
      return verify(subject);
    };
    const result = await f.decide('merge');
    assert.ok(checked);
    assert.equal(result.state, issue === 'unchanged' ? 'passed' : 'blocked', issue);
    assert.equal(result.guard.summary.check, 'Merge eligibility');
    assert.doesNotMatch(
      JSON.stringify(result.guard),
      /receipt-|tasks\.md|private|example\.invalid/i,
    );
  }
});
