import { expansionDecision } from '../../src/server/run-binding.ts';
import { researchOwners } from '../../src/server/run-session.ts';
import { id, oracle } from './research-oracle.ts';
export const expansion = {
  receiver: oracle.expansion.receiver,
  cases: oracle.expansion.cases,
  minutes: oracle.expansion.minutes,
  days: oracle.expansion.days,
  need: id(12),
  eligibility: id(13),
  risk: id(14),
  disposition: 'open',
  alternatives: ['no-change', 'enablement', 'integration'],
  windowDays: 30,
  stop: 'Duplicate approval or missing reconciliation',
  verified: false,
};

import { practiceReview } from '../../src/server/research-practice.ts';
import { assembleCapabilityReport } from '../../src/server/research-product.ts';
import { reconcileAdoption } from '../../src/server/research-recon.ts';
import { solutionCoverage } from '../../src/server/research-solution.ts';
import { claim, scope } from './research-oracle.ts';
import { entitlement, history } from './research-product.ts';
import { rehearse } from './research-transport.ts';

/** Use real deterministic services behind isolated eve orders. Only a
 * verified status leaves the binding. All source material is synthetic. */
export function researchExercise(current: () => boolean, interrupted = false) {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const checked = new Set<string>();
  async function execute(owner: string) {
    if (!current() || checked.has(owner)) return false;
    switch (owner) {
      case 'customer-recon': {
        const grant = {
          intent: claim,
          scope,
          validUntil: 180,
          primary: 'none',
          approved: true,
        } as const;
        const fact = {
          handle: id(2),
          verified: current() && scope.named && claim.facts.includes(id(2)),
          classification: 'public-name',
          term: oracle.pilot.publisher,
          scope,
          expires: 160,
        };
        const trial = rehearse(grant, fact, ['gap', 'sufficient'], {
          ...grant,
          primary: 'supported-gap',
          intent: { ...claim, action: 'gap', receipt: id(70), missing: id(71) },
        });
        if ((await trial.request('primary')) !== 'verified' || trial.calls.length !== 2)
          return false;
        const subject = { ...scope, expires: now + 100 };
        const result = reconcileAdoption(
          { scope: subject, claim },
          [
            {
              scope: subject,
              claim: claim.claim,
              passage: id(22),
              origin: id(23),
              revision: id(24),
              event: '2026-03-01T10:00:00Z',
              checked: '2026-12-01T00:00:00Z',
              stage: 'pilot',
              support: 'direct',
              authority: 'original',
            },
          ],
          now,
          current,
        );
        if (result?.pilot.length !== 1 || result.status !== 'unknown' || result.production.length)
          return false;
        break;
      }
      case 'product-capabilities': {
        const report = assembleCapabilityReport(
          id(103),
          history,
          entitlement,
          new Date(now).toISOString(),
          current,
        );
        if (!report?.eligible || report.sections.length !== 6) return false;
        break;
      }
      case 'best-practices': {
        const result = practiceReview(
          {
            turn: scope.turn,
            subject: scope.subject,
            topic: id(103),
            version: entitlement.version,
            urgency: 'security',
          },
          [],
          now,
          current,
        );
        if (!result?.research) return false;
        break;
      }
      case 'solution-builder': {
        if (
          !(['customer-recon', 'product-capabilities', 'best-practices'] as const).every((role) =>
            checked.has(role),
          )
        )
          return false;
        const receipts = new Set<string>();
        const focus = { turn: scope.turn, scope: scope.projection, version: entitlement.version };
        const result = await solutionCoverage(focus, {
          current,
          previous: async () => [{ issue: id(43), version: focus.version }],
          discover: async (emit) => {
            await emit({ ...focus, issue: id(43), revision: id(44), status: 'affected' });
            return !interrupted;
          },
          record: async (item) => {
            receipts.add(item.issue);
            return current();
          },
        });
        if (!result?.complete || !receipts.has(id(43)) || result.issues.length !== 1) return false;
        break;
      }
      default:
        return false;
    }
    if (!current()) return false;
    checked.add(owner);
    return true;
  }
  return { execute, checked };
}

/** In the isolated browser, require both an authorized original and fresh
 * synthetic coverage. Read the original again before disclosing the trial. */
export async function trialExpansion(
  read: () => Promise<string | null>,
  current: () => boolean,
  interrupted = false,
) {
  const route = researchOwners('expansion');
  if (!route?.fresh || !current()) return null;
  const job = researchExercise(current, interrupted);
  const evaluate = async () => {
    for (const wave of route.waves) {
      if (!(await Promise.all(wave.map((owner) => job.execute(owner)))).every(Boolean))
        return false;
    }
    return true;
  };
  const [prior, fresh] = await Promise.all([read(), evaluate()]);
  if (!prior || !fresh || job.checked.size !== 4 || !current()) return null;
  const decision = expansionDecision(expansion, current);
  if (
    decision?.recommendation !== 'test-enablement' ||
    !current() ||
    prior !== (await read()) ||
    !current()
  )
    return null;
  return `Alder Procurement · Trial only. Compare enablement with no change. ${decision.receiver} receives ${decision.cases} cases over ${decision.windowDays} days. Target 1 day from 2 days. Reviewer time stays at 20 minutes. No labor savings or maturity gain verified. Stop on duplicate approval or missing reconciliation.`;
}
