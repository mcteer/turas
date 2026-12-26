import { isDeepStrictEqual } from 'node:util';
import { hasSecurityFailure } from '../../scripts/baseline/reviews.ts';
import { type Bundle, type Detached, verifyBaseline } from './baseline.ts';
import { activeManagedRequest, type CiApproval, type CiPorts, inspectCi } from './ci.ts';
import { type GuardPorts, publishGuard } from './github.ts';
import { type Delivery, deliverIssue, type IssuePorts } from './issues.ts';
import { type ManagedPorts, type ManagedRequest, runManaged } from './managed.ts';
import { checkScope, publishReceipt, type StatusPorts } from './managed-status.ts';
import { type ReadinessPorts, reconcileReadiness } from './readiness.ts';
import {
  type OwnerAction,
  type Queue,
  type ReviewScope,
  type ReviewSources,
  reviewRecommendations,
} from './recommendations.ts';
import { type Budget, candidateId, preflightId } from './records.ts';
import {
  type ActionPorts,
  aggregateReview,
  attemptId,
  dispatchBinding,
  guardFor,
  type Preflight,
  type ReviewPorts,
  releaseDecision,
  type Terminal,
  terminalReference,
} from './release.ts';
import { coordinateRepair, type RepairAuthority } from './repairs.ts';

// Like managed execution, repair requests have their own authority and cannot release.
export type { RepairAuthority, RepairProposal } from './repairs.ts';
export async function runRepair(
  pin: RepairAuthority,
  host: Parameters<typeof coordinateRepair>[1],
  cancel?: AbortSignal,
) {
  const job = pin.privateHandoff;
  if (job === 'operator') return coordinateRepair(pin, host, cancel);
  if (!job || typeof job !== 'object') return 'blocked';
  const { subject, attempt, reference } = job;
  const slot = `repair.${attempt}.${reference}`;
  return coordinateRepair(
    pin,
    {
      ...host,
      async current(signal) {
        const live = await host.current(signal);
        const delivery = host.records.effect(subject, slot);
        if (
          delivery?.state !== 'confirmed' ||
          delivery.receipt !== slot ||
          ![subject, attempt, reference, slot].every((ref) => host.records.available(ref))
        )
          return null;
        return live;
      },
    },
    cancel,
  );
}

/** Separate from the short review commands: this host entry serves an already
 * reserved native attempt. It cannot dispatch a run or authorize a release. */
export async function runManagedTask(
  input: ManagedRequest,
  host: Omit<ManagedPorts, 'publish'> & Pick<CiPorts, 'get'> & { status: StatusPorts },
  cancel?: AbortSignal,
) {
  const request = structuredClone(input);
  const { approved, challenge, requestedAt } = request;
  async function live(current: AbortSignal) {
    if (
      approved.candidate.repository !== 'mcteer/turas' ||
      !isDeepStrictEqual(await host.admission(current), request)
    )
      throw Error('No active grant');
    await checkScope({ ref: approved.ref, head: approved.candidate.head }, host.status, current);
    const observed = await activeManagedRequest(approved, host, current);
    if (
      !isDeepStrictEqual(observed, { challenge, requestedAt }) ||
      !isDeepStrictEqual(await host.admission(current), request)
    )
      throw Error('Task changed');
    current.throwIfAborted();
  }
  try {
    // The driver budgets setup and cleanup. Standalone callers get the approved
    // duration plus two minutes; runManaged enforces the plan deadline itself.
    const signal = cancel ?? AbortSignal.timeout(request.plan.timeout + 120_000);
    await live(signal);
    return await runManaged(
      request,
      {
        ...host,
        async publish(pin, digest, status, current) {
          const unchanged = host.records.fence();
          await live(current);
          await publishReceipt(pin, digest, status, current, {
            ...host.status,
            post(head, body, signal) {
              signal.throwIfAborted();
              const at = host.now();
              if (
                !unchanged() ||
                !Number.isSafeInteger(at) ||
                at < pin.resultAt ||
                at >= approved.expires
              )
                throw Error('Publication withdrawn');
              return host.status.post(head, body, signal);
            },
          });
        },
      },
      signal,
    );
  } catch {
    return { state: 'blocked' } as const;
  }
}

