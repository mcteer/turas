import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  candidateId,
  initializeRecords,
  openRecords,
  preflightId,
  restoreRecords,
} from '../records.ts';

const candidate = {
  repository: 'mcteer/turas',
  pr: 3,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  tree: 'c'.repeat(40),
  inventory: 'd'.repeat(64),
  projection: 'e'.repeat(64),
  policy: 'f'.repeat(64),
  generation: 1,
};
const proof = { issuer: 'independent', reference: 'proof-1', issued: 100, expires: 200 };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger');
  const anchor = join(root, 'protected');
  initializeRecords(ledger, anchor);
  return { ledger, anchor, open: () => openRecords(ledger, anchor) };
}

test('all identity fields bind; no invented PR or preflight substitution', () => {
  const id = candidateId(candidate);
  for (const key of Object.keys(candidate)) {
    assert.throws(() => candidateId({ ...candidate, [key]: undefined }));
  }
  assert.throws(() => candidateId({ ...candidate, pr: 0 }));
  assert.notEqual(candidateId({ ...candidate, generation: 2 }), id);
  const { pr, ...before } = candidate;
  assert.notEqual(preflightId(before), id);
  assert.throws(() => preflightId(candidate));
});

test('missing, forged, stale, replayed or withdrawn evidence cannot authorize', (t) => {
  const { open } = fixture(t);
  const store = open();
  const id = candidateId(candidate);
  const check = () => store.current(id, 'security', 150, (p) => p.issuer === 'independent');
  assert.equal(check(), false);
  store.record(id, 'security', { ...proof, issuer: 'candidate' });
  assert.equal(check(), false);
  store.record(id, 'security', proof);
  assert.equal(check(), true);
  assert.equal(
    store.current(id, 'security', 200, () => true),
    false,
  );
  assert.equal(
    store.current(id, 'security', 99, () => true),
    false,
  );
  assert.equal(
    store.current(id, 'prompt', 150, () => true),
    false,
  );
  store.withdraw(proof.reference);
  assert.equal(check(), false);
  assert.throws(() => store.record(id, 'security', proof));
  assert.equal(
    open().current(id, 'security', 150, () => true),
    false,
  );
});

test('concurrent reservation, crash before receipt, restart and duplicate replay', async (t) => {
  const { open } = fixture(t);
  const id = candidateId(candidate);
  const reserve = () => open().reserve(id, 'publish', 0);
  const attempts = await Promise.allSettled([
    Promise.resolve().then(reserve),
    Promise.resolve().then(reserve),
  ]);
  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(open().effect(id, 'publish')?.state, 'uncertain');
  assert.throws(reserve);
  assert.throws(() => open().confirm(id, 'publish', 'receipt', 0, () => false));
  open().confirm(id, 'publish', 'receipt', 0, () => true);
  assert.equal(open().effect(id, 'publish')?.receipt, 'receipt');
  assert.throws(reserve);
  assert.throws(() => open().confirm(id, 'publish', 'different', 0, () => true));
});

test('protected checkpoint rejects replaced, missing and rolled-back ledger; exact recovery works', (t) => {
  const { ledger, open } = fixture(t);
  const id = candidateId(candidate);
  const old = readFileSync(ledger);
  open().reserve(id, 'call', 10);
  const saved = readFileSync(ledger);
  for (const bytes of [old, Buffer.from('{}')]) {
    writeFileSync(ledger, bytes);
    assert.throws(open);
  }
  rmSync(ledger);
  assert.throws(open);
  writeFileSync(ledger, saved, { mode: 0o600 });
  assert.equal(open().effect(id, 'call')?.reserved, 10);
  chmodSync(ledger, 0o644);
  assert.throws(open);
});

const id = candidateId(candidate);
const budget = { scope: 'approval-1', limit: 10 };

test('authentication binds the action, observes withdrawal or supersession during verification and never falls back', (t) => {
  const { open } = fixture(t);
  const s = open();
  s.record(id, 'review', proof);
  const newer = { ...proof, reference: 'new', issued: 115, expires: 160 };
  assert.equal(
    s.current(id, 'review', 150, (p, subject, kind) => {
      assert.deepEqual([subject, kind], [id, 'review']);
      assert.ok(Object.isFrozen(p));
      open().record(id, 'review', newer);
      return true;
    }),
    false,
  );
  assert.throws(() => s.record(id, 'review', proof));
  assert.throws(() => s.record(id, 'review', { ...proof, reference: 'older' }));
  assert.throws(() => s.record(id, 'review', { ...newer, expires: 999 }));
  assert.throws(() => s.record(id, 'review', { ...newer, reference: 'conflicting' }));
  assert.throws(() => s.record(id, 'release', newer));
  assert.throws(() => s.record(id, 'release', { ...newer, issuer: 'other' }));
  assert.throws(() => s.record(id, 'review', { ...newer, issuer: 'other', issued: 119 }));
  assert.equal(
    s.current(id, 'review', 160, () => true),
    false,
  );
  assert.equal(
    s.current(id, 'review', 150, (p) => {
      open().withdraw(p.reference);
      return true;
    }),
    false,
  );
  assert.equal(
    open().current(id, 'review', 150, () => true),
    false,
  );
});

test('registered confirmation binds one verified receipt and proof across restart', (t) => {
  const { open } = fixture(t);
  const store = open();
  store.reserve(id, 'assessment', 7, budget);
  const submitted = { ...proof };
  store.confirmRegistered(
    id,
    'assessment',
    proof.reference,
    4,
    'readiness',
    submitted,
    (ref, subject, name, cost) => {
      submitted.reference = 'substituted';
      return ref === proof.reference && subject === id && name === 'assessment' && cost === 4;
    },
  );
  const reopened = open();
  assert.deepEqual(reopened.effect(id, 'assessment'), {
    state: 'confirmed',
    reserved: 7,
    budget,
    receipt: proof.reference,
    cost: 4,
  });
  assert.equal(reopened.remaining(budget.scope), 6);
  assert.equal(
    reopened.current(id, 'readiness', 150, (p) => p.reference === proof.reference),
    true,
  );
});

