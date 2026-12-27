import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { candidateId, initializeRecords, openRecords } from '../../records.ts';
import { epoch, nativeFixture } from '../../tests/ci-fixture.ts';
import { controlledGitPreview, controlledReview } from '../../tests/rehearsal.ts';
import type { BrowserGate } from '../browser-gate.ts';
import { runHostedReview } from '../operator.ts';
import { joinChecks } from '../results.ts';
import { admitInstalledBrowser } from '../stage.ts';
import { publishPrivate } from '../store.ts';
import { makeStore } from './host-fixture.ts';
import { nativeRequest, retainedResult } from './native-fixture.ts';

async function setup(t: TestContext, withdrawOnRead = false) {
  const f = nativeFixture();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const ref = `refs/heads/ci/managed/${publicKey.export({ format: 'raw-public' }).toString('hex')}`;
  f.approved.candidate.repository = 'mcteer/turas';
  f.current.candidate.repository = 'mcteer/turas';
  f.tree.repositories.opaque = { owner: 'mcteer', name: 'turas' };
  f.boundary.candidateId = candidateId(f.approved.candidate);
  f.approved.ref = f.boundary.ref = ref;
  for (const inv of [f.invocation, ...f.history]) {
    inv.ref = ref;
    inv.status = 'jobs_on_hive_dispatched';
    Reflect.deleteProperty(inv, 'completed');
    Reflect.deleteProperty(inv, 'runConclusion');
  }
  Reflect.deleteProperty(f.job.run, 'completed');
  Reflect.deleteProperty(f.webkit.run, 'completed');
  const { ports, candidate, approval, bundle } = controlledReview(f);
  const live = await ports.read(new AbortController().signal);
  const { head, projection } = candidate;
  live.preview = {
    deployment: {
      source: 'git',
      project: live.project.id,
      environment: 'preview',
      head,
      projection,
      origin: 'https://turas-123456789-team.vercel.app',
      build: 'b'.repeat(64),
      id: f.preview.deploymentId,
    },
    smoke: null,
  };
  controlledGitPreview(live, f.now);
  const store = makeStore(t);
  initializeRecords(store.ledgerPath, store.checkpointPath);
  const records = openRecords(store.ledgerPath, store.checkpointPath);
  const messages: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const review = () => ports.review(approval.candidate, new AbortController().signal);
  const host: BrowserGate = {
    approved: f.approved,
    generation: candidate.generation,
    records,
    sources: { audit: () => f.witness() },
    provider: {
      ...ports.ci,
      pulls: async () => [
        { number: candidate.pr, head, base: candidate.base, branch: ref.slice(11) },
      ],
      get: async (path, signal) =>
        path.endsWith('/tskd1_Ly8jY2k6d2Via2l0/runs/1/logs')
          ? {
              lines: [
                {
                  timestamp: epoch + 7600,
                  level: 'info',
                  message: `TURAS_WEBKIT_REQUEST_V1 ${'5'.repeat(64)} ${projection}`,
                },
              ],
            }
          : ports.ci.get(path, signal),
    },
    early: async () => {
      messages.push('early');
      return review();
    },
    prompts: async () => {
      assert.ok(bundle.deepsec);
      messages.push('prompts');
      bundle.prompt = {
        ...bundle.deepsec,
        issuer: 'independent-review',
        status: 'pass',
        reference: 'e'.repeat(64),
      };
      approval.approvedDigest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
    },
    review,
    read: async () => {
      if (withdrawOnRead && bundle.deepsec) approval.withdrawn = [bundle.deepsec.reference];
      return structuredClone(live);
    },
    status: {
      key: privateKey,
      scope: async () => ({
        repositoryId: 1504831682,
        ref,
        head,
        writer: 14141920,
        exclusive: true,
      }),
      read: async () => structuredClone(rows),
      post: async (_, body) => {
        messages.push(body.state);
        rows.push({
          ...body,
          id: 77,
          creator: { id: 14141920 },
          url: `https://api.github.com/repos/mcteer/turas/statuses/${head}`,
          target_url: null,
        });
      },
    },
    active: () => true,
  };
  const gate = async () =>
    (await runHostedReview('browser', host, AbortSignal.timeout(5000))).state;
  return { gate, messages, live, f, approval, bundle, host };
}

