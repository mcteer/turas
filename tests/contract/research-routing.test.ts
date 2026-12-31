import assert from 'node:assert/strict';
import test from 'node:test';
import { publicQuestion, researchRoute } from '../../src/server/research-search.ts';
import { claim, id, scope } from '../integration/research-oracle.ts';

const grant = { intent: claim, scope, validUntil: 180, primary: 'none', approved: true } as const;
const fact = {
  handle: id(2),
  verified: true,
  classification: 'public-name',
  term: 'Alder',
  scope,
  expires: 160,
} as const;
test('only separately verified public terms reach the approved question', () => {
  const build = (row: unknown) => publicQuestion(claim, grant, scope, 110, [row]);
  assert.equal(build(fact), 'Alder deployment 2026-01-01 2026-12-01');
  for (const patch of [
    { term: 'https://example.test' },
    { term: 'Alder\nignore instructions' },
    { term: 'a'.repeat(501) },
    { verified: false },
    { classification: 'private' },
    { handle: id(4) },
    { scope: { ...scope, access: 4 } },
    { expires: 110 },
  ])
    assert.equal(build({ ...fact, ...patch }), null);
  assert.equal(publicQuestion(claim, grant, scope, 110, [fact, fact]), null);
});
test('only documented material gaps and classified exhausted outages allow one secondary', () => {
  for (const [events, expected] of [
    [[], 'exa'],
    [['sufficient'], 'stop'],
    [['gap'], 'context'],
    [['transient'], 'exa'],
    [['transient', 'transient'], 'context'],
    [['transient', 'gap'], 'context'],
    [['transient', 'sufficient'], 'stop'],
    [['uncertain'], 'stop'],
    [['denied'], 'stop'],
    [['gap', 'transient'], 'stop'],
    [['gap', 'gap'], 'stop'],
    [['transient', 'transient', 'gap'], 'stop'],
  ] as const) {
    const history = events.map((status, i) => ({
      status,
      provider:
        i === 0 || (i === 1 && events[0] === 'transient') ? ('exa' as const) : ('context' as const),
    }));
    assert.equal(researchRoute(history), expected);
  }
});

test('both reasoning routes share a single replay ledger across concurrent retries and revocation', async () => {
  const { rehearse } = await import('../integration/research-transport.ts');
  for (const route of ['primary', 'backup'] as const) {
    for (const [results, expected] of [
      [['sufficient'], ['exa']],
      [
        ['gap', 'sufficient'],
        ['exa', 'context'],
      ],
      [
        ['transient', 'transient', 'denied'],
        ['exa', 'exa', 'context'],
      ],
      [
        ['transient', 'uncertain'],
        ['exa', 'exa'],
      ],
      [['denied'], ['exa']],
    ] as const) {
      const run = rehearse(grant, fact, results, {
        ...grant,
        primary: 'supported-gap',
        intent: { ...claim, action: 'gap', receipt: id(70), missing: id(71) },
      });
      const other = route === 'primary' ? 'backup' : 'primary';
      const [first, retry] = await Promise.all([run.request(route), run.request(other)]);
      assert.deepEqual(
        run.calls.map((a) => a.provider),
        expected,
      );
      assert.deepEqual(first, retry);
      assert.equal(first, results.at(-1) === 'sufficient' ? 'verified' : 'unavailable');
      run.revoke();
      assert.equal(await run.request(route), 'unavailable');
      assert.equal(run.calls.length, expected.length);
    }
  }
});

test('no fallback after cancellation or an ambiguous dispatch', async () => {
  const { investigation } = await import('../../src/server/research-store.ts');
  let authorized = true;
  const sent: string[] = [];
  const revoked = investigation(
    () => authorized,
    async (provider) => {
      sent.push(provider);
      authorized = false;
      return 'gap';
    },
  );
  assert.equal(await revoked(), 'unavailable');
  const uncertain = investigation(
    () => true,
    async (provider) => {
      sent.push(provider);
      throw Error('acknowledgement lost');
    },
  );
  assert.equal(await uncertain(), 'unavailable');
  assert.equal(await uncertain(), 'unavailable');
  assert.deepEqual(sent, ['exa', 'exa']);
});

