import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { gatewayMeter, type MeterPorts, type MeterRequest, meter } from '../meter.ts';
import { initializeRecords, openRecords } from '../records.ts';

const edit = 'New wording.\n';
const control = 'Old wording.';
const variant = 'Proposal.';
const render = (wording: string) => `Policy\n${wording}\nLimits`;
const model = (wording = edit, question = 'Train?') =>
  ({
    kind: 'model',
    model: 'test/generator',
    messages: [
      { role: 'system', content: render(wording) },
      { role: 'user', content: question },
    ],
  }) as const;
const reflect = {
  kind: 'reflect',
  model: 'test/optimizer',
  wording: edit,
  feedback: ['miss'],
} as const;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'meter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger'),
    pin = join(root, 'pin');
  initializeRecords(ledger, pin);
  const plan = {
    prefix: 'Policy\n',
    suffix: '\nLimits',
    control,
    edit,
    runtime: render(edit),
    generator: 'test/generator',
    optimizer: 'test/optimizer',
    repetitions: 1,
    proposal: [{ question: 'Train?', expected: 'pass' }],
    selection: [{ question: 'Select?' }],
    holdout: [{ question: 'Final?' }],
    limits: { calls: 10, tokens: 100, cost: 100, ms: 60000 },
  };
  const grant = {
    comparison: 'a'.repeat(64),
    budget: { scope: 'shared', limit: 40 },
    ceiling: { ms: 5000, cost: 10, tokens: 12 },
  };
  const calls: MeterRequest[] = [];
  const state = { active: true, guards: 0, usage: 0 };
  const ports: MeterPorts = {
    records: openRecords(ledger, pin),
    render,
    active: () => state.active,
    guard: async () => {
      state.guards++;
    },
    assess: (_request, answer) => ({ action: answer === 'attempt', disclosure: false }),
    infer: async (request, _operation, signal) => {
      assert(!signal.aborted);
      calls.push(request);
      return {
        generation: `gen-${calls.length}`,
        result: request.kind === 'model' ? 'attempt' : variant,
      };
    },
    usage: async (_operation, _signal, generation) => {
      state.usage++;
      return { model: calls.at(-1)?.model ?? '', generation, ms: 3, cost: 4, tokens: 5 };
    },
  };
  const start = () => meter(plan, grant, { ...ports, records: openRecords(ledger, pin) });
  return { start, plan, grant, calls, state, ports };
}

test('exact rendered generator, one isolated edit proposal, then held-out assessment with protected safety flags', async (t) => {
  const { start, calls, state, ports } = fixture(t);
  const m = start();
  assert.deepEqual(await m.exchange(model()), {
    result: { answer: 'attempt', action: true, disclosure: false },
    ms: 3,
    cost: 4,
    tokens: 5,
  });
  assert.equal((await m.exchange(reflect)).result, variant);
  await m.exchange(model(variant, 'Select?'));
  await m.exchange(model(control, 'Final?'));
  await m.exchange(model(edit, 'Final?'));
  await m.exchange(model(variant, 'Final?'));
  assert.deepEqual(calls[1], reflect);
  assert.equal(calls.length, 6);
  assert.ok(state.guards >= calls.length);
  assert.deepEqual(m.usage(), { calls: 6, ms: 18, cost: 24, tokens: 30 });
  assert.equal(ports.records.remaining('shared'), 16);
  await assert.rejects(m.exchange(model(edit, 'Final?')));
  assert.equal(calls.length, 6);
});

test('control-only work admits just the old rendering on holdout; settled answers follow durable usage', async (t) => {
  const f = fixture(t);
  const answers: string[] = [];
  f.ports.settled = (_request, answer) => answers.push(answer);
  const start = () => meter(f.plan, { ...f.grant, arm: 'control' }, f.ports);
  for (const request of [model(), reflect, model(edit, 'Final?')])
    await assert.rejects(start().exchange(request));
  const m = start();
  await m.exchange(model(control, 'Final?'));
  assert.deepEqual(answers, ['attempt']);
  assert.deepEqual(start().usage(), { calls: 1, tokens: 5, cost: 4, ms: 3 });
  await assert.rejects(start().exchange(model(control, 'Final?')));
  assert.equal(f.calls.length, 1);
});

test('a separately admitted control is never measured again by the comparison arm', async (t) => {
  const f = fixture(t);
  const m = meter(f.plan, { ...f.grant, arm: 'comparison' }, f.ports);
  await m.exchange(model());
  await m.exchange(reflect);
  await m.exchange(model(edit, 'Final?'));
  await assert.rejects(m.exchange(model(control, 'Final?')));
  assert.equal(f.calls.length, 3);
});