test('unchanged prompt uses never start evaluation; WebKit admission is single-send', async (t) => {
  const s = await setup(t);
  assert.equal(await s.gate(), 'passed');
  assert.equal(await s.gate(), 'passed');
  assert.equal(s.messages.filter((x) => x === 'success').length, 1);
  assert.ok(!s.messages.includes('prompts'));
});
test('an early failure prevents prompt and WebKit work, even without a prompt verdict', async (t) => {
  const s = await setup(t);
  assert.ok(s.bundle.deepsec);
  s.bundle.deepsec.status = 'fail';
  delete s.bundle.prompt;
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  assert.equal(await s.gate(), 'failed');
  assert.ok(!s.messages.includes('prompts') && !s.messages.includes('success'));
});
test('a mismatched deployment or missing code checks never permit prompt work or launch', async (t) => {
  for (const target of ['head', 'environment', 'id', 'checks']) {
    const s = await setup(t);
    s.approval.changed = true;
    assert.ok(s.live.preview);
    if (target === 'checks') s.f.messages = () => [];
    else if (target === 'id') s.live.preview.deployment.id = 'dpl_other';
    else if (target === 'head') s.live.preview.deployment.head = '0'.repeat(40);
    else s.live.preview.deployment.environment = 'production';
    assert.equal(await s.gate(), 'blocked');
    assert.ok(!s.messages.includes('prompts') && !s.messages.includes('success'));
  }
});

test('changed prompts wait for checks and successful Preview; the signed gate follows the new verdict', async (t) => {
  const s = await setup(t);
  s.approval.changed = true;
  delete s.bundle.prompt;
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  assert.equal(await s.gate(), 'passed');
  assert.deepEqual(s.messages, ['early', 'early', 'prompts', 'success']);
});

test('a security withdrawal during Preview lookup prevents even starting changed-prompt work', async (t) => {
  const s = await setup(t, true);
  s.approval.changed = true;
  delete s.bundle.prompt;
  s.approval.approvedDigest = createHash('sha256').update(JSON.stringify(s.bundle)).digest('hex');
  assert.equal(await s.gate(), 'blocked');
  assert.ok(!s.messages.includes('prompts') && !s.messages.includes('success'));
});

