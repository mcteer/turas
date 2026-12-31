import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tools } from '../../../scripts/baseline/ci-summary.ts';
import { reviewsV2, routineReference } from '../../../scripts/baseline/reviews.ts';
import { activationTarget, promptDecision, routineEvidence } from '../decision.ts';
import {
  type Coverage,
  compareInventory,
  runtimeDependencies,
  runtimeWording,
} from '../inventory.ts';
import { candidateId } from '../records.ts';
import { aggregateReview, attemptId, nativeSecurity } from '../release.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const candidate = {
  repository: 'example/application',
  pr: 3,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  tree: 'c'.repeat(40),
  inventory: sha('inventory'),
  projection: sha('projection'),
  policy: sha('policy'),
  generation: 1,
};
const run = { teamId: 'team_fixture', invocationId: 'inv_fixture', attempt: 2 };
const attempt = attemptId(run);
function fixture() {
  const binding = {
    version: 2 as const,
    candidate: candidateId(candidate),
    attempt,
    policy: candidate.policy,
    projection: candidate.projection,
  };
  const changed = ['edited', 'added', 'removed'];
  const assessments = changed.map((use) => ({
    use,
    comparison: sha(`report:${use}`),
    revision: sha(use === 'removed' ? '' : `submitted:${use}`),
    rollback: use === 'added' ? null : sha(`prior:${use}`),
    restored: use === 'added' ? null : sha(`prior:${use}`),
    eligible: true,
    expires: 190,
  }));
  const authority = {
    candidate: binding.candidate,
    attempt,
    now: 150,
    issued: 100,
    expires: 200,
    withdrawn: [] as string[],
    classification: sha('classification'),
    changed,
    assessments,
    reviewer: 'reviewer-42',
    contributors: ['author-1', 'author-2'],
    publicKey,
  };
  const decisions = assessments.map(({ use, comparison, revision, rollback }) => {
    const body = {
      version: 2 as const,
      candidate: binding.candidate,
      attempt,
      policy: binding.policy,
      classification: authority.classification,
      use,
      comparison,
      revision,
      rollback,
      reviewer: authority.reviewer,
      approved: true,
      issued: 120,
      expires: 180,
    };
    return { body, signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey) };
  });
  function resign(i = 0) {
    const d = decisions[i];
    d.signature = sign(null, Buffer.from(JSON.stringify(d.body)), privateKey);
  }
  const decide = () => promptDecision(candidate, attempt, authority, decisions);
  return { binding, authority, decisions, resign, decide };
}

test('legacy approvals alone cannot replace the attempt-bound evaluation in the native aggregate', async () => {
  const f = fixture();
  const prompt = f.decide();
  assert.match(prompt.reference, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    { ...prompt },
    {
      ...f.binding,
      issuer: 'independent-review',
      status: 'pass',
      issued: 120,
      expires: 180,
      reference: prompt.reference,
    },
  );
  const controls = sha('controls'),
    input = sha('input'),
    suite = 'tests/unit/check.test.ts';
  const bundle = {
    ...f.binding,
    input,
    task: 'ci:checks' as const,
    prompt,
    deepsec: nativeSecurity(f.binding, 110, 199),
    summary: {
      version: 3 as const,
      projection: candidate.projection,
      controls,
      tools,
      steps: ['lint', 'typecheck', 'test', 'security'].map((name) => ({
        name,
        exit: 0,
      })),
      suites: [{ id: suite, passed: 3, failed: 0, skipped: 0, todo: 0, cancelled: 0 }],
    },
  };
  const approval = {
    ...f.binding,
    input,
    changed: true,
    controls,
    tools,
    suites: { [suite]: 3 },
    validUntil: 190,
    withdrawn: [] as string[],
    approvedDigest: sha(JSON.stringify(bundle)),
  };
  const aggregate = () =>
    aggregateReview(candidate, {
      now: () => 150,
      review: async () => ({ bundle, approval, run }),
      execution: async () => ({
        ...run,
        candidateId: f.binding.candidate,
        state: 'passed',
        reason: 'execution verified',
        deepsecEnded: 110,
        prerequisitesEnded: 115,
        browserStarted: 125,
        expires: 199,
        summary: bundle.summary,
      }),
    });
  assert.equal(reviewsV2(bundle, approval, 150), 2);
  assert.equal((await aggregate()).state, 'blocked');
  const routine = { policy: f.binding.policy, evaluation: prompt.reference };
  bundle.prompt = {
    ...prompt,
    routine,
    reference: routineReference(
      f.binding.candidate,
      f.binding.attempt,
      routine.policy,
      routine.evaluation,
    ),
  };
  approval.approvedDigest = sha(JSON.stringify(bundle));
  assert.equal(reviewsV2(bundle, approval, 150), 0);
  const pass = await aggregate();
  assert.equal(pass.state, 'passed');
  if (pass.state === 'passed') assert.equal(pass.expires, 180);
  assert.equal(reviewsV2(bundle, approval, 180), 2);
  approval.withdrawn.push(prompt.reference);
  assert.equal(reviewsV2(bundle, approval, 150), 2);
  assert.equal((await aggregate()).state, 'blocked');
  approval.withdrawn = [];
  f.authority.assessments[1].eligible = false;
  f.decisions.length = 0;
  bundle.prompt = f.decide();
  approval.approvedDigest = sha(JSON.stringify(bundle));
  assert.equal(reviewsV2(bundle, approval, 150), 1);
  assert.equal((await aggregate()).state, 'failed');
});

