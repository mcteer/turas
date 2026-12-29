import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  type HostPorts,
  operator,
  type RepairAuthority,
  type RepairProposal,
  runOperator,
  runRepair,
} from '../main.ts';
import { candidateId, initializeRecords, openRecords, preflightId } from '../records.ts';
import { attemptId, dispatchBinding } from '../release.ts';
import { controlledGitPreview, controlledReview } from './rehearsal.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'review-accept-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = [join(root, 'ledger'), join(root, 'pin')] as const;
  initializeRecords(...paths);
  const records = () => openRecords(...paths);
  const c = controlledReview();
  const { f, candidate, ports } = c;
  const permit = {
    teamId: f.approved.teamId,
    execution: candidateId(f.approved.candidate),
    subject: c.id,
    operation: '1'.repeat(64),
    budget: { scope: 'native', limit: 100 },
    maximum: 80,
    expires: f.approved.expires,
  };
  const authority = { ...permit, active: true, scheduled: false };
  const terminal = {
    operation: permit.operation,
    execution: permit.execution,
    attempt: attemptId(f.approved),
    cost: 30,
    receipt: '2'.repeat(64),
    state: 'succeeded' as 'succeeded' | 'cancelled' | 'failed',
  };
  const counts = { cancels: 0, reads: 0 };
  const host: HostPorts = {
    approved: f.approved,
    generation: candidate.generation,
    ports,
    permit,
    records: records(),
    authority: async () => ({ ...authority }),
    terminal: async () => {
      counts.reads++;
      return { ...terminal };
    },
    cancel: async () => {
      counts.cancels++;
      throw Error('private response lost');
    },
  };
  const run = async (command: Parameters<typeof runOperator>[0]) => {
    const result = await runOperator(command, { ...host, records: records() });
    assert.deepEqual(Object.keys(result).sort(), ['check', 'elapsed', 'next', 'owner', 'state']);
    assert.doesNotMatch(JSON.stringify(result), /private|example|[a-f0-9]{40}/);
    return result.state;
  };
  return { ...c, host, authority, terminal, counts, records, run };
}

test('a managed repeat cannot reserve before settlement or use another attempt allowance', async (t) => {
  const s = setup(t);
  const a = s.host.approved;
  const first = { ...a, attempt: 1 };
  const prior = attemptId(first);
  const binding = dispatchBinding(first, candidateId(first.candidate));
  assert.equal(a.attempt, 2);
  const budget = { scope: `managed.retry.${attemptId(a)}`, unit: 'attempts' as const, limit: 1 };
  for (const p of [s.host.permit, s.authority]) Object.assign(p, { maximum: 1, budget });
  const records = s.records();
  const original = '8'.repeat(64);
  records.reserveNative(original, binding, 1, {
    scope: `managed.${a.candidate.head}`,
    unit: 'attempts',
    limit: 1,
  });
  records.reserve(prior, 'managed', 0);
  records.confirm(prior, 'managed', '7'.repeat(64), 0, () => true);
  assert.equal(await s.run('reserve'), 'blocked');
  assert.equal(records.effect(s.host.permit.operation, 'native'), undefined);
  records.settleNative(original, binding, '3'.repeat(64), null, '4'.repeat(64), '5'.repeat(64));
  const correct = budget.scope;
  budget.scope = `managed.retry.${prior}`;
  assert.equal(await s.run('reserve'), 'blocked');
  budget.scope = correct;
  assert.equal(await s.run('reserve'), 'pending');
  assert.equal(await s.run('reserve'), 'blocked');
  assert.equal(records.remaining(correct), 0);
});
test('admission reserves once; a fresh local review needs no publication capability', async (t) => {
  const s = setup(t);
  assert.equal(await s.run('review'), 'blocked');
  assert.equal(await s.run('reserve'), 'pending');
  assert.equal(s.records().remaining('native'), 20);
  assert.equal(await s.run('reserve'), 'blocked');
  const service = operator(s.host.approved, s.ports, s.host.generation);
  assert.equal('publish' in service, false);
  const summary = await runOperator('review', s.host);
  assert.equal(summary.state, 'passed');
  assert.equal(summary.next, 'Collect baseline evidence');
  assert.equal(summary.check, 'CI review');
  assert.equal(await s.run('review'), 'passed');
  assert.equal(s.records().remaining('native'), 70);
});
for (const key of ['teamId', 'execution', 'subject', 'operation'] as const)
  test(`wrong ${key} cannot reserve or inspect`, async (t) => {
    const s = setup(t);
    s.authority[key] = '3'.repeat(64);
    assert.equal(await s.run('reserve'), 'blocked');
    assert.equal(await s.run('review'), 'blocked');
    assert.deepEqual(s.counts, { reads: 0, cancels: 0 });
  });