// Only the protected installation supplies adapters. In particular, neither a
// candidate path nor a provider event selects a module or a verification scope.
export type OperatorPorts = Omit<ActionPorts, 'aggregate' | 'verifyBaseline' | 'now'> & {
  ci: CiPorts;
  review: ReviewPorts['review'];
  baseline(subject: string, signal: AbortSignal): Promise<{ bundle: Bundle; detached: Detached }>;
};

type WakePorts = Omit<ReadinessPorts, 'now'> & {
  // Host-owned schedule and provider backoff, never a timestamp from a webhook.
  wake(signal: AbortSignal): Promise<{
    candidateId: string;
    active: boolean;
    enabled: boolean;
    lastChecked: number;
    retryAfter: number;
  }>;
};

/** Review can finish independently of an action. Publishing and recovering a
 * check use the same current-decision path, never a saved passing result. */
export function operator(
  approved: CiApproval,
  ports: OperatorPorts,
  generation = approved.candidate.generation,
) {
  const pin = structuredClone(approved);
  // Readiness can advance independently. inspectCi still requires the original
  // execution and a current observation matching this new decision identity.
  const candidate = { ...pin.candidate, generation };
  const now = () => ports.ci.now();
  const review = () =>
    aggregateReview(candidate, {
      now,
      review: (subject, signal) => ports.review(subject, signal),
      execution: () => inspectCi(pin, ports.ci),
    });
  const decide = (action: 'preview' | 'merge') =>
    releaseDecision(action, candidate, {
      ...ports,
      now,
      aggregate: review,
      async verifyBaseline(subject, signal) {
        const { bundle, detached } = await ports.baseline(subject, signal);
        return verifyBaseline(bundle, detached, signal);
      },
    });
  return {
    review,
    decide,
    async readiness(
      reason: 'tick' | 'operator' | 'check',
      records: GuardPorts['records'],
      p: WakePorts,
      external?: AbortSignal,
    ) {
      const id = candidateId(candidate);
      const stopped = (state: 'blocked' | 'idle') => ({
        state,
        candidateId: id,
        receipts: [] as string[],
      });
      const timeout = AbortSignal.timeout(120000);
      const signal = external ? AbortSignal.any([external, timeout]) : timeout;
      const admitted = async () => {
        signal.throwIfAborted();
        const wake = await p.wake(signal);
        signal.throwIfAborted();
        const at = now();
        if (
          !['tick', 'operator', 'check'].includes(reason) ||
          wake.candidateId !== id ||
          typeof wake.active !== 'boolean' ||
          typeof wake.enabled !== 'boolean' ||
          ![at, wake.lastChecked, wake.retryAfter].every(
            (n) => Number.isSafeInteger(n) && n >= 0,
          ) ||
          wake.lastChecked > at
        )
          throw Error('Unavailable schedule');
        return (
          wake.active &&
          at >= wake.retryAfter &&
          (reason !== 'tick' ||
            (wake.enabled && (wake.lastChecked === 0 || at - wake.lastChecked >= 900000)))
        );
      };
      try {
        if (!(await admitted())) return stopped('idle');
        // Check the protected wake again during timeline revalidation. A disabled
        // schedule must also stop a tick that is already running.
        return await reconcileReadiness(
          candidate,
          records,
          {
            ...p,
            now,
            async current(readSignal) {
              if (!(await admitted())) throw Error('Inactive review');
              return p.current(readSignal);
            },
          },
          signal,
        );
      } catch {
        return stopped('blocked');
      }
    },
    publish(
      action: 'preview' | 'merge',
      writer: Omit<GuardPorts, 'decision'>,
      adverse?: 'failed' | 'blocked',
    ) {
      const signal = AbortSignal.timeout(120000);
      return publishGuard(candidate, {
        ...writer,
        async current() {
          const live = await ports.read(signal);
          const target = await writer.current();
          signal.throwIfAborted();
          if (
            !isDeepStrictEqual(live.candidate, candidate) ||
            live.attempt !== attemptId(pin) ||
            target.sender !== live.expectedSender ||
            live.sender !== live.expectedSender ||
            live.operatorAvailable !== true
          )
            throw Error('unavailable check writer');
          return target;
        },
        decision: async () =>
          adverse ? { state: adverse, guard: guardFor(action, adverse, 0) } : decide(action),
      });
    },
  };
}

