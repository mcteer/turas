import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { candidateId, initializeRecords, openRecords } from '../../records.ts';
import { attemptId } from '../../release.ts';
import { saveGrant } from '../admission.ts';
import { repairCommand, runHostedRepair } from '../repair.ts';
import { publishPrivate, readPrivate } from '../store.ts';
import { buildRequest, FIXED_NOW, makeStore } from './host-fixture.ts';
import { nativeRequest } from './native-fixture.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const workflow = hash('fixture');
function envelope(body: unknown, key: KeyObject) {
  const signature = sign(null, Buffer.from(JSON.stringify(body)), key).toString('base64url');
  return JSON.stringify({ body, signature });
}
function setup(t: TestContext, generation = 1, inboxLane = false) {
  const store = makeStore(t);
  const root = join(store.root, 'operator');
  mkdirSync(root, { mode: 0o700 });
  const request = nativeRequest();
  const candidate = request.approved.candidate;
  assert.ok('pr' in candidate);
  const clock = { now: FIXED_NOW };
  const now = () => clock.now;
  initializeRecords(store.ledgerPath, store.checkpointPath);
  saveGrant(store, request, now);
  publishPrivate(join(root, 'installation.json'), JSON.stringify({ store: store.root }));
  const custody = generateKeyPairSync('ed25519'),
    review = generateKeyPairSync('ed25519');
  for (const [file, key] of [
    ['reviewer.pem', custody.publicKey],
    ['baseline-reviewer.pem', review.publicKey],
  ] as const)
    publishPrivate(join(root, file), String(key.export({ format: 'pem', type: 'spki' })));
  const inbox = (actor: number) => join(root, `repair-inbox-${actor}`);
  for (const actor of [21, 31]) mkdirSync(inbox(actor), { mode: 0o700 });
  const pin = {
    repository: 1504831682,
    head: candidate.head,
    base: candidate.base,
    finding: hash('finding'),
    grant: hash('grant'),
    writer: 'coding-agent',
    actor: 21,
    installation: 99,
    kind: 'private',
    verified: true,
    linked: false,
    chat: false,
    publication: false,
    safeMetadata: false,
    quarantined: true,
    exclusive: true,
    privateHandoff: 'operator',
    expires: request.approved.expires,
  };
  const assignment = {
    subject: candidateId({ ...candidate, generation }),
    attempt: attemptId(request.approved),
    reference: hash('reference'),
    head: pin.head,
    base: pin.base,
    grant: pin.grant,
    finding: pin.finding,
    policy: candidate.policy,
    owners: [pin.actor],
    reviewer: 31,
    limit: 2,
    routine: true,
    failed: true,
  };
  const { subject, attempt, reference } = assignment;
  const workflow = inboxLane
    ? hash(JSON.stringify({ subject, attempt, reference }))
    : hash('fixture');
  const window = { issued: FIXED_NOW - 1, expires: pin.expires };
  const body = {
    purpose: 'turas-repair/v1',
    workflow,
    request: hash(JSON.stringify(request)),
    generation,
    ...window,
    pin,
    assignment,
    history: [],
  };
  const access = join(root, `repair-${workflow}.json`);
  const enroll = (delta: object = {}, key = custody.privateKey) =>
    writeFileSync(access, envelope({ ...body, ...delta }, key), { mode: 0o600 });
  enroll();
  const run = () => runHostedRepair(workflow, { root, now });
  const deliveries = () =>
    [21, 31].flatMap((actor) =>
      readdirSync(inbox(actor)).map((name) => {
        const path = join(inbox(actor), name);
        const raw = readPrivate(path);
        const item = JSON.parse(raw);
        assert.equal(
          name,
          item.stage === 'route' ? `route-${workflow}.json` : `${item.operation}.json`,
        );
        assert.equal(item.actor, actor);
        assert.equal(item.workflow, workflow);
        assert.equal(item.purpose, 'turas-repair-job/v1');
        assert.deepEqual(Object.keys(item).sort(), [
          'actor',
          'binding',
          'operation',
          'purpose',
          'stage',
          'workflow',
        ]);
        assert.match(item.binding, /^[a-f0-9]{64}$/);
        return { item, path, raw };
      }),
    );
  const corrected = {
    ...candidate,
    head: '3'.repeat(40),
    tree: '4'.repeat(40),
    inventory: hash('inventory'),
    projection: hash('projection'),
    generation: generation + 1,
  };
  const regression = hash('regression');
  const settle = (
    stage: string,
    delta: object = {},
    key = stage === 'verify' ? review.privateKey : custody.privateKey,
  ) => {
    const delivery = deliveries().find((d) => d.item.stage === stage);
    assert.ok(delivery);
    const { operation, actor } = delivery.item;
    const result = { operation, actor };
    if (stage === 'correct')
      Object.assign(result, {
        head: corrected.head,
        candidate: corrected,
        diff: hash('diff'),
        regression,
        generator: 'model-a',
        isolated: true,
        approvedDiff: true,
      });
    if (stage === 'verify')
      Object.assign(result, {
        head: corrected.head,
        subject: candidateId(corrected),
        regression,
        attempt: hash('new-attempt'),
        reference: hash('verdict'),
        judge: 'model-b',
        independent: true,
        ci: 'passed',
        retryable: false,
        deepsec: 'passed',
        prompts: 'passed',
      });
    const evidence = {
      purpose: 'turas-repair-receipt/v1',
      delivery: hash(delivery.raw),
      ...window,
      result,
      ...delta,
    };
    const path = join(root, `repair-receipt-${operation}.json`);
    publishPrivate(path, envelope(evidence, key));
    return path;
  };
  return {
    store,
    root,
    run,
    clock,
    body,
    deliveries,
    settle,
    enroll,
    custody,
    review,
    access,
    inbox,
    request,
  };
}

