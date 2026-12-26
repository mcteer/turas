/** Installed private repair spool. No checkout, subprocess, network or signing
 * capability. Only the protected scheduler may choose the installation. */
import assert from 'node:assert/strict';
import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto';
import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { runRepair } from '../main.ts';
import { candidateId, openRecords } from '../records.ts';
import { attemptId } from '../release.ts';
import type { RepairAuthority, RepairStep, RoutineRepair } from '../repairs.ts';
import { requireNativeGrant } from './admission.ts';
import { readDecision } from './capture.ts';
import { ensureStore, publishPrivate, readPrivate } from './store.ts';

type Assignment = NonNullable<Awaited<ReturnType<RoutineRepair['current']>>>;
type Installation = { root: string; now(): number; readDecision?: typeof readDecision };
type Decision = NonNullable<ReturnType<typeof readDecision>>;
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const opaque = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

function signed(raw: string, key: KeyObject) {
  assert.ok(Buffer.byteLength(raw) <= 32768);
  const { body, signature } = JSON.parse(raw);
  assert.equal(raw, JSON.stringify({ body, signature }));
  assert.ok(typeof signature === 'string' && /^[\w-]{86}$/.test(signature));
  const bytes = Buffer.from(JSON.stringify(body));
  const sig = Buffer.from(signature, 'base64url');
  assert.equal(sig.toString('base64url'), signature);
  assert.ok(verify(null, bytes, key, sig));
  return { body, ref: sha(bytes) };
}

/** One invocation reconciles all available receipts and enqueues at most one
 * outstanding step. Consumers and assignment writers share the installation
 * lock. A crash leaves the lock closed for independent owner recovery. */