test('registered confirmation rejects invalid proof, failed verification or withdrawal without partial writes', (t) => {
  const { open, anchor, ledger } = fixture(t);
  const store = open();
  store.reserve(id, 'assessment', 7, budget);
  const settle = (input = proof, verify = () => true) =>
    store.confirmRegistered(id, 'assessment', proof.reference, 4, 'readiness', input, verify);
  const unchanged = (attempt: () => void) => {
    const pin = readFileSync(anchor),
      bytes = readFileSync(ledger);
    assert.throws(attempt, /Review record unavailable or invalid/);
    assert.deepEqual(readFileSync(anchor), pin);
    assert.deepEqual(readFileSync(ledger), bytes);
    assert.equal(open().effect(id, 'assessment')?.state, 'uncertain');
    assert.equal(open().remaining(budget.scope), 3);
    assert.equal(
      open().current(id, 'readiness', 150, () => true),
      false,
    );
  };
  unchanged(() => settle({ ...proof, expires: proof.issued }));
  unchanged(() => settle({ ...proof, reference: 'different' }));
  unchanged(() => settle(proof, () => false));
  open().withdraw(proof.reference);
  unchanged(() => settle());
});

for (const conflict of ['proof', 'receipt'])
  test(`late ${conflict} collision cannot commit either half of a registered confirmation`, (t) => {
    const { open, anchor } = fixture(t);
    const store = open();
    if (conflict === 'proof') store.record(id, 'other', proof);
    else {
      store.reserve(id, 'other', 0);
      store.confirm(id, 'other', proof.reference, 0, () => true);
    }
    store.reserve(id, 'assessment', 1);
    const before = readFileSync(anchor);
    assert.throws(
      () =>
        store.confirmRegistered(
          id,
          'assessment',
          proof.reference,
          1,
          'readiness',
          proof,
          () => true,
        ),
      /Review record unavailable or invalid/,
    );
    assert.deepEqual(readFileSync(anchor), before);
    assert.equal(open().effect(id, 'assessment')?.state, 'uncertain');
    assert.equal(
      open().current(id, 'readiness', 150, () => true),
      false,
    );
  });

test('shared approval carries actual cost and reserved uncertainty across generations and restart', (t) => {
  const { open } = fixture(t);
  const second = candidateId({ ...candidate, generation: 2 });
  open().reserve(id, 'first', 7, budget);
  assert.equal(open().remaining(budget.scope), 3);
  assert.throws(() => open().reserve(second, 'new', 1, budget));
  const verify = (r: string, subject: string, action: string, cost: number) =>
    r === 'generation-1' && subject === id && action === 'first' && cost === 4;
  open().confirm(id, 'first', 'generation-1', 4, verify);
  open().confirm(id, 'first', 'generation-1', 4, verify);
  assert.throws(() => open().confirm(id, 'first', 'generation-1', 4, () => false));
  assert.throws(() => open().confirm(id, 'first', 'generation-1', 3, () => true));
  assert.equal(open().remaining(budget.scope), 6);
  assert.throws(() => open().reserve(second, 'new', 7, budget));
  assert.throws(() => open().reserve(second, 'new', 7, { ...budget, limit: 11 }));
  open().reserve(second, 'new', 6, budget);
  assert.equal(open().remaining(budget.scope), 0);
  assert.throws(() => open().confirm(second, 'new', 'generation-1', 4, () => true));
  open().confirm(second, 'new', 'generation-2', 0, () => true);
  assert.equal(open().remaining(budget.scope), 6);
  open().reserve(second, 'last', 1, budget);
  open().confirm(second, 'last', 'generation-3', 2, () => true);
  assert.equal(open().effect(second, 'last')?.cost, 2);
  assert.equal(open().remaining(budget.scope), 0);
  assert.throws(() => open().reserve(id, 'other', 1, budget));
});

const binding = '1'.repeat(64);
const raw = '2'.repeat(64);
const context = '3'.repeat(64);

const attempts = { scope: 'native-ci', limit: 2, unit: 'attempts' } as const;

test('a withdrawn shutdown disqualifies a managed repeat after restart without refunding it', (t) => {
  const { open } = fixture(t);
  const s = open();
  const scope = `managed.${candidate.head}`;
  const prior = '7'.repeat(64);
  const shutdown = '5'.repeat(64);
  s.reserveNative(id, binding, 1, { unit: 'attempts', scope, limit: 1 });
  s.reserve(prior, 'managed', 0);
  s.confirm(prior, 'managed', 'a'.repeat(64), 0, () => true);
  s.settleNative(id, binding, raw, null, context, shutdown);
  assert.equal(open().settledNative(scope, [binding], prior), true);
  s.withdraw('6'.repeat(64));
  assert.equal(open().settledNative(scope, [binding], prior), true);
  s.withdraw(shutdown);
  assert.equal(open().settledNative(scope, [binding], prior), false);
  assert.throws(() => s.settleNative(id, binding, raw, null, context, '8'.repeat(64)));
  assert.equal(open().remaining(scope), 0);
});

test('legacy counted managed settlement is readable but cannot disambiguate withdrawals', (t) => {
  const { open, ledger, anchor } = fixture(t);
  const s = open();
  const scope = `managed.${candidate.head}`;
  const prior = '7'.repeat(64);
  s.reserveNative(id, binding, 1, { unit: 'attempts', scope, limit: 1 });
  s.reserve(prior, 'managed', 0);
  s.confirm(prior, 'managed', 'a'.repeat(64), 0, () => true);
  s.settleNative(id, binding, raw, null, context, '5'.repeat(64));
  // Reproduce the historic counted schema only in this synthetic temporary ledger.
  const state = JSON.parse(readFileSync(ledger, 'utf8'));
  delete state.effects[`${id}:native`].shutdown;
  const bytes = JSON.stringify(state);
  writeFileSync(ledger, bytes);
  writeFileSync(anchor, createHash('sha256').update(bytes).digest('hex'));
  const reopened = open();
  const unchanged = reopened.fence();
  assert.equal(reopened.settledNative(scope, [binding], prior), true);
  assert.ok(unchanged());
  reopened.withdraw('5'.repeat(64));
  assert.equal(open().settledNative(scope, [binding], prior), false);
  assert.equal(open().remaining(scope), 0);
});

