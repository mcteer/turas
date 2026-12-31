import type { SearchApproval } from '../../src/server/research-policy.ts';
import { publicQuestion, type ResearchAttempt } from '../../src/server/research-search.ts';
import { investigation } from '../../src/server/research-store.ts';

/** Deterministic isolated replay. No fetch, credentials, timers or supplier SDK. */
export function rehearse(
  grant: SearchApproval,
  fact: unknown,
  results: readonly ResearchAttempt['status'][],
) {
  let active = true;
  const calls: { provider: ResearchAttempt['provider']; query: string }[] = [];
  const trial = investigation(
    () => active,
    async (provider) => {
      const query = publicQuestion(grant.intent, grant, grant.scope, 110, [fact]);
      if (!query || !grant.scope.destinations.includes(provider)) return 'denied';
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