type Trigger = 'check' | 'feedback' | 'weekly' | 'owner';
type AdvisoryReport = ReturnType<typeof reviewRecommendations>;
export type AdvisoryState = {
  queue: Queue;
  lastSweep: number;
  pending: string[];
  outbox?: Pick<AdvisoryReport, 'notices' | 'requests' | 'routes' | 'escalations'>[];
  delivery?: Record<string, Delivery>;
};
type AdvisoryPorts = ReviewSources & {
  now(): number;
  enabled(): boolean;
  scope(): Omit<ReviewScope, 'now'> | null;
  // Serialize and commit the queue and notification intents together. The
  // protected store is partitioned by the authenticated owner and revision.
  transaction<T>(apply: (state: AdvisoryState) => T): Promise<T>;
  delivery: IssuePorts;
};
/** No release, inference or instruction-write capabilities. A missed tick
 * replays only approved findings; unresolved issue writes survive a restart. */
export async function catchUp(reason: Trigger, p: AdvisoryPorts, action?: OwnerAction) {
  const empty = { visible: 0, notices: 0, escalations: 0, routes: 0 };
  try {
    const scope = structuredClone(p.scope());
    if (
      !scope ||
      !['check', 'feedback', 'weekly', 'owner'].includes(reason) ||
      (reason === 'owner') !== (action !== undefined)
    )
      throw Error();
    const admitted = () => {
      if (!isDeepStrictEqual(p.scope(), scope) || (reason === 'weekly' && p.enabled() !== true))
        throw Error();
    };
    if (reason === 'weekly' && p.enabled() !== true) return { state: 'idle', ...empty };
    const authorized = (ref: string) => p.authorized(ref) === true;
    function prune(state: AdvisoryState, keep: (id: string) => boolean) {
      state.outbox = state.outbox
        ?.map((e) => ({
          notices: e.notices.filter(keep),
          escalations: e.escalations.filter(authorized),
          requests: e.requests.filter(authorized),
          routes: e.routes.filter((r) => authorized(r.ref)),
        }))
        .filter((e) => Object.values(e).some((list) => list.length));
    }
    const result = await p.transaction((s) => {
      admitted();
      const now = p.now();
      if (
        !Number.isSafeInteger(now) ||
        !Number.isSafeInteger(s.lastSweep) ||
        s.lastSweep < 0 ||
        now < s.lastSweep
      )
        throw Error();
      if (reason === 'weekly' && s.lastSweep !== 0 && now - s.lastSweep < 604800000) return null;
      const report = reviewRecommendations(
        { ...scope, now },
        s.queue,
        {
          authorized: (r) => p.authorized(r),
          outcome: (r) => p.outcome(r),
          findings: () =>
            reason === 'owner'
              ? []
              : p
                  .findings()
                  .filter(
                    (f) =>
                      reason === 'weekly' ||
                      (reason === 'feedback'
                        ? f.source === 'feedback'
                        : f.source === 'check' || f.source === 'review'),
                  ),
        },
        action,
      );
      const { items, ...events } = report;
      const open = new Set(
        items.filter((i) => !i.sensitive && i.status === 'open').map((i) => i.id),
      );
      // Revoke undelivered views without deleting the restricted audit record.
      prune(s, (id) => open.has(id) && !events.notices.includes(id));
      if (Object.values(events).some((list) => list.length)) {
        s.outbox ??= [];
        s.outbox.push(events);
      }
      s.pending = [...new Set([...s.pending, ...events.notices])];
      if (reason === 'weekly') s.lastSweep = now;
      admitted();
      return { report, pending: [...s.pending] };
    });
    if (!result) return { state: 'idle', ...empty };
    const { report, pending } = result;
    for (const id of pending) {
      const item = report.items.find((i) => i.id === id);
      if (!item || item.sensitive) continue;
      const current = async (subject: string) => {
        const row = await p.delivery.current(subject);
        admitted();
        if (
          !item.evidence.every((r) => p.authorized(r) === true) ||
          row.status !== item.status ||
          row.version !== item.version ||
          row.material !== item.material
        )
          throw Error();
        return row;
      };
      const response = await deliverIssue(id, { ...p.delivery, current });
      await p.transaction((s) => {
        admitted();
        const latest = s.queue.items.find((i) => i.id === id);
        if (latest?.version !== item.version) return;
        s.delivery ??= {};
        s.delivery[id] = response;
        if (response.state === 'linked') s.pending = s.pending.filter((key) => key !== id);
      });
    }
    // Provider reads can outlive authorization. Invalidate the queued view
    // and all aggregate counts rather than exposing a partially stale report.
    const denied = new Set(
      report.items.filter((item) => !item.evidence.every(authorized)).map((item) => item.id),
    );
    if (
      denied.size ||
      !report.escalations.every(authorized) ||
      !report.requests.every(authorized) ||
      !report.routes.every((r) => authorized(r.ref))
    ) {
      await p.transaction((s) => {
        admitted();
        prune(s, (id) => !denied.has(id));
      });
      return { state: 'blocked', ...empty };
    }
    admitted();
    return {
      state: 'reviewed',
      visible: report.items.length,
      notices: report.notices.length,
      escalations: report.escalations.length,
      routes: report.routes.length,
    };
  } catch {
    return { state: 'blocked', ...empty };
  }
}