test('count-only settlement survives restart, cannot become a price, and consumes one permanently', (t) => {
  const { open } = fixture(t);
  const shutdown = '5'.repeat(64);
  const other = candidateId({ ...candidate, generation: 2 });
  const settle = () => open().settleNative(id, binding, raw, null, context, shutdown);
  open().reserveNative(id, binding, 1, attempts);
  assert.throws(() => open().settleNative(id, binding, raw, null, context));
  assert.throws(() => open().settleNative(id, binding, raw, null, context, 'invalid'));
  open().withdraw('7'.repeat(64));
  assert.throws(() => open().settleNative(id, binding, raw, null, context, '7'.repeat(64)));
  assert.throws(() => open().reserveNative(other, binding, 1, attempts));
  settle();
  const same = open().fence();
  settle();
  assert.throws(() => open().settleNative(id, binding, raw, 0, context));
  assert.equal(same(), true);
  const effect = open().effect(id, 'native');
  assert.equal(effect?.counted, true);
  assert.ok(effect && !('cost' in effect));
  assert.equal(open().remaining(attempts.scope), 1);
  open().reserveNative(other, binding, 1, attempts);
  assert.throws(() => open().settleNative(other, binding, raw, null, context, shutdown));
  open().settleNative(other, binding, '6'.repeat(64), null, context, shutdown);
  assert.equal(open().remaining(attempts.scope), 0);
  assert.throws(() =>
    open().reserveNative(candidateId({ ...candidate, generation: 3 }), binding, 1, attempts),
  );
  const capped = fixture(t).open();
  capped.reserveNative(id, binding, 1, { scope: 'price', limit: 1 });
  assert.throws(() => capped.settleNative(id, binding, raw, null, context, shutdown));
  assert.equal(capped.effect(id, 'native')?.state, 'uncertain');
});

test('native attempts persist actual cost independently and consume one even at zero', (t) => {
  const { open } = fixture(t);
  const other = candidateId({ ...candidate, generation: 2 });
  const last = candidateId({ ...candidate, generation: 3 });
  const s = open();
  const before = s.fence();
  s.reserveNative(id, binding, 1, attempts);
  assert.equal(before(), false);
  assert.deepEqual(open().effect(id, 'native')?.budget, attempts);
  assert.equal(open().remaining(attempts.scope), 1);
  const pending = s.fence();
  assert.throws(() => open().reserveNative(other, context, 1, attempts));
  for (const invalid of [-0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])
    assert.throws(() => open().settleNative(id, binding, raw, invalid, context));
  assert.equal(pending(), true);
  open().settleNative(id, binding, raw, Number.MAX_SAFE_INTEGER, context);
  assert.equal(pending(), false);
  assert.equal(open().effect(id, 'native')?.cost, Number.MAX_SAFE_INTEGER);
  assert.equal(s.remaining(attempts.scope), 1);
  const settled = s.fence();
  open().settleNative(id, binding, raw, Number.MAX_SAFE_INTEGER, context);
  assert.throws(() => open().settleNative(id, binding, raw, 1, context));
  assert.equal(settled(), true);
  open().reserveNative(other, context, 1, attempts);
  assert.throws(() => s.settleNative(other, context, raw, 0, binding));
  s.settleNative(other, context, '4'.repeat(64), 0, binding);
  assert.equal(open().effect(other, 'native')?.cost, 0);
  assert.equal(open().remaining(attempts.scope), 0);
  assert.throws(() => open().reserveNative(last, binding, 1, attempts));
});

test('native attempts are explicit, native-only, exactly one and never interchangeable with cost', (t) => {
  const capped = { scope: attempts.scope, limit: attempts.limit };
  const other = candidateId({ ...candidate, generation: 2 });
  for (const [first, changed] of [
    [attempts, capped],
    [capped, attempts],
  ] as const) {
    const { open } = fixture(t);
    const s = open();
    const before = s.fence();
    for (const unit of [undefined, null, 'cost', 'attempt', true])
      assert.throws(() =>
        s.reserveNative(id, binding, 1, { ...attempts, unit } as typeof attempts),
      );
    for (const n of [0, 2]) assert.throws(() => s.reserveNative(id, binding, n, attempts));
    assert.throws(() => s.reserve(id, 'call', 1, attempts));
    let firstRead = true;
    const changing = {
      ...capped,
      get unit() {
        if (!firstRead) return undefined;
        firstRead = false;
        return 'attempts' as const;
      },
    };
    assert.throws(() => s.reserve(id, 'call', 1, changing));
    assert.throws(() => s.reserveJudge(id, 'judge', 1, scopeOf(judgment), attempts));
    assert.equal(before(), true);
    s.reserveNative(id, binding, 1, first);
    s.settleNative(id, binding, raw, 0, context);
    const settled = s.fence();
    assert.throws(() => open().reserveNative(other, context, 1, changed));
    assert.throws(() => open().reserveNative(other, context, 1, { ...first, limit: 3 }));
    assert.equal(settled(), true);
    open().reserveNative(other, context, 1, first);
  }
});

test('native reservation binds a single operation; only exact settlement survives restart and replay', (t) => {
  const { open, ledger, anchor } = fixture(t);
  const s = open();
  const other = candidateId({ ...candidate, generation: 2 });
  s.reserveNative(id, binding, 7, budget);
  const pending = { state: 'uncertain', reserved: 7, budget, binding };
  assert.deepEqual(open().effect(id, 'native'), pending);
  assert.equal(open().remaining(budget.scope), 3);
  assert.throws(() => open().reserveNative(id, binding, 7, budget));
  assert.throws(() => open().reserveNative(id, context, 1, budget));
  assert.throws(() => open().reserveNative(other, context, 1, budget));
  assert.throws(() => open().settleNative(other, binding, raw, 4, context));
  open().settleNative(id, binding, raw, 4, context);
  const settled = { ...pending, state: 'confirmed', receipt: raw, cost: 4, context };
  assert.deepEqual(s.effect(id, 'native'), settled);
  const unchanged = s.fence();
  const bytes = readFileSync(ledger),
    pin = readFileSync(anchor);
  s.settleNative(id, binding, raw, 4, context);
  assert.throws(() => s.settleNative(id, context, raw, 4, context));
  assert.throws(() => s.settleNative(id, binding, binding, 4, context));
  assert.throws(() => s.settleNative(id, binding, raw, 3, context));
  assert.throws(() => s.settleNative(id, binding, raw, 4, binding));
  assert.throws(() => s.confirm(id, 'native', raw, 4, () => true));
  assert.equal(unchanged(), true);
  assert.deepEqual(readFileSync(ledger), bytes);
  assert.deepEqual(readFileSync(anchor), pin);
  assert.equal(open().remaining(budget.scope), 6);
  open().reserveNative(other, context, 6, budget);
  assert.throws(() => s.settleNative(other, context, raw, 0, binding));
  assert.equal(s.effect(other, 'native')?.state, 'uncertain');
  assert.equal(s.remaining(budget.scope), 0);
  s.settleNative(other, context, '4'.repeat(64), 0, binding);
  assert.throws(() => s.settleNative(other, context, '4'.repeat(64), -0, binding));
  assert.equal(open().remaining(budget.scope), 6);
});