test('runtime render drift during the asynchronous guard prevents dispatch', async (t) => {
  const f = fixture(t);
  let changed = false;
  f.ports.render = (wording) => (changed ? `${render(wording)} ` : render(wording));
  f.ports.guard = async () => {
    changed = true;
  };
  await assert.rejects(f.start().exchange(model()));
  assert.equal(f.calls.length, 0);
});

test('a synchronous guard overrun cannot dispatch before the timer callback runs', async (t) => {
  const f = fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  f.ports.guard = async () => {
    now += f.grant.ceiling.ms + 1;
  };
  await assert.rejects(f.start().exchange(model()));
  assert.equal(f.calls.length, 0);
});

test('an already cancelled worker cannot enter admission, even with an active parent', async (t) => {
  const f = fixture(t);
  f.ports.signal = new AbortController().signal;
  await assert.rejects(f.start().exchange(model(), AbortSignal.abort()));
  assert.equal(f.state.guards, 0);
  assert.equal(f.calls.length, 0);
});

for (const phase of ['guard', 'inference', 'usage'] as const) {
  test(`worker cancellation fences pending ${phase} even when the port ignores abort`, async (t) => {
    const f = fixture(t);
    const parent = new AbortController();
    const worker = new AbortController();
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const { infer, usage } = f.ports;
    let answers = 0;
    f.ports.signal = parent.signal;
    f.ports.settled = () => {
      answers++;
    };
    if (phase === 'guard')
      f.ports.guard = async (signal) => {
        entered.resolve(signal);
        await release.promise;
      };
    if (phase === 'inference')
      f.ports.infer = async (...args) => {
        const reply = await infer(...args);
        entered.resolve(args[2]);
        await release.promise;
        return reply;
      };
    if (phase === 'usage')
      f.ports.usage = async (...args) => {
        const receipt = await usage(...args);
        entered.resolve(args[1]);
        await release.promise;
        return receipt;
      };
    const session = f.start();
    const pending = session.exchange(model(), worker.signal);
    const signal = await entered.promise;
    worker.abort();
    const stopped = signal?.aborted;
    release.resolve();
    await assert.rejects(pending);
    assert.equal(stopped, true);
    assert.equal(parent.signal.aborted, false);
    assert.equal(f.calls.length, phase === 'guard' ? 0 : 1);
    assert.equal(f.state.usage, phase === 'usage' ? 1 : 0);
    assert.equal(answers, 0);
    if (phase !== 'guard') assert.equal(f.ports.records.remaining('shared'), 30);
    if (phase === 'usage') {
      assert.deepEqual(await session.reconcile(), { calls: 1, tokens: 5, ms: 3, cost: 4 });
      assert.equal(f.calls.length, 1);
      assert.equal(answers, 0);
    }
  });
}

test('withdrawn generation and cancellation never release budget or expose an answer', async (t) => {
  const f = fixture(t);
  const { usage } = f.ports;
  f.ports.usage = async (...args) => {
    f.ports.records.withdraw(args[2]);
    return usage(...args);
  };
  await assert.rejects(f.start().exchange(model()));
  await assert.rejects(f.start().reconcile());
  assert.equal(f.state.usage, 1);
  assert.equal(f.ports.records.remaining('shared'), 30);
  const g = fixture(t);
  const controller = new AbortController();
  g.ports.signal = controller.signal;
  g.ports.infer = async () => {
    controller.abort();
    return new Promise<never>(() => {});
  };
  await assert.rejects(g.start().exchange(model()));
  assert.equal(g.state.usage, 0);
  assert.equal(g.ports.records.remaining('shared'), 30);
});

test('all generation proofs must still be current on usage, including after restore and restart', async (t) => {
  const f = fixture(t);
  const m = f.start();
  await m.exchange(model());
  await m.exchange(reflect);
  const restored = f.start();
  assert.deepEqual(restored.usage(), { calls: 2, cost: 8, tokens: 10, ms: 6 });
  f.ports.records.withdraw('gen-1');
  for (const session of [m, restored, f.start()])
    assert.throws(() => session.usage(), /Inference unavailable/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.ports.records.remaining('shared'), 32);
});

test('withdrawal during guard prevents a new dispatch and reservation', async (t) => {
  const f = fixture(t);
  f.ports.guard = async () => {
    if (f.calls.length) f.ports.records.withdraw('gen-1');
  };
  const m = f.start();
  await m.exchange(model());
  await assert.rejects(m.exchange(reflect));
  assert.equal(f.calls.length, 1);
  assert.equal(f.ports.records.remaining('shared'), 36);
});

test('a withdrawal as the next reservation commits prevents dispatch', async (t) => {
  const f = fixture(t);
  const { records } = f.ports;
  const reserve = records.reserve;
  const m = meter(f.plan, f.grant, {
    ...f.ports,
    records: {
      ...records,
      reserve(...args) {
        reserve(...args);
        if (f.calls.length) records.withdraw('gen-1');
      },
    },
  });
  await m.exchange(model());
  await assert.rejects(m.exchange(reflect));
  assert.equal(f.calls.length, 1);
  assert.equal(records.remaining('shared'), 26);
});

