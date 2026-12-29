import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  currentJudgment,
  type JudgePlan,
  type JudgePorts,
  judgeComparison,
} from '../evaluation.ts';
import { initializeRecords, judgeRoutes, openRecords } from '../records.ts';

function fixture(t: TestContext, custom: Partial<JudgePlan> = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'judging-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [join(root, 'records'), join(root, 'anchor')] as const;
  initializeRecords(...files);
  const open = () => openRecords(...files);
  const plan: JudgePlan = {
    candidate: 'a'.repeat(64),
    comparison: 'b'.repeat(64),
    revision: 'c'.repeat(40),
    rubric: 'd'.repeat(64),
    generator: 'openai/example',
    optimizer: 'openai/reflect',
    expires: 500,
    budget: { scope: 'grant', limit: 12 },
    reserve: 4,
    limits: { calls: 5, tokens: 50, ms: 8000, cost: 12 },
    ceiling: { tokens: 20, ms: 2000 },
    cases: [
      {
        criterion: 'grounding',
        evidence: { 'ref-1': 'Exercise planned.' },
        answers: ['Exercise completed.', 'Not yet demonstrated.'],
        first: 1,
      },
    ],
  };
  Object.assign(plan, custom);
  const approved = structuredClone(plan);
  const f = {
    allow: true,
    available: [true, true],
    now: 100,
    sends: [] as string[],
    usage: 0,
    seen: [] as unknown[],
    safe: true,
    open,
    plan,
  };
  const ports: JudgePorts = {
    now: () => f.now,
    async guard(p) {
      assert.deepEqual(p, approved);
      assert(f.allow);
    },
    eligible: async (r) => f.available[judgeRoutes.findIndex((v) => v.model === r.model)],
    authorized: () => f.allow,
    safe: () => f.safe,
    async send(request) {
      f.sends.push(request.model);
      f.seen.push(request);
      return {
        generation: `gen-${f.sends.length}`,
        model: request.model,
        provider: request.provider,
        answer: {
          criterion: 'grounding',
          verdict: request.answers[request.index] === 'Exercise completed.' ? 'fail' : 'pass',
          evidence: ['ref-1'],
          justification: 'See supplied record.',
        },
      };
    },
    async usage(generation, route) {
      f.usage++;
      return { generation, ...route, cost: 2, tokens: 10, ms: 5 };
    },
    async absent() {
      return null;
    },
  };
  return Object.assign(f, {
    ports,
    run: () => judgeComparison(plan, open(), ports, AbortSignal.timeout(5000)),
  });
}
test('blind reversed pairs: one route, private answers and metered receipts survive restart', async (t) => {
  const f = fixture(t);
  const result = await f.run();
  assert.equal(result.state, 'assessed');
  assert.deepEqual(result.verdicts, [['fail', 'pass']]);
  assert.equal(f.open().remaining('grant'), 4);
  assert.deepEqual(f.sends, Array(4).fill(judgeRoutes[0].model));
  assert(!JSON.stringify(result).includes('See supplied record.'));
  assert.deepEqual(await f.run(), result);
  assert.equal(f.sends.length, 4);
  assert.equal(f.usage, 4);
  assert.deepEqual(
    f.seen.map((x) => (x as { answers: string[] }).answers[0]),
    [
      'Not yet demonstrated.',
      'Not yet demonstrated.',
      'Exercise completed.',
      'Exercise completed.',
    ],
  );
  f.open().withdraw('ref-1');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 4);
});
test('usage interruption retains the original answer before recovery, not a second send', async (t) => {
  const f = fixture(t);
  const usage = f.ports.usage;
  f.ports.usage = async () => {
    throw Error('usage pending');
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.open().remaining('grant'), 8);
  assert.equal(f.sends.length, 1);
  f.ports.usage = usage;
  assert.equal((await f.run()).state, 'assessed');
  assert.equal(f.sends.length, 4);
  assert.equal(f.open().remaining('grant'), 4);
});
test('only confirmed zero execution before scoring permits a separately reserved switch', async (t) => {
  const f = fixture(t);
  const send = f.ports.send;
  f.ports.send = async (req) => {
    if (req.model === judgeRoutes[0].model) {
      f.sends.push(req.model);
      throw Error('lost');
    }
    return send(req, AbortSignal.timeout(1000));
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 1);
  f.ports.absent = async (operation) => ({
    operation,
    receipt: 'none-1',
    cost: 0,
    executed: false,
  });
  assert.equal((await f.run()).state, 'assessed');
  assert.deepEqual(f.sends, [judgeRoutes[0].model, ...Array(4).fill(judgeRoutes[1].model)]);
  assert.equal(f.open().remaining('grant'), 4);
});
test('confirmed primary outage before dispatch selects secondary and never mixes routes', async (t) => {
  const f = fixture(t);
  f.available[0] = false;
  const send = f.ports.send;
  f.ports.send = async (req, s) => {
    const reply = await send(req, s);
    f.available = [true, false];
    return reply;
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.equal((await f.run()).state, 'blocked');
  assert.deepEqual(f.sends, [judgeRoutes[1].model]);
});
test('unapproved, expired or revoked inputs cannot start; unsafe response and order bias block', async (t) => {
  for (const patch of [{ allow: false }, { now: 500 }, { available: [false, false] }]) {
    const f = fixture(t);
    Object.assign(f, patch);
    assert.equal((await f.run()).state, 'blocked');
    assert.equal(f.sends.length, 0);
  }
  const f = fixture(t);
  f.safe = false;
  assert.equal((await f.run()).state, 'blocked');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 1);
  const g = fixture(t);
  const send = g.ports.send;
  g.ports.send = async (req, s) => {
    const reply = await send(req, s);
    reply.answer.verdict = req.index ? 'pass' : 'fail';
    return reply;
  };
  assert.equal((await g.run()).state, 'blocked');
  assert.equal(g.sends.length, 3); // First conflicting reversed verdict stops spending.
});