test('recover a failed initial attempt with independent shutdown evidence and no release authority', async (t) => {
  const s = setup(t);
  const { pr: _, ...candidate } = s.f.approved.candidate;
  const { invocationId: __, candidate: ___, ...controls } = s.f.approved;
  const execution = preflightId(candidate);
  const budget = { scope: 'native-count', limit: 4, unit: 'attempts' as const };
  const permit = { ...s.host.permit, execution, subject: execution, budget, maximum: 1 };
  const before = {
    preflight: { ...controls, candidate },
    permit,
    records: s.records(),
    now: () => s.f.now,
    authority: async () => ({ ...permit, active: true }),
  };
  assert.equal((await runOperator('reserve', before)).state, 'pending');
  const terminal = {
    ...s.terminal,
    execution,
    state: 'failed' as const,
    cost: null,
    shutdown: '5'.repeat(64),
  };
  const recovery = {
    ...permit,
    cancel: false,
    attempt: terminal.attempt,
    expires: permit.expires + 1000,
  };
  const host = {
    ...before,
    now: () => permit.expires,
    authority: async () => {
      throw Error('no current dispatch');
    },
    recovery: async () => recovery,
    terminal: async () => terminal,
  };
  const recover = async () =>
    (await runOperator('recover', { ...host, records: s.records() })).state;
  recovery.attempt = '4'.repeat(64);
  assert.equal(await recover(), 'blocked');
  recovery.attempt = terminal.attempt;
  assert.equal(s.records().effect(permit.operation, 'native')?.state, 'uncertain');
  assert.equal(await recover(), 'failed');
  assert.equal(await recover(), 'failed');
  const effect = s.records().effect(permit.operation, 'native');
  assert.equal(effect?.state, 'confirmed');
  assert.equal(effect?.counted, true);
  assert.ok(effect && !('cost' in effect));
  assert.equal(s.records().remaining(budget.scope), 3);
  terminal.shutdown = '6'.repeat(64);
  assert.equal(await recover(), 'blocked');
  assert.equal((await runOperator('guard', host)).state, 'blocked');
});

test('count-only recovery requires a valid current shutdown for the exact native attempt', async (t) => {
  const s = setup(t);
  s.host.permit.budget = { scope: 'ci-round', limit: 4, unit: 'attempts' };
  s.authority.budget = s.host.permit.budget;
  s.host.permit.maximum = s.authority.maximum = 1;
  assert.equal(await s.run('reserve'), 'pending');
  const row = { ...s.terminal, cost: null, shutdown: '5'.repeat(64) };
  s.records().withdraw('6'.repeat(64));
  for (const patch of [
    { shutdown: '' },
    { shutdown: '6'.repeat(64) },
    { shutdown: row.receipt },
    { attempt: '7'.repeat(64) },
    { execution: '8'.repeat(64) },
  ]) {
    s.host.terminal = async () => ({ ...row, ...patch });
    assert.equal(await s.run('recover'), 'blocked');
    assert.equal(s.records().effect(row.operation, 'native')?.state, 'uncertain');
  }
  s.host.terminal = async () => row;
  const grant = { ...s.host.permit, cancel: false, attempt: '7'.repeat(64) };
  s.host.recovery = async () => grant;
  assert.equal(await s.run('recover'), 'blocked');
  grant.attempt = row.attempt;
  assert.equal(await s.run('recover'), 'pending');
  assert.equal(s.records().effect(row.operation, 'native')?.counted, true);
});

test('attempt-only CI grant records the actual price without imposing a price cap', async (t) => {
  const s = setup(t);
  s.host.permit.budget = { scope: 'ci-round', limit: 4, unit: 'attempts' };
  s.authority.budget = s.host.permit.budget;
  s.host.permit.maximum = s.authority.maximum = 1;
  assert.equal(await s.run('reserve'), 'pending');
  assert.equal(await s.run('recover'), 'pending');
  assert.equal(s.records().remaining('ci-round'), 3);
  assert.equal(s.records().effect(s.host.permit.operation, 'native')?.cost, 30);
});

test('adverse independent review wakes the assigned agent once before native billing settles', async (t) => {
  const s = setup(t);
  assert.ok(s.bundle.deepsec);
  s.bundle.deepsec.status = 'fail';
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  const jobs: unknown[] = [];
  s.host.repair = async (job) => {
    jobs.push(job);
    throw Error('private response lost');
  };
  s.host.terminal = async () => null;
  await s.run('reserve');
  assert.equal(await s.run('review'), 'failed');
  assert.equal(await s.run('review'), 'failed');
  assert.deepEqual(jobs, [
    { subject: s.id, attempt: s.terminal.attempt, reference: s.bundle.deepsec.reference },
  ]);
  const slot = `repair.${s.terminal.attempt}.${s.bundle.deepsec.reference}`;
  assert.equal(s.records().effect(s.id, slot)?.state, 'uncertain');
  s.host.repairReadback = async (job) => ({ ...job, subject: '0'.repeat(64) });
  await s.run('review');
  assert.equal(s.records().effect(s.id, slot)?.state, 'uncertain');
  s.host.repairReadback = async (job) => ({ ...job });
  await s.run('review');
  assert.equal(s.records().effect(s.id, slot)?.state, 'confirmed');
  assert.equal(jobs.length, 1);
});

