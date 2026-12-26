import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { attemptId } from '../../release.ts';
import { deliverEvidence } from '../broker-delivery.ts';
import { captureEvidence } from '../capture.ts';
import { readPrivate } from '../store.ts';
import { FIXED_NOW as epoch, makeStore } from './host-fixture.ts';
import { nativeRequest } from './native-fixture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function setup(t: TestContext) {
  const { root } = makeStore(t);
  const grant = nativeRequest({ requestedAt: epoch });
  const attempt = attemptId(grant.approved);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signed = <T extends object>(body: T) => ({
    body,
    signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString('base64url'),
  });
  const request = hash(JSON.stringify(grant));
  const wrongRole = signed({ purpose: 'retired', attempt });
  const review = signed({
    purpose: 'turas-baseline-review/v1',
    attempt,
    issued: epoch,
    expires: epoch + 5000,
  });
  const path = join(root, 'evidence-reader.mjs');
  function install(answers: unknown = { review }) {
    const script = `import assert from 'node:assert/strict';
      const [role,attempt,digest]=process.argv.slice(2);
      assert.deepEqual(process.argv.slice(3),${JSON.stringify([attempt, request])});
      assert.equal(process.env.HOME,undefined);
      assert.equal(process.argv[1],'-');
      process.stdout.write(JSON.stringify((${JSON.stringify(answers)})[role]));`;
    writeFileSync(path, script, { mode: 0o600 });
    return hash(script);
  }
  const pin = install();
  const state = { now: epoch + 1, withdrawn: '' };
  const pull = (role: 'review', reader = pin, signal = AbortSignal.timeout(5000)) =>
    captureEvidence({
      root,
      grant,
      role,
      publicKey,
      reader,
      signal,
      now: () => state.now,
      available: (ref) => ref !== state.withdrawn,
    });
  return {
    pull,
    root,
    wrongRole,
    attempt,
    review,
    path,
    install,
    grant,
    state,
    request,
    signed,
    publicKey,
  };
}

function broker(t: TestContext) {
  const s = setup(t);
  const reader = readFileSync(new URL('../evidence-reader.ts', import.meta.url), 'utf8');
  writeFileSync(s.path, reader);
  writeFileSync(
    join(s.root, 'baseline-reviewer.pem'),
    s.publicKey.export({ type: 'spki', format: 'pem' }),
    {
      mode: 0o400,
    },
  );
  const delivery = (role: 'review') => ({
    version: 1,
    role,
    attempt: s.attempt,
    request: s.request,
    evidence: s[role],
  });
  function deliver(role: 'review', data: unknown = delivery(role)) {
    const file = join(s.root, `broker-${role}.json`);
    writeFileSync(`${file}.next`, JSON.stringify(data), { mode: 0o600 });
    renameSync(`${file}.next`, file);
    return file;
  }
  const pull = (role: 'review') => s.pull(role, hash(reader));
  const denied = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-', ...args], {
      input: reader,
      cwd: s.root,
      env: {},
      timeout: 5000,
      encoding: 'utf8',
    });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  };
  return { ...s, pull, delivery, deliver, denied };
}

test('shipped subprocess consumes rotating broker deliveries; no per-attempt files or archived fallback', async (t) => {
  const { pull, wrongRole, review, signed, grant, root } = broker(t);
  const deliver = (evidence: unknown) =>
    deliverEvidence(root, grant, 'review', JSON.stringify(evidence), epoch + 1);
  const file = deliver(review);
  const first = await pull('review');
  assert.deepEqual(JSON.parse(first.read()), review);
  unlinkSync(file);
  await assert.rejects(pull('review'));
  deliver(review);
  assert.equal((await pull('review')).path, first.path);
  const fresh = signed({ ...review.body, issued: epoch + 1, expires: epoch + 6000 });
  deliver(fresh);
  deliver(fresh);
  assert.throws(() => deliver(review));
  assert.throws(() => deliver(signed({ ...fresh.body, expires: epoch + 7000 })));
  assert.throws(() => deliver({ ...fresh, signature: 'A'.repeat(86) }));
  assert.throws(() => deliver(wrongRole));
  assert.throws(() =>
    deliverEvidence(root, grant, 'custody' as 'review', JSON.stringify(review), epoch),
  );
  assert.throws(() => deliver(signed({ ...review.body, attempt: '9'.repeat(64) })));
  assert.deepEqual(JSON.parse((await pull('review')).read()), fresh);
});

