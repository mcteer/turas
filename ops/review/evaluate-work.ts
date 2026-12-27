import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { fingerprint } from '../../scripts/baseline/evidence.ts';
import { type ReviewBundleV2, reviewVerdict } from '../../scripts/baseline/reviews.ts';
import type { Assessment } from './decision.ts';
import {
  assessSubmission,
  currentJudgment,
  type JudgePlan,
  type JudgePorts,
  judgeComparison,
} from './evaluation.ts';
import { publishPrivate, readPrivate } from './host/store.ts';
import { type MeterGrant, type MeterPlan, type MeterPorts, meter } from './meter.ts';
import type { ReadinessPorts, Work } from './readiness.ts';
import type { judgeRoutes, openRecords } from './records.ts';
import { type Candidate, candidateId } from './records.ts';
import { runWorker, type WorkerPins } from './worker.ts';

type Plan = MeterPlan & {
  use: string;
  rubric: string;
  judge: (typeof judgeRoutes)[number];
  [field: string]: unknown;
};
export type EvaluationPorts = Pick<MeterGrant, 'budget' | 'ceiling'> & {
  // Private evidence storage; only sanitized metrics and approved synthetic
  // answer indices are recoverable. The ledger independently pins their bytes.
  checkpoint: {
    save(key: string, data: unknown): Promise<void>;
    load(key: string): Promise<unknown>;
  };
  pins: WorkerPins;
  records: ReturnType<typeof openRecords>;
  plan: Plan;
  candidate: string;
  revision: string;
  expires: number;
  // Check the complete frozen job against the protected work grant, including
  // control provenance, synthetic data, selected route and approved final cases.
  approve(
    work: Work,
    plan: Plan,
    control: unknown,
    signal: AbortSignal,
    final: EvaluationPorts['final'],
  ): Promise<boolean>;
  restore(signal: AbortSignal): Promise<string | null>;
  inference: Omit<MeterPorts, 'records' | 'guard' | 'signal' | 'settled'>;
  judge: JudgePorts;
  final: {
    question: string;
    criterion: string;
    evidence: Record<string, string>;
    allowed: string[];
    contrast: string;
    expected: [string, string];
    first: 0 | 1;
  }[];
};
type Result = {
  id: string;
  receipt: string;
  proof: {
    binding: string;
    checkpoint: string;
    judgment?: { candidate: string; receipt: string; count: number };
  };
  assessment?: Assessment;
  control?: unknown;
  report: Record<string, unknown>;
};
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error('Evaluation unavailable');
}
const hash = (...v: unknown[]) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Recheck a privately authenticated receipt without replaying any work. The
 * caller supplies the original compatible grant and independently checks current
 * scope, classification and expiry. Do not treat the receipt hash as authority. */
export function currentEvaluation(
  work: Work,
  receipt: string,
  result: Result,
  ports: EvaluationPorts,
) {
  try {
    const { id, arm, use } = work;
    const { proof, report, assessment, control } = result;
    const { records, judge, plan, budget, ceiling } = ports;
    requireValid(
      result.id === id &&
        use === plan.use &&
        receipt === result.receipt &&
        receipt === hash(id, proof, report, assessment),
    );
    requireValid(
      records.current(
        id,
        'worker',
        judge.now(),
        (p) => p.issuer === proof.binding && p.reference === proof.checkpoint,
      ),
    );
    const session = meter(
      plan,
      { comparison: id, arm, budget, ceiling },
      {
        ...ports.inference,
        records,
        guard: async () => {
          throw Error('Read only');
        },
      },
    );
    requireValid(same(session.usage(), report.usage));
    const j = proof.judgment;
    if (arm === 'control') return !j && !assessment && !!control && same(control, report.control);
    requireValid(
      assessment &&
        assessment.use === use &&
        judge.now() < assessment.expires &&
        j &&
        typeof report.comparison === 'string' &&
        j.count === ports.final.length * plan.repetitions &&
        j.count > 0 &&
        j.count <= 1000,
    );
    return currentJudgment(
      {
        candidate: j.candidate,
        comparison: report.comparison,
        pinned: plan.judge,
        cases: { length: j.count },
      },
      j.receipt,
      records,
      judge,
    );
  } catch {
    return false;
  }
}

/** Run only the requested readiness arm. The owner stores the private result
 * and authenticates it again on reuse; only the receipt crosses into readiness. */
