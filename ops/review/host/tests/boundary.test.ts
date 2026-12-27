import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { routineReference } from '../../../../scripts/baseline/reviews.ts';
import { verifyBaseline } from '../../baseline.ts';
import { inspectCi } from '../../ci.ts';
import { candidateId, initializeRecords, openRecords } from '../../records.ts';
import { attemptId, dispatchBinding } from '../../release.ts';
import { baselineFixture } from '../../tests/baseline-fixture.ts';
import { nativeFixture } from '../../tests/ci-fixture.ts';
import { controlledReview } from '../../tests/rehearsal.ts';
import { localEvidence, stageBaseline } from '../assembly.ts';
import { terminalCiPorts } from '../boundary.ts';
import { hostCommand } from '../cli.ts';
import { collectHostedEvidence, type HostedReview, runHostedReview } from '../operator.ts';
import { joinChecks } from '../results.ts';
import { stageInstalled } from '../stage.ts';
import { publishPrivate, readPrivate } from '../store.ts';
import { verifyGitPreview } from '../vercel-get.ts';
import { makeStore } from './host-fixture.ts';
import { nativeRequest } from './native-fixture.ts';

function setup(t: TestContext, epoch?: number, attempt = 1) {
  const f = nativeFixture(attempt, nativeRequest().approved.ref, epoch);
  const { approved, boundary: audit } = f;
  const { candidate, ref } = approved;
  candidate.repository = 'mcteer/turas';
  f.current.candidate = structuredClone(candidate);
  f.tree.repositories.opaque = { owner: 'mcteer', name: 'turas' };
  audit.candidateId = candidateId(candidate);
  const { ledgerPath, checkpointPath } = makeStore(t);
  initializeRecords(ledgerPath, checkpointPath);
  const records = openRecords(ledgerPath, checkpointPath);
  const operation = createHash('sha256').update('one native dispatch').digest('hex');
  const budget = { unit: 'attempts' as const, limit: 1, scope: `native.${candidate.head}` };
  records.reserveNative(operation, dispatchBinding(approved, candidateId(candidate)), 1, budget);
  const deps = { records, audit: async () => f.witness() };
  const pulls = [
    {
      base: candidate.base,
      number: candidate.pr,
      branch: ref.slice('refs/heads/'.length),
      head: candidate.head,
    },
  ];
  const read = () =>
    inspectCi(
      approved,
      terminalCiPorts(approved, deps, {
        preview: f.preview,
        now: () => f.now,
        get: async (path) => structuredClone(f.read(path)),
        current: async () => structuredClone(f.current),
        pulls: async () => pulls,
      }),
    );
  const deployment = {
    id: f.preview.deploymentId,
    project: f.preview.projectId,
    head: candidate.head,
    source: 'git' as const,
    environment: 'preview',
    projection: candidate.projection,
    origin: 'https://turas-123456789-team.vercel.app',
    build: 'd'.repeat(64),
  };
  const live = {
    id: deployment.id,
    projectId: deployment.project,
    ownerId: approved.teamId,
    readyState: 'READY',
    target: null,
    url: deployment.origin.slice(8),
    gitSource: { type: 'github', repoId: 1504831682, ref: pulls[0].branch, sha: candidate.head },
    meta: {
      githubRepoId: '1504831682',
      githubCommitRef: pulls[0].branch,
      githubCommitSha: candidate.head,
    },
  };
  const send = async (args: string[], signal: AbortSignal) => {
    signal.throwIfAborted();
    const path = args.at(-1);
    assert.ok(path);
    const data = path === `/v13/deployments/${deployment.id}` ? live : f.read(path);
    return Buffer.from(`HTTP 200 OK\ncontent-type: application/json\n\n${JSON.stringify(data)}`);
  };
  const verifyPreview = (value: Parameters<typeof verifyGitPreview>[2], signal: AbortSignal) =>
    verifyGitPreview(approved, f.preview.projectId, value, signal, send);
  return { read, audit, deps, f, pulls, operation, budget, deployment, live, send, verifyPreview };
}

test('terminal reads fence withdrawals, cancellation and changes of PR ownership', async (t) => {
  const { deps, f, pulls } = setup(t);
  const { signal } = new AbortController();
  const provider = {
    preview: f.preview,
    now: () => f.now,
    get: async () => assert.fail(),
    current: async () => structuredClone(f.current),
    pulls: async () => pulls,
  };
  const ci = terminalCiPorts(f.approved, deps, provider);
  assert.deepEqual(await ci.current(signal), f.current);
  assert.deepEqual(await ci.boundary(signal), f.boundary);
  await assert.rejects(ci.current(AbortSignal.abort()));
  await assert.rejects(ci.boundary(AbortSignal.abort()));
  f.current.candidate.pr++;
  assert.equal(await ci.current(signal), null);
  f.current.candidate.pr--;
  deps.records.withdraw(f.approved.qualification);
  await assert.rejects(ci.current(signal));
  await assert.rejects(ci.boundary(signal));
});

