import assert from 'node:assert/strict';
import test from 'node:test';
import { solutionCoverage, upgradePath } from '../../src/server/research-solution.ts';
import { id } from '../integration/research-oracle.ts';

const revision = id(12);
const first = { turn: id(1), scope: id(2), version: '1.2.0' };
const prior = { issue: id(10), version: first.version };
const finding = { ...first, ...prior, revision, status: 'affected' } as const;
test('fresh work starts independently and a short follow-up requires its own observations', async () => {
  const writes: unknown[] = [];
  for (const n of [1, 3]) {
    const request = { ...first, turn: id(n) };
    const gate = Promise.withResolvers<void>();
    const result = await solutionCoverage(request, {
      current: () => true,
      previous: async () => {
        await gate.promise;
        return [prior];
      },
      discover: async (emit) => {
        await emit({ ...finding, turn: id(n) });
        assert.equal(writes.length, n === 1 ? 1 : 2);
        gate.resolve();
        return true;
      },
      record: async (item) => {
        writes.push(item);
        return true;
      },
    });
    assert.equal(result?.complete, true);
    assert.deepEqual(result?.issues, [id(10)]);
  }
  assert.equal(writes.length, 2);
});
test('newer fixed versions, an old receipt and failed lookup never clear an earlier risk', async () => {
  for (const item of [
    { ...finding, version: '1.2.1', status: 'fixed' },
    { ...finding, turn: id(4) },
    null,
  ]) {
    const result = await solutionCoverage(first, {
      current: () => true,
      previous: async () => [prior],
      discover: async (emit) => {
        if (item) await emit(item);
        return true;
      },
      record: async () => true,
    });
    assert.equal(result?.complete, false);
    assert.deepEqual(result?.unresolved, [prior.issue]);
  }
});
test('upgrade requires a supported chain, owner and restore evidence', () => {
  const proposal = {
    start: '1.2.0',
    requested: '2.0.0',
    recommended: '2.0.0',
    owner: id(45),
    restore: id(41),
    hops: [
      { from: '1.2.0', to: '1.2.1', proof: id(42) },
      { from: '1.2.1', to: '2.0.0', proof: id(43) },
    ],
  };
  const permit = () => true;
  assert.equal(upgradePath(proposal, permit)?.sections.length, 8);
  assert.equal(upgradePath({ ...proposal, hops: [proposal.hops[1]] }, permit), null);
  assert.equal(
    upgradePath(proposal, (key) => key !== id(41)),
    null,
  );
  assert.equal(upgradePath({ ...proposal, owner: null }, permit), null);
});

test('opposing current reports preserve observations and block resolution', async () => {
  const writes: string[] = [];
  const result = await solutionCoverage(first, {
    current: () => true,
    previous: async () => [prior],
    discover: async (emit) => {
      await emit(finding);
      await emit({ ...finding, status: 'fixed', revision: id(88) });
      return true;
    },
    record: async (row) => {
      writes.push(row.status);
      return true;
    },
  });
  assert.deepEqual(writes, ['affected', 'fixed']);
  assert.equal(result?.complete, false);
  assert.deepEqual(result?.unresolved, [prior.issue]);
});
test('revocation during path assembly discards the whole upgrade', () => {
  let active = true;
  const candidate = {
    owner: id(1),
    start: 'a',
    recommended: 'b',
    requested: 'b',
    restore: id(2),
    hops: [{ from: 'a', to: 'b', proof: id(3) }],
  };
  assert.equal(
    upgradePath(candidate, (key) => {
      if (key === id(3)) active = false;
      return key !== id(2) || active;
    }),
    null,
  );
});

test('two approval systems need one reconciled effect and a tested recovery, regardless of lead time', async () => {
  const { approvalOptions } = await import('../../src/server/research-solution.ts');
  const options = ['no-change', 'enablement', 'integration'].map((option, i) => ({
    ...first,
    option,
    owner: id(22),
    costCents: [0, 100, 900][i],
    exceptionOwner: id(50),
    stop: id(51),
    targetMinutes: 30,
    observedMinutes: i === 0 ? 40 : 25,
    risk: id(23),
    prerequisite: id(24),
    recovery: id(25),
    test: id(26),
    proof: id(30 + i),
    event: id(40),
    systems: [id(41), id(42)],
    effects: i === 0 ? [id(43), id(44)] : [id(43), id(43)],
    reconciled: i !== 0,
    restored: true,
  }));
  const review = (rows: unknown[], current = () => true) => approvalOptions(first, rows, current);
  assert.equal(review(options.toReversed())?.recommendation, 'enablement');
  assert.equal(review(options)?.options[1]?.owner, id(22));
  assert.equal(review(options.map((o) => ({ ...o, observedMinutes: 31 })))?.recommendation, 'hold');
  assert.equal(review(options.slice(1)), null);
  assert.equal(review([...options, options[0]]), null);
  for (const patch of [
    { costCents: -1 },
    { exceptionOwner: null },
    { stop: null },
    { targetMinutes: 60 },
    { observedMinutes: -1 },
    { owner: null },
    { turn: id(9) },
    { systems: [id(41), id(41)] },
    { risk: null },
    { event: id(48) },
    { test: null },
    { prerequisite: null },
  ]) {
    assert.equal(review([options[0], { ...options[1], ...patch }, options[2]]), null);
  }
  for (const patch of [{ reconciled: false }, { restored: false }, { effects: [id(43), id(44)] }]) {
    assert.equal(review(options.map((row) => ({ ...row, ...patch })))?.recommendation, 'hold');
  }
  assert.equal(
    approvalOptions(first, options, (key) => key !== id(25)),
    null,
  );
});