type Permit = {
  teamId: string;
  execution: string;
  subject: string;
  operation: string;
  budget: Budget;
  maximum: number;
  expires: number;
};
type RepairJob = Readonly<{ subject: string; attempt: string; reference: string }>;
export type HostPorts = {
  approved: CiApproval;
  generation: number;
  ports: OperatorPorts;
  permit: Permit;
  records: GuardPorts['records'];
  writer: Omit<GuardPorts, 'decision' | 'records'>;
  // Independent authenticated reads. The publisher alone can start CI and
  // must consume the approved operation exactly once before dispatch.
  authority(signal: AbortSignal): Promise<Permit & { active: boolean; scheduled?: boolean }>;
  recovery?(signal: AbortSignal): Promise<{
    operation: string;
    execution: string;
    teamId: string;
    expires: number;
    cancel: boolean;
    // Independently authenticated provider attempt for a pre-PR dispatch.
    attempt?: string;
  }>;
  // The host authenticates both the terminal result and shutdown for this exact attempt.
  terminal(operation: string, signal: AbortSignal): Promise<Terminal | null>;
  cancel(operation: string, signal: AbortSignal): Promise<void>;
  // The protected host owns assignment and access checks. No finding text,
  // executable instructions, push credential or destination comes from CI.
  repair?(job: RepairJob, signal: AbortSignal): Promise<void>;
  repairReadback?(job: RepairJob, signal: AbortSignal): Promise<RepairJob | null>;
  schedule?: {
    // Synchronous host revocation check inside a queue transaction or write lock.
    current(subject: string, reason: 'tick' | 'check' | 'ready'): boolean;
    readiness: WakePorts;
    advisory: AdvisoryPorts;
    record(subject: string, at: number, complete: boolean): Promise<void>;
  };
};

