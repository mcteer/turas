import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { publishGuard } from '../github.ts';
import { type Candidate, candidateId, initializeRecords, openRecords } from '../records.ts';
import { releaseDecision } from '../release.ts';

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
  const attempt = hash('current task run');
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
    expectedSender: 101,
    sender: 101,
    operatorAvailable: true,
    project: {
      id: app,
      deployments: 2,
      automaticPaths: [] as string[],
      manifest: candidate.projection,
    },
    approvedProject: app,
    protection: { strictBase: true, exclusiveUpdate: true, bypass: false, autoMerge: false },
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

test('supported progress permits Preview without a deployment; only the final raw file is fingerprinted', async () => {
  const f = fixture();
  const result = await f.decide('preview');
  assert.equal(result.state, 'passed');
  assert.equal(result.taskDigest, hash(complete));
  assert.equal(f.tasks.frozen, frozen);
  assert.equal(result.guard.status, 'in_progress');
  assert.equal(result.guard.conclusion, null);
  assert.equal(result.guard.summary.next, 'Preview eligible');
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

test('a stale green on the same head, wrong writer, unsafe project or unavailable operator cannot authorize either action', async () => {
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
    (f) => f.live.sender++,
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
    (_f, p) => (p.deployment.id = 'dpl_other'),
    (_f, p) => (p.deployment.project = 'prj_other'),
    (_f, p) => (p.deployment.environment = 'production'),
    (_f, p) => (p.deployment.projection = hash('other')),
    (f) => (f.live.mergeTree = 'd'.repeat(40)),
    (f) => (f.live.protection.strictBase = false),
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

// The App can update only a previously identified check. Reopening the ledger
// simulates a new process: no in-memory acknowledgement survives between calls.
const target = {
  repository: candidate.repository,
  pr: candidate.pr,
  head: candidate.head,
  generation: candidate.generation,
  checkId: 751,
  sender: 101,
  name: 'Turas / release',
};
type Guard = Awaited<ReturnType<typeof releaseDecision>>['guard'];
type Check = typeof target & Guard;
function publisher(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'effects');
  const pin = join(root, 'checkpoint');
  initializeRecords(ledger, pin);
  const f = fixture();
  const writes: Check[] = [];
  const provider = {
    current: { ...target, sequence: 1, available: true },
    observed: null as Check | null,
    loseAck: false,
    offline: false,
  };
  const ports = () => ({
    records: openRecords(ledger, pin),
    target: { ...target },
    sequence: provider.current.sequence,
    current: async () => structuredClone(provider.current),
    decision: () => f.decide(f.authority.granted),
    readback: async () => {
      if (provider.offline) throw Error('private transport detail');
      return structuredClone(provider.observed);
    },
    write: async (check: Check) => {
      writes.push(structuredClone(check));
      provider.observed = structuredClone(check);
      if (provider.loseAck) {
        provider.offline = true;
        throw Error('lost acknowledgement');
      }
      return structuredClone(check);
    },
  });
  const publish = () => publishGuard(candidate, ports());
  return { f, writes, provider, ports, publish };
}

test('serialized App publication sends only the fixed check and safe fields, then invalidates stale green', async (t) => {
  const { f, writes, provider, publish } = publisher(t);
  const preview = await f.decide('preview');
  const concurrent = await Promise.all([publish(), publish()]);
  assert.ok(concurrent.includes('confirmed'));
  assert.deepEqual(writes, [{ ...target, ...preview.guard }]);
  assert.deepEqual(
    Object.keys(writes[0]).sort(),
    [...Object.keys(target), 'status', 'conclusion', 'summary'].sort(),
  );
  assert.doesNotMatch(JSON.stringify(writes), /receipt-|tasks\.md|private|example\.invalid/i);
  f.preview();
  provider.current.sequence++;
  assert.equal(await publish(), 'confirmed');
  assert.equal(writes[1].conclusion, 'success');
  f.review.revoked = true;
  provider.current.sequence++;
  assert.equal(await publish(), 'confirmed');
  assert.equal(writes[2].conclusion, 'failure');
  assert.equal(writes.length, 3);
});

test('an uncertain App write requires exact authenticated readback after restart, never a second write', async (t) => {
  const { writes, provider, publish } = publisher(t);
  provider.loseAck = true;
  assert.equal(await publish(), 'blocked');
  assert.equal(writes.length, 1);
  assert.equal(await publish(), 'blocked');
  provider.offline = false;
  provider.loseAck = false;
  for (const mismatch of [
    { repository: 'other/repo' },
    { pr: 8 },
    { head: 'e'.repeat(40) },
    { generation: 4 },
    { checkId: 752 },
    { sender: 102 },
    { name: 'unrelated' },
    { conclusion: 'success' as const },
  ]) {
    provider.observed = { ...writes[0], ...mismatch };
    assert.equal(await publish(), 'blocked', JSON.stringify(mismatch));
  }
  provider.observed = null;
  assert.equal(await publish(), 'blocked');
  provider.observed = structuredClone(writes[0]);
  assert.equal(await publish(), 'confirmed');
  assert.equal(writes.length, 1);
});

test('outdated delivery, conflicting identity and operator outage stop publication before a write', async (t) => {
  const { ports, provider, writes, f } = publisher(t);
  f.preview();
  for (const mismatch of [
    { sequence: 2 },
    { available: false },
    { sender: 102 },
    { generation: 4 },
    { pr: 8 },
    { head: 'e'.repeat(40) },
    { checkId: 752 },
    { repository: 'other/repo' },
  ]) {
    const event = ports();
    const before = structuredClone(provider.current);
    Object.assign(provider.current, mismatch);
    assert.notEqual(await publishGuard(candidate, event), 'confirmed');
    provider.current = before;
  }
  const event = ports();
  event.decision = async () => {
    const decision = await f.decide('merge');
    provider.current.available = false;
    return decision;
  };
  assert.equal(await publishGuard(candidate, event), 'blocked');
  assert.deepEqual(writes, []);
});
