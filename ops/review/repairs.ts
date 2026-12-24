import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { openRecords } from './records.ts';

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
type Ports = {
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
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const revision = (s: string) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const digest = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

/** Coordinate a proposal only. Even a confirmed proposal has no release rights. */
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
          db.available(owner),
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
    if (!db.effect(id, 'owner')) {
      db.reserve(id, 'owner', 0);
      db.confirm(id, 'owner', owner, 0, (r) => r === owner);
    }
    assert.equal(db.effect(id, 'owner')?.receipt, owner);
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
