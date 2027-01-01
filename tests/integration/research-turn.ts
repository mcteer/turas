import { isDeepStrictEqual } from 'node:util';
import { deliveryAdvice } from '../../src/server/delivery-continuity.ts';
import { openBudget } from '../../src/server/run-budget.ts';
import type { Order } from '../../src/server/run-children.ts';
import { specialistResult } from '../../src/server/run-result.ts';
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
import { assembleCapabilityReport, compareWorkflow } from '../../src/server/research-product.ts';
import { reconcileAdoption } from '../../src/server/research-recon.ts';
import { claim, scope } from './research-oracle.ts';
import { approvalTrials, approvalWorkflow, entitlement, history } from './research-product.ts';
import { rehearse } from './research-transport.ts';

type ExpansionSession = {
  identity: Pick<
    import('../../src/server/research-policy.ts').ResearchScope,
    | 'workspace'
    | 'principal'
    | 'actor'
    | 'role'
    | 'subject'
    | 'access'
    | 'policy'
    | 'workload'
    | 'turn'
    | 'revision'
    | 'projection'
    | 'investigation'
  >;
  team: string;
  signal: AbortSignal;
  profile: () => Promise<import('../../src/view/contracts.ts').Profile | null>;
};

// Only compare the two authorized observations for the same population
// and reporting window. The ten cases are a proposed trial size.
function measurements(profile: import('../../src/view/contracts.ts').Profile | null) {
  if (!profile || profile.label !== 'Alder Procurement' || profile.track !== 'business')
    return null;
  const select = (name: string, unit: string) =>
    profile.measures.filter(
      (item) =>
        item.definition === name &&
        item.unit === unit &&
        item.population === 'All completed requests',
    );
  const elapsed = select('Elapsed per approval', 'days');
  const effort = select('Reviewer effort', 'minutes');
  if (elapsed.length !== 1 || effort.length !== 1) return null;
  const [a] = elapsed,
    [b] = effort;
  if (
    a.from !== b.from ||
    a.to !== b.to ||
    a.revision === b.revision ||
    ![a.baseline, a.observed, b.baseline, b.observed].every((n) => /^(0|[1-9]\d*)$/.test(n))
  )
    return null;
  return {
    need: a.revision,
    effort: b.revision,
    assessment: profile.revision,
    days: [Number(a.baseline), Number(a.observed)],
    minutes: [Number(b.baseline), Number(b.observed)],
  };
}
const exampleScope = scope;
const exampleClaim = claim;

/** Use real deterministic services behind isolated eve orders. Only a
 * verified status leaves the binding. All source material is synthetic. */