test('terminal review requires the exact native V3 summary and independent audit', async (t) => {
  const s = setup(t);
  assert.equal((await s.read()).state, 'passed');
  const line = `TURAS_CI_V3 ${JSON.stringify(s.f.summary)}`;
  assert.deepEqual(s.f.messages(), [line]);
  assert.deepEqual(
    s.f.summary.steps.map((step) => step.name),
    ['lint', 'typecheck', 'test', 'security'],
  );
  const extra = `TURAS_CI_V3 ${JSON.stringify({ ...s.f.summary, build: '1'.repeat(64), smoke: '1'.repeat(64) })}`;
  for (const messages of [[], [line, line], [line.replace('V3', 'V2')], [extra]]) {
    s.f.messages = () => messages;
    assert.equal((await s.read()).state, 'blocked');
  }
});

test('terminal WebKit evidence binds the projection without a separate status or writer', async (t) => {
  const { f, read } = setup(t);
  assert.equal((await read()).state, 'passed');
  const marker = `TURAS_WEBKIT_V1 passed ${f.approved.candidate.projection}`;
  assert.deepEqual(
    f.browserLines.map((line) => line.message),
    [marker],
  );
  for (const message of ['TURAS_WEBKIT_V1 passed', `TURAS_WEBKIT_V1 passed ${'0'.repeat(64)}`]) {
    f.browserLines[0].message = message;
    assert.equal((await read()).state, 'blocked');
  }
  f.browserLines[0].message = marker;
  f.browserLines.push({ ...f.browserLines[0] });
  assert.equal((await read()).state, 'blocked');
});

test('a successful checks summary cannot substitute for the separate final WebKit task', async (t) => {
  const s = setup(t);
  assert.equal(s.f.webkit.definition.name, '//#ci:webkit');
  s.f.job.tasks.splice(s.f.job.tasks.indexOf(s.f.webkit), 1);
  s.f.taskRuns.splice(s.f.taskRuns.indexOf(s.f.webkit.run), 1);
  assert.equal((await s.read()).state, 'blocked');
});

test('no pass on replaced authority, missing custody, withdrawal, replay or expiry', async (t) => {
  for (const change of ['attempt', 'custody', 'withdraw', 'ledger', 'revoked', 'expired']) {
    const s = setup(t);
    if (change === 'attempt') s.audit.attempt++;
    if (change === 'custody') s.audit.custody = false;
    if (change === 'expired') s.audit.expires = s.f.now;
    if (change === 'revoked') s.deps.records.withdraw(attemptId(s.f.approved));
    if (change === 'ledger')
      s.deps.audit = async () => {
        s.deps.records.withdraw('d'.repeat(64));
        return s.audit;
      };
    if (change === 'withdraw') {
      let reads = 0;
      s.deps.audit = async () => {
        if (++reads > 1) throw Error('withdrawn');
        return s.audit;
      };
    }
    assert.equal((await s.read()).state, 'blocked', change);
  }
});

test('a changed live PR base invalidates terminal evidence even with the original head', async (t) => {
  const s = setup(t);
  s.pulls[0].base = '7'.repeat(40);
  assert.equal((await s.read()).state, 'blocked');
});

test('terminal review cannot move the execution to a different PR or reuse a competing head', async (t) => {
  const s = setup(t);
  s.pulls.push({ ...s.pulls[0], number: 11, branch: 'another' });
  assert.equal((await s.read()).state, 'blocked');
  s.pulls.pop();
  s.pulls[0].branch = '003-enforce-ci-gates';
  assert.equal((await s.read()).state, 'blocked');
});

