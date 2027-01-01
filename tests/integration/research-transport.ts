import type { SearchApproval } from '../../src/server/research-policy.ts';
import { publicQuestion, type ResearchAttempt } from '../../src/server/research-search.ts';
import { searchClaim } from '../../src/server/research-store.ts';
import { type Budget, reserveLookup, settle } from '../../src/server/run-budget.ts';
import { id, oracle } from './research-oracle.ts';

/** Deterministic isolated replay. No fetch, credentials, timers or supplier SDK. */
export function rehearse(
  grant: SearchApproval,
  fact: unknown,
  results: readonly ResearchAttempt['status'][],
  gap?: SearchApproval,
  parent?: { budget: Budget },
  session?: { signal: AbortSignal; current: () => boolean },
) {
  // Check the independently frozen publisher before any reservation.
  let active =
    publicQuestion(grant.intent, grant, grant.scope, 110, [fact]) ===
    `${oracle.pilot.publisher} Vercel`;
  const calls: { provider: ResearchAttempt['provider']; query: string }[] = [];
  async function settleLookup(ordinal: number, cost: number | 'unknown') {
    if (!parent) return true;
    const next = settle(parent.budget, 'lookup-' + ordinal, 1, cost);
    if (!next) return false;
    parent.budget = next;
    return true;
  }
  const trial = searchClaim(
    grant,
    [fact],
    {
      clock: () => 110,
      scope: () => (active && (!session || session.current()) ? grant.scope : null),
      signal: session?.signal ?? new AbortController().signal,
      attempt: (_provider, ordinal) => ({
        operation: id(69 + ordinal),
        ceiling: 1,
        reserve: async () => {
          if (!parent) return true;
          const next = reserveLookup(parent.budget, 'lookup-' + ordinal, 'search', 1, Date.now());
          if (!next) return false;
          parent.budget = next;
          return true;
        },
        dispatch: async () => true,
        transient: (cost) => settleLookup(ordinal, cost),
        settle: (cost) => settleLookup(ordinal, cost),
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