export async function runHostedRepair(
  workflow: string,
  installation: Installation,
  cancel?: AbortSignal,
) {
  try {
    assert.ok(opaque(workflow));
    const { root, now, readDecision: readVerdict = readDecision } = installation;
    const signal = AbortSignal.any([AbortSignal.timeout(120000), ...(cancel ? [cancel] : [])]);
    signal.throwIfAborted();
    const read = (name: string) => readPrivate(join(root, name));
    const config = read('installation.json');
    const { store: storeRoot, repairInbox, decisionRoot, reviewerUid } = JSON.parse(config);
    assert.ok(typeof decisionRoot === 'string' && decisionRoot.startsWith('/'));
    assert.ok(Number.isSafeInteger(reviewerUid) && reviewerUid > 0);
    assert.ok(typeof storeRoot === 'string' && storeRoot.startsWith('/'));
    const lock = join(root, 'repair.lock');
    mkdirSync(lock, { mode: 0o700 });
    try {
      // Require an enrolled store, never bootstrap a replacement or open a key.
      readPrivate(join(storeRoot, 'grant.json'));
      const store = ensureStore(storeRoot);
      const records = openRecords(store.ledgerPath, store.checkpointPath);
      const request = store.loadGrant()?.request;
      requireNativeGrant(request, now());
      const { approved, requestedAt } = request;
      const { candidate } = approved;
      assert.ok('pr' in candidate && candidate.repository === 'mcteer/turas');
      const execution = candidateId(candidate),
        attempt = attemptId(approved);
      const requestId = sha(JSON.stringify(request));
      const refs = new Set([
        workflow,
        requestId,
        request.challenge,
        request.operation,
        request.plan.reference,
        approved.qualification,
        execution,
        attempt,
      ]);
      const files = new Map<string, string>();
      const pinFile = (name: string) => {
        const raw = read(name);
        files.set(name, raw);
        return raw;
      };
      function enrolled(name: string) {
        const pem = pinFile(name);
        assert.ok(pem.startsWith('-----BEGIN PUBLIC KEY-----'));
        const key = createPublicKey(pem);
        assert.equal(key.asymmetricKeyType, 'ed25519');
        const { x } = key.export({ format: 'jwk' });
        assert.ok(x);
        assert.match(approved.ref, /^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/);
        assert.notEqual(
          approved.ref,
          `refs/heads/ci/managed/${Buffer.from(x, 'base64url').toString('hex')}`,
        );
        refs.add(sha(key.export({ format: 'der', type: 'spki' })));
        return key;
      }
      const custody = enrolled('reviewer.pem');
      const access = signed(pinFile(`repair-${workflow}.json`), custody);
      const { generation, issued, expires, pin, assignment } = access.body as {
        generation: number;
        issued: number;
        expires: number;
        pin: RepairAuthority;
        assignment: Assignment;
      };
      assert.deepEqual(access.body, {
        purpose: 'turas-repair/v1',
        workflow,
        request: requestId,
        generation,
        issued,
        expires,
        pin,
        assignment,
        history: [],
      });
      assert.ok(
        pin.writer === 'coding-agent' &&
          pin.kind === 'private' &&
          pin.publication === false &&
          pin.chat === false,
      );
      assert.ok(
        pin.head === candidate.head &&
          pin.base === candidate.base &&
          assignment.policy === candidate.policy,
      );
      // runOperator permits later review of the same execution, not a new
      // native attempt or a substitution of any other candidate field.
      assert.ok(Number.isSafeInteger(generation) && generation >= candidate.generation);
      const subject = candidateId({ ...candidate, generation });
      assert.ok(assignment.subject === subject && assignment.attempt === attempt);
      refs.add(subject);
      assert.ok(
        [approved.issued, requestedAt, issued, expires, pin.expires, approved.expires].every(
          Number.isSafeInteger,
        ),
      );
      assert.ok(
        approved.issued <= requestedAt &&
          requestedAt <= issued &&
          expires <= pin.expires &&
          pin.expires <= approved.expires,
      );
      for (const ref of [
        access.ref,
        pin.grant,
        pin.finding,
        assignment.reference,
        assignment.policy,
      ])
        refs.add(ref);
      const job = { subject, attempt, reference: assignment.reference };
      const jobBytes = JSON.stringify(job);
      const hosted = repairInbox !== undefined || workflow === sha(jobBytes);
      if (hosted) {
        assert.ok(typeof repairInbox === 'string' && repairInbox.startsWith('/'));
        assert.equal(workflow, sha(jobBytes));
        assert.deepEqual(pin.privateHandoff, job);
      }
      // Retries can consume more than one independent verdict. Pin each one
      // through the final read; a missing or changed source revokes its use.
      const decisions = new Map<string, Decision>();
      const decisionSlot = 'independent.repair';
      const decisionFile = (operation: string) => `repair-decision-${operation}.json`;
      const decisionBytes = (operation: string, raw: string) =>
        JSON.stringify({ request: requestId, operation, raw });
      function pinDecision(operation: string, decision: Decision) {
        decisions.set(operation, structuredClone(decision));
        const name = decisionFile(operation);
        const bytes = decisionBytes(operation, decision.raw);
        const prior = records.effect(operation, decisionSlot);
        // Publish before confirming. A restart may finish an interrupted pin,
        // but must never recreate a missing confirmed file or replace its bytes.
        if (!prior) {
          if (!lstatSync(join(root, name), { throwIfNoEntry: false }))
            publishPrivate(join(root, name), bytes);
          assert.equal(read(name), bytes);
          records.reserve(operation, decisionSlot, 0);
        }
        if (prior?.state !== 'confirmed')
          records.confirm(operation, decisionSlot, sha(bytes), 0, () => read(name) === bytes);
      }
      const lookup = (operation: string, time: number) =>
        readVerdict(decisionRoot, reviewerUid, 'repair', operation, requestId, time);
      function verification(operation: string) {
        const decision = lookup(operation, now());
        if (decision === null) return null;
        const { raw, reference, issued, expires } = decision;
        assert.ok(typeof raw === 'string' && Buffer.byteLength(raw) <= 32768);
        assert.equal(reference, sha(raw));
        const body = JSON.parse(raw);
        assert.equal(raw, JSON.stringify(body));
        assert.equal(body.issued, issued);
        assert.equal(body.expires, expires);
        return { body, ref: reference, decision };
      }
      let deadline = expires;
      function active() {
        signal.throwIfAborted();
        const time = now();
        assert.ok(Number.isSafeInteger(time) && issued <= time && time < deadline);
        assert.equal(read('installation.json'), config);
        if (hosted)
          assert.equal(readPrivate(join(repairInbox, `failure-${workflow}.json`)), jobBytes);
        assert.deepEqual(store.loadGrant()?.request, request);
        for (const [name, raw] of files) assert.equal(read(name), raw);
        for (const [operation, pinned] of decisions) {
          assert.deepEqual(lookup(operation, time), pinned);
          const bytes = decisionBytes(operation, pinned.raw);
          assert.equal(read(decisionFile(operation)), bytes);
          const pin = records.effect(operation, decisionSlot);
          assert.ok(
            pin?.state === 'confirmed' &&
              pin.receipt === sha(bytes) &&
              records.available(pin.receipt),
          );
        }
        for (const ref of refs) assert.ok(opaque(ref) && records.available(ref));
      }
      active();
      // As for publication, use the protected proof stream as a logical clock.
      // A newer authenticated review supersedes old authority even if its own
      // handoff is still pending. record rejects non-increasing successors.
      const kind = 'repair-generation';
      const cursor = {
        issuer: execution,
        reference: sha(JSON.stringify([kind, attempt, subject])),
        issued: generation - 1,
        expires: Number.MAX_SAFE_INTEGER,
      };
      const currentGeneration = () =>
        records.current(
          attempt,
          kind,
          cursor.expires - 1,
          (proof) =>
            proof.issued === cursor.issued &&
            proof.issuer === cursor.issuer &&
            proof.reference === cursor.reference,
        );
      if (!currentGeneration()) records.record(attempt, kind, cursor);
      assert.ok(currentGeneration());
      refs.add(cursor.reference);
      const routeName = `route-${workflow}.json`;
      function packet(step: RepairStep) {
        active();
        const { operation, stage, actor } = step;
        assert.ok(opaque(operation) && records.available(operation));
        assert.equal(actor, stage === 'verify' ? assignment.reviewer : pin.actor);
        assert.ok(Number.isSafeInteger(actor) && actor > 0);
        const binding = sha(JSON.stringify([requestId, pin.grant, step]));
        const raw = JSON.stringify({
          purpose: 'turas-repair-job/v1',
          workflow,
          stage,
          operation,
          actor,
          binding,
        });
        const name = join(
          `repair-inbox-${actor}`,
          stage === 'route' ? routeName : `${operation}.json`,
        );
        return { name, raw, receipt: `repair-receipt-${operation}.json` };
      }
      const routine: RoutineRepair = {
        async current() {
          active();
          return assignment;
        },
        async dispatch(step, abort) {
          const { name, raw, receipt } = packet(step);
          if (step.stage === 'verify') assert.equal(lookup(step.operation, now()), null);
          else assert.ok(!lstatSync(join(root, receipt), { throwIfNoEntry: false }));
          abort.throwIfAborted();
          publishPrivate(join(root, name), raw);
          assert.equal(read(name), raw);
        },
        async readback(step, abort) {
          const { name, raw, receipt } = packet(step);
          assert.equal(pinFile(name), raw);
          // Custody can attest to routing and correction only. In particular,
          // never consult a local spool receipt when a verification is absent.
          const evidence: (ReturnType<typeof signed> & { decision?: Decision }) | null =
            step.stage === 'verify'
              ? verification(step.operation)
              : lstatSync(join(root, receipt), { throwIfNoEntry: false })
                ? signed(pinFile(receipt), custody)
                : null;
          if (!evidence) return null;
          const { issued: at, expires: until, result } = evidence.body;
          assert.deepEqual(evidence.body, {
            purpose: 'turas-repair-receipt/v1',
            delivery: sha(raw),
            issued: at,
            expires: until,
            result,
          });
          assert.ok(
            Number.isSafeInteger(at) &&
              Number.isSafeInteger(until) &&
              issued <= at &&
              at <= now() &&
              until <= expires,
          );
          assert.ok(result.operation === step.operation && result.actor === step.actor);
          deadline = Math.min(deadline, until);
          refs.add(evidence.ref);
          active();
          if (evidence.decision) {
            pinDecision(step.operation, evidence.decision);
            active();
          }
          abort.throwIfAborted();
          return result;
        },
      };
      // runRepair skips the original delivery once its ledger slot is confirmed.
      // Keep the underlying authenticated spool receipt live across restarts.
      const { reference } = assignment;
      const delivered = records.effect(subject, `repair.${attempt}.${reference}`);
      if (pin.privateHandoff === 'operator' && delivered?.state === 'confirmed') {
        const { actor, head } = pin;
        assert.ok(Number.isSafeInteger(actor) && actor > 0);
        const { operation } = JSON.parse(read(join(`repair-inbox-${actor}`, routeName)));
        const prior = await routine.readback(
          { subject, attempt, reference, operation, actor, head, stage: 'route' },
          signal,
        );
        assert.deepEqual(prior, { operation, actor });
      }
      const outcome = await runRepair(
        pin,
        {
          records,
          now,
          routine,
          async current() {
            active();
            return pin;
          },
          async history() {
            active();
            return access.body.history;
          },
        },
        signal,
      );
      active();
      return outcome;
    } finally {
      rmdirSync(lock);
    }
  } catch {
    return 'blocked' as const;
  }
}

/** No root, identity, reviewer, executable, report or grant is accepted on argv. */
export async function repairCommand(argv: string[]) {
  if (argv.length !== 1 || !opaque(argv[0])) return 2;
  const root = join(userInfo().homedir, '.local/share/turas/managed-host');
  const result = await runHostedRepair(argv[0], { root, now: Date.now });
  console.log(result);
  return result === 'rechecked' ? 0 : result === 'exhausted' ? 1 : 2;
}
if (import.meta.main)
  repairCommand(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 2;
    },
  );