test('shipped reader rejects crossed bindings, unsafe files and malformed delivery without leaking data', async (t) => {
  const { denied, deliver, delivery, attempt, request, root, wrongRole, pull } = broker(t);
  const good = delivery('review');
  const args = ['review', attempt, request];
  for (const bad of [
    { role: 'custody' },
    { attempt: '0'.repeat(64) },
    { request: '0'.repeat(64) },
    { version: 2 },
    { extra: 'private' },
    { evidence: wrongRole },
  ]) {
    deliver('review', { ...good, ...bad });
    denied(...args);
  }
  const file = deliver('review');
  denied('../review', attempt, request);
  denied(...args, 'unexpected');
  chmodSync(file, 0o644);
  denied(...args);
  chmodSync(file, 0o400);
  const other = join(root, 'copy');
  linkSync(file, other);
  denied(...args);
  unlinkSync(file);
  symlinkSync(other, file);
  denied(...args);
  deliver('review', { ...good, evidence: { ...good.evidence, signature: 'A'.repeat(86) } });
  await assert.rejects(pull('review'));
  writeFileSync(file, '{');
  denied(...args);
});

test('enrolled reader captures the signed review once across restart without manual attempt files', async (t) => {
  const { pull, root, review } = setup(t);
  const answer = await pull('review');
  assert.deepEqual(JSON.parse(answer.read()), review);
  assert.equal(readPrivate(answer.path), answer.read());
  assert.equal((await pull('review')).path, answer.path);
  unlinkSync(answer.path);
  assert.throws(() => answer.read());
  assert.equal(readdirSync(root).filter((p) => p.startsWith('capture-')).length, 0);
});

test('review expiry and proof withdrawal invalidate even an already authenticated capture', async (t) => {
  const { pull, state, review } = setup(t);
  const staged = await pull('review');
  state.withdrawn = hash(JSON.stringify(review.body));
  assert.throws(() => staged.read());
  state.withdrawn = '';
  state.now = epoch + 5000;
  assert.throws(() => staged.read());
});

test('no fallback on interruption, missing enrollment, reader drift, wrong role, invalid signature or retired role', async (t) => {
  const { pull, root, review, wrongRole, install, attempt, path } = setup(t);
  const retained = await pull('review');
  writeFileSync(join(root, `${attempt}.review.json`), JSON.stringify(review), {
    mode: 0o600,
  });
  const before = readdirSync(root);
  await assert.rejects(pull('review', undefined, AbortSignal.abort()));
  await assert.rejects(pull('review', ''));
  await assert.rejects(pull('review', install({ review: wrongRole })));
  await assert.rejects(
    pull('review', install({ review: { ...review, signature: 'A'.repeat(86) } })),
  );
  await assert.rejects(pull('custody' as 'review', install({ custody: review })));
  await assert.rejects(pull('review'));
  assert.throws(() => retained.read());
  assert.deepEqual(readdirSync(root), before);
  unlinkSync(path);
  await assert.rejects(pull('review'));
});

test('broker pipe only accepts one bounded current signed answer, even across split UTF-8', async (t) => {
  const { receiveDelivery } = await import('../broker-delivery.ts');
  const f = broker(t);
  const review = f.signed({ ...f.review.body, label: 'résumé' });
  const raw = Buffer.from(JSON.stringify(review));
  const send = (chunks: Buffer[], active = () => true, signal = AbortSignal.timeout(5000)) =>
    receiveDelivery(Readable.from(chunks), signal, {
      root: f.root,
      role: 'review',
      grant: f.grant,
      active,
      now: () => epoch + 1,
    });
  const mid = raw.indexOf(195) + 1;
  const delivered = await send([raw.subarray(0, mid), raw.subarray(mid)]);
  assert.equal(delivered.read(), raw.toString());
  const file = join(f.root, 'broker-review.json');
  const before = readPrivate(file);
  assert.deepEqual(JSON.parse((await f.pull('review')).read()), review);
  for (const chunks of [[], [raw, raw], [Buffer.from([255])], [Buffer.alloc(8 * 1024 * 1024 + 1)]])
    await assert.rejects(send(chunks));
  await assert.rejects(send([raw], () => false));
  await assert.rejects(send([raw], () => true, AbortSignal.abort()));
  assert.equal(readPrivate(file), before);
  await send([Buffer.from(JSON.stringify(f.signed({ ...f.review.body, issued: epoch + 1 })))]);
  assert.throws(() => delivered.read());
});