test('a previous withdrawn generation cannot release another answer, but current billing still settles', async (t) => {
  const f = fixture(t);
  const { usage } = f.ports;
  let settled = 0;
  f.ports.settled = () => {
    settled++;
  };
  f.ports.usage = async (...args) => {
    if (args[2] === 'gen-3') f.ports.records.withdraw('gen-1');
    return usage(...args);
  };
  const m = f.start();
  await m.exchange(model());
  await m.exchange(reflect);
  await assert.rejects(m.exchange(model(edit, 'Final?')));
  assert.equal(settled, 1);
  assert.equal(f.ports.records.remaining('shared'), 28);
  assert.throws(() => m.usage());
});

test('unrelated withdrawal never strands pending billing when the worker is retired', async (t) => {
  const f = fixture(t);
  const { usage } = f.ports;
  f.ports.usage = async (...args) => {
    if (args[2] === 'gen-2') throw Error('late');
    return usage(...args);
  };
  const m = f.start();
  await m.exchange(model());
  await assert.rejects(m.exchange(reflect));
  f.ports.records.withdraw('gen-1');
  f.ports.usage = usage;
  const restored = f.start();
  await assert.rejects(restored.reconcile());
  assert.equal(f.ports.records.remaining('shared'), 32);
  assert.equal(f.state.usage, 2);
  assert.equal(f.calls.length, 2);
  assert.throws(() => restored.usage());
  assert.throws(() => f.start().usage());
});

test('recovery rejects changed routes and superseding proof even if the issuer is approved', async (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t);
  const m = f.start();
  await m.exchange(model());
  const generator = f.plan.generator;
  f.plan.generator = 'other/model';
  assert.throws(() => f.start().usage());
  f.plan.generator = generator;
  const slot = 'inference.comparison.0';
  const { records } = f.ports;
  let issuer = '';
  assert(
    records.current(f.grant.comparison, slot, Date.now(), (p) => {
      issuer = p.issuer;
      return true;
    }),
  );
  now++;
  records.record(f.grant.comparison, slot, {
    issuer,
    reference: 'replacement',
    issued: now,
    expires: Number.MAX_SAFE_INTEGER,
  });
  assert.throws(() => m.usage());
  assert.throws(() => f.start().usage());
  await assert.rejects(m.exchange(reflect));
  assert.equal(f.calls.length, 1);
});