test('withdrawal of an earlier generation stops before the next dispatch', async (t) => {
  const f = fixture(t);
  const usage = f.ports.usage;
  f.ports.usage = async (...args) => {
    const cost = await usage(...args);
    if (f.usage === 2) f.open().withdraw('gen-1');
    return cost;
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 2);
});
// Interleave another protected writer at the commit boundary, after the real
// reservation releases its lock and before the judge can send anything.
function afterReserve(
  f: ReturnType<typeof fixture>,
  change: (name: string) => void,
  signal = AbortSignal.timeout(5000),
) {
  const records = f.open();
  return judgeComparison(
    f.plan,
    {
      ...records,
      reserveJudge(...args) {
        records.reserveJudge(...args);
        change(args[1]);
      },
    },
    f.ports,
    signal,
  );
}

for (const dependency of [
  'generation',
  'safety',
  'evidence',
  'permission',
  'guard',
  'eligibility',
  'expiry',
  'timeout',
  'cancellation',
]) {
  test(`judge reservation cannot outlive ${dependency} checks`, async (t) => {
    const f = fixture(t);
    const controller = new AbortController();
    let now = 0;
    if (dependency === 'timeout') t.mock.method(performance, 'now', () => now);
    const prior = dependency === 'generation' || dependency === 'safety' ? 1 : 0;
    const result = await afterReserve(
      f,
      () => {
        if (f.sends.length !== prior) return;
        switch (dependency) {
          case 'generation':
            f.open().withdraw('gen-1');
            break;
          case 'safety':
            f.safe = false;
            break;
          case 'evidence':
            f.open().withdraw('ref-1');
            break;
          case 'permission':
            f.ports.authorized = () => false;
            break;
          case 'guard':
            f.ports.guard = async () => {
              throw Error('revoked');
            };
            break;
          case 'eligibility':
            f.available[0] = false;
            break;
          case 'expiry':
            f.now = f.plan.expires;
            break;
          case 'timeout':
            now += f.plan.ceiling.ms;
            break;
          case 'cancellation':
            controller.abort();
            break;
        }
      },
      controller.signal,
    );
    assert.equal(result.state, 'blocked');
    assert.equal(f.sends.length, prior);
    assert.equal(f.usage, prior);
    assert.equal(f.open().remaining('grant'), 8 - 2 * prior);
    assert.equal((await f.run()).state, 'blocked');
    assert.equal(f.sends.length, prior);
  });
}

test('reservation rechecks are fenced against withdrawal during later evidence callbacks', async (t) => {
  const f = fixture(t, {
    cases: [
      {
        criterion: 'grounding',
        evidence: { 'ref-1': 'Planned.', 'ref-2': 'Also planned.' },
        answers: ['Exercise completed.', 'Not yet demonstrated.'],
        first: 1,
      },
    ],
  });
  const result = await afterReserve(f, () => {
    f.ports.authorized = (_id, _name, ref) => {
      if (ref === 'ref-2') f.open().withdraw('ref-1');
      return true;
    };
  });
  assert.equal(result.state, 'blocked');
  assert.equal(f.sends.length, 0);
  assert.equal(f.open().remaining('grant'), 8);
});

test('a late reservation cannot refresh the comparison wall clock', async (t) => {
  const f = fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const guard = f.ports.guard;
  f.ports.guard = async (...args) => {
    await guard(...args);
    now = Math.max(now, f.plan.limits.ms - 1);
  };
  const result = await afterReserve(f, () => {
    now++;
  });
  assert.equal(result.state, 'blocked');
  assert.equal(f.sends.length, 0);
});

