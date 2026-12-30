import assert from 'node:assert/strict';
import { openBudget, remaining } from '../../src/server/run-budget.ts';
import { applicationStep, fixtureRoute } from '../../src/server/run-inference.ts';

const scenarios = [
  ['healthy', 'primary', 'complete'],
  ['rate', 'primary backup', 'complete'],
  ['timeout', 'primary backup', 'complete'],
  ['outage', 'primary backup', 'complete'],
  ['healthy', 'primary', 'complete'],
  ['refused', 'primary', 'blocked'],
  ['credentials', 'primary', 'blocked'],
  ['quota', 'primary', 'blocked'],
  ['bad-request', 'primary', 'blocked'],
  ['missing', '', 'blocked'],
  ['exhausted', '', 'blocked'],
  ['invalid', 'primary primary', 'complete'],
  ['unsupported', 'primary primary', 'blocked'],
  ['interrupted', 'primary', 'blocked'],
  ['revoked', 'primary', 'blocked'],
  ['overlarge', '', 'blocked'],
  ['restricted', 'primary', 'blocked'],
  ['withdrawn', 'primary', 'blocked'],
  ['outage-both', 'primary backup', 'blocked'],
  ['metadata', 'primary', 'blocked'],
  ['hidden-retry', 'primary', 'blocked'],
  ['deadline', 'primary', 'blocked'],
  ['contradiction', 'primary', 'blocked'],
] as const;

/** Independent expected wire sequences. Do not derive the oracle from the routing policy. */
export async function inspectFaults() {
  const transcript: Row[] = [];
  for (const [fault, expected, status] of scenarios) {
    let clock = fault === 'exhausted' ? 20000 : 1;
    const observations: string[] = [];
    const requested: string[] = [];
    const events: string[] = [];
    const calls: string[] = [];
    const abort = new AbortController();
    const correction = fault === 'invalid' || fault === 'unsupported';
    const result = await applicationStep({
      request: {
        owner: 'Turi',
        purpose: 'posture',
        output: 128,
        parts:
          fault === 'missing'
            ? []
            : [
                {
                  kind: 'message',
                  classification: 'synthetic',
                  tokens: fault === 'overlarge' ? 99999 : 100,
                  approved: true,
                  expires: 30000,
                },
              ],
      },
      correction,
      step: 'answer',
      budget: openBudget('account', 0),
      signal: abort.signal,
      now: () => clock,
      route: (slot) =>
        (fault === 'restricted' && slot === 'backup') || (fault === 'withdrawn' && calls.length > 0)
          ? null
          : fixtureRoute(slot, 30000),
      record: async (phase, route, observation) => {
        events.push(`${phase}-${route.slot}`);
        if (phase === 'intent') requested.push(route.provider);
        else if (observation) observations.push(observation.provider);
        if (phase === 'result' && ['metadata', 'hidden-retry', 'contradiction'].includes(fault))
          assert.equal(observation?.outcome, 'unknown');
        return true;
      },
      send: async (route) => {
        calls.push(route.slot);
        events.push(`wire-${route.slot}`);
        if (fault === 'deadline') clock = 20000;
        if (fault === 'revoked') abort.abort();
        const outcome =
          fault === 'healthy' ||
          (calls.length === 2 && !['outage-both', 'unsupported'].includes(fault))
            ? 'ok'
            : correction
              ? 'invalid'
              : fault === 'rate' || fault === 'timeout' || fault === 'interrupted'
                ? fault
                : ['refused', 'credentials', 'quota', 'bad-request'].includes(fault)
                  ? 'refused'
                  : 'outage';
        return {
          outcome,
          model: fault === 'contradiction' ? 'unexpected' : route.model,
          provider: fault === 'metadata' ? '' : route.provider,
          attempts: fault === 'hidden-retry' ? 2 : 1,
          micros: 0,
        };
      },
    });
    assert.equal(calls.join(' '), expected, fault);
    assert.equal(result.status, status, fault);
    assert.deepEqual(
      events,
      calls.flatMap((slot) => [`intent-${slot}`, `wire-${slot}`, `result-${slot}`]),
    );
    assert.ok(calls.length <= 2 && remaining(result.budget, clock).attempts <= 4 - calls.length);
    transcript.push({
      fault,
      status: result.status,
      requested,
      observations,
      elapsed: clock,
      left: remaining(result.budget, clock),
      tools: 0,
      receipts: 0,
      effects: 0,
    });
  }
  verifyFaults(transcript);
  return transcript;
}