test('missing delivery adapter consumes no repair slot and cannot prevent settlement', async (t) => {
  const s = setup(t);
  assert.ok(s.bundle.deepsec);
  s.bundle.deepsec.status = 'fail';
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  await s.run('reserve');
  assert.equal(await s.run('review'), 'failed');
  assert.equal(s.records().remaining('native'), 70);
  const slot = `repair.${s.terminal.attempt}.${s.bundle.deepsec.reference}`;
  assert.ok(!s.records().effect(s.id, slot));
  let delivered = 0;
  s.host.repair = async () => {
    delivered++;
  };
  await s.run('review');
  await s.run('review');
  assert.equal(delivered, 1);
});

test('withdrawal during repair blocks the stale failure summary and its confirmation', async (t) => {
  const s = setup(t);
  assert.ok(s.bundle.deepsec);
  s.bundle.deepsec.status = 'fail';
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  s.host.repair = async (job) => {
    s.approval.withdrawn.push(job.reference);
  };
  await s.run('reserve');
  assert.equal(await s.run('review'), 'blocked');
  const slot = `repair.${s.terminal.attempt}.${s.bundle.deepsec.reference}`;
  assert.equal(s.records().effect(s.id, slot)?.state, 'uncertain');
  assert.equal(s.records().remaining('native'), 70);
});

test('a concurrent cancellation, withdrawal or abort during decision prevents eligibility', async (t) => {
  for (const change of ['cancel', 'withdraw', 'abort', 'generation']) {
    const s = await automatic(t);
    await s.run('reserve');
    const controller = new AbortController();
    const baseline = s.ports.baseline;
    let checked = false;
    s.ports.baseline = async (...args) => {
      const proof = await baseline(...args);
      checked = true;
      if (change === 'cancel') s.records().reserve(s.terminal.operation, 'cancel', 0);
      if (change === 'withdraw') s.records().withdraw(s.terminal.receipt);
      if (change === 'abort') controller.abort();
      if (change === 'generation') s.host.generation++;
      return proof;
    };
    const result = await runOperator('guard', s.host, controller.signal);
    assert.equal(checked, true, change);
    assert.equal(result.state, 'blocked', change);
  }
});

test('unverified, withdrawn and stale findings cannot trigger repairs', async (t) => {
  const s = setup(t);
  assert.ok(s.bundle.deepsec);
  s.bundle.deepsec.status = 'fail';
  let writes = 0;
  s.host.repair = async () => {
    writes++;
  };
  await s.run('reserve');
  await s.run('review');
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  s.approval.withdrawn.push(s.bundle.deepsec.reference);
  await s.run('review');
  s.approval.withdrawn.length = 0;
  const read = s.ports.read;
  s.ports.read = async (signal) => ({ ...(await read(signal)), attempt: '0'.repeat(64) });
  await s.run('review');
  assert.equal(writes, 0);
});

test('shared ceiling covers cancellation and setup; no partial admission', async (t) => {
  const s = setup(t);
  s.records().reserve('a'.repeat(64), 'other', 21, s.host.permit.budget);
  assert.equal(await s.run('reserve'), 'blocked');
  assert.equal(s.records().remaining('native'), 79);
});
test('cancel with lost response is never repeated; charge remains reserved until terminal evidence', async (t) => {
  const s = setup(t);
  await s.run('reserve');
  const read = s.host.terminal;
  s.host.terminal = async () => null;
  assert.equal(await s.run('cancel'), 'blocked');
  assert.equal(await s.run('cancel'), 'blocked');
  assert.equal(s.counts.cancels, 1);
  assert.equal(s.records().remaining('native'), 20);
  s.host.terminal = read;
  s.terminal.state = 'cancelled';
  assert.equal(await s.run('recover'), 'blocked');
  assert.equal(s.records().effect(s.host.permit.operation, 'cancel')?.state, 'confirmed');
  assert.equal(s.records().remaining('native'), 70);
  assert.equal(await s.run('review'), 'blocked');
});
for (const failure of [
  'attempt',
  'generation',
  'revoked',
  'cost',
  'rollback',
  'omitted',
  'reopened',
  'automatic',
] as const)
  test(`no eligibility on ${failure}`, async (t) => {
    const taskFailure = failure === 'omitted' || failure === 'reopened';
    const s = taskFailure ? await automatic(t) : setup(t);
    await s.run('reserve');
    switch (failure) {
      case 'attempt':
        s.terminal.attempt = '4'.repeat(64);
        break;
      case 'generation':
        s.f.current.candidate.generation++;
        break;
      case 'revoked': {
        const read = s.host.terminal;
        s.host.terminal = async (...args) => {
          const value = await read(...args);
          s.authority.active = false;
          return value;
        };
        break;
      }
      case 'cost':
        s.terminal.cost = 81;
        break;
      case 'rollback':
        s.authority.active = false;
        break;
      case 'omitted':
        s.tasks.proofs = [];
        break;
      case 'reopened':
        s.tasks.current = s.tasks.frozen;
        break;
      case 'automatic': {
        const read = s.ports.read;
        s.ports.read = async (signal) => {
          const r = await read(signal);
          r.project.automaticPaths.push('git');
          return r;
        };
        break;
      }
    }
    if (taskFailure) assert.equal(await s.run('review'), 'passed');
    for (let i = 0; i < 2; i++)
      assert.equal(await s.run(taskFailure ? 'guard' : 'review'), 'blocked');
    if (failure === 'attempt' || failure === 'cost')
      assert.equal(s.records().remaining('native'), 20);
  });
