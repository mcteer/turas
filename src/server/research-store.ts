import { createHash } from 'node:crypto';
import { type ResearchAttempt, researchRoute } from './research-search.ts';

type Outcome = 'verified' | 'unavailable';

/** One in-process owner per approved fact. The durable ledger must serialize
 * dispatch across processes. Never repeat an ambiguous dispatch here. */
export function investigation(
  current: () => boolean,
  dispatch: (
    provider: ResearchAttempt['provider'],
    previous: readonly ResearchAttempt[],
  ) => Promise<ResearchAttempt['status']>,
) {
  let flight: Promise<Outcome> | undefined;
  async function execute(): Promise<Outcome> {
    const history: ResearchAttempt[] = [];
    while (current()) {
      const provider = researchRoute(history);
      if (provider === 'stop') break;
      if (history.at(-1)?.status === 'transient') {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (!current()) break;
      }
      const status = await dispatch(provider, Object.freeze(history.slice()));
      history.push(Object.freeze({ provider, status }));
      if (status === 'sufficient') return 'verified';
    }
    return 'unavailable';
  }
  return async (): Promise<Outcome> => {
    if (!current()) return 'unavailable';
    flight ??= Promise.resolve()
      .then(execute)
      .catch(() => 'unavailable' as const);
    const result = await flight;
    return current() ? result : 'unavailable';
  };
}

import { shape, validateEnvelope } from './data-policy.ts';
import { handle } from './research-contract.ts';
import type { SearchApproval } from './research-policy.ts';
import { contextRequest, publicQuestion } from './research-search.ts';

type Provider = ResearchAttempt['provider'];
type SearchPorts = {
  clock(): number;
  scope(): unknown;
  signal: AbortSignal;
  attempt(
    provider: Provider,
    ordinal: number,
    key: string,
    retry: string | undefined,
  ): {
    operation: string;
    ceiling: number;
    reserve(): Promise<boolean>;
    dispatch(): Promise<boolean>;
    transient?(amount: number): Promise<boolean>;
    settle(amount: number | 'unknown'): Promise<boolean>;
  };
  transport(
    provider: Provider,
    request: NonNullable<ReturnType<typeof contextRequest>>,
    operation: string,
    signal: AbortSignal,
  ): Promise<unknown>;
};

/** Session-owned ports allocate stable operation IDs under the original
 * investigation. Only the public query goes to the selected supplier.
 * The local adapter must attest one request and its independently metered
 * cost. Missing receipts stay charged and never trigger another route. */
export function searchClaim(
  order: SearchApproval,
  rows: readonly unknown[],
  ports: SearchPorts,
  follow?: SearchApproval,
  refinement: readonly unknown[] = rows,
) {
  const grant = structuredClone(order),
    facts = structuredClone(rows),
    gap = structuredClone(follow),
    refined = structuredClone(refinement);
  let retry: string | undefined;
  let expires = grant.validUntil;
  let refinedUsed = false;
  const active = () =>
    !ports.signal.aborted &&
    ports.clock() < expires &&
    (!refinedUsed ||
      (!!gap && publicQuestion(gap.intent, gap, ports.scope(), ports.clock(), refined) !== null)) &&
    grant.intent.action === 'discovery' &&
    publicQuestion(grant.intent, grant, ports.scope(), ports.clock(), facts) !== null;
  let previous: { receipt: string; missing: string } | undefined;
  const attempted = new Set<string>();
  return investigation(active, async (provider, history) => {
    const query = () => {
      if (!active() || !grant.scope.destinations.includes(provider)) return null;
      if (provider === 'context' && history.at(-1)?.status === 'gap') {
        if (
          !previous ||
          gap?.intent.action !== 'evidence_gap' ||
          grant.intent.action !== 'discovery'
        )
          return null;
        const { group: _group, ...base } = grant.intent;
        refinedUsed = true;
        expires = Math.min(expires, gap.validUntil);
        return publicQuestion(
          {
            ...base,
            facts: gap.intent.facts,
            action: 'evidence_gap',
            impact: gap.intent.impact,
            ...previous,
          },
          gap,
          ports.scope(),
          ports.clock(),
          refined,
        );
      }
      return publicQuestion(grant.intent, grant, ports.scope(), ports.clock(), facts);
    };
    const term = query();
    if (!term) return 'denied';
    const gapStep = history.at(-1)?.status === 'gap';
    const order = gapStep ? gap : grant;
    const request =
      order && contextRequest(order, ports.scope(), ports.clock(), gapStep ? refined : facts);
    if (!request) return 'denied';
    const key = createHash('sha256').update(request.endpoint).update(request.body).digest('hex');
    const charge = ports.attempt(provider, history.length + 1, key, retry);
    const { operation, ceiling } = charge;
    if (
      !handle(operation) ||
      attempted.has(operation) ||
      !Number.isSafeInteger(ceiling) ||
      ceiling < 1 ||
      ceiling > 2000000 ||
      !(await charge.reserve())
    )
      return 'denied';
    attempted.add(operation);
    if (query() !== term || !(await charge.dispatch())) return 'denied';
    if (query() !== term) {
      await charge.settle(0);
      return 'denied';
    }
    const raw = await Promise.resolve()
      .then(() =>
        query() === term ? ports.transport(provider, request, operation, ports.signal) : null,
      )
      .catch(() => null);
    if (
      !validateEnvelope(raw) ||
      !shape(raw, ['operation', 'provider', 'status', 'cost', 'missing']) ||
      raw.operation !== operation ||
      raw.provider !== provider ||
      typeof raw.cost !== 'number' ||
      !Number.isSafeInteger(raw.cost) ||
      raw.cost < 0 ||
      raw.cost > ceiling ||
      (raw.status !== 'sufficient' &&
        raw.status !== 'gap' &&
        raw.status !== 'transient' &&
        raw.status !== 'denied') ||
      (raw.status === 'gap' ? !handle(raw.missing) : raw.missing !== null)
    ) {
      await charge.settle('unknown');
      return 'uncertain';
    }
    const { status, cost, missing } = raw;
    const accepted =
      status === 'transient' ? await charge.transient?.(cost) : await charge.settle(cost);
    retry = status === 'transient' ? operation : undefined;
    if (!accepted || query() !== term) return 'uncertain';
    if (status === 'gap' && handle(missing)) previous = { receipt: operation, missing };
    return status;
  });
}
