import { createHash, randomUUID } from 'node:crypto';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import { calendarDay } from './delivery-command.ts';
import { authorizeDelivery, type DeliveryGrant } from './delivery-policy.ts';

type Coverage = Pick<
  DeliveryGrant,
  'workspace' | 'customer' | 'engagement' | 'workload' | 'epoch'
> & {
  lead: string;
  head: string;
  previous: string | null;
  today: string;
  eligible: readonly { revision: string; kind: 'TAM' | 'account contact' }[];
  prior: { key: string; digest: string; effect: string } | null | undefined;
};

function parseCoverage(raw: unknown) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, ['key', 'expected', 'contact', 'day', 'commitments']) ||
    !validId(raw.key) ||
    !validId(raw.expected) ||
    !validId(raw.contact) ||
    !calendarDay(raw.day) ||
    !Array.isArray(raw.commitments) ||
    !raw.commitments.length ||
    raw.commitments.length > 20
  )
    return null;
  const commitments: { day: string; action: string }[] = [];
  for (const item of raw.commitments) {
    if (
      !shape(item, ['day', 'action']) ||
      !calendarDay(item.day) ||
      item.day < raw.day ||
      typeof item.action !== 'string' ||
      !item.action.trim() ||
      item.action.length > 750 ||
      !item.action.isWellFormed() ||
      item.action.includes('\0')
    )
      return null;
    commitments.push({ day: item.day, action: item.action.trim() });
  }
  return { key: raw.key, expected: raw.expected, contact: raw.contact, day: raw.day, commitments };
}

function resolve(grant: DeliveryGrant | null, state: Coverage, raw: unknown, now: number) {
  const command = parseCoverage(raw);
  const { workspace, customer, engagement, workload, lead: actor, epoch } = state;
  if (
    !command ||
    !authorizeDelivery(
      grant,
      {
        workspace,
        customer,
        engagement,
        workload,
        actor,
        epoch,
        action: 'coverage',
        audience: 'delivery',
      },
      now,
    )
  )
    return null;
  const contacts = state.eligible.filter((c) => c.revision === command.contact);
  if (contacts.length !== 1 || !['TAM', 'account contact'].includes(contacts[0].kind)) return null;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        workspace,
        customer,
        engagement,
        workload,
        actor,
        epoch,
        'coverage',
        'delivery',
        contacts[0].kind,
        command,
      ]),
    )
    .digest('hex');
  return { command, digest };
}

// Session objects are server-owned and never reconstructed from the wire.
const pendingCoverage = new WeakSet<object>();

/** Keep the proposal in the authenticated session. Only the opaque token comes back from the client. */
export function prepareCoverage(
  grant: DeliveryGrant | null,
  state: Coverage,
  raw: unknown,
  now: number,
) {
  const result = resolve(grant, state, raw, now);
  if (
    !result ||
    state.prior !== null ||
    state.head !== result.command.expected ||
    state.previous === result.command.contact ||
    state.today !== result.command.day
  )
    return null;
  const prepared = Object.freeze({ ...result, token: randomUUID(), until: now + 300000 });
  pendingCoverage.add(prepared);
  return prepared;
}

/** Re-read coverage and receipts under the same lock as the assignment change. */
export function confirmCoverage(
  grant: DeliveryGrant | null,
  state: Coverage,
  prepared: NonNullable<ReturnType<typeof prepareCoverage>>,
  token: string | null,
  now: number,
) {
  if (!pendingCoverage.has(prepared)) return { status: 'unavailable' } as const;
  if (token === null) {
    pendingCoverage.delete(prepared);
    return { status: 'cancelled' } as const;
  }
  const result = resolve(grant, state, prepared.command, now);
  if (
    !result ||
    result.digest !== prepared.digest ||
    token !== prepared.token ||
    now >= prepared.until
  )
    return { status: 'unavailable' } as const;
  if (state.prior === undefined) return { status: 'pending' } as const;
  if (state.prior) {
    const { key, digest, effect } = state.prior;
    if (key !== result.command.key || digest !== result.digest || !validId(effect))
      return { status: 'conflict' } as const;
    return { status: 'committed', effect } as const;
  }
  if (
    state.head !== result.command.expected ||
    state.previous === result.command.contact ||
    state.today !== result.command.day
  )
    return { status: 'unavailable' } as const;
  return { status: 'apply', ...result, retire: state.previous } as const;
}

