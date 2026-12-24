import { createHash, type KeyObject, verify } from 'node:crypto';
import { fingerprint } from '../../scripts/baseline/evidence.ts';
import type { ReviewBundleV2 } from '../../scripts/baseline/reviews.ts';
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

/** Verify Ed25519 signatures over UTF-8 JSON.stringify(body), before reading a
 * verdict. Throw for untrusted or unavailable proof. A current adverse result
 * does not depend on obtaining approval for every other use. Recompute this on
 * each protected review read; the returned reference is not itself authority. */
export function promptDecision(
  candidate: Candidate,
  attempt: string,
  a: PromptAuthority,
  decisions: readonly SignedDecision[],
): NonNullable<ReviewBundleV2['prompt']> {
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
    check(opaque(reviewer) && Array.isArray(contributors) && contributors.length > 0);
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
  check(adverse || signatures.size === uses.size);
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
  const reference = hash(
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
  check(active(reference));
  return {
    version: 2,
    candidate: subject,
    attempt,
    projection: candidate.projection,
    policy: candidate.policy,
    issuer: 'independent-review',
    status,
    issued,
    expires,
    reference,
  };
}