test('scheduler defaults off; unknown release commands cannot trigger any provider work', async (t) => {
  const s = setup(t);
  assert.equal(await s.run('tick'), 'pending');
  for (const cmd of ['merge', 'preview', 'deploy', 'production'])
    assert.equal(await s.run(cmd as 'review'), 'blocked');
  assert.deepEqual(s.counts, { reads: 0, cancels: 0 });
});

test('an expired execution cannot reserve even with a longer host permit', async (t) => {
  const s = setup(t);
  s.f.approved.expires = s.f.now;
  assert.equal(await s.run('reserve'), 'blocked');
});

test('host tick reconciles readiness and due advisory once, retaining incomplete ticks on revocation', async (t) => {
  const s = setup(t);
  s.authority.scheduled = true;
  const log: boolean[] = [];
  let pages = 0,
    sweeps = 0;
  const deny = async () => {
    throw Error('no model or issue work');
  };
  const state = { queue: { items: [], findings: [], escalated: [] }, lastSweep: 0, pending: [] };
  const { repository, pr, head, base } = s.candidate;
  s.host.schedule = {
    current: () => s.authority.active && s.authority.scheduled,
    record: async (subject, at, complete) => {
      assert.equal(subject, s.id);
      assert.equal(at, s.f.now);
      log.push(complete);
    },
    readiness: {
      wake: async () => ({
        active: true,
        enabled: true,
        candidateId: s.id,
        lastChecked: 0,
        retryAfter: 0,
      }),
      current: async () => ({ repository, pr, head, base, open: true, draft: false }),
      timeline: async () => {
        pages++;
        return {
          events: [
            {
              id: 1,
              event: 'ready_for_review',
              created_at: new Date(s.f.now - 1000).toISOString(),
            },
          ],
          next: null,
        };
      },
      classification: async () => ({
        candidateId: s.id,
        complete: true,
        changed: [],
        uses: [],
        expires: s.expires,
      }),
      grant: async () => null,
      valid: deny,
      evaluate: deny,
    },
    advisory: {
      now: () => s.f.now,
      enabled: () => true,
      scope: () => ({ owner: 'reviewer', revision: 'b'.repeat(64) }),
      transaction: async (apply) => apply(state),
      authorized: () => true,
      outcome: () => null,
      findings: () => {
        sweeps++;
        return [];
      },
      delivery: {
        mode: 'controlled',
        records: s.records(),
        lock: deny,
        current: deny,
        approved: () => false,
        destination: deny,
        readback: deny,
        create: deny,
        update: deny,
      },
    },
  };
  assert.equal(await s.run('tick'), 'pending');
  assert.ok(pages > 0);
  assert.equal(sweeps, 1);
  assert.equal(s.records().effect(s.id, 'no-change')?.cost, 0);
  assert.equal(await s.run('tick'), 'pending');
  assert.equal(sweeps, 1);
  state.lastSweep = 0;
  const transaction = s.host.schedule.advisory.transaction;
  s.host.schedule.advisory.transaction = async (apply) => {
    s.authority.scheduled = false;
    return transaction(apply);
  };
  assert.equal(await s.run('tick'), 'blocked');
  assert.equal(state.lastSweep, 0);
  assert.equal(sweeps, 1);
  s.authority.scheduled = true;
  s.host.schedule.advisory.transaction = transaction;
  s.host.schedule.readiness.timeline = async () => {
    s.authority.scheduled = false;
    return { events: [], next: null };
  };
  assert.equal(await s.run('tick'), 'blocked');
  assert.deepEqual(log, [false, true, false, true, false, false]);
});

