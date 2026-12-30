import { createHash, type KeyObject, verify } from 'node:crypto';
import { fingerprint } from '../../scripts/baseline/evidence.ts';
import { type ReviewBundleV2, routineReference } from '../../scripts/baseline/reviews.ts';
import { compareInventory, runtimeDependencies, runtimeWording } from './inventory.ts';
import { type Candidate, candidateId } from './records.ts';

/** Protected assessment of the submitted arm, never the optimized variant.
 * Digests follow compare.py: a removal assesses empty wording, an addition
 * restores absence. `restored` comes from an independent rollback observation. */
export type Assessment = {
  use: string;
  comparison: string;
  revision: string;
  rollback: string | null;
  restored: string | null;
  eligible: boolean;
  expires: number;
};

type Rule = { use: string; scope: string; kind: 'runtime-wording' };
// Rules come from the independently approved policy, never from the proposed
// change. Changes come from authenticated inventory and assessment receipts.
type Routine = {
  policy: string;
  inventory: string;
  expires: number;
  rules: readonly Rule[];
  changes: readonly (Rule & {
    revision: string;
    rollback: string;
    comparison: string;
    generator: string;
    judge: string;
  })[];
};

/** Authenticated snapshot from the protected reviewer. The candidate supplies
 * neither the changed-use inventory, the assessment pins nor the signer key. */
export type PromptAuthority = {
  candidate: string;
  attempt: string;
  now: number;
  issued: number;
  expires: number;
  classification: string;
  changed: readonly string[];
  assessments: readonly Assessment[];
  withdrawn: readonly string[];
  reviewer: string;
  contributors: readonly string[];
  publicKey: KeyObject;
  routine?: Routine;
  snapshots?: {
    base: Parameters<typeof runtimeWording>[1];
    head: Parameters<typeof runtimeWording>[2];
    publicKey: KeyObject;
  };
};
export type SignedDecision = {
  body: Pick<Assessment, 'use' | 'comparison' | 'revision' | 'rollback'> & {
    version: 2;
    candidate: string;
    attempt: string;
    policy: string;
    classification: string;
    reviewer: string;
    approved: boolean;
    issued: number;
    expires: number;
  };
  signature: Uint8Array;
};

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const opaque = (s: string) => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(s);
const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Independent prompt evidence unavailable');
}
function exact(value: object, fields: string) {
  const keys = fields.split(' ');
  check(
    Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === keys.length,
  );
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    check(d?.enumerable && 'value' in d);
  }
}

type InventoryReview = Pick<
  PromptAuthority,
  'candidate' | 'attempt' | 'issued' | 'now' | 'expires' | 'withdrawn'
> & { snapshots: NonNullable<PromptAuthority['snapshots']> };

/** Verify Ed25519 signatures over UTF-8 JSON.stringify(body), before reading a
 * verdict. Throw for untrusted or unavailable proof. A current adverse result
 * does not depend on obtaining approval for every other use. Recompute this on
 * each protected review read; the returned reference is not itself authority. */