test('real private inbox and ledger: interruption, independent receipt and replay dispatch each step once', async (t) => {
  const f = setup(t);
  for (const stage of ['route', 'correct', 'verify']) {
    assert.equal(await f.run(), 'uncertain');
    const before = f.deliveries();
    assert.equal(before.filter((d) => d.item.stage === stage).length, 1);
    assert.equal(await f.run(), 'uncertain');
    assert.deepEqual(f.deliveries(), before);
    f.settle(stage);
  }
  assert.equal(await f.run(), 'rechecked');
  assert.equal(await f.run(), 'rechecked');
  assert.equal(f.deliveries().length, 3);
  const { subject, attempt, reference } = f.body.assignment;
  const records = openRecords(f.store.ledgerPath, f.store.checkpointPath);
  assert.equal(records.effect(subject, `repair.${attempt}.${reference}`)?.state, 'confirmed');
  const route = f.deliveries().find((d) => d.item.stage === 'route');
  assert.ok(route);
  const signed = readPrivate(join(f.root, `repair-receipt-${route.item.operation}.json`));
  records.withdraw(hash(JSON.stringify(JSON.parse(signed).body)));
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.deliveries().length, 3);
});

test('untrusted key, substituted workflow or grant, expired or ambiguous assignment cannot enqueue', async (t) => {
  const f = setup(t);
  f.enroll({}, f.review.privateKey);
  assert.equal(await f.run(), 'blocked');
  for (const delta of [
    { workflow: hash('other') },
    { request: hash('other') },
    { expires: FIXED_NOW },
    { history: [{}] },
    { assignment: { ...f.body.assignment, subject: hash('other') } },
    { assignment: { ...f.body.assignment, owners: [21, 22] } },
    { assignment: { ...f.body.assignment, attempt: hash('other') } },
    { pin: { ...f.body.pin, publication: true } },
    { extra: 'untrusted' },
  ]) {
    f.enroll(delta);
    assert.equal(await f.run(), 'blocked');
  }
  f.enroll();
  chmodSync(f.access, 0o644);
  assert.equal(await f.run(), 'blocked');
  assert.deepEqual(f.deliveries(), []);
});

test('even a signed repair assignment cannot activate a retired or withdrawn plan', async (t) => {
  const f = setup(t);
  const request = { ...f.request, plan: { ...buildRequest().plan, ...f.request.plan } };
  f.store.saveGrant({ version: 1, request, savedAt: FIXED_NOW });
  f.enroll({ request: hash(JSON.stringify(request)) });
  assert.equal(await f.run(), 'blocked');
  assert.deepEqual(f.deliveries(), []);
  const other = setup(t);
  openRecords(other.store.ledgerPath, other.store.checkpointPath).withdraw(other.request.plan.reference);
  assert.equal(await other.run(), 'blocked');
  assert.deepEqual(other.deliveries(), []);
});

test('unverified delivery or altered queue bytes do not authorize correction', async (t) => {
  const f = setup(t);
  assert.equal(await f.run(), 'uncertain');
  f.settle('route', { delivery: hash('wrong') });
  assert.notEqual(await f.run(), 'rechecked');
  assert.equal(f.deliveries().length, 1);
  const g = setup(t);
  assert.equal(await g.run(), 'uncertain');
  g.settle('route');
  const [entry] = g.deliveries();
  writeFileSync(entry.path, `${entry.raw} `);
  assert.notEqual(await g.run(), 'rechecked');
  assert.equal(readdirSync(g.inbox(21)).length, 1);
});

test('execution-side acknowledgement cannot serve as the independent verification verdict', async (t) => {
  const f = setup(t);
  for (const stage of ['route', 'correct', 'verify']) {
    assert.equal(await f.run(), 'uncertain');
    f.settle(stage, {}, f.custody.privateKey);
  }
  assert.notEqual(await f.run(), 'rechecked');
  assert.equal(f.deliveries().length, 3);
});

