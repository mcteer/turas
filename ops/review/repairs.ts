import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { type Candidate, candidateId, type openRecords } from './records.ts';

/** Independent host evidence, never PR text or arguments from a candidate. The
 * finding is a stable private identity across attempts, not a scan receipt. */
export type RepairAuthority = {
  repository: number;
  head: string;
  base: string;
  finding: string;
  grant: string;
  writer: 'dependabot' | 'vercel-agent' | 'coding-agent';
  actor: number;
  installation: number;
  kind: 'dependency' | 'provider' | 'private';
  verified: boolean;
  linked: boolean;
  chat: boolean;
  publication: boolean;
  safeMetadata: boolean;
  quarantined: boolean;
  exclusive: boolean;
  privateHandoff: 'operator' | { subject: string; attempt: string; reference: string };
  expires: number;
};
export type RepairProposal = Pick<
  RepairAuthority,
  'repository' | 'actor' | 'installation' | 'writer' | 'finding' | 'base' | 'head' | 'safeMetadata'
> & {
  pr: number;
  branch: string;
  diff: string;
  state: 'open';
  newBranch: boolean;
  historyIntact: boolean;
  approvedDiff: boolean;
  noDeployment: boolean;
};
type Failure = Exclude<RepairAuthority['privateHandoff'], 'operator'>;
type Assignment = Failure &
  Pick<RepairAuthority, 'head' | 'base' | 'grant' | 'finding'> & {
    policy: string;
    owners: number[];
    reviewer: number;
    limit: number;
    routine: boolean;
    failed: boolean;
  };
export type RepairStep = Readonly<
  Failure & { operation: string; actor: number; head: string } & (
      | { stage: 'route' | 'correct' }
      | { stage: 'verify'; diff: string; regression: string }
    )
>;
/** Protected host capabilities, never candidate-provided. current authenticates
 * the failed attempt, policy, remaining access and eligible assignment. Dispatch
 * must serialize with revocation and enforce isolated, no-publication work.
 * Correction readback supplies the authenticated frozen `candidate`; independent
 * verification must echo its `candidateId` as `subject` with the fresh attempt.
 * No untrusted report text or model instruction enters this channel. */
