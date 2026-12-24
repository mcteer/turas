import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { type Candidate, candidateId, type openRecords } from './records.ts';

type Use = {
  id: string;
  control: string | null;
  edit: string | null;
  scope: string;
  model: string;
  settings: string;
  renderer: string;
  tools: string;
  cases: string;
  rubric: string;
  scoring: string;
  repetitions: number;
};
type Classification = {
  candidateId: string;
  complete: boolean;
  changed: string[];
  uses: Use[];
  expires: number;
};
type Grant = { candidateId: string; scope: string; limit: number; expires: number };
type Event = { id: number; event: string; created_at: string };
type Current = Pick<Candidate, 'repository' | 'pr' | 'head' | 'base'> & {
  open: boolean;
  draft: boolean;
};
export type Work = { id: string; use: string; arm: 'control' | 'comparison' };
export type ReadinessPorts = {
  now(): number;
  current(signal: AbortSignal): Promise<Current>;
  timeline(page: number, signal: AbortSignal): Promise<{ events: Event[]; next: number | null }>;
  classification(signal: AbortSignal): Promise<Classification>;
  grant(signal: AbortSignal): Promise<Grant | null>;
  valid(
    receipt: string,
    work: Work,
    signal: AbortSignal,
  ): Promise<'current' | 'expired' | 'withdrawn'>;
  /** Protected evaluator must call guard immediately before each effect. */
  /** Resume only from an authenticated checkpoint. Never restart an uncertain worker. */
  recover?(work: Work, guard: () => Promise<void>, signal: AbortSignal): Promise<string>;
  evaluate(work: Work, guard: () => Promise<void>, signal: AbortSignal): Promise<string>;
};
type Result = {
  state: 'pending' | 'blocked' | 'assessed' | 'exempt';
  candidateId: string;
  receipts: string[];
};
type Records = ReturnType<typeof openRecords>;
const active = new Set<string>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const opaque = (value: string) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
function check(condition: unknown): asserts condition {
  if (!condition) throw Error('Review unavailable');
}

function validate(plan: Classification, id: string) {
  check(plan.candidateId === id && plan.complete === true && Number.isSafeInteger(plan.expires));
  check(
    Array.isArray(plan.changed) &&
      Array.isArray(plan.uses) &&
      plan.uses.length === plan.changed.length,
  );
  const remaining = new Set(plan.changed);
  check(remaining.size === plan.changed.length);
  for (const u of plan.uses) {
    check(opaque(u.id) && remaining.delete(u.id));
    check(
      (u.control === null || hex(u.control)) &&
        (u.edit === null || hex(u.edit)) &&
        u.control !== u.edit,
    );
    check([u.scope, u.settings, u.renderer, u.tools, u.cases, u.rubric, u.scoring].every(hex));
    check(
      typeof u.model === 'string' &&
        /^[\w.:/-]{1,160}$/.test(u.model) &&
        Number.isSafeInteger(u.repetitions) &&
        u.repetitions > 0,
    );
  }
}

// An event only wakes the operator. Count transitions from the complete timeline,
// not deliveries, comments, pushes, or a caller-supplied previous state.
async function readiness(
  pin: Candidate,
  p: ReadinessPorts,
  signal: AbortSignal,
  now: () => number,
) {
  const live = structuredClone(await p.current(signal));
  check(
    live.open === true &&
      typeof live.draft === 'boolean' &&
      live.repository === pin.repository &&
      live.pr === pin.pr &&
      live.head === pin.head &&
      live.base === pin.base,
  );
  const seen = new Set<number>();
  const transitions: Event[] = [];
  let draft: boolean | undefined,
    previous = 0;
  for (let page = 1; ; page++) {
    check(page <= 100);
    signal.throwIfAborted();
    const response = structuredClone(await p.timeline(page, signal));
    const { events, next } = response;
    check(
      same(response, { events, next }) &&
        Array.isArray(events) &&
        events.length <= 100 &&
        (next === null || (next === page + 1 && events.length > 0)),
    );
    for (const event of events) {
      check(Number.isSafeInteger(event.id) && event.id > 0 && !seen.has(event.id));
      seen.add(event.id);
      check(
        typeof event.event === 'string' &&
          /^[a-z_]+$/.test(event.event) &&
          event.event !== 'converted_to_draft',
      );
      const time = Date.parse(event.created_at);
      check(typeof event.created_at === 'string' && time >= previous && time <= now());
      const iso = new Date(time).toISOString();
      check(event.created_at === iso || event.created_at === iso.replace('.000Z', 'Z'));
      previous = time;
      if (event.event === 'ready_for_review' || event.event === 'convert_to_draft') {
        const nextDraft = event.event === 'convert_to_draft';
        check(draft !== nextDraft);
        draft = nextDraft;
        transitions.push(event);
      }
    }
    if (next === null) break;
  }
  check((draft === undefined || draft === live.draft) && pin.generation === transitions.length + 1);
  check(same(live, await p.current(signal)));
  now();
  return { draft: live.draft, transitions };
}

/** Reconcile one protected wake-up. Assessment is evidence, never human approval
 * or permission to release. Durable reservations serialize identical work across
 * processes; the operator also admits only one active wake-up per PR here. */
