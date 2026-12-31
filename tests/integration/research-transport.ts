import type { SearchApproval } from '../../src/server/research-policy.ts';
import { publicQuestion, type ResearchAttempt } from '../../src/server/research-search.ts';
import { investigation } from '../../src/server/research-store.ts';
import { id, oracle } from './research-oracle.ts';

/** Deterministic isolated replay. No fetch, credentials, timers or supplier SDK. */
export function rehearse(
  grant: SearchApproval,
  fact: unknown,
  results: readonly ResearchAttempt['status'][],
  gap?: SearchApproval,
) {
  let active = true;
  const calls: { provider: ResearchAttempt['provider']; query: string }[] = [];
  const trial = investigation(
    () => active,
    async (provider, history) => {
      if (grant.intent.action !== 'initial') return 'denied';
      let query = publicQuestion(grant.intent, grant, grant.scope, 110, [fact]);
      if (provider === 'context' && history.at(-1)?.status === 'gap') {
        if (!gap || !query) return 'denied';
        const expected = {
          ...grant.intent,
          action: 'gap',
          receipt: id(70 + history.length - 1),
          missing: id(71),
        };
        query = publicQuestion(expected, gap, grant.scope, 110, [fact]);
      } else if (
        provider === 'context' &&
        !(
          history.length === 2 &&
          history.every((a) => a.provider === 'exa' && a.status === 'transient')
        )
      )
        return 'denied';
      // The isolated publisher list is owned by the fixture, independent
      // of the verification field on an incoming record.
      if (
        query !== `${oracle.pilot.publisher} deployment 2026-01-01 2026-12-01` ||
        !grant.scope.destinations.includes(provider)
      )
        return 'denied';
      calls.push({ provider, query });
      return results[calls.length - 1] ?? 'uncertain';
    },
  );
  const routes = { primary: trial, backup: trial };
  return {
    calls,
    request: (route: keyof typeof routes) => routes[route](),
    revoke() {
      active = false;
    },
  };
}