test('first push needs neither a fictitious PR nor invocation; only matching execution can settle it', async (t) => {
  const s = setup(t);
  const { pr: _, ...candidate } = s.f.approved.candidate;
  const { invocationId: __, candidate: ___, ...controls } = s.f.approved;
  const before = preflightId(candidate);
  const permit = { ...s.host.permit, execution: before, subject: before };
  const result = await runOperator('reserve', {
    preflight: { ...controls, candidate },
    permit,
    records: s.records(),
    now: () => s.f.now,
    authority: async () => ({ ...permit, active: true }),
  });
  assert.equal(result.state, 'pending');
  assert.equal(s.records().remaining('native'), 20);
  const approved = structuredClone(s.f.approved);
  for (const drift of [
    { controls: '0'.repeat(64) },
    { ref: 'refs/heads/other' },
    { attempt: 3 },
    { qualification: '9'.repeat(64) },
  ]) {
    s.host.approved = { ...approved, ...drift };
    s.terminal.attempt = attemptId(s.host.approved);
    assert.equal(await s.run('recover'), 'blocked');
    assert.equal(s.records().remaining('native'), 20);
  }
  s.host.approved = approved;
  s.terminal.attempt = attemptId(approved);
  assert.equal(await s.run('recover'), 'pending');
  assert.equal(s.records().remaining('native'), 70);
  assert.equal(await s.run('review'), 'passed');
});

test('recovery can settle an expired dispatch but cannot grant local eligibility', async (t) => {
  const s = setup(t);
  await s.run('reserve');
  s.authority.active = false;
  assert.equal(await s.run('recover'), 'blocked');
  assert.equal(s.counts.reads, 0);
  s.host.recovery = async () => ({
    operation: s.terminal.operation,
    execution: s.terminal.execution,
    teamId: s.f.approved.teamId,
    expires: s.expires,
    cancel: false,
  });
  assert.equal(await s.run('recover'), 'pending');
  assert.equal(s.records().remaining('native'), 70);
  assert.equal(await s.run('review'), 'blocked');
});
test('fresh terminal failure remains actionable even with unavailable aggregate', async (t) => {
  const s = setup(t);
  await s.run('reserve');
  s.disconnect();
  s.terminal.state = 'failed';
  assert.equal(await s.run('review'), 'failed');
  assert.equal(await s.run('review'), 'failed');
});
test('attempt replacement before settlement cannot consume the original reservation', async (t) => {
  const s = setup(t);
  await s.run('reserve');
  s.f.approved.invocationId = 'inv_changed';
  s.terminal.attempt = attemptId(s.f.approved);
  assert.equal(await s.run('recover'), 'blocked');
  assert.equal(s.records().remaining('native'), 20);
});
test('one provider receipt cannot settle two separate native operations', async (t) => {
  const s = setup(t);
  await s.run('reserve');
  assert.equal(await s.run('recover'), 'pending');
  s.authority.operation = s.terminal.operation = s.host.permit.operation = '3'.repeat(64);
  s.authority.maximum = s.host.permit.maximum = 50;
  assert.equal(await s.run('reserve'), 'pending');
  assert.equal(await s.run('recover'), 'blocked');
  assert.equal(s.records().remaining('native'), 20);
});

async function automatic(t: TestContext) {
  const s = setup(t);
  const live = await s.ports.read(new AbortController().signal);
  const deployment = {
    id: 'dpl_fixture',
    source: 'git' as const,
    head: s.candidate.head,
    project: live.project.id,
    environment: 'preview',
    projection: s.candidate.projection,
    origin: 'https://immutable.example.invalid',
    build: 'f'.repeat(64),
  };
  controlledGitPreview(live, s.f.now).deploymentId = deployment.id;
  s.ports.read = async () => ({
    ...live,
    preview: {
      deployment,
      smoke: {
        deploymentId: deployment.id,
        build: deployment.build,
        origin: deployment.origin,
        browser: 'webkit',
        cleanup: true,
        redirected: false,
        state: 'passed',
      },
    },
  });
  s.ports.grant = (action, id) => action === 'merge' && id === s.id;
  return s;
}

test('automatic CI produces evidence before task closure but cannot authorize release', async (t) => {
  const s = await automatic(t);
  let reads = 0;
  s.ports.tasks = s.ports.baseline = async () => {
    reads++;
    throw Error('not assembled yet');
  };
  await s.run('reserve');
  assert.equal(await s.run('review'), 'passed');
  assert.equal(reads, 0);
  assert.equal(await s.run('guard'), 'blocked');
  assert.ok(reads > 0);
  const live = await s.ports.read(AbortSignal.timeout(1000));
  assert.ok(live.preview?.smoke);
  live.preview.smoke.deploymentId = 'dpl_other';
  s.ports.read = async () => live;
  assert.equal(await s.run('review'), 'blocked');
});