test('equivalent order is immaterial; the shortest validity wins and exact comparison evidence changes the reference', () => {
  const f = fixture(),
    first = f.decide();
  f.decisions.reverse();
  f.authority.assessments.reverse();
  f.authority.changed.reverse();
  assert.deepEqual(f.decide(), first);
  f.authority.assessments[0].comparison = f.decisions[0].body.comparison = sha('new assessment');
  f.resign();
  assert.notEqual(f.decide().reference, first.reference);
  f.authority.assessments[1].expires = 165;
  assert.equal(f.decide().expires, 165);
  f.authority.expires = 158;
  assert.equal(f.decide().expires, 158);
});

test('verified rejection and an ineligible submitted edit cannot be rescued by a better variant or approval', () => {
  const f = fixture();
  f.decisions[1].body.approved = false;
  f.resign(1);
  f.decisions.splice(2);
  assert.equal(f.decide().status, 'fail');
  const unsafe = fixture();
  unsafe.authority.assessments[1].eligible = false;
  assert.equal(unsafe.decide().status, 'fail');
});

test('only a bound no-change classification is exempt, without evaluation or signatures', () => {
  const f = fixture();
  f.authority.changed = [];
  assert.throws(f.decide);
  f.authority.assessments = [];
  assert.throws(f.decide);
  f.decisions.length = 0;
  const proof = f.decide();
  assert.equal(proof.status, 'not-applicable');
  assert.equal(proof.expires, 200);
  assert.throws(() => promptDecision({ ...candidate, generation: 2 }, attempt, f.authority, []));
  assert.throws(() => promptDecision(candidate, sha('other attempt'), f.authority, []));
  f.authority.withdrawn.push(f.authority.classification);
  assert.throws(f.decide);
});