export async function evaluateWork(
  work: Work,
  ports: EvaluationPorts,
  ready: () => Promise<void>,
  signal: AbortSignal,
  cached?: unknown,
  recover = false,
): Promise<Result> {
  const { pins, records, candidate, revision, expires, inference, judge } = ports;
  const { plan, control, final, budget, ceiling } = structuredClone({
    plan: ports.plan,
    control: cached,
    final: ports.final,
    budget: ports.budget,
    ceiling: ports.ceiling,
  });
  const { id, arm, use } = work;
  requireValid(use === plan.use && ['control', 'comparison'].includes(arm));
  const needsControl = arm === 'comparison' && plan.edit !== null && plan.control !== null;
  requireValid(needsControl === (control !== undefined));
  let checkpoint: string | undefined;
  async function guard(active = signal) {
    active.throwIfAborted();
    requireValid(
      (await ports.approve(
        { id, arm, use },
        structuredClone(plan),
        structuredClone(control),
        active,
        structuredClone(final),
      )) === true,
    );
    active.throwIfAborted();
    await ready();
    active.throwIfAborted();
    requireValid(judge.now() < expires && inference.active() === true);
    if (checkpoint !== undefined) {
      requireValid(same(session.usage(), report.usage));
      requireValid(
        records.current(
          id,
          'worker',
          judge.now(),
          (proof) => proof.issuer === binding && proof.reference === checkpoint,
        ),
      );
    }
  }
  await guard();
  const answers = new Map<string, string[]>();
  const session = meter(
    plan,
    { comparison: id, arm, budget, ceiling },
    {
      ...inference,
      records,
      signal,
      guard,
      settled(request, answer) {
        const [system, user] = request.messages;
        if (
          system.content !== plan.runtime ||
          !plan.holdout.some((c) => c.question === user.content)
        )
          return;
        const list = answers.get(user.content) ?? [];
        list.push(answer);
        answers.set(user.content, list);
      },
    },
  );
  const job =
    arm === 'control'
      ? { kind: 'control' as const, plan }
      : { kind: 'compare' as const, plan, ...(needsControl ? { control } : {}) };
  const binding = hash(
    'worker-v2',
    id,
    candidate,
    revision,
    expires,
    job,
    final,
    budget,
    ceiling,
    pins.sourceDigest,
    pins.siteDigest,
  );
  let report: Record<string, unknown>;
  let indices: number[][];
  if (recover) {
    const data = structuredClone(await ports.checkpoint.load(binding)) as {
      report: Record<string, unknown>;
      indices: number[][];
    };
    checkpoint = hash(binding, data);
    ({ report, indices } = data);
    await guard();
  } else {
    report = await runWorker(
      pins,
      job,
      (request, active) => session.exchange(request, active),
      signal,
    );
    await guard();
    requireValid(same(report.usage, session.usage()));
    // Do not copy the optimizer's raw wording into the recovery record.
    delete report.variant;
    indices =
      arm === 'control'
        ? []
        : final.map((sample) => {
            const values = answers.get(sample.question);
            requireValid(values?.length === plan.repetitions);
            return values.map((value) => {
              const index = sample.allowed.indexOf(value);
              requireValid(index >= 0);
              return index;
            });
          });
    const data = { report, indices };
    const reference = hash(binding, data);
    await ports.checkpoint.save(binding, structuredClone(data));
    await guard();
    records.record(id, 'worker', { issuer: binding, reference, issued: judge.now(), expires });
    checkpoint = reference;
  }
  const usage = session.usage();
  requireValid(same(report.usage, usage));
  if (arm === 'control') {
    requireValid(report.control && typeof report.control === 'object');
    const proof = { binding, checkpoint };
    return {
      id,
      proof,
      receipt: hash(id, proof, report, undefined),
      control: report.control,
      report,
    };
  }
  requireValid(typeof report.comparison === 'string' && final.length > 0);
  const cases: JudgePlan['cases'] = [],
    expected: string[][] = [];
  for (const [i, sample] of final.entries()) {
    const observed = indices[i].map((j) => sample.allowed[j]);
    requireValid(observed?.length === plan.repetitions);
    for (const answer of observed) {
      cases.push({
        criterion: sample.criterion,
        evidence: sample.evidence,
        answers: [answer, sample.contrast],
        first: sample.first,
      });
      expected.push(sample.expected);
    }
  }
  const { generator, optimizer, rubric, limits } = plan;
  const judging: JudgePlan = {
    candidate,
    revision,
    expires,
    comparison: report.comparison,
    rubric,
    optimizer,
    generator,
    budget,
    reserve: ceiling.cost,
    cases,
    pinned: plan.judge,
    limits: {
      cost: limits.cost - usage.cost,
      calls: limits.calls - usage.calls,
      ms: limits.ms - usage.ms,
      tokens: limits.tokens - usage.tokens,
    },
    ceiling: { ms: ceiling.ms, tokens: ceiling.tokens },
  };
  const result = await judgeComparison(
    judging,
    records,
    {
      ...judge,
      async guard(p, s) {
        await judge.guard(p, s);
        await guard();
      },
    },
    signal,
  );
  requireValid(result.state === 'assessed');
  const restored = await ports.restore(signal);
  await guard();
  requireValid(currentJudgment(judging, result.receipt, records, judge));
  const assessment = assessSubmission(
    { use, edit: plan.edit, control: plan.control, judge: plan.judge, restored, expected },
    report,
    judging,
    result,
  );
  const proof = {
    binding,
    checkpoint,
    judgment: { candidate, receipt: result.receipt, count: cases.length },
  };
  return { id, proof, receipt: hash(id, proof, report, assessment), assessment, report };
}