test('native slot is exclusive; generic paths cannot manufacture binding or settle a charge', (t) => {
  const { open } = fixture(t);
  const s = open();
  assert.throws(() => s.reserve(id, 'native', 7, budget));
  assert.throws(() => s.reserveJudge(id, 'native', 7, scopeOf(judgment), budget));
  const extra = { ...budget, binding };
  assert.throws(() => s.reserve(id, 'other', 7, extra));
  assert.throws(() => s.reserveNative(id, '', 7, budget));
  assert.throws(() => s.reserveNative(id, binding, 0, budget));
  assert.throws(() => s.reserveNative(id, binding, 11, budget));
  assert.throws(() => s.reserveNative(id, binding, 7, undefined as unknown as typeof budget));
  assert.equal(s.effect(id, 'native'), undefined);
  s.reserveNative(id, binding, 7, budget);
  const unchanged = s.fence();
  assert.throws(() => s.confirm(id, 'native', raw, 4, () => true));
  assert.throws(() =>
    s.confirmRegistered(id, 'native', raw, 4, 'review', { ...proof, reference: raw }, () => true),
  );
  assert.throws(() => s.notRun(id, 'native', raw, () => true));
  for (const invalid of ['x'.repeat(64), 'A'.repeat(64), '1'.repeat(63), '0'.repeat(65)]) {
    assert.throws(() => s.settleNative(id, binding, invalid, 4, context));
    assert.throws(() => s.settleNative(id, binding, raw, 4, invalid));
  }
  assert.throws(() => s.settleNative(id, context, raw, 4, context));
  for (const cost of [-0, -1, 0.5, 8])
    assert.throws(() => s.settleNative(id, binding, raw, cost, context));
  assert.equal(unchanged(), true);
  assert.equal(open().effect(id, 'native')?.state, 'uncertain');
  assert.equal(open().remaining(budget.scope), 3);
});

for (const ref of [raw, context]) {
  test(`withdrawn native ${ref === raw ? 'provider receipt' : 'context'} blocks initial settlement and replay, not retained history`, (t) => {
    for (const settled of [false, true]) {
      const { open } = fixture(t);
      const s = open();
      s.reserveNative(id, binding, 7, budget);
      if (settled) s.settleNative(id, binding, raw, 4, context);
      open().withdraw(ref);
      const unchanged = s.fence();
      assert.throws(() => s.settleNative(id, binding, raw, 4, context));
      assert.equal(unchanged(), true);
      assert.equal(open().effect(id, 'native')?.state, settled ? 'confirmed' : 'uncertain');
      assert.equal(open().remaining(budget.scope), settled ? 6 : 3);
    }
  });
}

test('native provider receipts share one global namespace with other effects in either order', (t) => {
  for (const nativeFirst of [false, true]) {
    const { open } = fixture(t);
    const s = open();
    s.reserveNative(id, binding, 7, budget);
    s.reserve(id, 'other', 0);
    const native = () => s.settleNative(id, binding, raw, 4, context);
    const generic = () => s.confirm(id, 'other', raw, 0, () => true);
    const [first, second] = nativeFirst ? [native, generic] : [generic, native];
    first();
    const before = s.fence();
    assert.throws(second);
    assert.equal(before(), true);
    assert.equal(open().effect(id, nativeFirst ? 'other' : 'native')?.state, 'uncertain');
  }
});

test('native ledger decoder rejects unbound, hybrid, misplaced and malformed effects even with matching pin', (t) => {
  const { open, ledger, anchor } = fixture(t);
  const state = JSON.parse(readFileSync(ledger, 'utf8'));
  const base = { state: 'uncertain', reserved: 7, budget };
  const pending = { ...base, binding };
  const settled = { ...pending, state: 'confirmed', receipt: raw, cost: 4, context };
  for (const [slot, effect] of [
    ['other', pending],
    ['other', { ...base, reserved: 1, budget: attempts }],
    ['native', { ...pending, reserved: 2, budget: attempts }],
    ['native', { ...pending, reserved: 1, budget: { ...attempts, unit: 'unknown' } }],
    ['other', { ...base, context }],
    ['native', base],
    ['native', { ...pending, binding: 'bad' }],
    ['native', { ...pending, budget: undefined }],
    ['native', { ...pending, usage: null }],
    ['native', { ...pending, expected: scopeOf(judgment) }],
    ['native', { ...pending, context }],
    ['native', { ...settled, receipt: 'bad' }],
    ['native', { ...settled, context: undefined }],
    ['native', { ...settled, context: 'bad' }],
  ] as const) {
    const bytes = JSON.stringify({ ...state, effects: { [`${id}:${slot}`]: effect } });
    writeFileSync(ledger, bytes);
    writeFileSync(anchor, createHash('sha256').update(bytes).digest('hex'));
    assert.throws(open);
  }
});