type BeforePush = Pick<HostPorts, 'permit' | 'records' | 'authority' | 'recovery'> &
  Partial<Pick<HostPorts, 'terminal' | 'cancel'>> & {
    preflight: Preflight;
    now(): number;
  };
function hasInvocation(pin: Preflight | CiApproval): pin is CiApproval {
  return 'invocationId' in pin && typeof pin.invocationId === 'string' && 'pr' in pin.candidate;
}
type Command = 'reserve' | 'cancel' | 'recover' | 'review' | 'guard' | 'tick' | 'check' | 'ready';
/** Single invocation by the independently installed host. No adapter paths,
 * credentials, release commands or provider payloads come from argv. */
export async function runOperator(
  command: Command,
  h: HostPorts | BeforePush,
  external?: AbortSignal,
) {
  const action = command === 'guard' ? 'merge' : 'preview';
  const start = performance.now();
  const report = (state: Parameters<typeof guardFor>[1]) =>
    guardFor(action, state, Math.floor(performance.now() - start)).summary;
  try {
    const timeout = AbortSignal.timeout(120000);
    const signal = external ? AbortSignal.any([external, timeout]) : timeout;
    const { records } = h;
    const permit = structuredClone(h.permit);
    const { operation, execution, subject, maximum, budget } = permit;
    const slot = 'native';
    const before = 'preflight' in h;
    const pin = structuredClone(before ? h.preflight : h.approved);
    const clock = () => (before ? h.now() : h.ports.ci.now());
    if (
      typeof operation !== 'string' ||
      !/^[a-f0-9]{64}$/.test(operation) ||
      !Number.isSafeInteger(maximum) ||
      maximum <= 0 ||
      permit.teamId !== pin.teamId
    )
      return report('blocked');
    if (before) {
      if (
        (command !== 'reserve' &&
          (!(command === 'recover' || command === 'cancel') || !h.recovery)) ||
        'invocationId' in pin ||
        execution !== preflightId(pin.candidate) ||
        subject !== execution
      )
        return report('blocked');
    } else if (
      !hasInvocation(pin) ||
      candidateId(pin.candidate) !== execution ||
      candidateId({ ...pin.candidate, generation: h.generation }) !== subject ||
      h.generation < pin.candidate.generation
    )
      return report('blocked');
    const direct = dispatchBinding(pin, execution);
    let recoveryAttempt: string | null | undefined;
    const authorize = async () => {
      signal.throwIfAborted();
      if ((command === 'recover' || command === 'cancel') && h.recovery) {
        const grant = await h.recovery(signal);
        signal.throwIfAborted();
        const now = clock();
        if (recoveryAttempt === undefined) recoveryAttempt = grant.attempt ?? null;
        if (
          (grant.attempt ?? null) !== recoveryAttempt ||
          (recoveryAttempt !== null && hasInvocation(pin) && recoveryAttempt !== attemptId(pin)) ||
          grant.operation !== operation ||
          grant.execution !== execution ||
          grant.teamId !== pin.teamId ||
          !Number.isSafeInteger(now) ||
          now < 0 ||
          !Number.isSafeInteger(grant.expires) ||
          now >= grant.expires ||
          (command === 'cancel' && grant.cancel !== true)
        )
          throw Error('Recovery unavailable');
        return false;
      }
      const { active, scheduled, ...live } = await h.authority(signal);
      const now = clock();
      signal.throwIfAborted();
      if (
        active !== true ||
        !isDeepStrictEqual(live, permit) ||
        !isDeepStrictEqual(h.permit, permit) ||
        !records.available(operation) ||
        !Number.isSafeInteger(now) ||
        now < 0 ||
        !Number.isSafeInteger(permit.expires) ||
        now >= permit.expires
      )
        throw Error('Operator unavailable');
      return scheduled === true;
    };
    const scheduled = await authorize();
    if (command === 'reserve') {
      const now = clock();
      if (!Number.isSafeInteger(now) || now < pin.issued || now >= pin.expires)
        return report('blocked');
      records.reserveNative(operation, direct, maximum, budget);
      return report('pending');
    }
    if (command === 'tick' || command === 'check' || command === 'ready') {
      if (before || !hasInvocation(pin)) return report('blocked');
      const { ports, generation } = h;
      const service = operator(pin, ports, generation);
      if (command === 'tick' && !scheduled) return report('pending');
      const schedule = h.schedule;
      if (!schedule) return report('blocked');
      const active = () =>
        !signal.aborted &&
        records.available(operation) &&
        schedule.current(subject, command) === true;
      const current = async () => {
        if ((!(await authorize()) && command === 'tick') || !active())
          throw Error('Schedule disabled');
      };
      const at = ports.ci.now();
      await schedule.record(subject, at, false);
      await current();
      const { readiness, advisory } = schedule;
      const ready = await service.readiness(
        command === 'ready' ? 'operator' : command,
        records,
        {
          ...readiness,
          wake: async (s) => {
            const wake = await readiness.wake(s);
            await current();
            return wake;
          },
        },
        signal,
      );
      await current();
      const queue =
        command === 'ready'
          ? null
          : await catchUp(command === 'tick' ? 'weekly' : 'check', {
              ...advisory,
              scope: () => (active() ? advisory.scope() : null),
              delivery: {
                ...advisory.delivery,
                approved: (id, fields) => active() && advisory.delivery.approved(id, fields),
              },
            });
      await current();
      if (ready.state === 'blocked' || queue?.state === 'blocked') return report('blocked');
      await schedule.record(subject, at, true);
      return report('pending');
    }
    if (!['review', 'guard', 'recover', 'cancel'].includes(command)) return report('blocked');
    const effect = records.effect(operation, slot);
    if (
      !effect?.binding ||
      effect.reserved !== maximum ||
      !isDeepStrictEqual(effect.budget, budget)
    )
      return report('blocked');
    const binding = effect.binding;
    if (binding !== direct) {
      if (before || !hasInvocation(pin)) return report('blocked');
      const {
        invocationId: _,
        candidate: { pr: __, ...candidate },
        ...controls
      } = pin;
      if (effect.binding !== dispatchBinding({ ...controls, candidate }, preflightId(candidate)))
        return report('blocked');
    }
    // Billing is independent of the CI verdict. A missing receipt must not
    // delay an authenticated negative result or free an uncertain reservation.
    const settle = async () => {
      if (!h.terminal) return null;
      const row = structuredClone(await h.terminal(operation, signal));
      await authorize();
      if (!row) {
        if (command === 'cancel' && h.cancel && effect.state === 'uncertain') {
          records.reserve(operation, 'cancel', 0);
          await authorize();
          if (records.effect(operation, slot)?.state === 'uncertain')
            await h.cancel(operation, signal);
        }
        return null;
      }
      const reference = terminalReference(
        row,
        hasInvocation(pin) ? pin : null,
        operation,
        execution,
        budget.unit === 'attempts' ? null : maximum,
        recoveryAttempt ?? undefined,
      );
      const current = async () => {
        await authorize();
        if (
          !records.available(row.receipt) ||
          !records.available(reference) ||
          (row.cost === null && !records.available(row.shutdown))
        )
          throw Error('Withdrawn terminal evidence');
      };
      await current();
      records.settleNative(operation, binding, row.receipt, row.cost, reference, row.shutdown);
      if (records.effect(operation, 'cancel'))
        records.confirm(
          operation,
          'cancel',
          `terminal.${reference}`,
          0,
          (ref) => ref === `terminal.${reference}`,
        );
      return { row, current };
    };
    // A confirmed failure is actionable independently of build completion or
    // billing. The normal recovery command still reconciles the native charge.
    if (!before && hasInvocation(pin) && (command === 'review' || command === 'guard')) {
      const candidate = { ...pin.candidate, generation: h.generation };
      const attempt = attemptId(pin);
      const finding = async () => {
        const snapshot = structuredClone(await h.ports.review(subject, signal));
        const live = await h.ports.read(signal);
        await authorize();
        const { approval, bundle, run } = snapshot;
        if (
          !isDeepStrictEqual(live.candidate, candidate) ||
          live.attempt !== attempt ||
          live.operatorAvailable !== true ||
          attemptId(run) !== attempt ||
          approval.attempt !== attempt ||
          approval.candidate !== subject ||
          approval.projection !== candidate.projection ||
          approval.policy !== candidate.policy ||
          approval.controls !== pin.controls ||
          approval.input !== live.input ||
          approval.approvedDigest !== live.reference ||
          !bundle.deepsec ||
          !records.available(bundle.deepsec.reference) ||
          !hasSecurityFailure(bundle, approval, clock())
        )
          return null;
        return bundle.deepsec.reference;
      };
      const reference = await finding().catch(() => null);
      if (reference && (await finding().catch(() => null)) === reference) {
        const service = operator(pin, h.ports, h.generation);
        const slot = `repair.${attempt}.${reference}`;
        const job = Object.freeze({ subject, attempt, reference });
        const stillCurrent = async () => {
          if ((await finding()) !== reference) throw Error('Review no longer current');
        };
        try {
          const prior = records.effect(subject, slot);
          if (!prior && h.repair) {
            await stillCurrent();
            records.reserve(subject, slot, 0);
            await h.repair(job, signal);
          } else if (prior?.state === 'uncertain' && h.repairReadback) {
            const observed = await h.repairReadback(job, signal);
            if (!isDeepStrictEqual(observed, job)) throw Error('Delivery unconfirmed');
          } else if (prior?.state !== 'confirmed') {
            throw Error('Repair adapter unavailable');
          }
          if (prior?.state !== 'confirmed') {
            await stillCurrent();
            const receipt = `repair.${attempt}.${reference}`;
            records.confirm(subject, slot, receipt, 0, (ref) => ref === receipt);
          }
        } catch {
          // No new dispatch after an uncertain send. Read back on the next event.
        }
        await service.publish(
          action,
          {
            ...h.writer,
            records,
            async current() {
              const target = await h.writer.current();
              await stillCurrent();
              return target;
            },
            // publishGuard rechecks current immediately before reservation.
            // Dispatch synchronously into the host’s serialized writer.
            write: (check, sequence) => h.writer.write(check, sequence),
          },
          'failed',
        );
        await settle().catch(() => null);
        await stillCurrent();
        return report('failed');
      }
    }
    const settled = await settle();
    if (!settled) return report('blocked');
    const { row, current } = settled;
    const adverse =
      row.state === 'failed'
        ? 'failed'
        : row.state === 'cancelled' || records.effect(operation, 'cancel')
          ? 'blocked'
          : undefined;
    if (command !== 'review' && command !== 'guard') return report(adverse ?? 'pending');
    if (before || !hasInvocation(pin)) return report('blocked');
    const service = operator(pin, h.ports, h.generation);
    const writer = h.writer;
    const published = await service.publish(
      action,
      {
        ...writer,
        records,
        async current() {
          const target = await writer.current();
          await current();
          return target;
        },
        write: (check, sequence) => writer.write(check, sequence),
      },
      adverse,
    );
    if (adverse) return report(adverse);
    if (published !== 'confirmed') return report('blocked');
    const result = await service.decide(action);
    await current();
    return report(result.state);
  } catch {
    return report('blocked');
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== '--rehearse')
      throw Error('unsupported command');
    const { rehearse } = await import('./tests/rehearsal.ts');
    console.log(JSON.stringify(await rehearse(operator)));
  } catch {
    console.log(JSON.stringify({ state: 'blocked', owner: 'operator', next: 'Restore evidence' }));
    process.exitCode = 2;
  }
}
