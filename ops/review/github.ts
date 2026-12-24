import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { type Candidate, candidateId, type openRecords, type Proof } from './records.ts';
import { type Guard, guardFor } from './release.ts';

type Target = Pick<Candidate, 'repository' | 'pr' | 'head' | 'generation'> & {
  checkId: number;
  sender: number;
  name: string;
};
type Check = Target & Guard;
type State = Guard['summary']['state'];
type Records = ReturnType<typeof openRecords>;
export type GuardPorts = {
  records: Records;
  target: Target;
  sequence: number;
  current(): Promise<Target & { sequence: number; available: boolean }>;
  decision(): Promise<{ state: State; guard: Guard; taskDigest?: string }>;
  readback(): Promise<Check | null>;
  // Protected adapter serializes against authority changes through dispatch.
  // Only a fixed App update, never a generic request or a merge capability.
  write(check: Check, sequence: number): Promise<Check>;
};
const digest = (...values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error('Guard publication unavailable');
}
function canonical(guard: Guard, state: State) {
  requireValid(['passed', 'pending', 'blocked', 'failed'].includes(state));
  for (const action of ['preview', 'merge'] as const) {
    const expected = guardFor(action, state, guard.summary.elapsed);
    if (same(guard, expected)) return expected;
  }
  throw Error('Invalid guard');
}

// This proof stream uses the protected delivery sequence as its logical clock.
// The issuer binds the original candidate and successor slot under the ledger
// lock. A crash between reservation and recording requires owner recovery:
// never manufacture a replacement slot or silently advance past an unknown write.
function latest(records: Records, stream: string) {
  let cursor: Readonly<Proof> | undefined;
  const found = records.current(stream, 'publication', Number.MAX_SAFE_INTEGER - 1, (proof) => {
    cursor = proof;
    return true;
  });
  requireValid(found || !records.effect(stream, 'after.0'));
  return cursor;
}

/** Update one approved App check at most once per delivery. All callers for
 * that check share a durable ledger, including after operator restart. */
export async function publishGuard(
  candidate: Candidate,
  p: GuardPorts,
): Promise<'blocked' | 'confirmed'> {
  try {
    const subject = candidateId(candidate);
    const { repository, pr, head, generation } = candidate;
    const { records, sequence } = p;
    const { sender, checkId } = p.target;
    const target = { repository, pr, head, generation, sender, checkId, name: 'Turas / release' };
    requireValid([sender, checkId, sequence].every((n) => Number.isSafeInteger(n) && n > 0));
    requireValid(sequence < Number.MAX_SAFE_INTEGER && same(p.target, target));
    const stream = digest('release-check', repository, checkId);
    const current = async () => {
      const live = await p.current();
      requireValid(
        same(live, { ...target, sequence, available: true }) &&
          same(p.target, target) &&
          sequence === p.sequence &&
          candidateId(candidate) === subject,
      );
    };
    const receipt = (n: number, check: Check) => digest(subject, n, check);
    const confirm = (slot: string, reference: string) =>
      records.confirm(
        stream,
        slot,
        reference,
        0,
        (ref, id, name, cost) => ref === reference && id === stream && name === slot && cost === 0,
      );
    await current();
    const prior = latest(records, stream);
    requireValid(!prior || prior.issued <= sequence);
    const observed = structuredClone(await p.readback());
    if (prior) {
      requireValid(observed);
      const { summary, status, conclusion } = observed;
      // Legacy receipts can only reconcile against the same candidate.
      const [oldSlot, oldSubject = subject] = prior.issuer.split(':');
      requireValid(
        observed.generation <= generation &&
          (observed.generation < generation || oldSubject === subject),
      );
      const original = {
        ...target,
        generation: observed.generation,
        ...canonical({ summary, status, conclusion }, summary.state),
      };
      requireValid(
        same(observed, original) && prior.reference === digest(oldSubject, prior.issued, original),
      );
      // Reconcile the actual previous effect even if eligibility has since changed.
      confirm(oldSlot, prior.reference);
    } else requireValid(observed === null);
    await current();
    const { state, guard, taskDigest } = structuredClone(await p.decision());
    const check = { ...target, ...canonical(guard, state) };
    const matches = (actual: Check) =>
      same(actual, {
        ...check,
        summary: { ...check.summary, elapsed: actual.summary.elapsed },
      });
    await current();
    requireValid(same(prior, latest(records, stream)));
    const slot = `after.${prior?.issued ?? 0}`;
    if (prior?.issued === sequence) {
      requireValid(observed && !records.effect(stream, slot));
      requireValid(matches(observed));
      return 'confirmed';
    }
    // Exactly one successor can consume this slot, including across processes.
    // Do not yield between the last authority read, reservation and dispatch.
    const reference = receipt(sequence, check);
    records.reserve(stream, slot, 0);
    records.record(stream, 'publication', {
      issuer: `${slot}:${subject}`,
      reference,
      issued: sequence,
      expires: Number.MAX_SAFE_INTEGER,
    });
    if (!same(observed, check)) {
      requireValid(same(await p.write(structuredClone(check), sequence), check));
      requireValid(same(await p.readback(), check));
      await current();
      const fresh = structuredClone(await p.decision());
      requireValid(
        fresh.taskDigest === taskDigest &&
          matches({ ...target, ...canonical(fresh.guard, fresh.state) }),
      );
    }
    await current();
    requireValid(latest(records, stream)?.reference === reference);
    confirm(slot, reference);
    return 'confirmed';
  } catch {
    return 'blocked';
  }
}