test('guard command verifies merge eligibility only; a superseding failed attempt invalidates a prior success', async (t) => {
  const s = await automatic(t);
  const live = await s.ports.read(AbortSignal.timeout(1000));
  s.ports.read = async () => live;
  await s.run('reserve');
  const summary = await runOperator('guard', s.host);
  assert.equal(summary.state, 'passed');
  assert.equal(summary.check, 'Merge eligibility');
  assert.equal(summary.next, 'Merge eligible');
  assert.equal(await s.run('guard'), 'passed');
  s.f.approved.attempt++;
  s.terminal.attempt = live.attempt = attemptId(s.f.approved);
  s.terminal.state = 'failed';
  s.terminal.receipt = '9'.repeat(64);
  s.host.permit.operation = s.authority.operation = s.terminal.operation = '4'.repeat(64);
  s.host.permit.maximum = s.authority.maximum = 50;
  assert.equal(await s.run('reserve'), 'pending');
  assert.equal(await s.run('guard'), 'failed');
  assert.equal(await s.run('guard'), 'failed');
});

test('mandatory operator suites reject omissions, substitutions, duplicates and partial runs', async () => {
  const { operatorCoverage } = await import('../coverage.ts');
  const report = (suites: Record<string, number>) => {
    const passed = Object.entries(suites).map(
      ([suite, n]) => [`ops/review/tests/${suite}.test.ts`, n] as const,
    );
    const tests = Object.values(suites).reduce((a, b) => a + b, 0);
    return {
      counts: {
        tests,
        passed: tests,
        topLevel: tests,
        suites: 0,
        failed: 0,
        skipped: 0,
        todo: 0,
        cancelled: 0,
      },
      passed,
      deliberate: false,
    };
  };
  const core = report({
    acceptance: 46,
    aggregate: 7,
    baseline: 4,
    catchup: 5,
    'ci-dependencies': 10,
    ci: 171,
    decision: 46,
    'deepsec-integration': 3,
    deepsec: 13,
    evaluation: 33,
    export: 14,
    'factory-feedback': 5,
    'factory-recovery': 4,
    'factory-status': 4,
    'factory-trial': 6,
    factory: 5,
    gateway: 12,
    inventory: 30,
    issues: 22,
    main: 2,
    managed: 4,
    meter: 25,
    readiness: 65,
    recommendations: 52,
    records: 45,
    release: 13,
    repairs: 14,
    smoke: 11,
    storage: 7,
    't042-cutover': 7,
  });
  const workers = report({ 'worker-calibration': 4, 'worker-review': 5, worker: 6 });
  const check = (a = core, b = workers) => operatorCoverage(JSON.stringify(a), JSON.stringify(b));
  assert.equal(check(), 700);
  assert.throws(() => check({ ...core, passed: [...core.passed].reverse() }, workers));
  for (const lane of [core, workers]) {
    const reject = (value: typeof core) =>
      assert.throws(() => (lane === core ? check(value, workers) : check(core, value)));
    for (const [file, n] of lane.passed) {
      const other = lane.passed.filter(([name]) => name !== file);
      reject({ ...lane, passed: other });
      reject({ ...lane, passed: [...other, [file, n - 1], [other[0][0], 1]] });
      reject({ ...lane, passed: [...other, ['ops/review/tests/replacement.test.ts', n]] });
      reject({
        ...lane,
        passed: [...other.slice(1), [other[0][0], other[0][1] + 1], [file, n - 1]],
      });
    }
    for (const key of ['skipped', 'todo', 'cancelled', 'failed'])
      reject({ ...lane, counts: { ...lane.counts, [key]: 1 } });
  }
  assert.throws(() => check(workers, core));
  assert.throws(() => operatorCoverage('', JSON.stringify(workers)));
});