export function researchExercise(
  current: (revision?: string) => boolean,
  interrupted = false,
  parent = { budget: openBudget('research', Date.now()) },
  route: 'primary' | 'backup' = 'primary',
  session?: ExpansionSession,
  measured?: NonNullable<ReturnType<typeof measurements>>,
) {
  const scope = { ...exampleScope, ...session?.identity };
  const claim = { ...exampleClaim, investigation: scope.investigation };
  const now = Date.parse('2026-12-10T00:00:00Z');
  const checked = new Set<string>();
  const accepted = new Map<string, string>();
  const live = () =>
    !session?.signal.aborted &&
    (!session ||
      (!!measured &&
        current(measured.need) &&
        current(measured.effort) &&
        current(measured.assessment))) &&
    current() &&
    (!checked.has('product-capabilities') ||
      approvalTrials.every(({ revision }) => current(revision))) &&
    [...accepted.values()].every((revision) => current(revision));
  let verified: Awaited<ReturnType<typeof deliveryAdvice>> = null;
  // Only release the trial derived from the risk revision this turn recorded.
  const advice = () => (live() && checked.has('solution-builder') ? verified : null);
  const judgments = new Map<string, string>();
  const summaries = () =>
    live()
      ? ['customer-recon', 'product-capabilities', 'best-practices', 'solution-builder'].flatMap(
          (k) => judgments.get(k) ?? [],
        )
      : [];
  function accept(
    owner: Order['owner'],
    summary: string,
    field: string,
    source: string,
    revision: string,
    observed: string,
  ) {
    const today = '2026-12-10',
      ref = { id: source, revision, observed, checked: today };
    const order = {
      turn: scope.turn,
      owner,
      generation: 1,
      scope: scope.projection,
      expires: now + 100,
    };
    const basis = { ...order, summary, sources: [ref], required: [source], receipts: [], today };
    const result = specialistResult(
      {
        ...order,
        schemaVersion: 1,
        summary,
        data: { [field]: [source] },
        outcome: 'complete',
        evidence: [ref],
        receipts: [],
        coverage: 'full',
        uncertainty: 'none',
        gaps: [],
        actions: [],
        reasons: [],
      },
      basis,
      current,
      () => now,
    );
    if (!result || result.summary !== summary) return false;
    if (!current(ref.revision)) return false;
    accepted.set(owner, ref.revision);
    judgments.set(owner, summary);
    return true;
  }
  async function execute(owner: string) {
    if (!live() || checked.has(owner)) return false;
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
        const { group: _group, ...base } = claim;
        const trial = rehearse(
          grant,
          fact,
          ['gap', 'sufficient'],
          {
            ...grant,
            primary: 'supported-gap',
            intent: {
              ...base,
              action: 'evidence_gap',
              impact: 'stage',
              receipt: id(70),
              missing: id(71),
            },
          },
          parent,
          session && { signal: session.signal, current: live },
        );
        if ((await trial.request(route)) !== 'verified' || trial.calls.length !== 2) return false;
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
          () => (current() ? subject : null),
        );
        if (result?.pilot.length !== 1 || result.status !== 'unknown' || result.production.length)
          return false;
        if (!accept(owner, 'pilot-only', 'passages', result.pilot[0], id(24), '2026-03-01'))
          return false;
        break;
      }
      case 'product-capabilities': {
        const report = assembleCapabilityReport(
          id(103),
          history,
          session ? { ...entitlement, team: session.team } : entitlement,
          new Date(now).toISOString(),
          current,
        );
        if (!report?.eligible || report.sections.length !== 6) return false;
        const matrix = compareWorkflow(
          approvalWorkflow.id,
          approvalTrials,
          current,
          approvalWorkflow.threshold,
        );
        if (
          !approvalTrials.every(({ revision }) => current(revision)) ||
          matrix?.find((x) => x.option === 'native')?.result !== 'passes' ||
          matrix.find((x) => x.option === 'competitor')?.result !== 'trial'
        )
          return false;
        if (
          !accept(
            owner,
            'eligible',
            'releases',
            id(103),
            history[2].revision,
            history[2].effective.slice(0, 10),
          )
        )
          return false;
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
        const topic = id(103),
          version = entitlement.version;
        const routine = practiceReview(
          { turn: scope.turn, subject: scope.subject, topic, version, urgency: 'routine' },
          [
            {
              topic,
              version,
              subject: null,
              source: id(50),
              revision: id(51),
              state: 'active',
              observed: now - 86400000,
              checked: now,
              reviewAfter: null,
              position: 'use',
            },
          ],
          now,
          current,
        );
        if (
          !routine ||
          routine.research ||
          !routine.shared.includes(id(51)) ||
          !accept(owner, 'current', 'practices', id(50), id(51), '2026-12-09')
        )
          return false;
        break;
      }
      case 'solution-builder': {
        if (
          !(['customer-recon', 'product-capabilities', 'best-practices'] as const).every((role) =>
            checked.has(role),
          )
        )
          return false;
        const need = measured?.need ?? expansion.need;
        const eligibility = accepted.get('product-capabilities');
        if (!need || !eligibility) return false;
        const receipts = new Set<string>();
        const focus = { turn: scope.turn, scope: scope.projection, version: entitlement.version };
        const result = await deliveryAdvice(
          focus,
          {
            ...expansion,
            days: measured?.days ?? expansion.days,
            minutes: measured?.minutes ?? expansion.minutes,
            need,
            eligibility,
            risk: id(44),
          },
          {
            accepted: { need, eligibility },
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
          },
        );
        if (!result || !receipts.has(id(43)) || result.issues.length !== 1) return false;
        if (!accept(owner, 'exposed', 'issues', id(43), id(44), '2026-12-10')) return false;
        verified = result;
        break;
      }
      default:
        return false;
    }
    if (!current()) return false;
    checked.add(owner);
    return true;
  }
  return { execute, checked, summaries, advice };
}

/** In the isolated browser, require both an authorized original and fresh
 * synthetic coverage. Read the original again before disclosing the trial. */