type Fixture = ReturnType<typeof fixture>;
const invalid: Record<string, (f: Fixture) => void> = {
  'missing decision': (f) => f.decisions.pop(),
  'duplicate decision': (f) => {
    f.decisions[1] = f.decisions[0];
  },
  'extra use': (f) => f.authority.changed.push('unassessed'),
  'duplicate use': (f) => {
    f.authority.changed[1] = 'edited';
  },
  'duplicate assessment': (f) => {
    f.authority.assessments[1] = f.authority.assessments[0];
  },
  'missing assessment': (f) => f.authority.assessments.pop(),
  'unrelated assessment': (f) => {
    f.authority.assessments[0].use = 'unrelated';
  },
  'wrong signing key': (f) => {
    f.authority.publicKey = other.publicKey;
  },
  'candidate contributor': (f) => f.authority.contributors.push(f.authority.reviewer),
  'case alias of contributor': (f) =>
    f.authority.contributors.push(f.authority.reviewer.toUpperCase()),
  'missing attribution': (f) => {
    f.authority.contributors = [];
  },
  'altered signature': (f) => {
    f.decisions[0].signature[1] ^= 1;
  },
  'unsigned rejection': (f) => {
    f.decisions[1].body.approved = false;
  },
  'changed rollback bytes': (f) => {
    f.authority.assessments[0].restored = sha('prior:edited ');
  },
  'missing restore proof for addition': (f) => {
    Reflect.deleteProperty(f.authority.assessments[1], 'restored');
  },
  'wrong restored absence': (f) => {
    f.authority.assessments[1].restored = sha('');
  },
  'invented empty removal rollback': (f) => {
    f.authority.assessments[2].rollback = null;
    f.authority.assessments[2].restored = null;
    f.decisions[2].body.rollback = null;
    f.resign(2);
  },
  'wrong assessment expiry': (f) => {
    f.authority.assessments[1].expires = f.authority.now;
  },
  'expired classification': (f) => {
    f.authority.expires = f.authority.now;
  },
  'future classification': (f) => {
    f.authority.issued = f.authority.now + 1;
  },
  'withdrawn comparison': (f) => f.authority.withdrawn.push(f.authority.assessments[0].comparison),
  'withdrawn classification': (f) => f.authority.withdrawn.push(f.authority.classification),
  'withdrawn revision': (f) => f.authority.withdrawn.push(f.authority.assessments[0].revision),
  'withdrawn rollback': (f) => f.authority.withdrawn.push(sha('prior:edited')),
  'withdrawn signed decision': (f) =>
    f.authority.withdrawn.push(sha(JSON.stringify(f.decisions[0].body))),
  'withdrawn aggregate': (f) => f.authority.withdrawn.push(f.decide().reference),
  'malformed withdrawal list': (f) => f.authority.withdrawn.push('invalid'),
  'arbitrary extra signed field': (f) => {
    Object.assign(f.decisions[0].body, { variant: true });
    f.resign();
  },
};
for (const [reason, mutate] of Object.entries(invalid))
  test(`reject ${reason}`, () => {
    const f = fixture();
    mutate(f);
    assert.throws(f.decide);
  });
for (const [field, value] of Object.entries({
  candidate: sha('different head'),
  attempt: sha('old run'),
  policy: sha('different policy'),
  classification: sha('other classification'),
  reviewer: 'another-reviewer',
  use: 'unrelated',
  revision: sha('variant'),
  rollback: sha('wrong text'),
  comparison: sha('old report'),
  version: 1,
  issued: 151,
  expires: 150,
  approved: 1,
})) {
  test(`even a valid signature cannot approve a different or invalid ${field}`, () => {
    const f = fixture();
    Object.assign(f.decisions[0].body, { [field]: value });
    f.resign();
    assert.throws(f.decide);
  });
}