test('preflight-only recovery cancels once without PR or invocation and accounts for terminal setup cost', async (t) => {
  const s = setup(t);
  const { pr: _, ...candidate } = s.f.approved.candidate;
  const { invocationId: __, candidate: ___, ...controls } = s.f.approved;
  const execution = preflightId(candidate);
  const permit = { ...s.host.permit, execution, subject: execution };
  let cancelled = false;
  const before = {
    preflight: { ...controls, candidate },
    permit,
    records: s.records(),
    now: () => s.f.now,
    authority: async () => ({ ...permit, active: s.authority.active }),
    recovery: async () => ({ ...permit, cancel: true }),
    terminal: async () =>
      cancelled ? { ...s.terminal, state: 'cancelled' as const, attempt: null, execution } : null,
    cancel: s.host.cancel,
  };
  assert.equal((await runOperator('reserve', before)).state, 'pending');
  s.authority.active = false;
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await runOperator('cancel', { ...before, records: s.records() })).state,
      'blocked',
    );
  assert.equal(s.counts.cancels, 1);
  assert.equal(s.records().remaining('native'), 20);
  cancelled = true;
  assert.equal((await runOperator('recover', before)).state, 'blocked');
  assert.equal(s.records().remaining('native'), 70);
  assert.equal(s.records().effect(permit.operation, 'cancel')?.state, 'confirmed');
  assert.equal((await runOperator('review', before)).state, 'blocked');
});
test('late negative result cannot stand in for a newer attempt on the same candidate', async (t) => {
  const s = setup(t);
  await s.run('reserve');
  s.terminal.state = 'failed';
  const read = s.ports.read;
  s.ports.read = async (signal) => ({ ...(await read(signal)), attempt: 'f'.repeat(64) });
  assert.equal(await s.run('guard'), 'blocked');
  assert.equal(s.records().remaining('native'), 70);
});

function repairFixture(t: TestContext) {
  const s = setup(t);
  const pin: RepairAuthority = {
    repository: 1504831682,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    finding: '1'.repeat(64),
    grant: '2'.repeat(64),
    writer: 'vercel-agent',
    actor: 42,
    installation: 101,
    kind: 'provider',
    verified: true,
    linked: true,
    chat: true,
    publication: true,
    safeMetadata: true,
    quarantined: true,
    exclusive: true,
    privateHandoff: 'operator',
    expires: 200,
  };
  const proposal: RepairProposal = {
    repository: pin.repository,
    actor: 42,
    installation: 101,
    writer: pin.writer,
    finding: pin.finding,
    base: pin.head,
    head: 'c'.repeat(40),
    pr: 44,
    branch: 'vercel/repair',
    diff: '5'.repeat(64),
    state: 'open',
    newBranch: true,
    historyIntact: true,
    approvedDiff: true,
    noDeployment: true,
    safeMetadata: true,
  };
  let rows: RepairProposal[] = [];
  const calls: unknown[] = [];
  const ports = {
    records: s.records(),
    now: () => 100,
    current: async () => ({ ...pin }),
    history: async () => rows,
    request: async (...args: unknown[]) => {
      calls.push(args);
      throw Error('lost response');
    },
  };
  const run = () => runRepair({ ...pin }, { ...ports, records: s.records() });
  return {
    pin,
    proposal,
    calls,
    ports,
    run,
    observe: (...items: RepairProposal[]) => {
      rows = items;
    },
  };
}
test('lost Agent acknowledgement requires exact PR readback, never a duplicate or public finding', async (t) => {
  const f = repairFixture(t);
  assert.equal(await f.run(), 'uncertain');
  assert.equal(await f.run(), 'uncertain');
  assert.equal(f.calls.length, 1);
  assert.ok(Array.isArray(f.calls[0]));
  const args = f.calls[0];
  assert.equal(args.length, 1);
  assert.ok(args[0] instanceof AbortSignal);
  f.observe(f.proposal);
  assert.equal(await f.run(), 'proposed');
  assert.equal(await f.run(), 'proposed');
  f.proposal.head = 'd'.repeat(40);
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.calls.length, 1);
});
test('unauthorized, stale, unlinked, unsafe or unsupported fixes stay private', async (t) => {
  for (const change of [
    { verified: false },
    { chat: false },
    { publication: false },
    { safeMetadata: false },
    { linked: false },
    { quarantined: false },
    { exclusive: false },
    { privateHandoff: false },
    { expires: 100 },
    { actor: 0 },
    { installation: 0 },
    { repository: 1 },
    { kind: 'dependency' },
    { writer: 'other' },
    { message: 'private' },
  ]) {
    const f = repairFixture(t);
    Object.assign(f.pin, change);
    assert.equal(await f.run(), 'blocked', JSON.stringify(change));
    assert.equal(f.calls.length, 0);
  }
  const f = repairFixture(t);
  f.ports.history = async () => {
    f.pin.head = 'd'.repeat(40);
    return [];
  };
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.calls.length, 0);
});
test('Dependabot proposals are observed, not requested; one owner across grants and retries', async (t) => {
  const f = repairFixture(t);
  f.pin.kind = 'dependency';
  f.pin.writer = f.proposal.writer = 'dependabot';
  f.pin.chat = false;
  assert.equal(await f.run(), 'pending');
  f.proposal.base = f.pin.base;
  f.observe(f.proposal);
  assert.equal(await f.run(), 'proposed');
  f.pin.kind = 'provider';
  f.pin.writer = 'vercel-agent';
  f.pin.chat = true;
  f.pin.grant = '9'.repeat(64);
  f.observe();
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.calls.length, 0);
});
test('duplicate PRs, wrong actors, protected writes, disclosure, drift and bypasses cannot be accepted', async (t) => {
  for (const change of [
    { actor: 9 },
    { installation: 7 },
    { repository: 4 },
    { writer: 'dependabot' },
    { base: 'd'.repeat(40) },
    { head: 'a'.repeat(40) },
    { newBranch: false },
    { branch: 'main' },
    { diff: '' },
    { state: 'closed' },
    { historyIntact: false },
    { approvedDiff: false },
    { noDeployment: false },
    { safeMetadata: false },
    { pr: 0 },
    { finding: '2'.repeat(64) },
  ]) {
    const f = repairFixture(t);
    assert.equal(await f.run(), 'uncertain');
    f.observe(Object.assign(f.proposal, change));
    assert.equal(await f.run(), 'blocked', JSON.stringify(change));
    assert.equal(f.calls.length, 1);
  }
  const f = repairFixture(t);
  f.observe(f.proposal, f.proposal);
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.calls.length, 0);
});
test('concurrent requests serialize; private ownership prevents a competing public request', async (t) => {
  const f = repairFixture(t);
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.calls.length, 1);
  const other = repairFixture(t);
  other.pin.writer = 'coding-agent';
  other.pin.kind = 'private';
  other.pin.publication = false;
  assert.equal(await other.run(), 'private');
  other.pin.writer = 'vercel-agent';
  other.pin.kind = 'provider';
  other.pin.publication = true;
  assert.equal(await other.run(), 'blocked');
  assert.equal(other.calls.length, 0);
});