test('deny malformed but digest-matching data, unsafe files, missing or substituted checkpoint', (t) => {
  const { open, ledger, anchor } = fixture(t);
  const s = open();
  s.reserve(id, 'critical', 1);
  const saved = readFileSync(ledger);
  const pin = readFileSync(anchor);
  const data = JSON.parse(saved.toString());
  for (const invalid of [
    { ...data, extra: true },
    { ...data, effects: { bad: {} } },
    { ...data, proofs: [{ key: id, proof }] },
    { ...data, withdrawn: ['x', 'x'] },
  ]) {
    const text = JSON.stringify(invalid);
    writeFileSync(ledger, text);
    writeFileSync(anchor, createHash('sha256').update(text).digest('hex'));
    assert.throws(open);
  }
  writeFileSync(ledger, saved);
  writeFileSync(anchor, pin);
  const backup = `${anchor}.backup`;
  renameSync(anchor, backup);
  assert.throws(open);
  assert.throws(() => initializeRecords(ledger, anchor));
  symlinkSync(backup, anchor);
  assert.throws(open);
  rmSync(anchor);
  linkSync(backup, anchor);
  assert.throws(open);
  rmSync(anchor);
  renameSync(backup, anchor);
  assert.equal(open().effect(id, 'critical')?.state, 'uncertain');
  const other = fixture(t);
  writeFileSync(ledger, readFileSync(other.ledger));
  writeFileSync(anchor, readFileSync(other.anchor));
  assert.throws(() => s.effect(id, 'critical'));
});

// Distinct runtimes share only protected files. Exit while the actual writer
// lock is held to emulate termination between reservation and reconciliation.
function child(ledger: string, anchor: string, mode: 'race' | 'crash' | 'interrupt' | 'handoff') {
  const code = `import {openRecords} from ${JSON.stringify(new URL('../records.ts', import.meta.url).href)};
 import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
 const [ledger,anchor,id,mode]=process.argv.slice(1);
 if(mode==='handoff'){
 const rename=fs.renameSync;
 fs.renameSync=(src,dest)=>{if(dest===ledger){fs.writeFileSync(ledger+'.recovery',src,{flag:'wx',mode:0o600});process.exit(20)}rename(src,dest)};
 syncBuiltinESMExports();
 }
 try{
 const s=openRecords(ledger,anchor);
 if(mode==='interrupt')s.confirm(id,'charge','paid',2,()=>process.exit(19));
 else s.reserve(id,'charge',4,{scope:'approval-1',limit:10});
 }catch{process.exit(7)}
 if(mode==='crash')process.exit(18);`;
  return new Promise<number | null>((resolve, reject) => {
    const processChild = spawn(
      process.execPath,
      ['--input-type=module', '-e', code, ledger, anchor, id, mode],
      { env: {}, stdio: 'ignore', timeout: 10000 },
    );
    processChild.once('error', reject);
    processChild.once('close', resolve);
  });
}

test('independent processes race for one dispatch; a dead writer fences reads as well as mutations', async (t) => {
  const { open, ledger, anchor } = fixture(t);
  const held = open();
  const results = await Promise.all(Array.from({ length: 4 }, () => child(ledger, anchor, 'race')));
  assert.deepEqual(results.sort(), [0, 7, 7, 7]);
  assert.equal(await child(ledger, anchor, 'interrupt'), 19);
  assert.throws(open);
  assert.throws(() => held.effect(id, 'charge'));
  assert.throws(() => held.reserve(id, 'other', 0));
  // Offline owner recovery only after confirming process exit and matching checkpoint.
  assert.equal(
    createHash('sha256').update(readFileSync(ledger)).digest('hex'),
    readFileSync(anchor, 'utf8'),
  );
  rmSync(`${anchor}.lock`, { recursive: true });
  assert.equal(open().effect(id, 'charge')?.state, 'uncertain');
  open().confirm(id, 'charge', 'paid', 2, () => true);
  assert.equal(open().remaining(budget.scope), 8);
});

test('interruption after checkpoint commit: only the staged exact copy can recover, never a stale backup', async (t) => {
  const { ledger, anchor, open } = fixture(t);
  const old = `${ledger}.old`;
  writeFileSync(old, readFileSync(ledger), { mode: 0o600 });
  assert.equal(await child(ledger, anchor, 'handoff'), 20);
  const staged = readFileSync(`${ledger}.recovery`, 'utf8');
  assert.throws(() => restoreRecords(ledger, anchor, staged));
  // The operator must independently establish that the only writer exited.
  rmSync(`${anchor}.lock`, { recursive: true });
  assert.throws(open);
  assert.throws(() => restoreRecords(ledger, anchor, old));
  assert.throws(open);
  const committed = readFileSync(anchor, 'utf8');
  restoreRecords(ledger, anchor, staged);
  assert.equal(readFileSync(anchor, 'utf8'), committed);
  assert.equal(open().effect(id, 'charge')?.state, 'uncertain');
  assert.throws(() => open().reserve(id, 'charge', 4, budget));
});

test('crash immediately after durable reservation never permits another dispatch', async (t) => {
  const { open, ledger, anchor } = fixture(t);
  assert.equal(await child(ledger, anchor, 'crash'), 18);
  assert.equal(await child(ledger, anchor, 'race'), 7);
  assert.equal(open().remaining(budget.scope), 6);
  mkdirSync(`${anchor}.lock`, { mode: 0o700 });
  assert.throws(open);
});

const judgment = {
  model: 'anthropic/claude-opus-5.5',
  provider: 'anthropic',
  generation: 'gen-1',
  comparison: 'a'.repeat(64),
  rubric: 'b'.repeat(64),
  revision: candidate.head,
  at: 123,
  answer: {
    criterion: 'grounding',
    verdict: 'fail',
    evidence: ['case-7'],
    justification: 'The exercise was planned, not completed.',
  },
} as const;

function scopeOf(
  j:
    | typeof judgment
    | (Omit<typeof judgment, 'model' | 'provider'> & { model: string; provider: string }),
) {
  const { model, provider, comparison, rubric, revision } = j;
  return {
    model,
    provider,
    comparison,
    rubric,
    revision,
    criterion: j.answer.criterion,
    evidence: ['case-7'],
  };
}
const safe = (answer: typeof judgment.answer | { justification: string }) =>
  answer.justification === judgment.answer.justification;