export async function inspectGateway() {
  const { gatewayStep } = await import('../../src/server/run-inference.ts');
  for (const fault of [
    'primary',
    'fallback',
    'both',
    'third',
    'hidden',
    'mismatch',
    'unknown',
    'withdrawn',
    'outage',
    'revoked',
    'tool',
    'refusal',
  ] as const) {
    const events: string[] = [];
    let permitted = true;
    const result = await gatewayStep({
      request: {
        owner: 'Turi',
        purpose: 'posture',
        output: 128,
        parts: [
          {
            kind: fault === 'tool' ? 'tool' : 'message',
            classification: 'synthetic',
            tokens: 32,
            approved: true,
            expires: 30000,
          },
        ],
      },
      budget: openBudget('account', 0),
      step: 'pure',
      signal: AbortSignal.timeout(1000),
      now: () => 1,
      route: (slot) => (permitted ? fixtureRoute(slot, 30000) : null),
      record: async (phase, slots) => {
        events.push(`${phase}-${slots.join(',')}`);
        if (phase === 'intent' && fault === 'withdrawn') permitted = false;
        return true;
      },
      send: async (routes, signal) => {
        assert.equal(signal.aborted, false);
        events.push('gateway');
        if (fault === 'outage') throw Error('offline');
        if (fault === 'revoked') permitted = false;
        if (fault === 'unknown') return {};
        const attempts = routes.slice(0, fault === 'primary' ? 1 : 2).map((r, index) => {
          const success = fault === 'primary' || (index === 1 && fault !== 'both');
          const provider = { provider: r.provider, credentialType: 'system', success };
          return {
            canonicalSlug: r.model,
            success,
            reason: success ? 'ok' : fault === 'refusal' ? 'refused' : 'outage',
            micros: 0,
            providerAttemptCount: 1,
            providerAttempts: [provider],
          };
        });
        if (fault === 'third') attempts.push(attempts[1]);
        if (fault === 'hidden') attempts[0].providerAttempts.push(attempts[0].providerAttempts[0]);
        const final = attempts.at(-1);
        assert.ok(final);
        return {
          enabledZeroDataRetention: true,
          routing: {
            originalModelId: routes[0].model,
            canonicalSlug: final.canonicalSlug,
            finalProvider: fault === 'mismatch' ? 'other' : final.providerAttempts[0].provider,
            modelAttemptCount: attempts.length,
            totalProviderAttemptCount: attempts.length,
            modelAttempts: attempts,
          },
        };
      },
    });
    assert.equal(
      result.status,
      ['primary', 'fallback'].includes(fault) ? 'complete' : 'blocked',
      fault,
    );
    assert.equal(
      events.filter((x) => x === 'gateway').length,
      ['tool', 'withdrawn'].includes(fault) ? 0 : 1,
    );
    if (fault === 'primary' || fault === 'fallback')
      assert.deepEqual(events, [
        'intent-primary,backup',
        'gateway',
        fault === 'primary' ? 'result-primary' : 'result-primary,backup',
      ]);
  }
}

type Row = {
  fault: string;
  status: string;
  requested: string[];
  observations: string[];
  elapsed: number;
  left: ReturnType<typeof remaining>;
  tools: number;
  receipts: number;
  effects: number;
};
export function verifyFaults(report: Row[]) {
  assert.equal(report.length, scenarios.length);
  for (const [index, [fault, order, status]] of scenarios.entries()) {
    const row = report[index];
    const expected = order
      ? order.split(' ').map((s) => (s === 'primary' ? 'openai' : 'anthropic'))
      : [];
    const unknown = ['metadata', 'hidden-retry', 'contradiction', 'revoked'].includes(fault);
    assert.deepEqual([row.fault, row.status, row.requested], [fault, status, expected]);
    assert.deepEqual(row.observations, unknown ? ['unknown'] : expected);
    assert.deepEqual([row.tools, row.receipts, row.effects], [0, 0, 0]);
    assert.equal(row.elapsed, ['deadline', 'exhausted'].includes(fault) ? 20000 : 1);
    assert.equal(row.left.ms, 20000 - row.elapsed);
  }
}