export function promptDecision(
  candidate: Candidate,
  attempt: string,
  a: PromptAuthority | InventoryReview,
  decisions: readonly SignedDecision[],
) {
  // Signed coverage is sufficient for an unchanged-use decision. No separate
  // change list, reviewer identity or paid evaluator participates in this path.
  if (!('classification' in a)) {
    exact(a, 'candidate attempt issued now expires withdrawn snapshots');
    check(Array.isArray(decisions) && decisions.length === 0 && time(a.expires));
    const { base, head, publicKey } = a.snapshots;
    const result = compareInventory(base, head, { ...candidate, publicKey, now: a.now });
    check(result.inventory === candidate.inventory && result.projection === candidate.projection);
    check(result.changed.length === 0);
    const signer = hash(publicKey.export({ format: 'der', type: 'spki' }));
    check(!a.withdrawn.includes(signer));
    return resolveDecision(
      candidate,
      attempt,
      {
        ...a,
        expires: Math.min(a.expires, result.expires),
        classification: hash(JSON.stringify(['signed-inventory/v2', signer, result.inventory])),
        changed: result.changed,
        assessments: [],
      },
      decisions,
    ).decision;
  }
  return resolveDecision(candidate, attempt, a, decisions).decision;
}
function resolveDecision(
  candidate: Candidate,
  attempt: string,
  a: Omit<PromptAuthority, 'reviewer' | 'contributors' | 'publicKey'> &
    Partial<Pick<PromptAuthority, 'reviewer' | 'contributors' | 'publicKey'>>,
  decisions: readonly SignedDecision[],
): {
  decision: NonNullable<ReviewBundleV2['prompt']>;
  routine?: { policy: string; evaluation: string };
} {
  const subject = candidateId(candidate);
  check(subject === a.candidate && fingerprint(attempt) && attempt === a.attempt);
  const { now, classification, changed, assessments } = a;
  let { issued, expires } = a;
  check(time(now) && time(issued) && time(expires) && issued <= now && now < expires);
  check([changed, assessments, decisions, a.withdrawn].every(Array.isArray));
  const revoked = new Set(a.withdrawn);
  check(revoked.size === a.withdrawn.length && Array.from(revoked).every(fingerprint));
  const active = (ref: string) => fingerprint(ref) && !revoked.has(ref);
  check(
    [
      subject,
      attempt,
      candidate.policy,
      candidate.projection,
      candidate.inventory,
      classification,
    ].every(active),
  );
  const uses = new Set(changed);
  check(uses.size === changed.length && Array.from(uses).every(opaque));
  const compared = new Map<string, Assessment>(),
    reports = new Set<string>();
  let adverse = false;
  for (const item of assessments) {
    exact(item, 'use comparison revision rollback restored eligible expires');
    const { use, comparison, revision, rollback, restored, eligible } = item;
    check(uses.has(use) && !compared.has(use) && !reports.has(comparison));
    check(active(comparison) && active(revision) && typeof eligible === 'boolean');
    check(
      rollback === restored &&
        (rollback === null
          ? revision !== hash('')
          : active(rollback) && rollback !== hash('') && rollback !== revision),
    );
    check(time(item.expires) && now < item.expires);
    expires = Math.min(expires, item.expires);
    compared.set(use, item);
    reports.add(comparison);
    if (!eligible) adverse = true;
  }
  const signatures = new Map<string, string>();
  let signer: string | null = null;
  if (decisions.length) {
    const { publicKey, reviewer, contributors } = a;
    check(
      publicKey &&
        typeof reviewer === 'string' &&
        opaque(reviewer) &&
        Array.isArray(contributors) &&
        contributors.length > 0,
    );
    check(
      Array.from(contributors).every(
        (id) => opaque(id) && id.toLowerCase() !== reviewer.toLowerCase(),
      ),
    );
    check(publicKey.type === 'public' && publicKey.asymmetricKeyType === 'ed25519');
    signer = hash(publicKey.export({ format: 'der', type: 'spki' }));
    check(active(signer));
    for (const envelope of decisions) {
      exact(envelope, 'body signature');
      exact(
        envelope.body,
        'version candidate attempt policy classification use comparison revision rollback reviewer approved issued expires',
      );
      const bytes = Buffer.from(JSON.stringify(envelope.body));
      check(
        envelope.signature instanceof Uint8Array &&
          envelope.signature.byteLength === 64 &&
          verify(null, bytes, publicKey, envelope.signature),
      );
      // Interpret only the authenticated bytes, not a second view of the input.
      const body: SignedDecision['body'] = JSON.parse(bytes.toString());
      const ref = hash(bytes),
        item = compared.get(body.use);
      check(item && !signatures.has(body.use) && active(ref));
      check(
        body.version === 2 &&
          body.candidate === subject &&
          body.attempt === attempt &&
          body.policy === candidate.policy &&
          body.classification === classification,
      );
      check(
        body.reviewer === reviewer &&
          typeof body.approved === 'boolean' &&
          body.comparison === item.comparison &&
          body.revision === item.revision &&
          body.rollback === item.rollback,
      );
      check(
        time(body.issued) &&
          time(body.expires) &&
          a.issued <= body.issued &&
          body.issued <= now &&
          now < body.expires,
      );
      issued = Math.max(issued, body.issued);
      expires = Math.min(expires, body.expires);
      signatures.set(body.use, ref);
      if (!body.approved) adverse = true;
    }
  }
  if (a.routine !== undefined) {
    const r = a.routine;
    check(a.snapshots);
    const { base, head, publicKey } = a.snapshots;
    const slots = runtimeWording(candidate, base, head, publicKey, now);
    check(slots.length === uses.size);
    check(active(hash(publicKey.export({ format: 'der', type: 'spki' }))));
    expires = Math.min(expires, base.coverage.expires, head.coverage.expires);
    exact(r, 'policy inventory expires rules changes');
    check(!decisions.length && uses.size > 0 && compared.size === uses.size);
    check(r.policy === candidate.policy && r.inventory === candidate.inventory);
    check(time(r.expires) && r.expires > now);
    expires = Math.min(expires, r.expires);
    check(Array.isArray(r.rules) && Array.isArray(r.changes) && r.changes.length === uses.size);
    const allowed = new Map<string, string>();
    for (const rule of r.rules) {
      exact(rule, 'use scope kind');
      check(opaque(rule.use) && !allowed.has(rule.use) && active(rule.scope));
      check(rule.kind === 'runtime-wording');
      allowed.set(rule.use, rule.scope);
    }
    const model = (id: string) =>
      typeof id === 'string' && /^[a-z0-9-]+\/[a-zA-Z0-9._-]+$/.test(id);
    for (const change of r.changes) {
      exact(change, 'use scope kind revision rollback comparison generator judge');
      const slot = slots.find((s) => s.use === change.use);
      check(
        slot &&
          slot.scope === change.scope &&
          slot.rollback === change.rollback &&
          slot.revision === change.revision,
      );
      const item = compared.get(change.use);
      check(
        item &&
          item.rollback !== null &&
          item.rollback === change.rollback &&
          item.revision === change.revision &&
          item.revision !== hash('') &&
          item.comparison === change.comparison,
      );
      check(
        change.kind === 'runtime-wording' &&
          allowed.has(change.use) &&
          allowed.get(change.use) === change.scope,
      );
      check(
        model(change.generator) &&
          model(change.judge) &&
          change.generator.split('/')[0] !== change.judge.split('/')[0],
      );
      allowed.delete(change.use);
    }
  } else check(adverse || signatures.size === uses.size);
  const status = adverse ? 'fail' : uses.size ? 'pass' : 'not-applicable';
  const evidence = Array.from(uses)
    .sort()
    .map((use) => {
      const item = compared.get(use);
      return [
        use,
        item ? [item.comparison, item.revision, item.rollback, item.eligible, item.expires] : null,
        signatures.get(use) ?? null,
      ];
    });
  let reference = hash(
    JSON.stringify([
      'prompt-v2',
      subject,
      attempt,
      classification,
      signer,
      evidence,
      status,
      issued,
      expires,
    ]),
  );
  const routine = a.routine && routineRefs(a.routine, reference);
  if (routine) {
    const { policy, evaluation } = routine;
    check(active(policy) && active(evaluation));
    reference = routineReference(subject, attempt, policy, evaluation);
  }
  check(active(reference));
  return {
    routine,
    decision: {
      version: 2,
      candidate: subject,
      attempt,
      projection: candidate.projection,
      policy: candidate.policy,
      issuer: 'independent-review',
      ...(routine ? { routine } : {}),
      status,
      issued,
      expires,
      reference,
    },
  };
}