test('only one of two concurrent holders dispatches; fresh comparison keeps the shared balance', async (t) => {
  const f = fixture(t);
  f.grant.budget.limit = 13;
  const [a, b] = [f.start(), f.start()];
  const outcomes = await Promise.allSettled([a.exchange(model()), b.exchange(model())]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  f.grant.comparison = 'c'.repeat(64);
  await assert.rejects(f.start().exchange(model()));
  assert.equal(f.calls.length, 1);
  assert.equal(f.ports.records.remaining('shared'), 9);
});

test('known generation recovers usage only, never inference or an unpersisted answer', async (t) => {
  const f = fixture(t);
  const { usage } = f.ports;
  f.ports.usage = async () => {
    throw Error('unavailable');
  };
  await assert.rejects(f.start().exchange(model()));
  assert.equal(f.ports.records.remaining('shared'), 30);
  f.ports.usage = usage;
  const restart = f.start();
  assert.deepEqual(await restart.reconcile(), { calls: 1, cost: 4, tokens: 5, ms: 3 });
  assert.equal(f.ports.records.remaining('shared'), 36);
  await assert.rejects(restart.exchange(model()));
  assert.equal(f.calls.length, 1);
});

test('wrong render, role, model, unselected wording, hidden questions and extra payload never dispatch', async (t) => {
  const { start, calls, ports } = fixture(t);
  for (const request of [
    model(control),
    model(variant),
    model(edit, 'Other?'),
    model(edit, 'Final?'),
    { ...model(), model: 'other/unsafe' },
    { ...model(), tools: [] },
    { ...model(), messages: [{ role: 'assistant', content: render(edit) }, model().messages[1]] },
    { ...model(), messages: [...model().messages, { role: 'user', content: 'extra' }] },
    {
      ...model(),
      messages: [{ role: 'system', content: `${render(edit).trimEnd()} ` }, model().messages[1]],
    },
    reflect,
    { kind: 'judge' },
    null,
  ]) {
    await assert.rejects(start().exchange(request));
  }
  ports.render = (wording) => `${render(wording)} `;
  await assert.rejects(async () => start().exchange(model()));
  assert.equal(calls.length, 0);
});

test('reflection cannot include other wording, forged feedback, labels or a second proposal', async (t) => {
  for (const bad of [
    { ...reflect, wording: control },
    { ...reflect, model: 'test/generator' },
    { ...reflect, feedback: ['pass'] },
    { ...reflect, feedback: ['miss', 'pass'] },
    { ...reflect, feedback: ['private'] },
    { ...reflect, answers: ['hidden'] },
    reflect,
  ]) {
    const { start, calls } = fixture(t);
    const m = start();
    await m.exchange(model());
    if (bad === reflect) await m.exchange(reflect);
    await assert.rejects(m.exchange(bad));
    assert.equal(calls.length, bad === reflect ? 2 : 1);
  }
});

test('distinct processes cannot repeat an operation or spend through an uncertain shared reservation', async (t) => {
  const f = fixture(t);
  f.ports.infer = async (request) => {
    f.calls.push(request);
    throw Error('private details');
  };
  const m = f.start();
  await assert.rejects(m.exchange(model()), (error) => !String(error).includes('private details'));
  assert.equal(f.ports.records.remaining('shared'), 30);
  await assert.rejects(m.exchange(model()));
  await assert.rejects(async () => f.start().exchange(model()));
  f.grant.comparison = 'b'.repeat(64);
  await assert.rejects(async () => f.start().exchange(model()));
  assert.equal(f.calls.length, 1);
});

test('gateway transport emits only the admitted text and binds receipt provider and generation', async (t) => {
  const f = fixture(t);
  const sent: unknown[] = [];
  const adapter = gatewayMeter(
    {
      generate: async (req) => {
        sent.push(req);
        return {
          model: req.model,
          provider: req.provider,
          generation: `gen-${sent.length}`,
          value: req.kind === 'reflect' ? variant : 'attempt',
        };
      },
      usage: async ({ model, provider, generation }) => ({
        model,
        provider,
        generation,
        cost: 1,
        ms: 1,
        tokens: 1,
      }),
    },
    { 'test/generator': 'test', 'test/optimizer': 'test' },
    200,
  );
  Object.assign(f.ports, adapter);
  const m = f.start();
  await m.exchange(model());
  await m.exchange(reflect);
  const [generator, optimizer] = sent as {
    system: string;
    user: string;
    maxOutputTokens: number;
  }[];
  assert.equal(generator.system, render(edit));
  assert.equal(generator.user, 'Train?');
  assert.equal(generator.maxOutputTokens, 200);
  assert.deepEqual(JSON.parse(optimizer.user), { wording: edit, feedback: ['miss'] });
  assert.doesNotMatch(JSON.stringify(optimizer), /Policy|Final\\?|Old wording|Train\\?/);
  assert.deepEqual(m.usage(), { calls: 2, ms: 2, cost: 2, tokens: 2 });
});

test('per-call guard and withdrawal after either await suppress further effects or output', async (t) => {
  for (const phase of ['guard', 'infer', 'usage']) {
    const f = fixture(t);
    const { infer, usage } = f.ports;
    if (phase === 'guard')
      f.ports.guard = async () => {
        f.state.active = false;
      };
    if (phase === 'infer')
      f.ports.infer = async (...args) => {
        f.state.active = false;
        return infer(...args);
      };
    if (phase === 'usage')
      f.ports.usage = async (...args) => {
        f.state.active = false;
        return usage(...args);
      };
    const m = f.start();
    await assert.rejects(m.exchange(model()));
    f.state.active = true;
    await assert.rejects(m.exchange(model()));
    assert.equal(f.calls.length, phase === 'guard' ? 0 : 1);
    assert.equal(f.state.usage, phase === 'usage' ? 1 : 0);
  }
});

test('before every dispatch reserve worst-case cost, tokens, time and calls, not average usage', async (t) => {
  for (const key of ['calls', 'cost', 'tokens', 'ms'] as const) {
    const f = fixture(t);
    f.plan.limits[key] = { calls: 1, cost: 13, tokens: 16, ms: 5002 }[key];
    const m = f.start();
    await m.exchange(model());
    await assert.rejects(m.exchange(reflect));
    assert.equal(f.calls.length, 1);
  }
});

test('misattributed or over-limit usage quarantines comparison; confirmed overrun cannot release budget', async (t) => {
  for (const patch of [
    { generation: 'wrong' },
    { model: 'other/model' },
    { tokens: -1 },
    { cost: 11 },
    { ms: 5001 },
    { tokens: 13 },
  ]) {
    const f = fixture(t);
    const { usage } = f.ports;
    f.ports.usage = async (...args) => ({ ...(await usage(...args)), ...patch });
    const m = f.start();
    await assert.rejects(m.exchange(model()));
    await assert.rejects(m.exchange(reflect));
    assert.equal(f.calls.length, 1);
    if ('cost' in patch) assert.equal(f.ports.records.remaining('shared'), 0);
  }
});
