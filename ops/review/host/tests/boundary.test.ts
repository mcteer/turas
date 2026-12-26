import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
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
import { receiveDelivery } from '../broker-delivery.ts';
import { captureEvidence } from '../capture.ts';
import { collectHostedEvidence, type HostedReview, runHostedReview } from '../operator.ts';
import { stageInstalled } from '../stage.ts';
import { readPrivate } from '../store.ts';
import { makeStore } from './host-fixture.ts';
import { nativeRequest } from './native-fixture.ts';

function setup(t: TestContext, admitted = true) {
  const f = nativeFixture(1, nativeRequest().approved.ref);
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
  if (admitted) {
    const challenge = '5'.repeat(64);
    const binding = createHash('sha256')
      .update(JSON.stringify(['webkit-v1', attemptId(approved), challenge, '6'.repeat(64), 0]))
      .digest('hex');
    records.reserve(challenge, 'browser.status', 0);
    const receipt = `${binding}.${'7'.repeat(64)}`;
    records.confirm(challenge, 'browser.status', receipt, 0, (value) => value === receipt);
  }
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
  return { read, audit, deps, f, pulls, operation, budget };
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

test('terminal WebKit logs without their confirmed approval cannot establish a pass', async (t) => {
  const missing = setup(t, false);
  assert.equal((await missing.read()).state, 'blocked');
  const revoked = setup(t);
  revoked.deps.records.withdraw('6'.repeat(64));
  assert.equal((await revoked.read()).state, 'blocked');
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

test('BASE04 collection requires independent current records, not a completed baseline or App', async (t) => {
  const { deps, f, pulls, audit } = setup(t);
  const { ports, candidate, bundle, approval } = controlledReview(f);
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
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const body: {
      purpose: 'turas-baseline-review/v1';
      attempt: string;
      issued: number;
      expires: number;
      current: typeof f.current;
      review: Awaited<ReturnType<typeof ports.review>>;
      audit: typeof audit;
      changed: Awaited<ReturnType<typeof changed | typeof machine>> | null;
      browser: { preview: { deployment: { project: string; id: string } } };
      pins: typeof pins;
    } = {
      purpose: 'turas-baseline-review/v1',
      browser: {
        preview: { deployment: { project: f.preview.projectId, id: f.preview.deploymentId } },
      },
      attempt: attemptId(host.approved),
      issued: f.now - 1,
      expires: f.approved.expires,
      current: f.current,
      review: await ports.review(candidateId(candidate), AbortSignal.timeout(5000)),
      audit,
      changed: sample === automated ? await machine() : approval.changed ? await changed() : null,
      pins,
    };
    const signed = (): string =>
      JSON.stringify({
        body,
        signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString('base64url'),
      });
    let raw: string = signed(),
      draft = false;
    let active = true;
    const stage = (): ReturnType<typeof stageInstalled> =>
      stageInstalled({
        root,
        publicKey,
        read: () => raw,
        active: () => active,
        approved: host.approved,
        records: deps.records,
        provider: { ...host.provider, pulls: async () => pulls.map((p) => ({ ...p, draft })) },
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
    raw = signed();
    assert.equal(await stage(), null, 'a signed record for another attempt is not reusable');
    body.attempt = attemptId(host.approved);
    body.expires = f.now;
    raw = signed();
    assert.equal(await stage(), null);
    body.expires = f.now + 1000;
    raw = signed();
    assert.deepEqual(readdirSync(root), before);
    const broker = makeStore(t).root;
    const reader = readFileSync(new URL('../evidence-reader.ts', import.meta.url));
    writeFileSync(join(broker, 'evidence-reader.mjs'), reader, { mode: 0o400 });
    writeFileSync(
      join(broker, 'baseline-reviewer.pem'),
      publicKey.export({ type: 'spki', format: 'pem' }),
      { mode: 0o400 },
    );
    const grant = { ...nativeRequest({ requestedAt: f.now - 2 }), approved: host.approved };
    const deliver = async () => {
      const signal = AbortSignal.timeout(10000);
      const source = { root: broker, role: 'review' as const, grant, now: () => f.now };
      const delivery = await receiveDelivery(Readable.from([Buffer.from(signed())]), signal, {
        ...source,
        active: () => active,
      });
      const capture = await captureEvidence({
        ...source,
        publicKey,
        reader: createHash('sha256').update(reader).digest('hex'),
        signal,
        available: (ref) => deps.records.available(ref),
      });
      raw = capture.read();
      assert.equal(raw, delivery.read());
      return stage();
    };
    const staged = await deliver();
    assert.ok(staged);
    const bytes = readPrivate(staged.path);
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
    assert.equal(staged.verified, false);
    assert.deepEqual(await deliver(), staged);
    body.issued = f.now;
    // Only an independent follow-up may authorize the exact bytes staged above.
    const receipt = {
      purpose: 'turas-baseline-verification/v1',
      stagedDigest: createHash('sha256').update(bytes).digest('hex'),
      attestation: JSON.parse(bytes).attestation,
      detached: { ...detached, validUntil: Math.max(Date.now(), f.now) + 60000 },
    };
    assert.equal(staged.stagedDigest, receipt.stagedDigest);
    assert.equal(staged.attestation, receipt.attestation);
    Object.assign(body, { baseline: receipt });
    raw = signed();
    const verified = await deliver();
    assert.equal(verified?.digest, staged.digest);
    assert.equal(verified?.path, staged.path);
    assert.equal(verified?.verified, true);
    assert.equal((await deliver())?.verified, true);
    body.expires = f.now + 2000;
    raw = signed();
    f.now += 1000;
    assert.equal(await stage(), null, 'a fresh signature cannot extend the original stage');
    f.now -= 1000;
    for (const wrong of [
      { ...receipt, purpose: 'review' },
      { ...receipt, stagedDigest: '0'.repeat(64) },
      { ...receipt, attestation: '../not-a-reference' },
      { ...receipt, detached: { ...receipt.detached, approvedDigest: '1'.repeat(64) } },
      { ...receipt, detached: { ...receipt.detached, validUntil: f.now } },
    ]) {
      Object.assign(body, { baseline: wrong });
      raw = signed();
      assert.equal(await stage(), null);
    }
    assert.equal(readPrivate(staged.path), bytes);
    Reflect.deleteProperty(body, 'baseline');
    body.expires = f.now + 2000;
    raw = signed();
    const renewed = await stage();
    assert.ok(renewed);
    assert.notEqual(renewed.path, staged.path);
    assert.equal(JSON.parse(readPrivate(renewed.path)).aggregate.expires, body.expires);
    assert.equal(readPrivate(staged.path), bytes);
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