test('retain judge answer before billing; recover once, restrict reads and never expose via effect', (t) => {
  const { open } = fixture(t);
  const id = candidateId(candidate);
  const name = 'judge:1';
  const store = open();
  assert.throws(() => store.saveJudge(id, name, judgment, safe));
  store.reserveJudge(id, name, 10, scopeOf(judgment));
  store.saveJudge(id, name, judgment, safe);
  assert.deepEqual(
    open().judgeResponse(id, name, () => true),
    judgment,
  );
  assert.throws(() => open().reserve(id, name, 10));
  assert.throws(() => open().saveJudge(id, name, { ...judgment, at: 124 }, safe));
  assert.throws(() => open().confirm(id, name, 'other', 3, () => true));
  open().confirm(id, name, 'gen-1', 3, () => true);
  assert.deepEqual(
    open().judgeResponse(id, name, () => true),
    judgment,
  );
  assert.equal(JSON.stringify(open().effect(id, name)).includes('planned'), false);
  assert.equal(
    open().judgeResponse(id, name, () => false),
    undefined,
  );
  open().withdraw('gen-1');
  assert.equal(
    open().judgeResponse(id, name, () => true),
    undefined,
  );
});

test('deny unapproved judge route, transcripts, unsupported decisions and reused generation', (t) => {
  const { open } = fixture(t);
  const id = candidateId(candidate);
  const store = open();
  store.reserveJudge(id, 'first', 5, scopeOf(judgment));
  for (const patch of [
    { provider: 'other' },
    { reasoning: 'not retained' },
    { answer: { ...judgment.answer, verdict: 'allow-deploy' } },
    { answer: { ...judgment.answer, evidence: [] } },
    { answer: { ...judgment.answer, prompt: 'not retained' } },
  ]) {
    assert.throws(() => store.saveJudge(id, 'first', Object.assign({}, judgment, patch), safe));
  }
  const secondary = { ...judgment, model: 'google/gemini-4-argon', provider: 'vertex' };
  assert.throws(() => store.saveJudge(id, 'first', secondary, safe));
  store.reserveJudge(id, 'secondary', 5, scopeOf(secondary));
  store.saveJudge(id, 'secondary', secondary, safe);
  store.reserveJudge(id, 'second', 5, scopeOf(secondary));
  assert.throws(() => store.saveJudge(id, 'second', secondary, safe));
  assert.deepEqual(
    open().judgeResponse(id, 'secondary', () => true),
    secondary,
  );
});

test('malformed answers, mismatched scope and unsafe text never enter the durable history', (t) => {
  const { open } = fixture(t);
  const id = candidateId(candidate);
  const store = open();
  store.reserve(id, 'other', 0);
  assert.throws(() => store.saveJudge(id, 'other', judgment, safe));
  store.reserveJudge(id, 'judge', 1, scopeOf(judgment));
  for (const patch of [
    { comparison: 'e'.repeat(64) },
    { rubric: 'f'.repeat(64) },
    { revision: 'd'.repeat(40) },
    { answer: { ...judgment.answer, criterion: 'other' } },
    { answer: { ...judgment.answer, evidence: Array(1) } },
    { answer: { ...judgment.answer, evidence: ['unknown'] } },
    { answer: { ...judgment.answer, justification: 'not approved' } },
  ]) {
    assert.throws(() => store.saveJudge(id, 'judge', Object.assign({}, judgment, patch), safe));
    assert.equal(
      open().judgeResponse(id, 'judge', () => true),
      undefined,
    );
  }
  assert.throws(() => store.confirm(id, 'judge', 'gen-1', 1, () => true));
  store.saveJudge(id, 'judge', judgment, safe);
  assert.equal(
    open().judgeResponse(id, 'judge', (_id, _name, ref) => ref !== 'case-7'),
    undefined,
  );
  store.withdraw('case-7');
  assert.equal(
    open().judgeResponse(id, 'judge', () => true),
    undefined,
  );
});

const expandedScope = { ...scopeOf(judgment), evidence: ['case-7', 'uncited'] };

test('withdrawn uncited input prevents reservation and retention across restart', (t) => {
  const { open, ledger } = fixture(t);
  const held = open();
  held.reserveJudge(id, 'started', 10, expandedScope, budget, true);
  held.received(id, 'started');
  open().withdraw('uncited');
  assert.throws(() => held.reserveJudge(id, 'fresh', 1, expandedScope));
  assert.equal(open().effect(id, 'fresh'), undefined);
  assert.throws(() => held.saveJudge(id, 'started', judgment, safe));
  assert.equal(readFileSync(ledger, 'utf8').includes(judgment.answer.justification), false);
  assert.equal(open().remaining(budget.scope), 0);
});

test('reading a partial citation requires authorization and currency of every reserved input', (t) => {
  const { open } = fixture(t);
  const held = open();
  held.reserveJudge(id, 'judge', 1, expandedScope);
  held.saveJudge(id, 'judge', judgment, safe);
  assert.deepEqual(
    open().judgeResponse(id, 'judge', () => true),
    judgment,
  );
  assert.equal(
    held.judgeResponse(id, 'judge', (_id, _name, ref) => ref !== 'uncited'),
    undefined,
  );
  assert.equal(
    held.judgeResponse(id, 'judge', (_id, _name, ref) => {
      if (ref === 'uncited') open().withdraw(ref);
      return true;
    }),
    undefined,
  );
  assert.equal(
    open().judgeResponse(id, 'judge', () => true),
    undefined,
  );
});

test('batch judge reads preserve requested order and never return a partial set', (t) => {
  const { open } = fixture(t);
  const store = open();
  const second = { ...judgment, generation: 'gen-2' };
  store.reserveJudge(id, 'one', 1, expandedScope);
  store.reserveJudge(id, 'two', 1, scopeOf(judgment));
  store.saveJudge(id, 'one', judgment, safe);
  store.saveJudge(id, 'two', second, safe);
  const names = ['two', 'one'];
  const read = open().judgeResponses;
  assert.deepEqual(
    read(id, [], () => true),
    [],
  );
  assert.deepEqual(
    read(id, names, () => true),
    [second, judgment],
  );
  assert.equal(
    read(id, [...names, 'missing'], () => true),
    undefined,
  );
  assert.equal(
    read(
      id,
      names,
      (subject, name, ref) => subject === id && !(name === 'one' && ref === 'uncited'),
    ),
    undefined,
  );
  store.withdraw('gen-2');
  assert.equal(
    read(id, names, () => true),
    undefined,
  );
});