/** Host-owned inputs only. The protected source verifies the same-attempt core,
 * existing security decision and exact Git Preview before releasing any plan. */
export type PromptWorker = {
  root: string;
  now(): number;
  prerequisites(
    subject: string,
    attempt: string,
    signal: AbortSignal,
  ): Promise<{
    core: string;
    preview: string;
    withdrawn: string[];
    deepsec: ReviewBundleV2['deepsec'];
  }>;
  resolve(work: Work, signal: AbortSignal): Promise<EvaluationPorts>;
};

/** One instance per readiness reconciliation. Restore controls only from verified
 * receipts, never from a previous in-memory run or a candidate-supplied file. */
export function promptWorker(
  candidate: Candidate,
  attempt: string,
  host: PromptWorker,
  grant: ReadinessPorts['grant'],
) {
  const subject = candidateId(candidate);
  const controls = new Map<string, unknown>();
  const file = (receipt: string) => {
    requireValid(/^[0-9a-f]{64}$/.test(receipt));
    return join(host.root, `evaluation-${receipt}.json`);
  };
  let pinned: string[] | undefined;
  async function current(signal: AbortSignal) {
    signal.throwIfAborted();
    requireValid(fingerprint(attempt));
    const { core, preview, withdrawn, deepsec } = await host.prerequisites(
      subject,
      attempt,
      signal,
    );
    signal.throwIfAborted();
    const binding = {
      version: 2 as const,
      candidate: subject,
      attempt,
      projection: candidate.projection,
      policy: candidate.policy,
      changed: true,
      withdrawn,
    };
    const now = host.now();
    requireValid(
      Number.isSafeInteger(now) &&
        Array.isArray(withdrawn) &&
        withdrawn.every(fingerprint) &&
        deepsec &&
        reviewVerdict('deepsec', deepsec, binding, now) === 0,
    );
    const refs = [core, preview, deepsec.reference];
    requireValid(
      new Set(refs).size === 3 && refs.every((ref) => fingerprint(ref) && !withdrawn.includes(ref)),
    );
    pinned ??= refs;
    requireValid(same(pinned, refs));
  }
  async function resolve(work: Work, signal: AbortSignal) {
    await current(signal);
    const ports = await host.resolve(work, signal);
    requireValid(
      ports.candidate === subject &&
        ports.revision === candidate.head &&
        ports.plan.use === work.use,
    );
    return ports;
  }
  const execute =
    (recover: boolean): ReadinessPorts['evaluate'] =>
    async (work, guard, signal) => {
      const ports = await resolve(work, signal);
      const check = async () => {
        await guard();
        await current(signal);
      };
      const control = work.arm === 'comparison' ? controls.get(work.use) : undefined;
      const result = await evaluateWork(work, ports, check, signal, control, recover);
      await check();
      const path = file(result.receipt);
      const data = JSON.stringify(result);
      try {
        publishPrivate(path, data);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      requireValid(readPrivate(path) === data);
      return result.receipt;
    };
  return {
    async grant(signal) {
      await current(signal);
      return grant(signal);
    },
    evaluate: execute(false),
    recover: execute(true),
    async valid(receipt, work, signal) {
      const ports = await resolve(work, signal);
      const result: Result = JSON.parse(readPrivate(file(receipt)));
      if (!currentEvaluation(work, receipt, result, ports)) return 'withdrawn';
      if (work.arm === 'control') controls.set(work.use, result.control);
      await current(signal);
      return 'current';
    },
  } satisfies Pick<ReadinessPorts, 'grant' | 'valid' | 'evaluate' | 'recover'>;
}