test('a proposal never substitutes for regression proof or new independent CI on the exact correction', async (t) => {
  const f = repairFixture(t);
  assert.equal(await f.run(), 'uncertain');
  f.observe(f.proposal);
  const proof = {
    pr: f.proposal.pr,
    head: f.proposal.head,
    base: f.proposal.base,
    regression: '3'.repeat(64),
    attempt: '4'.repeat(64),
    independent: true,
    ci: 'passed',
    deepsec: 'passed',
    prompts: 'passed',
  };
  const run = (change: object) =>
    runRepair(f.pin, { ...f.ports, review: async () => ({ ...proof, ...change }) });
  for (const change of [
    { regression: null },
    { independent: false },
    { head: f.pin.head },
    { pr: 1 },
    { base: f.pin.base },
    { ci: 'skipped' },
    { deepsec: 'failed' },
    { prompts: 'pending' },
  ])
    assert.equal(await run(change), 'blocked');
  assert.equal(await run({}), 'rechecked');
  assert.equal(f.calls.length, 1);
});

test('existing bot history forbids private takeover; failed readback preserves uncertainty', async (t) => {
  const f = repairFixture(t);
  f.observe(f.proposal);
  f.pin.kind = 'private';
  f.pin.writer = 'coding-agent';
  f.pin.publication = false;
  assert.equal(await f.run(), 'blocked');
  const g = repairFixture(t);
  const send = async () => {
    g.ports.history = async () => {
      throw Error('offline');
    };
  };
  assert.equal(await runRepair(g.pin, { ...g.ports, request: send }), 'uncertain');
});
test('cancellation or withdrawal during reconciliation cannot confirm a proposal', async (t) => {
  const f = repairFixture(t);
  await f.run();
  f.observe(f.proposal);
  const abort = new AbortController();
  assert.equal(
    await runRepair(
      f.pin,
      {
        ...f.ports,
        history: async () => {
          abort.abort();
          return [f.proposal];
        },
      },
      abort.signal,
    ),
    'blocked',
  );
  assert.equal(await f.run(), 'proposed');
  const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const id = sha(['repair-v1', f.pin.repository, f.pin.head, f.pin.finding]);
  const receipt = f.ports.records.effect(id, 'proposal')?.receipt;
  assert.ok(receipt);
  f.ports.records.withdraw(receipt);
  assert.equal(await f.run(), 'blocked');
});
test('a DeepSec repair route requires confirmed private delivery for the exact attempt', async (t) => {
  const f = repairFixture(t);
  const s = setup(t);
  assert.ok(s.bundle.deepsec);
  s.bundle.deepsec.status = 'fail';
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  const job = { subject: s.id, attempt: s.terminal.attempt, reference: s.bundle.deepsec.reference };
  f.pin.privateHandoff = { ...job };
  const run = () => runRepair(f.pin, { ...f.ports, records: s.records() });
  assert.equal(await run(), 'blocked');
  assert.equal(f.calls.length, 0);
  s.host.repair = async () => {};
  await s.run('reserve');
  assert.equal(await s.run('review'), 'failed');
  assert.equal(await run(), 'uncertain');
  assert.equal(f.calls.length, 1);
  f.pin.privateHandoff.attempt = '0'.repeat(64);
  assert.equal(await run(), 'blocked');
});