for (const failed of [false, true, 'revoked'] as const)
  test(
    failed === 'revoked'
      ? 'revoked agent assignment denies delivery under the authority lock'
      : failed
        ? 'confirmed failure queues a single private workflow and remains failed on replay'
        : 'protected operator settles the native attempt and returns a local verdict without a publisher',
    async (t) => {
      const { deps, f, pulls, operation, budget, audit } = setup(t);
      const { approved } = f;
      const { ports, candidate, id, bundle, approval } = controlledReview(f);
      const { generation } = candidate;
      const permit = {
        operation,
        budget,
        execution: candidateId(approved.candidate),
        subject: id,
        teamId: approved.teamId,
        maximum: 1,
        expires: approved.expires,
      };
      const network = t.mock.method(globalThis, 'fetch', async () =>
        assert.fail('unexpected network access'),
      );
      t.after(() => assert.equal(network.mock.callCount(), 0));
      const host: HostedReview = {
        approved,
        generation,
        permit,
        records: deps.records,
        ports,
        sources: deps,
        provider: { ...ports.ci, pulls: async () => pulls },
        authority: async () => ({ ...permit, active: true }),
        terminal: async () => ({
          operation,
          execution: permit.execution,
          attempt: attemptId(approved),
          state: 'succeeded',
          receipt: '2'.repeat(64),
          cost: null,
          shutdown: '5'.repeat(64),
        }),
        cancel: async () => assert.fail(),
      };
      if (failed) {
        const { root } = makeStore(t);
        let locked = false,
          read = false;
        host.repairInbox = {
          root,
          withAuthority: async (signal, run) => {
            signal.throwIfAborted();
            locked = true;
            try {
              return await run();
            } finally {
              locked = false;
            }
          },
          current: (value) => {
            assert.ok(locked);
            assert.deepEqual(value, job);
            read = true;
            return failed !== 'revoked';
          },
        };
        assert.ok(bundle.deepsec);
        bundle.deepsec.status = 'fail';
        approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
        const job = {
          subject: id,
          attempt: attemptId(approved),
          reference: bundle.deepsec.reference,
        };
        const workflow = createHash('sha256').update(JSON.stringify(job)).digest('hex');
        const path = join(root, `failure-${workflow}.json`);
        assert.equal((await runHostedReview('review', host)).state, 'failed');
        assert.ok(read);
        if (failed === 'revoked') {
          assert.equal(readdirSync(root).filter((x) => x.startsWith('failure-')).length, 0);
          return;
        }
        assert.deepEqual(JSON.parse(readPrivate(path)), job);
        assert.equal(
          deps.records.effect(id, `repair.${job.attempt}.${job.reference}`)?.state,
          'confirmed',
        );
        assert.equal((await runHostedReview('review', host)).state, 'failed');
        assert.deepEqual(
          readdirSync(root).filter((x) => x.startsWith('failure-')),
          [`failure-${workflow}.json`],
        );
        return;
      }
      const verdict = await runHostedReview('review', host);
      assert.ok(
        'elapsed' in verdict && Number.isSafeInteger(verdict.elapsed) && verdict.elapsed >= 0,
      );
      assert.deepEqual(verdict, {
        state: 'passed',
        check: 'CI review',
        elapsed: verdict.elapsed,
        owner: 'operator',
        next: 'Collect baseline evidence',
      });
      assert.equal(deps.records.effect(operation, 'native')?.state, 'confirmed');
      assert.equal(deps.records.remaining(budget.scope), 0);
      audit.custody = false;
      assert.equal((await runHostedReview('review', host)).state, 'blocked');
      assert.equal((await runHostedReview('guard', host)).state, 'blocked');
    },
  );

function failNativeGate(f: ReturnType<typeof nativeFixture>) {
  const runs = [f.invocation, ...f.history, f.job.run, f.deepsec.run, f.prompt.run, f.webkit.run];
  const original = structuredClone(runs);
  for (const inv of [f.invocation, ...f.history])
    inv.completed.conclusion = inv.runConclusion.result = 'failed';
  for (const run of [f.job.run, f.deepsec.run]) run.completed.conclusion.result = 'failed';
  for (const run of [f.prompt.run, f.webkit.run]) {
    Reflect.deleteProperty(run, 'started');
    run.completed.conclusion.result = 'skipped';
  }
  return () => {
    for (const [index, run] of runs.entries()) Object.assign(run, original[index]);
  };
}