test('protected wording-only class permits evaluated edits without a human, never a control or missing proof', (t) => {
  const { authority: a, decisions } = fixture();
  const [item] = a.assessments;
  const snapshots = (revision: string, text: string) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'wording-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = 'agent/instructions.md';
    mkdirSync(join(root, 'agent'));
    writeFileSync(join(root, path), text);
    const coverage: Coverage = {
      version: 2,
      repository: candidate.repository,
      revision,
      policy: candidate.policy,
      expires: 180,
      files: [{ path, kind: 'instruction', mode: '100644', publish: true, digest: sha(text) }],
      uses: [
        {
          id: item.use,
          purpose: 'summary',
          applicability: 'display',
          binding: 'example',
          parts: [{ path }],
        },
      ],
    };
    coverage.uses[0].binding = runtimeDependencies(coverage);
    return {
      root,
      coverage,
      signature: sign(null, Buffer.from(JSON.stringify(coverage)), privateKey),
    };
  };
  const base = snapshots(candidate.base, 'prior:edited'),
    head = snapshots(candidate.head, 'submitted:edited');
  const { inventory, projection, uses } = compareInventory(base, head, {
    ...candidate,
    publicKey,
    now: a.now,
  });
  const current = { ...candidate, inventory, projection };
  const [{ use, scope, kind }] = runtimeWording(current, base, head, publicKey, a.now);
  const rule = { use, scope, kind };
  const routine = {
    policy: candidate.policy,
    expires: 170,
    rules: [rule],
    inventory,
    changes: [
      {
        ...rule,
        revision: item.revision,
        rollback: item.rollback as string,
        comparison: item.comparison,
        generator: 'openai/generator',
        judge: 'anthropic/judge',
      },
    ],
  };
  const authority = {
    ...a,
    candidate: candidateId(current),
    snapshots: { base, head, publicKey },
    changed: [item.use],
    assessments: [item],
    routine,
  };
  const decide = () => promptDecision(current, attempt, authority, []);
  assert.throws(() => promptDecision(current, attempt, { ...authority, snapshots: undefined }, []));
  assert.throws(() =>
    promptDecision(
      current,
      attempt,
      { ...authority, snapshots: { base, head, publicKey: other.publicKey } },
      [],
    ),
  );
  const decision = decide();
  assert.equal(decision.status, 'pass');
  assert.equal(decision.expires, 170);
  // The protected promotion runs against the currently active revision. A
  // rejected comparison must leave that revision in place, even after merge.
  let active = current.base;
  const promote = (input: typeof authority) => {
    active = activationTarget(active, current, attempt, input, []);
  };
  for (const invalid of [
    { assessments: [] },
    { assessments: [{ ...item, eligible: false }] },
    { assessments: [{ ...item, restored: sha('wrong rollback') }] },
    { changed: [] },
    { now: 181 },
    { attempt: sha('stale') },
    { candidate: sha('different') },
    { withdrawn: [item.comparison] },
  ]) {
    assert.throws(() => promote({ ...authority, ...invalid }));
    assert.equal(active, current.base);
  }
  // A non-routine promotion needs an independent decision on all effective
  // inputs, even if a single Markdown slot happens to contain the edit.
  const effective = uses[0];
  const full = {
    ...item,
    revision: effective.edit as string,
    rollback: effective.control,
    restored: effective.control,
  };
  const reviewed = { ...authority, routine: undefined, assessments: [full] };
  const body = {
    ...decisions[0].body,
    candidate: reviewed.candidate,
    revision: full.revision,
    rollback: full.rollback,
  };
  const signed = { body, signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey) };
  assert.throws(() => activationTarget(active, current, attempt, reviewed, []));
  assert.throws(() => activationTarget(active, current, attempt, reviewed, decisions));
  assert.equal(activationTarget(active, current, attempt, reviewed, [signed]), current.head);
  // The old permission cannot cross a newly signed server dependency,
  // even when the visible wording and evaluation metadata are unchanged.
  const drift = snapshots(candidate.head, 'submitted:edited');
  const policyPath = 'src/server/research-policy.ts';
  mkdirSync(join(drift.root, 'src/server'), { recursive: true });
  writeFileSync(join(drift.root, policyPath), 'export {};');
  drift.coverage.files.push({
    path: policyPath,
    mode: '100644',
    publish: true,
    digest: sha('export {};'),
    kind: 'source',
  });
  assert.notEqual(drift.coverage.uses[0].binding, runtimeDependencies(drift.coverage));
  drift.signature = sign(null, Buffer.from(JSON.stringify(drift.coverage)), privateKey);
  const stale = { ...reviewed, snapshots: { base, head: drift, publicKey } };
  assert.throws(() => activationTarget(active, current, attempt, stale, [signed]));
  assert.equal(active, current.base);
  promote(authority);
  assert.equal(active, current.head);
  assert.throws(() => promote(authority));
  // The disabled state has no agent in its signed baseline. Reusing the
  // same approval against a different dependency snapshot must fail.
  const empty = snapshots(candidate.base, 'disabled');
  rmSync(join(empty.root, 'agent'), { recursive: true });
  writeFileSync(join(empty.root, 'package.json'), '{}');
  empty.coverage.files = [
    { path: 'package.json', kind: 'source', mode: '100644', publish: true, digest: sha('{}') },
  ];
  empty.coverage.uses = [];
  empty.signature = sign(null, Buffer.from(JSON.stringify(empty.coverage)), privateKey);
  function firstPromotion() {
    const diff = compareInventory(empty, head, { ...candidate, publicKey, now: a.now });
    const first = { ...candidate, inventory: diff.inventory, projection: diff.projection };
    const submission = {
      ...reviewed,
      candidate: candidateId(first),
      snapshots: { base: empty, head, publicKey },
      assessments: [
        { ...full, revision: diff.uses[0].edit as string, rollback: null, restored: null },
      ],
    };
    const approval = {
      ...body,
      candidate: submission.candidate,
      revision: submission.assessments[0].revision,
      rollback: null,
    };
    const signature = sign(null, Buffer.from(JSON.stringify(approval)), privateKey);
    return activationTarget(null, first, attempt, submission, [{ body: approval, signature }]);
  }
  assert.equal(firstPromotion(), current.head);
  writeFileSync(join(head.root, 'package.json'), '{}');
  head.coverage.files.push(empty.coverage.files[0]);
  head.signature = sign(null, Buffer.from(JSON.stringify(head.coverage)), privateKey);
  assert.throws(firstPromotion);
  rmSync(join(head.root, 'package.json'));
  head.coverage.files.pop();
  head.signature = sign(null, Buffer.from(JSON.stringify(head.coverage)), privateKey);
  const proof = routineEvidence(current, attempt, authority);
  assert.equal(proof.prompt, decision.reference);
  assert.notEqual(proof.policy, proof.evaluation);
  assert.throws(() => promptDecision(current, attempt, authority, [decisions[0]]));
  for (const change of [
    { scope: sha('scope') },
    { kind: 'operator' },
    { revision: sha('different') },
    { rollback: sha('different') },
    { judge: 'openai/generator' },
    { judge: 'unknown' },
    { comparison: sha('unrelated') },
  ]) {
    const other = structuredClone(routine);
    Object.assign(other.changes[0], change);
    assert.throws(() => promptDecision(current, attempt, { ...authority, routine: other }, []));
  }
  for (const change of [
    { expires: a.now },
    { rules: [] },
    { changes: [] },
    { policy: sha('policy-change') },
    { inventory: sha('stale') },
    { rules: [rule, rule] },
  ])
    assert.throws(() =>
      promptDecision(current, attempt, { ...authority, routine: { ...routine, ...change } }, []),
    );
  for (const ref of [proof.policy, proof.evaluation, proof.prompt, rule.scope])
    assert.throws(() => promptDecision(current, attempt, { ...authority, withdrawn: [ref] }, []));
  item.eligible = false;
  assert.equal(decide().status, 'fail');
  assert.throws(() => routineEvidence(current, attempt, authority));
  item.eligible = true;
  item.rollback = item.restored = null;
  assert.throws(decide);
});

test('research dependencies invalidate prior runtime approval regardless of inventory order', () => {
  const files: Coverage['files'] = [
    'agent/agent.ts',
    'agent/tools/coordinate.ts',
    'agent/subagents/best-practices/agent.ts',
    'agent/subagents/solution-builder/agent.ts',
    'src/server/research-policy.ts',
    'src/server/research-search.ts',
    'src/server/run-binding.ts',
    'package-lock.json',
  ].map((path) => ({ path, digest: sha(path), mode: '100644', publish: true, kind: 'source' }));
  const coverage: Coverage = {
    version: 2,
    repository: candidate.repository,
    revision: candidate.base,
    policy: candidate.policy,
    expires: 180,
    files,
    uses: [],
  };
  const approved = runtimeDependencies(coverage);
  assert.equal(runtimeDependencies({ ...coverage, files: files.toReversed() }), approved);
  for (const [index, file] of files.entries()) {
    const changed = files.with(index, { ...file, digest: sha('changed') });
    assert.notEqual(runtimeDependencies({ ...coverage, files: changed }), approved, file.path);
    assert.notEqual(
      runtimeDependencies({ ...coverage, files: files.filter((row) => row !== file) }),
      approved,
      file.path,
    );
  }
});