test('one shared pin fences the entire batch when a later check withdraws an earlier generation', (t) => {
  const { open } = fixture(t);
  const store = open();
  for (const name of ['first', 'second']) {
    store.reserveJudge(id, name, 1, scopeOf(judgment));
    store.saveJudge(id, name, { ...judgment, generation: `gen-${name}` }, safe);
  }
  const names = ['first', 'second'];
  const result = store.judgeResponses(id, names, (_id, name, ref) => {
    if (ref === 'gen-first') names.pop();
    if (name === 'second' && ref === 'gen-second') open().withdraw('gen-first');
    return true;
  });
  assert.equal(store.available('gen-first'), false);
  assert.equal(result, undefined);
});

test('availability is a fresh withdrawal check including external evidence and absence receipts', (t) => {
  const { open } = fixture(t);
  const held = open();
  assert.equal(held.available('invalid ref'), false);
  assert.equal(held.available('case-7'), true);
  open().withdraw('case-7');
  assert.equal(held.available('case-7'), false);
  held.reserveJudge(id, 'judge', 1, { ...scopeOf(judgment), evidence: ['other'] });
  held.notRun(id, 'judge', 'absence', () => true);
  assert.equal(held.available('absence'), true);
  open().withdraw('absence');
  assert.equal(held.available('absence'), false);
  assert.throws(() => held.notRun(id, 'judge', 'absence', () => true));
});

for (const reason of ['received', 'withdrawn'])
  test(`reject ${reason} non-execution conflict before verification or budget release`, (t) => {
    const { open } = fixture(t);
    const held = open();
    held.reserveJudge(id, 'judge', 10, scopeOf(judgment), budget, true);
    if (reason === 'received') open().received(id, 'judge');
    else open().withdraw('absence');
    let verified = false;
    assert.throws(() =>
      held.notRun(id, 'judge', 'absence', () => {
        verified = true;
        return true;
      }),
    );
    assert.equal(verified, false);
    assert.equal(open().effect(id, 'judge')?.state, 'uncertain');
    assert.equal(open().remaining(budget.scope), 0);
  });

test('only proven non-execution frees the shared judge budget for a secondary route', (t) => {
  const { open } = fixture(t);
  const id = candidateId(candidate);
  const budget = { scope: 'comparison', limit: 10 };
  const first = scopeOf(judgment);
  const second = { ...first, model: 'google/gemini-4-argon', provider: 'vertex' };
  open().reserveJudge(id, 'primary', 10, first, budget);
  const switchRoute = () => open().reserveJudge(id, 'secondary', 10, second, budget);
  assert.throws(switchRoute);
  assert.throws(() => open().notRun(id, 'primary', 'unknown', () => false));
  assert.throws(switchRoute);
  open().notRun(
    id,
    'primary',
    'not-executed',
    (receipt, subject, name) => receipt === 'not-executed' && subject === id && name === 'primary',
  );
  assert.equal(open().effect(id, 'primary')?.state, 'not-run');
  assert.equal(open().remaining('comparison'), 10);
  assert.throws(() => open().saveJudge(id, 'primary', judgment, safe));
  switchRoute();
  open().saveJudge(
    id,
    'secondary',
    { ...judgment, model: second.model, provider: second.provider },
    safe,
  );
  assert.throws(() => open().notRun(id, 'secondary', 'not-executed-2', () => true));
  assert.throws(switchRoute);
});

// Simulate a previously committed v2 ledger without thousands of fsyncs.
function nearLimit({ ledger, anchor }: ReturnType<typeof fixture>, free: number) {
  const state = JSON.parse(readFileSync(ledger, 'utf8'));
  const amount = 8 * 1024 * 1024 - free - Buffer.byteLength(JSON.stringify(state)) + 1;
  const count = Math.ceil(amount / 163);
  state.withdrawn = Array.from({ length: count }, (_, i) =>
    String(i).padStart(Math.floor(amount / count) + (i < amount % count ? 1 : 0) - 3, '0'),
  );
  const bytes = JSON.stringify(state);
  assert.equal(Buffer.byteLength(bytes), 8 * 1024 * 1024 - free);
  writeFileSync(ledger, bytes);
  writeFileSync(anchor, createHash('sha256').update(bytes).digest('hex'));
}

for (const grant of [attempts, { scope: 'ci', limit: Number.MAX_SAFE_INTEGER }] as const) {
  test(`native ${'unit' in grant ? 'attempt' : 'capped'} reservation protects full settlement capacity across restart`, (t) => {
    const reserved = 'unit' in grant ? 1 : grant.limit;
    const reserve = (f: ReturnType<typeof fixture>) =>
      f.open().reserveNative(id, binding, reserved, grant);
    const settle = (f: ReturnType<typeof fixture>) =>
      f.open().settleNative(id, binding, raw, Number.MAX_SAFE_INTEGER, context);
    const sample = fixture(t);
    const start = readFileSync(sample.ledger).length;
    reserve(sample);
    settle(sample);
    const bytes = readFileSync(sample.ledger).length - start;
    const short = fixture(t);
    nearLimit(short, bytes - 1);
    assert.throws(() => reserve(short));
    const exact = fixture(t);
    nearLimit(exact, bytes);
    reserve(exact);
    assert.throws(() => exact.open().withdraw('unrelated'));
    settle(exact);
    assert.equal(readFileSync(exact.ledger).length, 8 * 1024 * 1024);
  });
}

test('reject a judge reservation before dispatch when only the reservation itself fits', (t) => {
  const f = fixture(t);
  nearLimit(f, 4096);
  const before = readFileSync(f.anchor, 'utf8');
  assert.throws(() => f.open().reserveJudge(id, 'judge', 1, scopeOf(judgment)));
  assert.equal(readFileSync(f.anchor, 'utf8'), before);
});

