import assert from 'node:assert/strict';
import test from 'node:test';
import { admitRoute, type Destination } from '../../src/server/run-route.ts';

const base: Destination = {
  owner: 'Turi',
  revision: '2026-12-21',
  slot: 'primary',
  model: 'openai/gpt-6.2-sol',
  provider: 'openai',
  account: 'isolated',
  transport: 'controlled',
  tools: true,
  schema: 'run-v1',
  input: 'text',
  region: 'fixture',
  retention: 0,
  context: 4096,
  priceMicros: 8000,
  expires: 1000,
  available: true,
};
const request = {
  owner: 'Turi',
  purpose: 'posture',
  output: 128,
  parts: [
    { kind: 'message', classification: 'synthetic', tokens: 100, approved: true, expires: 900 },
  ],
} as const;
test('admission binds owner revision, actual upstream and controlled account', () => {
  assert.ok(admitRoute(request, base, 10));
  for (const bad of [
    { owner: 'product-capabilities' },
    { revision: 'other' },
    { slot: 'backup' },
    { provider: 'anthropic' },
    { model: 'anthropic/claude-sonnet-5.5' },
    { account: 'live' },
    { transport: 'gateway' },
    { available: false },
    { expires: 10 },
    { only: ['anthropic'] },
  ])
    assert.equal(admitRoute(request, { ...base, ...bad }, 10), null);
});
test('retention, residency, schema, price and context must be known before dispatch', () => {
  for (const bad of [
    { region: 'unknown' },
    { retention: 1 },
    { tools: false },
    { schema: 'other' },
    { input: 'image' },
    { priceMicros: NaN },
    { priceMicros: -1 },
    { context: 227 },
  ])
    assert.equal(admitRoute(request, { ...base, ...bad }, 10), null);
  assert.ok(admitRoute(request, { ...base, context: 228 }, 10));
});
test('unverified or forbidden material anywhere in the input blocks the entire call', () => {
  for (const kind of ['message', 'tool', 'attachment', 'history', 'source', 'derived']) {
    for (const bad of [
      { classification: 'private' },
      { approved: false },
      { expires: 10 },
      { tokens: -1 },
      { secret: 'marker' },
    ])
      assert.equal(
        admitRoute(
          { ...request, parts: [...request.parts, { ...request.parts[0], kind, ...bad }] },
          base,
          10,
        ),
        null,
      );
  }
});

test('each child uses its own reviewed revision and separate permitted fallback', () => {
  for (const [owner, revision, first, second] of [
    ['customer-recon', '0.10', 'openai/gpt-6.3-astra', 'anthropic/claude-opus-5.5'],
    ['product-capabilities', '0.6', 'openai/gpt-6.2-sol', 'anthropic/claude-sonnet-5.5'],
  ] as const) {
    const child = { ...request, owner, purpose: 'fixture' };
    const primary = { ...base, owner, revision, model: first };
    assert.ok(admitRoute(child, primary, 1));
    assert.ok(
      admitRoute(child, { ...primary, slot: 'backup', model: second, provider: 'anthropic' }, 1),
    );
    assert.equal(admitRoute(child, base, 1), null);
    assert.equal(admitRoute(request, primary, 1), null);
  }
});

test('each controlled dispatch has one reservation, a settled receipt and a closed callback', async () => {
  const { withInference, controlledCall } = await import('../../src/server/run-inference.ts');
  let wire = 0;
  const ask = () => controlledCall('What is a rollback?', 0, () => ++wire);
  await assert.rejects(ask());
  const events: string[] = [];
  const signal = AbortSignal.timeout(1000);
  const result = await withInference(
    'What is a rollback?',
    signal,
    async (event, step) => {
      events.push(event + '-' + step);
      return true;
    },
    async () => {
      const value = await ask();
      await assert.rejects(ask());
      return value;
    },
  );
  assert.equal(result, 1);
  assert.deepEqual(events, ['reserve-1', 'settle-1']);
  await assert.rejects(ask());
  await assert.rejects(withInference('What is a rollback?', signal, async () => false, ask));
  await assert.rejects(withInference('Explain HTTP caching.', signal, async () => true, ask));
  assert.equal(wire, 1);
});

test('the same controlled transport admits a single upstream, fails over once and rechecks scope', async () => {
  const { applicationStep, fixtureRoute } = await import('../../src/server/run-inference.ts');
  const { openBudget } = await import('../../src/server/run-budget.ts');
  for (const failure of [
    'ok',
    'rate',
    'outage',
    'timeout',
    'refused',
    'unknown',
    'withdrawn',
  ] as const) {
    const events: string[] = [];
    let permitted = true;
    const status = await applicationStep({
      request,
      step: 'answer',
      budget: openBudget('account', 0),
      signal: AbortSignal.timeout(2000),
      now: () => 1,
      route: (slot) => (permitted ? fixtureRoute(slot, 10000) : null),
      record: async (phase, route) => {
        events.push(phase + '-' + route.slot);
        return true;
      },
      send: async (route, signal) => {
        assert.equal(signal.aborted, false);
        assert.equal(route.simulated, true);
        events.push('wire-' + route.provider);
        if (failure === 'withdrawn') permitted = false;
        const outcome = route.slot === 'backup' ? 'ok' : failure === 'withdrawn' ? 'rate' : failure;
        return {
          outcome,
          model: route.model,
          provider: route.provider,
          attempts: 1,
          micros: outcome === 'unknown' ? 'unknown' : 0,
        };
      },
    });
    const backup = ['rate', 'outage', 'timeout'].includes(failure);
    assert.deepEqual(events, [
      'intent-primary',
      'wire-openai',
      'result-primary',
      ...(backup ? ['intent-backup', 'wire-anthropic', 'result-backup'] : []),
    ]);
    assert.equal(status.status, backup || failure === 'ok' ? 'complete' : 'blocked');
  }
});

test('research owners bind the actual upstream instead of assuming OpenAI is always primary', () => {
  for (const [owner, revision, primary, backup] of [
    ['best-practices', '0.4', 'anthropic/claude-sonnet-5.5', 'openai/gpt-6.2-sol'],
    ['solution-builder', '0.6', 'anthropic/claude-opus-5.5', 'openai/gpt-6.3-astra'],
  ] as const) {
    const order = { ...request, owner, purpose: 'fixture' };
    for (const [slot, model, provider] of [
      ['primary', primary, 'anthropic'],
      ['backup', backup, 'openai'],
    ] as const) {
      const route = { ...base, owner, revision, slot, model, provider };
      assert.ok(admitRoute(order, route, 10));
      assert.equal(
        admitRoute(
          order,
          { ...route, provider: provider === 'openai' ? 'anthropic' : 'openai' },
          10,
        ),
        null,
      );
      assert.equal(admitRoute(order, { ...route, revision: 'stale' }, 10), null);
      assert.equal(admitRoute(request, route, 10), null);
    }
  }
});