for (const changedUse of [false, true])
  test(`automated checks admit a ready Preview once (changed use: ${changedUse})`, async (t) => {
    const { host, f, live, messages, approval } = await setup(t);
    const signal = AbortSignal.timeout(10000);
    const body = {
      purpose: 'turas-ci-checks/v1',
      attempt: approval.attempt,
      issued: f.now - 1,
      expires: f.now + 10000,
      current: f.current,
      bundle: (await host.review(approval.candidate, signal)).bundle,
      input: approval.input,
      withdrawn: [],
      audit: await f.witness(),
      changed: null,
      browser: live,
    };
    let raw = JSON.stringify(body),
      active = true,
      draft = false,
      valid = true;
    const invoke = () =>
      admitInstalledBrowser(
        {
          approved: host.approved,
          records: host.records,
          read: () => raw,
          request: '4'.repeat(64),
          active: () => active,
          provider: {
            ...host.provider,
            pulls: async (s) => (await host.provider.pulls(s)).map((p) => ({ ...p, draft })),
          },
        },
        {
          projectId: live.project.id,
          status: async () => host.status,
          verify: async (deployment) => {
            assert.equal(valid, true);
            assert.deepEqual(deployment, live.preview?.deployment);
          },
        },
        signal,
      );
    raw = raw.replace('turas-ci-checks', 'another-review');
    assert.equal(await invoke(), 'blocked');
    raw = JSON.stringify(body);
    draft = true;
    assert.equal(await invoke(), 'blocked');
    draft = false;
    valid = false;
    assert.equal(await invoke(), 'blocked');
    valid = true;
    active = false;
    assert.equal(await invoke(), 'blocked');
    active = true;
    const prompt = body.bundle.prompt;
    assert.ok(prompt);
    const proof = {
      candidate: approval.candidate,
      attempt: approval.attempt,
      prompt: prompt.reference,
      evaluation: createHash('sha256').update('prompt evaluation').digest('hex'),
      human: createHash('sha256').update('prompt review').digest('hex'),
    };
    const evaluated = {
      ...body,
      bundle: { ...body.bundle, prompt: { ...prompt, status: 'pass' } },
      changed: proof,
    };
    for (const changed of [
      {},
      { ...proof, attempt: '3'.repeat(64) },
      { ...proof, human: undefined },
      { ...proof, evaluation: proof.prompt },
    ]) {
      raw = JSON.stringify({ ...evaluated, changed });
      assert.equal(await invoke(), 'blocked');
    }
    raw = JSON.stringify({ ...evaluated, withdrawn: [proof.human] });
    assert.equal(await invoke(), 'blocked');
    host.records.withdraw(proof.evaluation);
    raw = JSON.stringify(evaluated);
    assert.equal(await invoke(), 'blocked');
    const validChecks = changedUse
      ? {
          ...evaluated,
          changed: {
            ...proof,
            evaluation: createHash('sha256').update('current evaluation').digest('hex'),
          },
        }
      : body;
    raw = JSON.stringify(validChecks);
    assert.deepEqual(messages, []);
    assert.equal(await invoke(), 'passed');
    assert.equal(await invoke(), 'passed');
    assert.deepEqual(messages, ['success']);
    raw = JSON.stringify({ ...validChecks, expires: f.now });
    assert.equal(await invoke(), 'blocked');
  });

for (const status of ['pass', 'fail'] as const)
  test(`installed WebKit consumes individual outputs once: ${status}`, async (t) => {
    const { host, f, live, bundle, messages } = await setup(t);
    const { root } = makeStore(t);
    const grant = { ...nativeRequest({ requestedAt: f.now - 2 }), approved: f.approved };
    grant.plan.projectId = f.preview.projectId;
    const request = createHash('sha256').update(JSON.stringify(grant)).digest('hex');
    assert.ok(bundle.deepsec);
    const { attempt, issued, expires } = bundle.deepsec;
    const put = (kind: string, value: unknown) =>
      publishPrivate(join(root, `${kind}-${attempt}.json`), `${JSON.stringify(value, null, 2)}\n`);
    put('observation', {
      request,
      current: f.current,
      audit: f.boundary,
      input: bundle.input,
      withdrawn: [],
      browser: live,
      issued,
      expires,
    });
    put('deepsec', retainedResult({ ...bundle.deepsec, status }));
    if (status === 'pass') put('prompt', { decision: bundle.prompt, changed: null });
    const run = async () => {
      const signal = AbortSignal.timeout(10000);
      const source = await joinChecks(
        {
          grant,
          root,
          records: host.records,
          signal,
          now: () => f.now,
          active: () => true,
          provider: {
            ...host.provider,
            pulls: async (s) => (await host.provider.pulls(s)).map((p) => ({ ...p, draft: false })),
          },
        },
        'browser',
      );
      return admitInstalledBrowser(
        source,
        {
          projectId: live.project.id,
          status: async () => host.status,
          verify: async (d) => assert.deepEqual(d, live.preview?.deployment),
        },
        signal,
      );
    };
    const expected = status === 'pass' ? 'passed' : 'failed';
    assert.equal(await run(), expected);
    assert.equal(await run(), expected);
    assert.deepEqual(messages, [status === 'pass' ? 'success' : 'failure']);
  });