test('withdrawal, expired admission, busy lock and unsafe inbox fail closed across restart', async (t) => {
  const f = setup(t);
  mkdirSync(join(f.root, 'repair.lock'), { mode: 0o700 });
  assert.equal(await f.run(), 'blocked');
  assert.deepEqual(f.deliveries(), []);
  const g = setup(t);
  assert.equal(await g.run(), 'uncertain');
  g.settle('route');
  openRecords(g.store.ledgerPath, g.store.checkpointPath).withdraw(g.body.pin.grant);
  assert.equal(await g.run(), 'blocked');
  assert.equal(g.deliveries().length, 1);
  const h = setup(t);
  h.clock.now = h.request.approved.expires;
  assert.equal(await h.run(), 'blocked');
  assert.deepEqual(h.deliveries(), []);
  const i = setup(t);
  chmodSync(i.inbox(21), 0o755);
  assert.notEqual(await i.run(), 'rechecked');
  assert.deepEqual(readdirSync(i.inbox(21)), []);
});

test('CLI refuses arbitrary paths, extra switches or malformed IDs without opening the installation', async () => {
  for (const args of [[], ['../candidate'], ['A'.repeat(64)], [workflow, '--root', '/tmp']])
    assert.equal(await repairCommand(args), 2);
});

test('later signed review generation reuses the exact confirmed operator handoff and original attempt', async (t) => {
  const f = setup(t, 3);
  const { subject, attempt, reference } = f.body.assignment;
  const records = openRecords(f.store.ledgerPath, f.store.checkpointPath);
  const slot = `repair.${attempt}.${reference}`;
  f.enroll({ pin: { ...f.body.pin, privateHandoff: { subject, attempt, reference } } });
  const candidate = f.request.approved.candidate;
  assert.ok('pr' in candidate);
  const original = candidateId(candidate);
  records.reserve(original, slot, 0);
  records.confirm(original, slot, slot, 0, () => true);
  assert.equal(await f.run(), 'blocked');
  assert.deepEqual(f.deliveries(), []);
  // Use a distinct workflow reference for the operator's new review.
  const current = hash('later-reference');
  const currentSlot = `repair.${attempt}.${current}`;
  f.enroll({
    pin: { ...f.body.pin, privateHandoff: { subject, attempt, reference: current } },
    assignment: { ...f.body.assignment, reference: current },
  });
  records.reserve(subject, currentSlot, 0);
  records.confirm(subject, currentSlot, currentSlot, 0, () => true);
  for (const stage of ['correct', 'verify']) {
    assert.equal(await f.run(), 'uncertain');
    f.settle(stage);
  }
  assert.equal(await f.run(), 'rechecked');
  assert.deepEqual(
    f.deliveries().map((d) => d.item.stage),
    ['correct', 'verify'],
  );
});

test('signed generation is mandatory, matches the subject and cannot roll back after newer admission', async (t) => {
  const f = setup(t);
  const candidate = f.request.approved.candidate;
  assert.ok('pr' in candidate);
  for (const generation of [undefined, 0, 1.5, '1', 2]) {
    f.enroll({ generation });
    assert.equal(await f.run(), 'blocked');
  }
  assert.deepEqual(f.deliveries(), []);
  f.enroll();
  assert.equal(await f.run(), 'uncertain');
  f.settle('route');
  const newer = { ...f.body.assignment, subject: candidateId({ ...candidate, generation: 2 }) };
  f.enroll({ generation: 2, assignment: newer });
  // The same finding cannot take over an uncertain slot by switching subject.
  assert.equal(await f.run(), 'blocked');
  f.enroll();
  assert.equal(await f.run(), 'blocked');
  assert.equal(f.deliveries().length, 1);
});

test('configured operator inbox requires current exact job bytes and a confirmed slot', async (t) => {
  const f = setup(t, 3, true);
  const { subject, attempt, reference } = f.body.assignment;
  const job = { subject, attempt, reference };
  const raw = JSON.stringify(job);
  const path = join(f.root, `failure-${hash(raw)}.json`);
  writeFileSync(
    join(f.root, 'installation.json'),
    JSON.stringify({ store: f.store.root, repairInbox: f.root }),
  );
  f.enroll({ pin: { ...f.body.pin, privateHandoff: job } });
  const records = openRecords(f.store.ledgerPath, f.store.checkpointPath);
  const slot = `repair.${attempt}.${reference}`;
  records.reserve(subject, slot, 0);
  publishPrivate(path, raw);
  assert.equal(await f.run(), 'blocked');
  records.confirm(subject, slot, slot, 0, () => true);
  writeFileSync(path, JSON.stringify({ ...job, subject: hash('stale') }));
  assert.equal(await f.run(), 'blocked');
  assert.deepEqual(f.deliveries(), []);
  writeFileSync(path, raw);
  assert.equal(await f.run(), 'uncertain');
  assert.deepEqual(
    f.deliveries().map((d) => d.item.stage),
    ['correct'],
  );
});