export async function trialExpansion(
  read: () => Promise<string | null>,
  current: () => boolean,
  interrupted = false,
  session?: ExpansionSession,
) {
  const route = researchOwners('expansion');
  if (!route?.fresh || !current()) return null;
  const measured = session ? measurements(await session.profile()) : null;
  if (session && (!measured || !current() || session.signal.aborted)) return null;
  const job = researchExercise(
    current,
    interrupted,
    undefined,
    'primary',
    session,
    measured ?? undefined,
  );
  const evaluate = async () => {
    for (const wave of route.waves) {
      if (!(await Promise.all(wave.map((owner) => job.execute(owner)))).every(Boolean))
        return false;
    }
    return true;
  };
  const [prior, fresh] = await Promise.all([read(), evaluate()]);
  if (!prior || !fresh || job.checked.size !== 4 || !current()) return null;
  const decision = job.advice();
  if (
    decision?.recommendation !== 'test-enablement' ||
    !current() ||
    prior !== (await read()) ||
    (session && !isDeepStrictEqual(measured, measurements(await session.profile()))) ||
    job.advice() !== decision
  )
    return null;
  const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;
  const [from, to] = decision.days;
  const [before, after] = decision.minutes;
  const effort =
    before === after ? `stays at ${before} minutes` : `changes from ${before} to ${after} minutes`;
  return `Alder Procurement · Trial only. Compare enablement with no change. ${decision.receiver} receives ${decision.cases} cases over ${decision.windowDays} days. Target ${days(to)} from ${days(from)}. Reviewer time ${effort}. No labor savings or maturity gain verified. Stop on ${decision.stop.toLowerCase()}.`;
}

import { releaseWorkloads } from '../../src/server/knowledge-delivery.ts';
import { workloadEvidence } from '../../src/server/research-recon.ts';
import { researchSteps } from '../../src/server/run-children.ts';
import { publicGraph } from './research-oracle.ts';

/** In-memory source directory, with no fetch or fallback. Workloads and
 * recording handles enter the investigation only through returned leads. */