test('a successful retry cannot reuse the failed attempt’s review or browser result', async (t) => {
  const first = setup(t);
  failNativeGate(first.f);
  assert.equal((await first.read()).state, 'failed');

  const { f, deps, pulls } = setup(t, undefined, 2);
  const previous = f.history[0];
  previous.runConclusion.result = previous.completed.conclusion = 'failed';
  const { candidate, ports, bundle } = controlledReview(f);
  const collect = () =>
    collectHostedEvidence({
      approved: f.approved,
      generation: candidate.generation,
      sources: deps,
      records: deps.records,
      provider: { ...ports.ci, pulls: async () => pulls },
      review: ports.review,
    });
  const retry = await collect();
  assert.ok(retry && bundle.deepsec);
  const rows = retry.observations;
  assert.deepEqual(
    rows.map((row) => row.command),
    ['ci:gate', 'deepsec', 'prompt-diff', 'hosted'],
  );
  assert.ok(rows.every((row) => row.run === attemptId(f.approved)));
  assert.deepEqual(rows[0].artifacts, [
    createHash('sha256').update(JSON.stringify(bundle)).digest('hex'),
  ]);

  bundle.deepsec.attempt = attemptId(first.f.approved);
  assert.equal(await collect(), null);
  bundle.deepsec.attempt = attemptId(f.approved);
  f.webkit.run.invocationAttempt = 1;
  assert.equal(await collect(), null);
  f.webkit.run.invocationAttempt = 2;
  assert.deepEqual(
    (await collect())?.observations.map((row) => row.artifacts),
    rows.map((row) => row.artifacts),
  );
});

test('terminal joins issued check outputs with the real provider adapter; stale, mismatched and withdrawn inputs fail', async (t) => {
  const { deps, f, pulls, audit, deployment, live, verifyPreview } = setup(t);
  const { ports, bundle, approval } = controlledReview(f);
  const grant = { ...nativeRequest({ requestedAt: f.now - 2 }), approved: f.approved };
  grant.plan.projectId = f.preview.projectId;
  const { root } = makeStore(t);
  const { deepsec, prompt } = bundle;
  assert.ok(deepsec && prompt);
  const { attempt, reference } = deepsec;
  const request = createHash('sha256').update(JSON.stringify(grant)).digest('hex');
  const observation = {
    request,
    current: f.current,
    audit,
    input: bundle.input,
    withdrawn: [],
    browser: {
      preview: { deployment },
    },
    issued: f.now - 1,
    expires: f.now + 5000,
  };
  const path = (name: string) => join(root, `${name}-${attempt}.json`);
  const put = (name: string, data: unknown) =>
    writeFileSync(path(name), JSON.stringify(data), { mode: 0o600 });
  const joinResults = () =>
    joinChecks({
      grant,
      root,
      records: deps.records,
      signal: AbortSignal.timeout(10000),
      now: () => f.now,
      active: () => true,
      provider: {
        ...ports.ci,
        verifyPreview,
        pulls: async () => pulls.map((p) => ({ ...p, draft: false })),
      },
    });
  put('observation', { ...observation, browser: undefined });
  const rejected = { ...prompt, status: 'fail' };
  put('prompt', { decision: rejected, changed: null });
  await assert.rejects(joinResults, { name: 'CheckFailed' });
  for (const invalid of [{ expires: f.now }, { attempt: 'b'.repeat(64) }, { unexpected: true }]) {
    put('prompt', { decision: { ...rejected, ...invalid }, changed: null });
    await assert.rejects(joinResults, (e: Error) => e.name !== 'CheckFailed');
  }
  put('prompt', { decision: rejected, changed: null });
  put('observation', { ...observation, withdrawn: [prompt.reference] });
  await assert.rejects(joinResults, (e: Error) => e.name !== 'CheckFailed');
  put('prompt', {});
  // A confirmed failed task must not disappear behind absent Preview metadata.
  const restore = failNativeGate(f);
  put('observation', { ...observation, browser: undefined });
  await assert.rejects(joinResults, { name: 'CheckFailed' });
  restore();
  await assert.rejects(joinResults, (e: Error) => e.name !== 'CheckFailed');
  put('observation', observation);
  await assert.rejects(joinResults);
  put('prompt', { decision: prompt, changed: null });
  // Successful checks and a ready Preview cannot authenticate a running task.
  const runs = [f.invocation, ...f.history, f.job.run, f.webkit.run];
  const terminal = structuredClone(runs);
  for (const run of runs) Reflect.deleteProperty(run, 'completed');
  for (const invocation of [f.invocation, ...f.history]) {
    invocation.status = 'awaiting_jobs';
    Reflect.deleteProperty(invocation, 'runConclusion');
  }
  assert.equal((await f.inspect()).state, 'pending');
  await assert.rejects(joinResults);
  assert.equal(
    readdirSync(root).some((name) => name.startsWith('capture-checks-')),
    false,
  );
  for (const [index, run] of runs.entries()) Object.assign(run, terminal[index]);
  live.gitSource.sha = 'b'.repeat(40);
  await assert.rejects(joinResults);
  live.gitSource.sha = deployment.head;
  const result = await joinResults();
  const body = JSON.parse(result.read());
  assert.deepEqual(body.bundle, bundle);
  assert.equal(body.input, approval.input);
  assert.equal((await joinResults()).read(), result.read());
  // A stale private file cannot override the authenticated provider task.
  put('deepsec', { status: 'fail' });
  assert.equal((await joinResults()).read(), result.read());
  f.deepsec.run.invocationAttempt++;
  await assert.rejects(joinResults);
  f.deepsec.run.invocationAttempt--;
  put('observation', { ...observation, request: 'a'.repeat(64) });
  await assert.rejects(joinResults);
  put('observation', { ...observation, withdrawn: [reference] });
  await assert.rejects(joinResults);
  put('observation', observation);
  put('prompt', { decision: { ...prompt, attempt: 'b'.repeat(64) }, changed: null });
  await assert.rejects(joinResults);
  for (const inv of [f.invocation, ...f.history])
    inv.completed.conclusion = inv.runConclusion.result = 'failed';
  for (const run of [f.job.run, f.webkit.run]) run.completed.conclusion.result = 'failed';
  await assert.rejects(joinResults, { name: 'CheckFailed' });
});