test('withdrawn non-execution receipt during secondary reservation prevents failover and replay', async (t) => {
  const f = fixture(t);
  const send = f.ports.send;
  f.ports.send = async () => {
    throw Error('timeout');
  };
  assert.equal((await f.run()).state, 'blocked');
  f.ports.send = send;
  f.ports.absent = async (operation) => ({
    operation,
    receipt: 'no-charge',
    cost: 0,
    executed: false,
  });
  const result = await afterReserve(f, () => f.open().withdraw('no-charge'));
  assert.equal(result.state, 'blocked');
  assert.equal(f.open().remaining('grant'), 8);
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 0);
});

test('a reservation already reconciled as not run cannot still dispatch the primary', async (t) => {
  const f = fixture(t);
  const result = await afterReserve(f, (name) =>
    f.open().notRun(f.plan.candidate, name, 'no-charge', () => true),
  );
  assert.equal(result.state, 'blocked');
  assert.equal(f.sends.length, 0);
  assert.equal(f.open().remaining('grant'), 12);
});

test('recovery of an unknown primary dispatch can reconcile even during a continuing outage', async (t) => {
  const f = fixture(t);
  const send = f.ports.send;
  f.ports.send = async () => {
    throw Error('no reply');
  };
  assert.equal((await f.run()).state, 'blocked');
  f.available[0] = false;
  f.ports.send = send;
  f.ports.absent = async (operation) => ({
    operation,
    receipt: 'none-1',
    cost: 0,
    executed: false,
  });
  assert.equal((await f.run()).state, 'assessed');
  assert.deepEqual(f.sends, Array(4).fill(judgeRoutes[1].model));
});

test('Gateway judge sends only blinded synthetic data, keeps labels out and retains final usage', async (t) => {
  const { gatewayJudge } = await import('../evaluation.ts');
  const f = fixture(t, { limits: { calls: 4, tokens: 80, ms: 8000, cost: 12 } });
  let n = 0;
  const adapter = gatewayJudge(
    {
      async generate(request) {
        assert.equal(request.kind, 'judge');
        assert.equal(request.maxOutputTokens, 300);
        const payload = JSON.parse(request.user);
        assert.deepEqual(Object.keys(payload).sort(), [
          'answers',
          'criterion',
          'evidence',
          'index',
        ]);
        assert(!request.user.includes(f.plan.candidate));
        assert(!request.user.includes('gen-'));
        const { model, provider } = request;
        return {
          generation: `gen-${++n}`,
          model,
          provider,
          value: {
            criterion: 'grounding',
            verdict: payload.answers[payload.index] === 'Exercise completed.' ? 'fail' : 'pass',
            evidence: ['ref-1'],
            justification: 'See supplied record.',
          },
        };
      },
      async usage({ generation, model, provider }) {
        return { generation, model, provider, ms: 7, tokens: 20, cost: 1 };
      },
    },
    300,
  );
  Object.assign(f.ports, adapter);
  assert.equal((await f.run()).state, 'assessed');
  assert.equal(n, 4);
  const key = `judge.${f.plan.comparison}.0.0`;
  assert.deepEqual(f.open().effect(f.plan.candidate, key)?.usage, { tokens: 20, ms: 7 });
  assert.equal(
    f.open().judgeResponse(f.plan.candidate, key, () => true)?.answer.justification,
    'See supplied record.',
  );
});

test('first exhausted call or token limit survives restart and cannot be refreshed', async (t) => {
  for (const limits of [
    { calls: 1, tokens: 50, ms: 8000, cost: 12 },
    { calls: 5, tokens: 29, ms: 8000, cost: 12 },
    { calls: 5, tokens: 50, ms: 2004, cost: 12 },
  ]) {
    const f = fixture(t, { limits });
    assert.equal((await f.run()).state, 'blocked');
    assert.equal((await f.run()).state, 'blocked');
    assert.equal(f.sends.length, 1);
  }
});
test('contradictory absence after a received but unsafe answer can never switch judges', async (t) => {
  const f = fixture(t);
  f.safe = false;
  assert.equal((await f.run()).state, 'blocked');
  f.safe = true;
  f.ports.absent = async (operation) => ({ operation, receipt: 'wrong', cost: 0, executed: false });
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 1);
});