test('a public finding requires the same current observation through final delivery', async () => {
  const { releasePublicFinding } = await import('../../src/server/knowledge-delivery.ts');
  const current = {
    issue: id(10),
    observation: id(12),
    revision: id(13),
    passage: id(14),
    origin: id(15),
    verified: new Date('2026-03-01'),
    status: 'affected' as const,
    fresh: true,
  };
  const old = { ...current, observation: id(11), fresh: false };
  const receipt = { issue: current.issue, observation: current.observation };
  const load = async () => [current, old];
  assert.deepEqual(await releasePublicFinding(receipt, load), current);
  assert.equal(
    await releasePublicFinding(receipt, async () => [
      current,
      { ...current, observation: id(16), status: 'fixed' },
    ]),
    null,
  );
  assert.equal(
    await releasePublicFinding(receipt, async () => [current, ...Array(20).fill(old)]),
    null,
  );
  assert.equal(
    await releasePublicFinding({ ...receipt, observation: old.observation }, load),
    null,
  );
  for (const rows of [
    [old],
    [{ ...current, status: 'fixed' as const }],
    [],
    [current, { ...current, observation: id(16), status: 'fixed' as const }],
  ]) {
    let initial = true;
    assert.equal(
      await releasePublicFinding(receipt, async () => {
        if (initial) {
          initial = false;
          return load();
        }
        return rows;
      }),
      null,
    );
  }
});

test('delivery advice checks fresh risks on follow-up and withholds an unsupported trial', async () => {
  const { deliveryAdvice } = await import('../../src/server/delivery-continuity.ts');
  const { expansion } = await import('../integration/research-turn.ts');
  let authorized = true;
  const events: string[] = [];
  const sources = {
    accepted: { need: expansion.need, eligibility: expansion.eligibility },
    current: () => authorized,
    previous: async () => {
      events.push('prior');
      return [{ issue: id(7), version: first.version }];
    },
    discover: async (emit: (value: unknown) => Promise<void>) => {
      events.push('fresh');
      await emit({ ...first, issue: id(7), revision: id(14), status: 'affected' });
      return true;
    },
    record: async () => true,
  };
  const basis = { ...expansion, risk: id(14) };
  const result = await deliveryAdvice(first, basis, sources);
  assert.equal(result?.recommendation, 'test-enablement');
  assert.equal(result?.laborSaved, 0);
  assert.equal(
    (await deliveryAdvice(first, { ...basis, disposition: 'deferred' }, sources))?.recommendation,
    'hold',
  );
  assert.equal(await deliveryAdvice(first, { ...basis, risk: id(15) }, sources), null);
  assert.equal(events.filter((x) => x === 'fresh').length, 3);
  assert.equal(events.filter((x) => x === 'prior').length, 3);
  assert.equal(
    await deliveryAdvice(first, basis, { ...sources, discover: async () => false }),
    null,
  );
  for (const patch of [
    { need: basis.eligibility, eligibility: basis.need },
    { eligibility: id(82) },
    { need: id(83) },
  ])
    assert.equal(await deliveryAdvice(first, { ...basis, ...patch }, sources), null);
  authorized = false;
  assert.equal(await deliveryAdvice(first, basis, sources), null);
});

test('an inaccessible duplicate cannot turn a partner workaround into an upstream fix', async () => {
  const hidden = id(86);
  const receipts: string[] = [];
  const result = await solutionCoverage(first, {
    current: (key) => key !== hidden,
    previous: async () => [prior],
    discover: async (emit) => {
      await emit({ ...finding, status: 'mitigated' });
      await emit({ ...finding, revision: hidden, status: 'fixed' });
      return true;
    },
    record: async (row) => {
      receipts.push(row.status);
      return true;
    },
  });
  assert.deepEqual(receipts, ['mitigated']);
  assert.equal(result?.complete, false);
  assert.deepEqual(result?.issues, [prior.issue]);
  assert.ok(!JSON.stringify(result).includes(hidden));
});