export function broadTrial(
  current: () => boolean,
  interrupt = false,
  identity?: Pick<
    import('../../src/server/knowledge-policy.ts').KnowledgeGrant,
    'actor' | 'workspace' | 'principal' | 'role' | 'subject' | 'policy' | 'access'
  >,
  scenario:
    | 'broad'
    | 'recording'
    | 'missing'
    | 'conflict'
    | 'ambiguous'
    | 'denied'
    | 'foreign'
    | 'forged'
    | 'expired'
    | 'moved'
    | 'substituted'
    | 'redirected'
    | 'switch' = 'broad',
) {
  const now = Date.parse('2026-12-02T00:00:00Z');
  let clock = now;
  const expires = now + 120000;
  const subject = { ...scope, ...identity, expires };
  const root = {
    intent: claim,
    scope: subject,
    primary: 'none',
    validUntil: expires,
    approved: true,
  } as const;
  const fact = {
    scope: subject,
    handle: id(2),
    term: 'Alder',
    classification: 'public-name',
    verified: true,
    expires,
  };
  const searches: string[] = [],
    reads: string[] = [];
  const locations = new Map<string, { revision: string; origin: string; url: string }>();
  let route: 'primary' | 'backup' | undefined;
  const decisions: string[] = [];
  const controller = new AbortController();
  const event = 'https://events.example/ledger';
  const video = 'https://www.youtube.com/watch?v=abcdefghijk';
  const request = researchSteps(root, [fact], {
    clock: () => clock,
    scope: () => (current() && scenario !== 'ambiguous' ? subject : null),
    signal: controller.signal,
    select: async (choices) => {
      const order =
        route === 'primary'
          ? ['organization', 'workload', 'teams', 'contrary', 'original', 'recording']
          : ['organization', 'workload', 'original', 'teams', 'contrary', 'recording'];
      const chosen = order.find((key) => choices.some((x) => x.purpose === key));

      decisions.push(route + '-' + chosen);
      return choices.find((x) => x.purpose === chosen)?.handle ?? null;
    },
    replay: async (request) => {
      const { query, url } = JSON.parse(request.body);
      const operation = id(300 + searches.length + reads.length);
      const response = { operation, cost: 0, rows: [] as unknown[] };
      const evidence = (index: number, location: string) => {
        const { origin, link: _link, ...row } = publicGraph[index];
        const source = index === 3 ? id(81) : id(400 + index);
        const revision = id(600 + index);
        locations.set(source, { revision, origin: id(500 + origin), url: location });
        return {
          ...row,
          url: location,
          revision,
          origin: id(500 + origin),
          source,
          original: index !== 1,
          verified: true,
          ...(row.stage === 'production' ? { caption: 'matched', attributed: true } : {}),
        };
      };
      const lead = {
        ...fact,
        term: publicGraph[0].workload,
        handle: id(3),
        classification: 'public-product',
      };
      const read = (target: string, proof: 'original' | 'recording') => {
        const { group: _group, ...base } = claim;
        const source = proof === 'original' ? id(80) : id(81);
        return {
          order: {
            ...root,
            primary: 'settled',
            intent: {
              ...base,
              action: 'read',
              receipt: operation,
              missing: id(90),
              source,
              proof,
              facts: [fact.handle, lead.handle],
            },
          },
          facts: [fact, lead],
          source: {
            scope: subject,
            receipt: operation,
            source,
            proof,
            url: target,
            expires,
            verified: true,
            redirect: false,
          },
        } as const;
      };
      if (query) {
        searches.push(query);
        if (query === 'Alder Vercel' && scenario !== 'broad' && scenario !== 'switch') {
          const rows: unknown[] = [
            evidence(0, 'https://alder.example/ledger'),
            evidence(1, 'https://copy.example/ledger'),
          ];
          if (scenario === 'forged') rows.push(evidence(3, video));
          const action = read(video, 'recording');
          if (scenario === 'foreign')
            return {
              ...response,
              rows,
              next: [{ ...action, source: { ...action.source, receipt: id(777) } }],
            };
          return {
            ...response,
            rows,
            next: scenario === 'denied' || scenario === 'forged' ? [] : [action],
          };
        }
        if (query === 'Alder Vercel')
          return {
            ...response,
            rows: [
              evidence(0, 'https://alder.example/ledger'),
              evidence(1, 'https://copy.example/ledger'),
            ],
            next: [
              {
                order: {
                  ...root,
                  intent: { ...claim, group: 'workload', facts: [fact.handle, lead.handle] },
                },
                facts: [fact, lead],
              },
              { order: { ...root, intent: { ...claim, group: 'teams' } }, facts: [fact] },
              { order: { ...root, intent: { ...claim, group: 'contrary' } }, facts: [fact] },
            ],
          };
        if (query === 'Alder Ledger') return { ...response, next: [read(event, 'original')] };
        if (query === 'Alder other teams')
          return { ...response, rows: [evidence(2, 'https://alder.example/campaigns')], next: [] };
        if (query === 'Alder Vercel limitations') return { ...response, next: [] };
        return null;
      }
      reads.push(url);
      if (url === event) {
        if (scenario === 'switch') route = route === 'primary' ? 'backup' : 'primary';
        if (interrupt) controller.abort();
        return { ...response, next: [read(video, 'recording')] };
      }
      if (url === video) {
        if (scenario === 'expired') clock += 100001;
        const rows: unknown[] = [
          {
            ...evidence(
              3,
              scenario === 'redirected' ? video.replace('abcdefghijk', 'bcdefghijkl') : video,
            ),
            caption: scenario === 'missing' ? 'absent' : 'matched',
          },
        ];
        if (scenario === 'conflict')
          rows[0] = { ...evidence(3, video), caption: 'conflicting dates' };
        if (scenario === 'moved' || scenario === 'substituted')
          locations.set(id(81), {
            revision: id(603),
            origin: id(503),
            url:
              scenario === 'substituted'
                ? video.replace('abcdefghijk', 'bcdefghijkl')
                : video + '&token=private',
          });
        return { ...response, rows, next: [] };
      }
      return null;
    },
  });
  return {
    searches,
    reads,
    decisions,
    async request(reasoner: 'primary' | 'backup') {
      route ??= reasoner;
      const rows = await request();
      const findings =
        rows &&
        workloadEvidence({ scope: subject, claim }, fact.term, rows, now, () =>
          current() ? subject : null,
        );
      return (
        findings && releaseWorkloads(findings, (source) => locations.get(source) ?? null, current)
      );
    },
  };
}
