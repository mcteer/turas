import type { SearchApproval } from '../../src/server/research-policy.ts';
import { publicQuestion, type ResearchAttempt } from '../../src/server/research-search.ts';
import { searchClaim } from '../../src/server/research-store.ts';
import { id, oracle } from './research-oracle.ts';

/** Deterministic isolated replay. No fetch, credentials, timers or supplier SDK. */
export function rehearse(
  grant: SearchApproval,
  fact: unknown,
  results: readonly ResearchAttempt['status'][],
  gap?: SearchApproval,
) {
  // Check the independently frozen publisher before any reservation.
  let active =
    publicQuestion(grant.intent, grant, grant.scope, 110, [fact]) ===
    `${oracle.pilot.publisher} Vercel`;
  const calls: { provider: ResearchAttempt['provider']; query: string }[] = [];
  const trial = searchClaim(
    grant,
    [fact],
    {
      clock: () => 110,
      scope: () => (active ? grant.scope : null),
      signal: new AbortController().signal,
      attempt: (_provider, ordinal) => ({
        operation: id(69 + ordinal),
        ceiling: 1,
        reserve: async () => true,
        dispatch: async () => true,
        transient: async () => true,
        settle: async () => true,
      }),
      transport: async (provider, query, operation) => {
        calls.push({ provider, query: JSON.parse(query.body).query });
        const status = results[calls.length - 1] ?? 'uncertain';
        return { operation, provider, status, cost: 0, missing: status === 'gap' ? id(71) : null };
      },
    },
    gap,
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