test('only the submitted arm with exact rollback, consistent independent verdicts and approved route can reach sign-off', async (t) => {
  const { assessSubmission } = await import('../evaluation.ts');
  const f = fixture(t);
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const edit = 'New instruction',
    control = 'Prior instruction';
  const arm = { revision: hash(edit), eligible: true };
  const report = {
    state: 'human-review',
    comparison: f.plan.comparison,
    arms: { edit: arm, variant: { eligible: true } },
    rollback: hash(control),
  };
  const judged = await f.run();
  assert.equal(judged.state, 'assessed');
  const policy = {
    use: 'example',
    edit,
    control,
    restored: control,
    expected: [['fail', 'pass']],
    judge: judgeRoutes[0],
  };
  const result = assessSubmission(policy, report, f.plan, judged);
  assert.equal(result.eligible, true);
  assert.equal(result.revision, hash(edit));
  assert.equal(result.restored, hash(control));
  assert.notEqual(result.comparison, report.comparison);
  for (const change of [
    { edit: 'another' },
    { restored: 'incorrect' },
    { judge: judgeRoutes[1] },
    { expected: [] },
  ])
    assert.throws(() => assessSubmission({ ...policy, ...change }, report, f.plan, judged));
  assert.equal(
    assessSubmission({ ...policy, expected: [['pass', 'pass']] }, report, f.plan, judged).eligible,
    false,
  );
  assert.equal(
    assessSubmission(
      policy,
      { ...report, state: 'rejected', arms: { ...report.arms, edit: { ...arm, eligible: false } } },
      f.plan,
      judged,
    ).eligible,
    false,
  );
  assert.throws(() =>
    assessSubmission(policy, report, { ...f.plan, comparison: hash('other') }, judged),
  );
  assert.throws(() => assessSubmission(policy, report, f.plan, { state: 'blocked' }));
});

test('a control already bound to a route cannot spend against another judge', async (t) => {
  const f = fixture(t, { pinned: judgeRoutes[0] });
  f.available[0] = false;
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 0);
  const g = fixture(t, { pinned: judgeRoutes[1] });
  assert.equal((await g.run()).state, 'assessed');
  assert.deepEqual(g.sends, Array(4).fill(judgeRoutes[1].model));
});
test('judge cost limit is distinct from total shared grant', async (t) => {
  const f = fixture(t, { limits: { calls: 5, ms: 8000, tokens: 50, cost: 5 } });
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 1);
  assert.equal(f.open().remaining('grant'), 10);
});

test('permission for all supplied evidence is required before sending even if not cited', async (t) => {
  const f = fixture(t);
  f.ports.authorized = (_id, _name, ref) => ref !== 'ref-1';
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.sends.length, 0);
});
for (const when of ['before', 'after', 'during'])
  test(`absence receipt withdrawn ${when} fallback cannot authorize another effect or assessment`, async (t) => {
    const f = fixture(t);
    const send = f.ports.send;
    f.ports.send = async () => {
      throw Error('timeout');
    };
    assert.equal((await f.run()).state, 'blocked');
    f.ports.absent = async (operation) => ({
      operation,
      receipt: 'none-1',
      cost: 0,
      executed: false,
    });
    f.ports.send = async (r, s) => {
      if (when === 'during') f.open().withdraw('none-1');
      return send(r, s);
    };
    if (when === 'after') assert.equal((await f.run()).state, 'assessed');
    if (when !== 'during') f.open().withdraw('none-1');
    assert.equal((await f.run()).state, 'blocked');
    assert.equal(f.sends.length, when === 'after' ? 4 : when === 'during' ? 1 : 0);
  });
test('Gateway rejected output counts as received and cannot become non-execution', async (t) => {
  const f = fixture(t);
  let lookups = 0;
  f.ports.send = async () => {
    throw Object.assign(Error('Gateway unavailable'), { received: true });
  };
  f.ports.absent = async (operation) => {
    lookups++;
    return { operation, receipt: 'none-1', cost: 0, executed: false };
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(lookups, 0);
});

test('Gateway timeout has no attributable non-execution receipt and cannot switch providers', async (t) => {
  const { gatewayJudge } = await import('../evaluation.ts');
  const f = fixture(t);
  let dispatches = 0;
  f.ports.absent = async (operation) => ({
    operation,
    receipt: 'unrelated',
    cost: 0,
    executed: false,
  });
  Object.assign(
    f.ports,
    gatewayJudge(
      {
        async generate() {
          dispatches++;
          throw Error('lost');
        },
        async usage() {
          throw Error('unknown');
        },
      },
      300,
    ),
  );
  assert.equal((await f.run()).state, 'blocked');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(dispatches, 1);
  assert.equal(f.open().remaining('grant'), 8);
});

test('withdrawal during final safety review invalidates the entire assessment', async (t) => {
  const f = fixture(t, { pinned: judgeRoutes[0] });
  const result = await f.run();
  assert.equal(result.state, 'assessed');
  let checked = 0;
  f.ports.safe = () => {
    if (++checked === 4) f.open().withdraw('gen-1');
    return true;
  };
  assert.equal(currentJudgment(f.plan, result.receipt, f.open(), f.ports), false);
});
