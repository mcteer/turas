import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { tools } from '../../../scripts/baseline/ci-summary.ts';
import { reviewsV2 } from '../../../scripts/baseline/reviews.ts';
import { promptDecision } from '../decision.ts';
import { candidateId } from '../records.ts';
import { aggregateReview, attemptId } from '../release.ts';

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

test('one human approval per changed use, including restored absence and removal fallback, binds the native aggregate', async () => {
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
    deepsec: {
      ...f.binding,
      issuer: 'vercel-labs-deepsec' as const,
      status: 'pass' as const,
      reference: sha('security'),
      issued: 110,
      expires: 190,
    },
    summary: {
      version: 2 as const,
      projection: candidate.projection,
      controls,
      tools,
      steps: ['lint', 'typecheck', 'test', 'security', 'build', 'smoke'].map((name) => ({
        name,
        exit: 0,
      })),
      suites: [{ id: suite, passed: 3, failed: 0, skipped: 0, todo: 0, cancelled: 0 }],
      build: sha('build'),
      smoke: sha('build'),
      cleanup: true as const,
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
        expires: 199,
        summary: bundle.summary,
      }),
    });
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