function routineRefs(r: Routine, evaluation: string) {
  const policy = hash(
    JSON.stringify(['routine-policy-v1', r.policy, r.inventory, r.expires, r.rules, r.changes]),
  );
  return { policy, evaluation };
}

/** For the independent reader only. Recompute instead of accepting a verdict from a worker. */
export function routineEvidence(candidate: Candidate, attempt: string, a: PromptAuthority) {
  const { decision, routine } = resolveDecision(candidate, attempt, a, []);
  check(routine && decision.status === 'pass');
  const { policy, evaluation } = routine;
  return { candidate: decision.candidate, attempt, prompt: decision.reference, policy, evaluation };
}

/** Private promotion only. Read authority (including time, evaluator results and
 * verification keys) from the protected reviewer. Never accept it from a PR.
 * The caller must compare and swap the active base in the same transaction.
 * Throwing cannot activate a candidate or replace the last approved revision. */
export function activationTarget(
  activeBase: string | null,
  candidate: Candidate,
  attempt: string,
  authority: PromptAuthority,
  decisions: readonly SignedDecision[],
): string {
  check(candidate.head !== candidate.base);
  check(authority.snapshots);
  const { base, head, publicKey } = authority.snapshots;
  const diff = compareInventory(base, head, { ...candidate, publicKey, now: authority.now });
  check(diff.inventory === candidate.inventory && diff.projection === candidate.projection);
  for (const snapshot of [base, head]) {
    const dependency = runtimeDependencies(snapshot.coverage);
    for (const use of snapshot.coverage.uses) {
      if (use.parts[0].path.startsWith('agent/')) check(use.binding === dependency);
    }
  }
  const initial = !base.coverage.uses.some((u) => u.parts[0].path.startsWith('agent/'));
  check(initial ? activeBase === null : activeBase === candidate.base);
  check(head.coverage.uses.some((u) => u.parts[0].path.startsWith('agent/')));
  check(diff.changed.length > 0 && diff.changed.length === authority.changed.length);
  check(!authority.withdrawn.includes(hash(publicKey.export({ format: 'der', type: 'spki' }))));
  for (const id of diff.changed) {
    check(authority.changed.includes(id));
    const assessment = authority.assessments.find((entry) => entry.use === id);
    check(assessment?.eligible && assessment.expires > authority.now);
    // Routine wording checks bind the specific Markdown slot in runtimeWording.
    // Other releases must evaluate the whole rendered use, including dependencies.
    if (!authority.routine) {
      const use = diff.uses.find((entry) => entry.id === id);
      check(
        use &&
          assessment.revision === (use.edit ?? hash('')) &&
          assessment.rollback === use.control,
      );
    }
  }
  const decision = promptDecision(candidate, attempt, authority, decisions);
  check(decision.status === 'pass');
  return candidate.head;
}
