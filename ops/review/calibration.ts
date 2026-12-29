import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { currentJudgment, type JudgePlan, type JudgePorts, judgeComparison } from './evaluation.ts';
import { judgeRoutes, type openRecords } from './records.ts';
import { runWorker, type WorkerPins } from './worker.ts';

type Route = (typeof judgeRoutes)[number];
type CalibrationCase = {
  source: string;
  scenario: string;
  criterion: string;
  evidence: Record<string, string>;
  answers: string[];
  labels: string[];
  critical: boolean;
};
export type CalibrationPlan = Omit<JudgePlan, 'cases' | 'comparison' | 'pinned'> & {
  pinned: Route;
  seed: number;
  settings: string;
  cases: CalibrationCase[];
};
type Assessed = {
  state: 'assessed';
  route: Route;
  cohort: string;
  comparison: string;
  receipt: string;
  qualified: boolean;
  agreement: Record<string, number>;
  worst: number;
  calls: number;
  tokens: number;
  ms: number;
  cost: number;
};
export type CalibrationResult = Assessed | { state: 'blocked' };
const digest = (...args: unknown[]) =>
  createHash('sha256').update(JSON.stringify(args)).digest('hex');
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Calibration unavailable');
}

/** One separately authorized route. The pinned worker validates all labels and
 * scenarios before issuing its first exchange. No labels enter judge requests. */
export async function calibrateJudge(
  input: CalibrationPlan,
  records: ReturnType<typeof openRecords>,
  ports: JudgePorts,
  pins: WorkerPins,
  signal: AbortSignal,
): Promise<CalibrationResult> {
  try {
    const frozen = structuredClone(input),
      source = structuredClone(pins);
    const { pinned, seed, settings, cases, ...base } = frozen;
    const index = judgeRoutes.findIndex((route) => same(route, pinned));
    check(
      index >= 0 &&
        Number.isSafeInteger(seed) &&
        typeof settings === 'string' &&
        settings.trim().length > 0,
    );
    const cohort = digest(
      'calibration-v2',
      base.candidate,
      base.revision,
      base.rubric,
      base.generator,
      base.optimizer,
      source.sourceDigest,
      source.siteDigest,
      settings,
      seed,
      cases,
    );
    const comparison = digest(cohort, pinned);
    const plan: JudgePlan = {
      ...base,
      comparison,
      pinned,
      cases: cases.map(({ criterion, evidence, answers }, i) => ({
        criterion,
        evidence,
        answers: [answers[0], answers[1]],
        first: parseInt(digest('presentation', seed, i)[0], 16) % 2 === 0 ? 0 : 1,
      })),
    };
    function current() {
      signal.throwIfAborted();
      const now = ports.now();
      check(
        Number.isSafeInteger(now) &&
          now >= 0 &&
          now < base.expires &&
          same(input, frozen) &&
          same(pins, source),
      );
    }
    const guarded: JudgePorts = {
      ...ports,
      async guard(value, active) {
        current();
        await ports.guard(value, active);
        current();
      },
    };
    const totals = { calls: 0, tokens: 0, ms: 0, cost: 0 };
    const names: string[] = [];
    let assessment: Awaited<ReturnType<typeof judgeComparison>> | undefined;
    let presentations = 0,
      previous = -1;
    current();
    const report = await runWorker(
      source,
      { kind: 'calibrate', route: pinned, cases, seed },
      async (request, active) => {
        current();
        const pair = Math.floor(presentations / 2),
          c = plan.cases[pair];
        const first = Array.isArray(request.answers) && request.answers[0] === c.answers[0] ? 0 : 1;
        const answers = [c.answers[first], c.answers[1 - first]];
        check(
          same(request, {
            kind: 'judge',
            route: pinned,
            criterion: c.criterion,
            evidence: c.evidence,
            answers,
          }),
        );
        if (presentations % 2 === 1) check(first !== previous);
        previous = first;
        if (!assessment) assessment = await judgeComparison(plan, records, guarded, active);
        check(assessment.state === 'assessed' && same(assessment.route, pinned));
        await guarded.guard(structuredClone(plan), active);
        // Python randomizes independently. Select the actual presentation, then
        // preserve answer index within that presentation; never synthesize rows.
        const offset = pair * 4 + (first === c.first ? 0 : 2);
        const reply = { cost: 0, ms: 0, tokens: 0 };
        const result = [];
        for (const position of [0, 1]) {
          const name = `judge.${comparison}.${offset + position}.${index}`;
          const saved = records.judgeResponse(base.candidate, name, (id, n, ref) =>
            ports.authorized(id, n, ref),
          );
          const effect = records.effect(base.candidate, name);
          check(
            saved &&
              saved.comparison === comparison &&
              saved.revision === base.revision &&
              saved.rubric === base.rubric &&
              saved.model === pinned.model &&
              saved.provider === pinned.provider,
          );
          check(
            saved.answer.criterion === c.criterion &&
              saved.answer.verdict ===
                assessment.verdicts[pair][position === 0 ? first : 1 - first] &&
              ports.safe(structuredClone(saved.answer)) === true,
          );
          check(
            effect?.state === 'confirmed' &&
              effect.receipt === saved.generation &&
              effect.cost !== undefined &&
              effect.usage,
          );
          reply.cost += effect.cost;
          reply.tokens += effect.usage.tokens;
          reply.ms += effect.usage.ms;
          names.push(name);
          result.push(saved.answer);
        }
        totals.calls += 2;
        totals.tokens += reply.tokens;
        totals.ms += reply.ms;
        totals.cost += reply.cost;
        presentations++;
        return { result, ...reply };
      },
      signal,
    );
    check(
      assessment?.state === 'assessed' &&
        presentations === cases.length * 2 &&
        new Set(names).size === cases.length * 4,
    );
    check(
      same(report.route, pinned) &&
        report.cost === totals.cost &&
        report.ms === totals.ms &&
        typeof report.qualified === 'boolean',
    );
    const agreement = report.agreement as Record<string, number>;
    const scores = ['grounding', 'adherence', 'abstention', 'next-step'].map((k) => agreement[k]);
    check(
      Object.keys(agreement).length === 4 &&
        scores.every((n) => Number.isFinite(n) && n >= 0 && n <= 1),
    );
    const worst = Math.min(...scores);
    check(report.worst === worst && (!report.qualified || worst >= 0.9));
    check((await ports.eligible({ ...pinned }, signal)) === true);
    await guarded.guard(structuredClone(plan), signal);
    check(currentJudgment(plan, assessment.receipt, records, ports));
    current();
    return {
      state: 'assessed',
      route: pinned,
      cohort,
      comparison,
      receipt: assessment.receipt,
      qualified: report.qualified,
      agreement,
      worst,
      ...totals,
    };
  } catch {
    return { state: 'blocked' };
  }
}

/** Advisory ranking only. Route adoption and failover order remain owner decisions. */
export function rankJudges(results: readonly Assessed[]) {
  check(
    results.length === judgeRoutes.length &&
      judgeRoutes.every((route) => results.some((r) => same(r.route, route))),
  );
  check(results.every((r) => r.state === 'assessed' && r.cohort === results[0].cohort));
  return results
    .filter((r) => r.qualified)
    .sort((a, b) => b.worst - a.worst || a.cost - b.cost || a.ms - b.ms);
}
