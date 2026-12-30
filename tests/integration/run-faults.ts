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
  const transcript: string[] = [];
  for (const [fault, expected, status] of scenarios) {
    let clock = fault === 'exhausted' ? 20000 : 1;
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
        events.push(phase + '-' + route.slot);
        if (phase === 'result' && ['metadata', 'hidden-retry', 'contradiction'].includes(fault))
          assert.equal(observation?.outcome, 'unknown');
        return true;
      },
      send: async (route) => {
        calls.push(route.slot);
        events.push('wire-' + route.slot);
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
      calls.flatMap((slot) => ['intent-' + slot, 'wire-' + slot, 'result-' + slot]),
    );
    assert.ok(calls.length <= 2 && remaining(result.budget, clock).attempts <= 4 - calls.length);
    transcript.push([fault, status, ...calls].join('/'));
  }
  return transcript;
}