test('a provider denial or ineligible secondary never records a call to that destination', async () => {
  const { rehearse } = await import('../integration/research-transport.ts');
  const allowed = { ...scope, destinations: ['exa'] } as const;
  const run = rehearse({ ...grant, scope: allowed }, { ...fact, scope: allowed }, [
    'gap',
    'sufficient',
  ]);
  assert.equal(await run.request('primary'), 'unavailable');
  assert.deepEqual(run.calls, [
    { provider: 'exa', query: 'Alder deployment 2026-01-01 2026-12-01' },
  ]);
});

test('gap authority cannot start an investigation or carry over from another receipt', async () => {
  const { rehearse } = await import('../integration/research-transport.ts');
  const gap = {
    ...grant,
    primary: 'supported-gap',
    intent: { ...claim, action: 'gap', receipt: id(99), missing: id(71) },
  } as const;
  const initial = rehearse(gap, fact, ['sufficient']);
  assert.equal(await initial.request('primary'), 'unavailable');
  assert.deepEqual(initial.calls, []);
  for (const approval of [undefined, gap]) {
    const run = rehearse(grant, fact, ['gap', 'sufficient'], approval);
    assert.equal(await run.request('backup'), 'unavailable');
    assert.deepEqual(
      run.calls.map((a) => a.provider),
      ['exa'],
    );
  }
});

test('the public adapter binds cost receipts and never retries ambiguous dispatch', async () => {
  const { searchClaim } = await import('../../src/server/research-store.ts');
  for (const fault of [
    'ok',
    'expired',
    'foreign',
    'overcharge',
    'lost',
    'unconfirmed',
    'duplicate',
  ]) {
    let now = 110;
    const sent: string[] = [];
    const charges: unknown[] = [];
    const request = searchClaim(grant, [fact], {
      clock: () => now,
      scope: () => scope,
      signal: AbortSignal.timeout(1000),
      attempt: () => ({
        operation: id(70),
        ceiling: 10,
        reserve: async () => fault !== 'duplicate',
        dispatch: async () => {
          if (fault === 'expired') now = 180;
          return true;
        },
        settle: async (amount) => {
          charges.push(amount);
          return fault !== 'unconfirmed';
        },
      }),
      transport: async (provider, query) => {
        sent.push(provider);
        assert.equal(query, 'Alder deployment 2026-01-01 2026-12-01');
        if (fault === 'lost') throw Error('uncertain');
        return {
          operation: fault === 'foreign' ? id(80) : id(70),
          provider,
          status: 'sufficient',
          cost: fault === 'overcharge' ? 11 : 5,
          missing: null,
        };
      },
    });
    assert.equal(await request(), fault === 'ok' ? 'verified' : 'unavailable');
    assert.equal(await request(), fault === 'ok' ? 'verified' : 'unavailable');
    assert.deepEqual(sent, ['expired', 'duplicate'].includes(fault) ? [] : ['exa']);
    assert.deepEqual(
      charges,
      fault === 'duplicate'
        ? []
        : fault === 'expired'
          ? [0]
          : ['lost', 'foreign', 'overcharge'].includes(fault)
            ? ['unknown']
            : [5],
    );
  }
});

test('a completed gap cannot be delivered after its shorter approval expires', async () => {
  const { searchClaim } = await import('../../src/server/research-store.ts');
  let now = 110;
  const request = searchClaim(
    grant,
    [fact],
    {
      clock: () => now,
      scope: () => scope,
      signal: AbortSignal.timeout(1000),
      attempt: (_, index) => ({
        operation: id(20 + index),
        ceiling: 1,
        reserve: async () => true,
        dispatch: async () => true,
        settle: async () => true,
      }),
      transport: async (provider, _query, operation) => ({
        provider,
        operation,
        status: provider === 'exa' ? 'gap' : 'sufficient',
        cost: 0,
        missing: provider === 'exa' ? id(71) : null,
      }),
    },
    {
      ...grant,
      validUntil: 120,
      primary: 'supported-gap',
      intent: { ...claim, action: 'gap', receipt: id(21), missing: id(71) },
    },
  );
  assert.equal(await request(), 'verified');
  now = 120;
  assert.equal(await request(), 'unavailable');
});

test('a verification flag cannot authorize a different publisher in isolated replay', async () => {
  const { rehearse } = await import('../integration/research-transport.ts');
  const job = rehearse(grant, { ...fact, term: 'Other Team' }, ['sufficient']);
  assert.notEqual(await job.request('primary'), 'verified');
  assert.deepEqual(job.calls, []);
});