test('BASE04 collection requires independent current records, not a completed baseline or App', async (t) => {
  // The isolated verifier uses the real clock; leave time for all fixture variants.
  const { deps, f, pulls, audit, deployment, live, send, verifyPreview } = setup(
    t,
    Date.now() + 60000,
  );
  const { ports, candidate, bundle, approval } = controlledReview(f);
  assert.ok(bundle.deepsec);
  approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  const host = {
    approved: f.approved,
    generation: candidate.generation,
    sources: deps,
    records: deps.records,
    provider: { ...ports.ci, pulls: async () => pulls },
    review: ports.review,
  };
  const collect = () => collectHostedEvidence(host);
  const first = await collect();
  assert.ok(first);
  assert.deepEqual(
    first.observations.map((o) => o.command),
    ['ci:gate', 'deepsec', 'prompt-diff', 'hosted'],
  );
  assert.deepEqual(first.observations[0].artifacts, [first.aggregate.decision.reference]);
  assert.equal(first.observations[2].observed, 'unchanged');
  const hosted = createHash('sha256')
    .update(
      JSON.stringify([
        'turas-native-ci/v3',
        candidateId(f.approved.candidate),
        attemptId(f.approved),
        f.approved.controls,
        f.approved.qualification,
        f.summary,
      ]),
    )
    .digest('hex');
  assert.deepEqual(first.observations[3].artifacts, [hosted]);
  assert.ok(
    first.observations.every(
      (o) => o.run === attemptId(f.approved) && o.revision === candidate.head,
    ),
  );
  assert.ok(bundle.prompt);
  bundle.prompt.status = 'pass';
  approval.changed = true;
  approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  assert.equal(await collect(), null);
  const evaluation = '4'.repeat(64),
    human = '5'.repeat(64);
  const changed = async () => ({
    candidate: approval.candidate,
    attempt: approval.attempt,
    prompt: bundle.prompt?.reference ?? '',
    evaluation,
    human,
  });
  const result = await collectHostedEvidence({ ...host, changed });
  assert.ok(result);
  assert.deepEqual(
    result.observations.slice(2).map((o) => o.observed),
    ['changed', 'pass', 'pass', 'pass'],
  );
  assert.deepEqual(
    result.observations.slice(-2).map((o) => o.artifacts),
    [[evaluation], [human]],
  );
  assert.equal(
    await collectHostedEvidence({
      ...host,
      changed: async () => ({ ...(await changed()), attempt: '0'.repeat(64) }),
    }),
    null,
  );
  // Exercise actual staging and isolated verification, with synthetic issuers only.
  const policy = '6'.repeat(64);
  const original = bundle.prompt.reference;
  const machine = async () => ({
    candidate: approval.candidate,
    attempt: approval.attempt,
    prompt: bundle.prompt?.reference ?? '',
    evaluation,
    policy,
  });
  assert.equal(await collectHostedEvidence({ ...host, changed: machine }), null);
  const reference = routineReference(approval.candidate, approval.attempt, policy, evaluation);
  bundle.prompt.reference = reference;
  approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  assert.equal(
    await collectHostedEvidence({ ...host, changed: machine }),
    null,
    'the approved prompt must itself bind machine review',
  );
  Object.assign(bundle.prompt, { routine: { policy, evaluation } });
  approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  assert.equal(
    await collectHostedEvidence({
      ...host,
      changed: async () => ({ ...(await machine()), human }),
    }),
    null,
  );
  assert.equal(
    await collectHostedEvidence({ ...host, changed }),
    null,
    'machine approval cannot become a human approval',
  );
  const automated = await collectHostedEvidence({ ...host, changed: machine });
  assert.ok(automated);
  assert.equal(automated.observations.at(-1)?.command, 'policy-approval');
  for (const sample of [automated, first, result]) {
    if (sample !== automated) {
      bundle.prompt.reference = original;
      Reflect.deleteProperty(bundle.prompt, 'routine');
    }
    if (sample === first) {
      bundle.prompt.status = 'not-applicable';
      approval.changed = false;
      approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
    }
    const { bundle: ledger, detached } = baselineFixture(sample.aggregate.decision);
    const root = makeStore(t).root;
    const put = (name: string, data: unknown) =>
      writeFileSync(join(root, `${name}.json`), JSON.stringify(data), { mode: 0o400 });
    const local = ledger.observations.filter((o) => o.environment !== 'CI');
    const manifest = {
      ...detached.storageManifest,
      revision: ledger.revision,
      input: ledger.input,
      platform: 'linux',
      arch: 'arm64',
    };
    put('storage-manifest', manifest);
    put(
      'observations-wa',
      local.filter((o) => ['author', 'operator'].includes(o.contributor)),
    );
    put(
      'observations-wb',
      local.filter((o) => o.contributor === 'second'),
    );
    put(
      'observations-we',
      local.filter((o) => o.contributor === ledger.reviewer),
    );
    const pins = {
      revision: ledger.revision,
      input: ledger.input,
      storage: manifest.digest,
      reviewer: ledger.reviewer,
    };
    const body: {
      purpose: string;
      attempt: string;
      issued: number;
      expires: number;
      current: typeof f.current;
      bundle: typeof bundle;
      input: string;
      withdrawn: string[];
      audit: typeof audit;
      changed: Awaited<ReturnType<typeof changed | typeof machine>> | null;
      browser: { preview: { deployment: typeof deployment } };
      pins: typeof pins;
    } = {
      purpose: 'turas-ci-checks/v1',
      browser: {
        preview: { deployment },
      },
      attempt: attemptId(host.approved),
      issued: f.now - 1,
      expires: f.approved.expires,
      current: f.current,
      bundle,
      input: pins.input,
      withdrawn: [] as string[],
      audit,
      changed: sample === automated ? await machine() : approval.changed ? await changed() : null,
      pins,
    };
    let raw: string = JSON.stringify(body),
      draft = false;
    let active = true;
    const grant = { ...nativeRequest({ requestedAt: f.now - 2 }), approved: host.approved };
    grant.plan.projectId = f.preview.projectId;
    const request = createHash('sha256').update(JSON.stringify(grant)).digest('hex');
    const stage = (binding = request): ReturnType<typeof stageInstalled> =>
      stageInstalled({
        root,
        request: binding,
        read: () => raw,
        active: () => active,
        approved: host.approved,
        records: deps.records,
        provider: {
          ...host.provider,
          verifyPreview,
          pulls: async () => pulls.map((p) => ({ ...p, draft })),
        },
      });
    assert.equal(localEvidence(root, pins).length, 46);
    for (const bad of [
      { storage: '0'.repeat(64) },
      { revision: '0'.repeat(40) },
      { input: '0'.repeat(64) },
      { reviewer: 'author' },
    ])
      assert.throws(() => localEvidence(root, { ...pins, ...bad }));
    const before = readdirSync(root);
    assert.equal(
      await stageBaseline({ ...host, changed, generation: host.generation + 1 }, root, pins, {
        reference: '1'.repeat(64),
        request,
        issued: body.issued,
        expires: body.expires,
      }),
      null,
    );
    assert.deepEqual(readdirSync(root), before);
    active = false;
    assert.equal(await stage(), null);
    active = true;
    draft = true;
    assert.equal(await stage(), null);
    draft = false;
    raw = raw.replace(body.attempt, '0'.repeat(64));
    assert.equal(await stage(), null);
    body.attempt = attemptId({ ...host.approved, attempt: host.approved.attempt + 1 });
    raw = JSON.stringify(body);
    assert.equal(await stage(), null, 'a record for another attempt is not reusable');
    body.attempt = attemptId(host.approved);
    body.expires = f.now;
    raw = JSON.stringify(body);
    assert.equal(await stage(), null);
    body.expires = f.now + 1000;
    raw = JSON.stringify(body);
    assert.deepEqual(readdirSync(root), before);
    // The three alternative outcomes do not supersede one another.
    const capturedStore = makeStore(t);
    initializeRecords(capturedStore.ledgerPath, capturedStore.checkpointPath);
    const captureRecords = openRecords(capturedStore.ledgerPath, capturedStore.checkpointPath);
    const write = (kind: string, value: unknown) =>
      publishPrivate(
        join(capturedStore.root, `${kind}-${body.attempt}.json`),
        JSON.stringify(value),
      );
    const { deepsec, prompt } = bundle;
    assert.ok(deepsec && prompt);
    write('prompt', { decision: prompt, changed: body.changed });
    write('observation', {
      request,
      current: body.current,
      audit,
      input: body.input,
      withdrawn: [],
      browser: body.browser,
      issued: body.issued,
      expires: body.expires,
      pins,
    });
    const deliver = async (failAfterJoin = false) => {
      const joined = await joinChecks({
        root: capturedStore.root,
        grant,
        records: captureRecords,
        now: () => f.now,
        signal: AbortSignal.timeout(10000),
        active: () => active,
        provider: {
          ...host.provider,
          verifyPreview,
          pulls: async () => pulls.map((p) => ({ ...p, draft })),
        },
      });
      if (failAfterJoin) {
        for (const inv of [f.invocation, ...f.history])
          inv.completed.conclusion = inv.runConclusion.result = 'failed';
        for (const run of [f.job.run, f.webkit.run]) run.completed.conclusion.result = 'failed';
      }
      raw = joined.read();
      return stageInstalled({ ...joined, root });
    };
    if (sample === first) {
      const cwd = makeStore(t).root;
      mkdirSync(join(cwd, '.vercel'));
      const scope = (projectId: string) =>
        writeFileSync(
          join(cwd, '.vercel', 'project.json'),
          JSON.stringify({ projectId, orgId: f.approved.teamId, projectName: 'fixture' }),
        );
      const argv = ['verify', '--store', capturedStore.root, '--baseline', root];
      let time = f.now;
      const run = (...extra: string[]) =>
        hostCommand([...argv, ...extra], {
          cwd,
          now: () => time,
          send,
          pulls: async () => pulls.map((p) => ({ ...p, draft })),
        });
      const output = t.mock.method(console, 'log', () => {});
      scope(f.preview.projectId);
      assert.equal(await run(), 2, 'missing grant');
      capturedStore.saveGrant({ version: 1, request: grant, savedAt: f.now });
      assert.equal(await run(), 2, 'unregistered ref');
      capturedStore.addRef({
        ref: f.approved.ref,
        head: f.approved.candidate.head,
        writer: 14141920,
        createdAt: f.now,
      });
      scope('prj_other');
      assert.equal(await run(), 2, 'wrong linked project');
      scope(f.preview.projectId);
      assert.equal(await run('--evidence', root), 2);
      time = grant.approved.expires;
      assert.equal(await run(), 2, 'expired grant');
      time = f.now;
      const restore = failNativeGate(f);
      assert.equal(await run(), 1, 'authenticated failed check');
      argv[4] = join(root, 'not-staged');
      assert.equal(await run(), 1, 'failure does not depend on a staged baseline');
      argv[4] = root;
      restore();
      live.readyState = 'ERROR';
      assert.equal(await run(), 2, 'unready Preview');
      live.readyState = 'READY';
      assert.equal(output.mock.callCount(), 0);
      assert.deepEqual(readdirSync(root), before);
      argv.splice(0, argv.length, 'collect', '--store', capturedStore.root);
      assert.equal(await run('--baseline', root), 2);
      assert.equal(await run(), 0, 'collect hosted evidence without any baseline');
      const receipt = JSON.parse(output.mock.calls[0].arguments[0]);
      assert.equal(receipt.state, 'collected');
      assert.equal(receipt.reference, sample.aggregate.decision.reference);
      const path = join(capturedStore.root, `hosted-${receipt.attestation}.json`);
      const saved = readPrivate(path);
      const rows = JSON.parse(saved).observations;
      assert.deepEqual(
        rows.map((r: { command: string }) => r.command),
        ['ci:gate', 'deepsec', 'prompt-diff', 'hosted'],
      );
      assert.equal(rows[0].artifacts[0], receipt.reference);
      assert.equal(await run(), 0);
      assert.equal(readPrivate(path), saved);
      assert.deepEqual(readdirSync(root), before);
      writeFileSync(path, '{}');
      assert.equal(await run(), 2, 'never trust or replace a conflicting receipt');
      writeFileSync(path, saved);
      output.mock.resetCalls();
      argv.splice(0, argv.length, 'verify', '--store', capturedStore.root, '--baseline', root);
      assert.equal(await run(), 0);
      assert.equal(output.mock.callCount(), 1);
      const summary = JSON.parse(output.mock.calls[0].arguments[0]);
      output.mock.restore();
      assert.deepEqual(Object.keys(summary).sort(), [
        'attestation',
        'digest',
        'stagedDigest',
        'state',
      ]);
      assert.equal(summary.state, 'verified');
      for (const key of ['digest', 'attestation', 'stagedDigest'])
        assert.match(summary[key], /^[a-f0-9]{64}$/);
    }
    const staged = await deliver();
    assert.ok(staged);
    const bytes = readPrivate(staged.path);
    if (sample === first) {
      live.url = 'turas-987654321-team.vercel.app';
      assert.equal(await stage(), null, 'Preview changed after joining');
      live.url = deployment.origin.slice(8);
      assert.equal(readPrivate(staged.path), bytes);
    }
    const { bundle: assembled, aggregate } = JSON.parse(bytes);
    assert.deepEqual(aggregate.decision, sample.aggregate.decision);
    assert.equal(aggregate.expires, body.expires);
    assert.equal(assembled.observations.length, local.length + sample.observations.length);
    assert.deepEqual(
      assembled.observations
        .slice(0, local.length)
        .map((o: { id: string }) => o.id)
        .sort(),
      local.map((o) => o.id).sort(),
    );
    detached.approvedDigest = createHash('sha256').update(JSON.stringify(assembled)).digest('hex');
    if (sample === automated) {
      assert.equal(
        (await verifyBaseline(assembled, detached, AbortSignal.timeout(10000))).status,
        2,
      );
      Object.assign(detached, { policyApproval: policy });
      const mislabel = structuredClone(assembled);
      const row = mislabel.observations.find(
        (o: { command: string }) => o.command === 'policy-approval',
      );
      row.scenario = row.command = 'human-approval';
      const approvedDigest = createHash('sha256').update(JSON.stringify(mislabel)).digest('hex');
      assert.equal(
        (
          await verifyBaseline(
            mislabel,
            { ...detached, approvedDigest },
            AbortSignal.timeout(10000),
          )
        ).status,
        2,
      );
    }
    assert.equal((await verifyBaseline(assembled, detached, AbortSignal.timeout(10000))).status, 0);
    assert.equal(staged.verified, true);
    assert.deepEqual(await deliver(), staged);
    assert.equal(await stage('a'.repeat(64)), null, 'same execution with a different grant');
    for (const patch of [
      { deepsec: undefined },
      { deepsec: { ...bundle.deepsec, status: 'fail' } },
      { prompt: undefined },
      { input: 'a'.repeat(64) },
    ]) {
      raw = JSON.stringify({ ...body, bundle: { ...bundle, ...patch } });
      assert.equal(await stage(), null);
    }
    raw = JSON.stringify({ ...body, withdrawn: [bundle.deepsec?.reference] });
    assert.equal(await stage(), null);
    assert.equal(readPrivate(staged.path), bytes);
    body.issued = f.now;
    body.expires = f.now + 2000;
    raw = JSON.stringify(body);
    const renewed = await stage();
    assert.ok(renewed);
    assert.notEqual(renewed.path, staged.path);
    assert.equal(JSON.parse(readPrivate(renewed.path)).aggregate.expires, body.expires);
    assert.equal(readPrivate(staged.path), bytes);
    if (sample === result) {
      await assert.rejects(deliver(true), { name: 'CheckFailed' });
      for (const inv of [f.invocation, ...f.history])
        inv.completed.conclusion = inv.runConclusion.result = 'succeeded';
      for (const run of [f.job.run, f.webkit.run]) run.completed.conclusion.result = 'succeeded';
    }
    if (sample === first) {
      bundle.prompt.status = 'pass';
      approval.changed = true;
      approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
    }
  }
  let calls = 0;
  assert.equal(
    await collectHostedEvidence({
      ...host,
      changed: async () => ({
        ...(await changed()),
        human: ++calls === 1 ? human : '7'.repeat(64),
      }),
    }),
    null,
  );
  deps.records.withdraw(human);
  assert.equal(await collectHostedEvidence({ ...host, changed }), null);
  audit.custody = false;
  assert.equal(
    await collectHostedEvidence({
      ...host,
      changed: async () => ({ ...(await changed()), human: '6'.repeat(64) }),
    }),
    null,
  );
});