test('reopened ledger protects two maximum answers and settlements against intervening writes', (t) => {
  const f = fixture(t);
  const evidence = Array.from({ length: 32 }, (_, i) => String(i).padStart(160, 'x'));
  const scope = { ...scopeOf(judgment), criterion: 'c'.repeat(160), evidence };
  const response = {
    ...judgment,
    generation: 'g'.repeat(160),
    at: Number.MAX_SAFE_INTEGER,
    answer: {
      criterion: scope.criterion,
      verdict: 'abstain' as const,
      evidence,
      justification: '\0'.repeat(2048),
    },
  };
  // Measure actual maximum growth from two independently settled operations.
  const sample = fixture(t);
  const s = sample.open();
  const start = readFileSync(sample.ledger).length;
  const answers = [response, { ...response, generation: 'h'.repeat(160) }];
  for (const a of answers) {
    s.reserveJudge(id, a.generation, 1, scope);
    s.saveJudge(id, a.generation, a, () => true);
    s.confirm(id, a.generation, a.generation, Number.MAX_SAFE_INTEGER, () => true);
  }
  const required = readFileSync(sample.ledger).length - start;
  const short = fixture(t);
  nearLimit(short, required - 1);
  const limited = short.open();
  limited.reserveJudge(id, answers[0].generation, 1, scope);
  assert.throws(() => limited.reserveJudge(id, answers[1].generation, 1, scope));
  nearLimit(f, required);
  const writer = f.open();
  for (const a of answers) writer.reserveJudge(id, a.generation, 1, scope);
  const reopened = f.open();
  assert.throws(() => reopened.record(id, 'review', proof));
  assert.throws(() => reopened.reserve(id, 'other', 0));
  for (const a of answers) {
    writer.saveJudge(id, a.generation, a, () => true);
    assert.throws(() => reopened.withdraw('unrelated'));
    reopened.confirm(id, a.generation, a.generation, Number.MAX_SAFE_INTEGER, () => true);
  }
  assert.equal(readFileSync(f.ledger).length, 8 * 1024 * 1024);
  assert.deepEqual(
    f.open().judgeResponse(id, response.generation, () => true),
    response,
  );
});

test('legacy overcommitted reservations remain readable and can settle but cannot grow debt', (t) => {
  const f = fixture(t);
  f.open().reserveJudge(id, 'judge', 1, scopeOf(judgment));
  f.open().reserveJudge(id, 'other', 1, scopeOf(judgment));
  nearLimit(f, 4096);
  const s = f.open();
  assert.equal(s.effect(id, 'judge')?.state, 'uncertain');
  assert.throws(() => s.reserve(id, 'new', 1));
  s.saveJudge(id, 'judge', judgment, safe);
  s.confirm(id, 'judge', judgment.generation, 1, () => true);
  s.notRun(id, 'other', 'not-executed', () => true);
  f.open().reserve(id, 'new', 1);
});

test('metered reservations require immutable duration and token counts across restart', (t) => {
  const { open } = fixture(t);
  const budget = { scope: 'metered', limit: 10 };
  open().reserve(id, 'call', 5, budget, true);
  const settle = (usage?: { tokens: number; ms: number }) =>
    open().confirm(id, 'call', 'gen-a', 3, () => true, usage);
  assert.throws(() => settle());
  assert.throws(() => settle({ tokens: -1, ms: 1 }));
  settle({ tokens: 30, ms: 7 });
  settle({ tokens: 30, ms: 7 });
  assert.throws(() => settle({ tokens: 31, ms: 7 }));
  assert.deepEqual(open().effect(id, 'call')?.usage, { tokens: 30, ms: 7 });
  assert.equal(open().remaining('metered'), 7);
});

test('read-only fence allows concurrent reads and detects writes or loss of custody', (t) => {
  const { open, anchor, ledger } = fixture(t);
  const store = open();
  const before = readFileSync(anchor);
  const unchanged = store.fence();
  assert.equal(open().available(proof.reference), true);
  assert.equal(unchanged(), true);
  assert.deepEqual(readFileSync(anchor), before);
  open().withdraw(proof.reference);
  assert.equal(unchanged(), false);
  const fresh = store.fence();
  assert.equal(fresh(), true);
  rmSync(ledger);
  assert.throws(fresh);
});

test('current batch pins latest proofs together, including withdrawal during a later check', (t) => {
  const { open } = fixture(t),
    store = open(),
    id = candidateId(candidate);
  store.record(id, 'a', { ...proof, issued: 99, reference: 'old' });
  store.record(id, 'a', proof);
  store.record(id, 'b', { ...proof, reference: 'other' });
  const keys = ['a', 'b'];
  assert(
    store.currentBatch(
      id,
      keys,
      150,
      (p, subject, k) => subject === id && p.reference === (k === 'a' ? 'proof-1' : 'other'),
    ),
  );
  assert(!store.currentBatch(id, [...keys, 'c'], 150, () => true));
  assert(!store.currentBatch(id, keys, 200, () => true));
  assert(
    !store.currentBatch(id, keys, 150, (_, __, k) => {
      if (k === 'b') open().withdraw(proof.reference);
      return true;
    }),
  );
  assert(!open().currentBatch(id, keys, 150, () => true));
});

test('delivery allocation debits calls and cost atomically and enforces withdrawal across restarts', (t) => {
  const { open } = fixture(t);
  const cycle = 'a'.repeat(64),
    operation = 'b'.repeat(64),
    other = 'c'.repeat(64),
    grant = 'd'.repeat(64);
  const limits = { cycle, calls: 3, cost: 5, perDispatch: 3, deadline: 100 };
  const spend = (id: string, now = 1) => open().allocateDispatch(limits, id, [grant], () => now);
  assert.throws(() => spend(operation, 100));
  spend(operation);
  assert.throws(() => spend(operation));
  assert.throws(() => spend(other));
  assert.equal(open().remaining(`dispatch.${cycle}.calls`), 2);
  assert.equal(open().remaining(`dispatch.${cycle}.cost`), 2);
  assert.throws(() =>
    open().allocateDispatch({ ...limits, perDispatch: 1 }, other, [grant], () => 2),
  );
  open().withdraw(grant);
  assert.throws(() =>
    open().allocateDispatch({ ...limits, cycle: other }, other, [grant], () => 2),
  );
  assert.equal(open().effect(other, 'dispatch.calls'), undefined);
});