export type RoutineRepair = {
  // Optional cycle reservation for delivery work. Existing private jobs retain their original identity.
  allocation?: { binding: string; reserve(step: RepairStep): void };
  current(signal: AbortSignal): Promise<Assignment | null>;
  dispatch(step: RepairStep, signal: AbortSignal): Promise<void>;
  readback(step: RepairStep, signal: AbortSignal): Promise<Record<string, unknown> | null>;
};
type Ports = {
  routine?: RoutineRepair;
  records: ReturnType<typeof openRecords>;
  now(): number;
  current(signal: AbortSignal): Promise<RepairAuthority | null>;
  // Complete authenticated history, including closed and competing proposals.
  history(signal: AbortSignal): Promise<RepairProposal[]>;
  // Single-send capability pre-bound to the reviewed provider finding. No text,
  // Git target, private reference or generated prompt crosses this interface.
  request?(signal: AbortSignal): Promise<void>;
  // Protected adapter joins the regression receipt to a fresh aggregateReview
  // for the reviewed projection. A bot's own status is not this evidence.
  review?(signal: AbortSignal): Promise<{
    pr: number;
    head: string;
    base: string;
    regression: string;
    attempt: string;
    independent: boolean;
    ci: string;
    deepsec: string;
    prompts: string;
  }>;
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const revision = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

/** Coordinate a proposal or a private correction. Neither confers release rights. */
export async function coordinateRepair(input: RepairAuthority, host: Ports, cancel?: AbortSignal) {
  const signal = AbortSignal.any([AbortSignal.timeout(120000), ...(cancel ? [cancel] : [])]);
  const db = host.records;
  let sent = false;
  try {
    const pin = structuredClone(input);
    const { repository, head, base, finding, grant, writer, actor, installation, kind, expires } =
      pin;
    assert.deepEqual(
      Object.keys(pin).sort(),
      'repository head base finding grant writer actor installation kind verified linked chat publication safeMetadata quarantined exclusive privateHandoff expires'
        .split(' ')
        .sort(),
    );
    assert(
      repository === 1504831682 &&
        revision(head) &&
        revision(base) &&
        digest(finding) &&
        digest(grant) &&
        positive(actor) &&
        positive(installation) &&
        positive(expires),
    );
    assert(pin.verified === true && pin.exclusive === true);
    const local = writer === 'coding-agent';
    if (local) assert(kind === 'private' && pin.publication === false);
    else {
      assert(
        pin.publication === true &&
          pin.safeMetadata === true &&
          pin.linked === true &&
          pin.quarantined === true,
      );
      assert(
        (writer === 'dependabot' && kind === 'dependency') ||
          (writer === 'vercel-agent' && kind === 'provider' && pin.chat === true),
      );
    }
    const id = hash(['repair-v1', repository, head, finding]);
    const owner = hash([id, base, writer, actor, installation, kind, grant]);
    // Keep the original per-revision proposal and retry slots for replay, but
    // pin exactly one such stream across all heads and writers of this finding.
    const lineage = hash(['repair-finding-v1', repository, finding]);
    const root = hash([lineage, id, owner]);
    const live = async () => {
      const unchanged = db.fence();
      assert.deepEqual(await host.current(signal), pin);
      const now = host.now();
      signal.throwIfAborted();
      assert(
        Number.isSafeInteger(now) &&
          now >= 0 &&
          now < expires &&
          unchanged() &&
          db.available(grant) &&
          db.available(finding) &&
          db.available(id) &&
          db.available(owner) &&
          db.available(lineage) &&
          db.available(root),
      );
    };
    await live();
    const read = async () => {
      const rows = structuredClone(await host.history(signal));
      await live();
      assert(Array.isArray(rows) && rows.length <= 1);
      if (!rows.length) return null;
      const row = rows[0];
      assert(positive(row.pr) && revision(row.head) && row.head !== head && row.head !== base);
      assert(!local && row.state === 'open' && digest(row.diff) && db.available(row.diff));
      assert(
        typeof row.branch === 'string' &&
          /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,220}$/.test(row.branch) &&
          !/^(main$|ci\/|refs\/)|\.\.|\/\/|\/\.|[./]$|\.lock(\/|$)/i.test(row.branch),
      );
      const expected = {
        branch: row.branch,
        diff: row.diff,
        state: row.state,
        repository,
        actor,
        installation,
        writer,
        finding,
        base: writer === 'dependabot' ? base : head,
        head: row.head,
        pr: row.pr,
        newBranch: true,
        historyIntact: true,
        approvedDiff: true,
        noDeployment: true,
        safeMetadata: true,
      };
      assert.deepEqual(row, expected);
      const receipt = hash([id, expected]);
      assert(db.available(receipt));
      return { receipt, expected };
    };
    let proposal = await read();
    const prior = db.effect(id, 'proposal');
    if (writer === 'vercel-agent' && !prior) assert(!proposal && host.request);
    // A crash between reservation and confirmation freezes the assignment. A new
    // grant, changed owner or repeat CI attempt cannot take over an uncertain send.
    const claim = () => {
      const priorOwner = db.effect(id, 'owner');
      if (priorOwner) assert.equal(priorOwner.receipt, owner);
      if (!db.effect(lineage, 'root')) {
        db.reserve(lineage, 'root', 0);
        db.confirm(lineage, 'root', root, 0, (r) => r === root);
      }
      assert.equal(db.effect(lineage, 'root')?.receipt, root);
      if (!priorOwner) {
        db.reserve(id, 'owner', 0);
        db.confirm(id, 'owner', owner, 0, (r) => r === owner);
      }
      assert.equal(db.effect(id, 'owner')?.receipt, owner);
    };
    if (host.routine) {
      assert(local);
      return await routineRepair(pin, host.routine, db, id, owner, signal, claim, async () => {
        assert.equal(await read(), null);
      });
    }
    claim();
    if (local) return 'private';

    if (prior?.state === 'confirmed') {
      assert.equal(proposal?.receipt, prior.receipt);
    } else if (!prior) {
      if (writer === 'dependabot' && !proposal) return 'pending';
      const request = host.request;

      db.reserve(id, 'proposal', 0);
      if (writer === 'vercel-agent') {
        const unchanged = db.fence();
        await live();
        assert(unchanged());
        signal.throwIfAborted();
        sent = true;
        assert(request);
        await request.call(host, signal);
        proposal = await read();
        sent = false;
      }
    }
    if (!proposal) return 'uncertain';
    const { receipt, expected } = proposal;
    if (prior?.state !== 'confirmed') db.confirm(id, 'proposal', receipt, 0, (r) => r === receipt);
    if (!host.review) return 'proposed';
    const proof = structuredClone(await host.review(signal));
    assert.deepEqual(await read(), proposal);
    assert(
      digest(proof.regression) &&
        digest(proof.attempt) &&
        db.available(proof.regression) &&
        db.available(proof.attempt),
    );
    assert.deepEqual(proof, {
      pr: expected.pr,
      head: expected.head,
      base: expected.base,
      regression: proof.regression,
      attempt: proof.attempt,
      independent: true,
      ci: 'passed',
      deepsec: 'passed',
      prompts: 'passed',
    });
    return 'rechecked';
  } catch {
    return sent ? 'uncertain' : 'blocked';
  }
}