export async function reconcileReadiness(
  candidate: Candidate,
  records: Records,
  p: ReadinessPorts,
  external?: AbortSignal,
): Promise<Result> {
  const timeout = AbortSignal.timeout(15 * 60 * 1000);
  const signal = external ? AbortSignal.any([external, timeout]) : timeout;
  let subject = '',
    lock: string | undefined,
    previous = 0;
  const result = (state: Result['state'], receipts: string[] = []): Result => ({
    state,
    candidateId: subject,
    receipts,
  });
  function now() {
    signal.throwIfAborted();
    const value = p.now();
    check(Number.isSafeInteger(value) && value >= previous);
    previous = value;
    return value;
  }
  try {
    const pin = structuredClone(candidate);
    subject = candidateId(pin);
    now();
    const key = JSON.stringify([pin.repository, pin.pr]);
    check(!active.has(key));
    active.add(key);
    lock = key;
    const first = await readiness(pin, p, signal, now);
    if (first.draft) return result('pending');
    const plan = structuredClone(await p.classification(signal));
    validate(plan, subject);
    const grant = plan.uses.length ? structuredClone(await p.grant(signal)) : null;
    if (plan.uses.length)
      check(
        grant &&
          grant.candidateId === subject &&
          opaque(grant.scope) &&
          Number.isSafeInteger(grant.limit) &&
          grant.limit > 0 &&
          Number.isSafeInteger(grant.expires),
      );
    const completed: { work: Work; receipt: string }[] = [];
    function registered(id: string, receipt: string) {
      check(
        records.current(
          id,
          'readiness',
          now(),
          (proof) => proof.issuer === 'operator' && proof.reference === receipt,
        ),
      );
    }
    function settle(id: string, kind: 'assessment' | 'no-change', receipt: string) {
      // This local reference tracks withdrawal, not evidence validity. The
      // protected evaluator independently verifies validity on every reuse.
      records.confirmRegistered(
        id,
        kind,
        receipt,
        kind === 'assessment' ? 1 : 0,
        'readiness',
        {
          issuer: 'operator',
          reference: receipt,
          issued: now(),
          expires: Number.MAX_SAFE_INTEGER,
        },
        (ref) => ref === receipt,
      );
    }
    async function guard() {
      // A later receipt or grant check may withdraw an earlier dependency.
      const unchanged = records.fence();
      check(same(first, await readiness(pin, p, signal, now)));
      check(same(plan, await p.classification(signal)));
      for (const { work, receipt } of completed) {
        check((await p.valid(receipt, work, signal)) === 'current');
        registered(work.id, receipt);
      }
      if (grant) check(same(grant, await p.grant(signal)));
      check(same(candidate, pin) && now() < plan.expires && (!grant || now() < grant.expires));
      check(unchanged());
    }
    if (!grant) {
      await guard();
      const receipt = digest(['no-change', subject]);
      const prior = records.effect(subject, 'no-change');
      if (!prior || prior.state === 'uncertain') {
        if (!prior) records.reserve(subject, 'no-change', 0);
        else check(same(prior, { state: 'uncertain', reserved: 0 }));
        settle(subject, 'no-change', receipt);
      } else check(prior.state === 'confirmed' && prior.receipt === receipt && prior.cost === 0);
      await guard();
      registered(subject, receipt);
      return result('exempt', [receipt]);
    }
    const budget = { scope: grant.scope, limit: grant.limit };
    async function assess(u: Use, arm: Work['arm'], control: string | null) {
      // No head or generation in this key: a code-only edit requires fresh
      // authorization but not a second charge for the same effective use.
      const compatibility = [
        pin.repository,
        pin.pr,
        pin.policy,
        u.id,
        u.scope,
        u.control,
        u.model,
        u.settings,
        u.renderer,
        u.tools,
        u.cases,
        u.rubric,
        u.scoring,
        u.repetitions,
      ];
      let id = digest([
        'readiness-v2',
        arm,
        compatibility,
        arm === 'comparison' ? [u.edit, control] : null,
      ]);
      for (let renewal = 0; renewal < 64; renewal++) {
        const work = Object.freeze({ id, use: u.id, arm });
        const prior = records.effect(id, 'assessment');
        let receipt: string;
        if (prior && prior.state !== 'uncertain') {
          check(prior.state === 'confirmed' && prior.receipt && prior.cost === 1);
          receipt = prior.receipt;
          registered(id, receipt);
          const validity = await p.valid(receipt, work, signal);
          if (validity === 'expired') {
            id = digest(['renew', id, receipt]);
            continue;
          }
          check(validity === 'current');
        } else {
          await guard();
          const execute = prior ? p.recover : p.evaluate;
          check(execute);
          if (prior) check(prior.reserved === 1 && same(prior.budget, budget));
          else records.reserve(id, 'assessment', 1, budget);
          let running = true,
            admitted = false;
          try {
            receipt = await execute.call(
              p,
              work,
              async () => {
                check(running);
                await guard();
                signal.throwIfAborted();
                check(running);
                admitted = true;
              },
              signal,
            );
          } finally {
            running = false;
          }
          check(
            admitted && opaque(receipt) && (await p.valid(receipt, work, signal)) === 'current',
          );
          settle(id, 'assessment', receipt);
        }
        completed.push({ work, receipt });
        return receipt;
      }
      throw Error('Renewal history unavailable');
    }
    await guard();
    for (const u of plan.uses) {
      // Additions and removals test the resulting behavior against expectations,
      // without generating a baseline or executing deleted text.
      const control =
        u.control === null || u.edit === null ? null : await assess(u, 'control', null);
      await assess(u, 'comparison', control);
    }
    await guard();
    return result(
      'assessed',
      completed.map((entry) => entry.receipt),
    );
  } catch {
    return result('blocked');
  } finally {
    if (lock) active.delete(lock);
  }
}