import { solutionCoverage } from './research-solution.ts';
import { expansionDecision } from './run-binding.ts';

/** Use the parent's existing budgeted research ports. Even a follow-up needs a new, scoped receipt. */
export async function deliveryAdvice(
  focus: Parameters<typeof solutionCoverage>[0],
  trial: unknown,
  sources: Parameters<typeof solutionCoverage>[1] & {
    accepted: { need: string; eligibility: string };
  },
) {
  const { need, eligibility } = sources.accepted;
  if (
    !validId(need) ||
    !validId(eligibility) ||
    need === eligibility ||
    !sources.current(need) ||
    !sources.current(eligibility)
  )
    return null;
  const fresh = new Set<string>();
  const coverage = await solutionCoverage(focus, {
    current: sources.current,
    previous: sources.previous,
    discover: sources.discover,
    async record(item) {
      const committed = await sources.record(item);
      if (committed) fresh.add(item.revision);
      return committed;
    },
  });
  if (
    !coverage?.complete ||
    !validateEnvelope(trial) ||
    !trial ||
    typeof trial !== 'object' ||
    !('need' in trial) ||
    trial.need !== need ||
    !('eligibility' in trial) ||
    trial.eligibility !== eligibility ||
    !('risk' in trial) ||
    trial.risk === need ||
    trial.risk === eligibility ||
    !validId(trial.risk) ||
    !fresh.has(trial.risk)
  )
    return null;
  const decision = expansionDecision(trial, sources.current);
  if (!decision || !sources.current() || ![...fresh].every((rev) => sources.current(rev)))
    return null;
  return { ...decision, issues: coverage.issues };
}

/** Add role guidance to an authorized report. Never infer a named contact or
 * a decision from coverage, restoration, or a proposed corrective action. */
export function recoveryGuidance(
  skill: NonNullable<ReturnType<typeof import('./run-session.ts').deliverySkill>>,
  decision: string | null,
  verified: boolean,
) {
  const advice: string[] = [];
  if (!decision?.trim())
    advice.push(
      'Sponsor authority and next review date are unconfirmed. The reviewed report provides neither.',
    );
  if (skill === 'engagement-health-and-risk' && !verified)
    advice.push(
      'A workaround does not establish a lasting fix. Check independent customer evidence against the agreed recovery test before declaring resolution.',
    );
  if (skill === 'tam-support-guidance')
    advice.push(
      'Support leads the Vercel response. The operator restores the workload. The TAM coordinates communication and review. The partner lead owns partner corrections with partner engineering support.',
      'After restoration, review the impact and assign each corrective action an owner and a verification date. No escalation was sent.',
    );
  return advice.join(' ');
}

/** Approved attribution is historical. Coverage changes cannot turn a planned
 * review into a decision, renew a designation, or imply that a sponsor agreed. */
type DecisionSource = {
  day: string | null;
  today: string;
  decision: string | null;
  decisionDay: string | null;
  champion: string | null;
};

export function reviewedDecision(
  frame: DecisionSource & {
    previous?: Omit<DecisionSource, 'today'> | null;
  },
): string {
  const { day, today, decision, decisionDay, champion } = frame;
  if (!calendarDay(day) || !calendarDay(today) || day > today) return '';
  const prior = frame.previous;
  if (!champion && !decision && prior && calendarDay(prior.day) && prior.day < day) {
    // A replacement report cannot silently renew a historical decision.
    const history = reviewedDecision({ ...prior, today, previous: null });
    return `Prior report · ${prior.decision ?? ''} ${history} Current attribution unconfirmed.`;
  }
  const attribution = champion?.trim()
    ? `Champion · ${champion.trim()} as reported on ${day}.`
    : 'Champion unconfirmed.';
  if (!decision?.trim()) return attribution;
  const timing =
    !calendarDay(decisionDay) || decisionDay < day
      ? 'Next review date unconfirmed.'
      : decisionDay < today
        ? `The ${decisionDay} review date has passed, outcome unconfirmed.`
        : `Scheduled for ${decisionDay}.`;
  return `${attribution} Decision as reported on ${day}. ${timing}`;
}