/** At most one correction plus one independently justified retry. Each active
 * grant can narrow that ceiling. A replay walks authenticated history from the
 * original failure; it cannot reset the budget or replace an uncertain send. */
async function routineRepair(
  pin: RepairAuthority,
  routine: RoutineRepair,
  db: Ports['records'],
  id: string,
  owner: string,
  signal: AbortSignal,
  claim: () => void,
  current: () => Promise<void>,
) {
  const assignment = structuredClone(await routine.current(signal));
  assert(assignment && pin.quarantined === true && pin.chat === false);
  const { subject, attempt, reference, reviewer, limit, policy } = assignment;
  const { head, base, grant, finding, actor } = pin;
  const job = { subject, attempt, reference };
  assert(
    [subject, attempt, reference, policy].every(digest) && positive(reviewer) && reviewer !== actor,
  );
  assert(positive(limit) && limit <= 2);
  assert.deepEqual(assignment, {
    ...job,
    head,
    base,
    grant,
    finding,
    policy,
    owners: [actor],
    reviewer,
    limit,
    routine: true,
    failed: true,
  });
  if (pin.privateHandoff !== 'operator') assert.deepEqual(pin.privateHandoff, job);
  const original = hash([
    'routine-v1',
    owner,
    subject,
    attempt,
    reference,
    policy,
    reviewer,
    limit,
  ]);
  const allocation = routine.allocation;
  if (allocation) assert(digest(allocation.binding));
  const plan = allocation ? hash(['delivery', original, allocation.binding]) : original;
  const delivery = `repair.${attempt}.${reference}`;
  const active = new Set([subject, attempt, reference, policy, plan, delivery]);
  const live = async () => {
    const unchanged = db.fence();
    assert.deepEqual(await routine.current(signal), assignment);
    await current();
    assert(unchanged() && [...active].every((ref) => db.available(ref)));
    signal.throwIfAborted();
  };
  await live();
  claim();
  if (!db.effect(id, 'routine')) {
    db.reserve(id, 'routine', 0);
    db.confirm(id, 'routine', plan, 0, (r) => r === plan);
  }
  assert.equal(db.effect(id, 'routine')?.receipt, plan);

  // Use the same private slot as runOperator; a verified prior notification
  // never triggers a second send. Corrections and reviews each own one slot.
  const send = async (
    step: RepairStep,
    slot: string,
    validate: (value: Record<string, unknown>) => void,
  ) => {
    const stream = step.stage === 'route' ? subject : id;
    active.add(step.operation);
    await live();
    const prior = db.effect(stream, slot);
    if (!prior) {
      allocation?.reserve(step);
      db.reserve(stream, slot, 0);
      try {
        await routine.dispatch(step, signal);
      } catch {
        return null;
      }
    }
    await live();
    let result: Record<string, unknown> | null;
    try {
      result = structuredClone(await routine.readback(step, signal));
    } catch {
      return null;
    }
    if (!result) return null;
    validate(result);
    const receipt =
      step.stage === 'route'
        ? slot
        : hash(
            Object.keys(result)
              .sort()
              .map((key) => [key, result[key]]),
          );
    active.add(receipt);
    await live();
    if (prior?.state === 'confirmed') assert.equal(prior.receipt, receipt);
    else db.confirm(stream, slot, receipt, 0, (r) => r === receipt);
    return result;
  };
  const notified = db.effect(subject, delivery);
  if (notified?.state === 'confirmed') assert.equal(notified.receipt, delivery);
  else {
    assert(pin.privateHandoff === 'operator');
    const operation = hash([plan, 'route']);
    const route = Object.freeze({ ...job, operation, actor, head, stage: 'route' as const });
    if (!(await send(route, delivery, (value) => assert.deepEqual(value, { operation, actor }))))
      return 'uncertain';
  }
  let source = { ...job, head };
  const heads = new Set([base, head]);
  // Bind the verified subject to the corrected revision, not the failure that
  // triggered it. The host authenticates the frozen candidate on readback.
  function correctedSubject(raw: unknown, next: string) {
    assert(raw && typeof raw === 'object');
    const candidate = raw as Candidate;
    const { pr, tree, inventory, projection, generation } = candidate;
    assert.deepEqual(candidate, {
      repository: 'mcteer/turas',
      pr,
      head: next,
      base,
      tree,
      inventory,
      projection,
      policy,
      generation,
    });
    return candidateId(candidate);
  }
  for (let round = 1; round <= limit; round++) {
    const operation = hash([plan, 'correct', round, source]);
    const correct = Object.freeze({ ...source, operation, actor, stage: 'correct' as const });
    const correction = await send(correct, `correct.${round}`, (value) => {
      const { head, diff, regression, generator, candidate } = value;
      assert(
        revision(head) &&
          !heads.has(head) &&
          digest(diff) &&
          digest(regression) &&
          !active.has(diff) &&
          !active.has(regression) &&
          regression !== diff,
      );
      assert(typeof generator === 'string' && /^[a-z0-9._/-]{1,128}$/.test(generator));
      const corrected = correctedSubject(candidate, head);
      assert(!active.has(corrected));
      assert.deepEqual(value, {
        operation,
        actor,
        head,
        candidate,
        diff,
        regression,
        generator,
        isolated: true,
        approvedDiff: true,
      });
      active.add(diff).add(regression).add(corrected);
      // Normalize nested candidate field order before sealing the receipt.
      value.candidate = corrected;
    });
    if (!correction) return 'uncertain';
    const { head: next, diff, regression, generator, candidate: corrected } = correction;
    assert(revision(next) && digest(diff) && digest(regression) && digest(corrected));
    heads.add(next);
    const check = hash([operation, 'verify', next, corrected, diff, regression, generator]);
    const verify = Object.freeze({
      ...source,
      subject: corrected,
      operation: check,
      actor: reviewer,
      head: next,
      diff,
      regression,
      stage: 'verify' as const,
    });
    const verdict = await send(verify, `verify.${round}`, (value) => {
      const { attempt, reference, judge, ci } = value;
      assert(
        digest(attempt) &&
          digest(reference) &&
          attempt !== reference &&
          !active.has(attempt) &&
          !active.has(reference),
      );
      assert(
        typeof judge === 'string' && /^[a-z0-9._/-]{1,128}$/.test(judge) && judge !== generator,
      );
      assert(ci === 'passed' || ci === 'failed');
      assert.deepEqual(value, {
        operation: check,
        actor: reviewer,
        subject: corrected,
        head: next,
        regression,
        attempt,
        reference,
        judge,
        independent: true,
        ci,
        retryable: ci === 'failed',
        deepsec: 'passed',
        prompts: 'passed',
      });
      active.add(attempt).add(reference);
    });
    if (!verdict) return 'uncertain';
    assert(digest(verdict.attempt) && digest(verdict.reference));
    if (verdict.ci === 'passed') return 'rechecked';
    source = {
      subject: corrected,
      head: next,
      attempt: verdict.attempt,
      reference: verdict.reference,
    };
  }
  return 'exhausted';
}
