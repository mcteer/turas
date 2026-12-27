import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fingerprint } from '../../../scripts/baseline/evidence.ts';
import type { NativeRequest } from '../managed.ts';
import type { openRecords } from '../records.ts';
import { attemptId } from '../release.ts';
import { requireNativeGrant } from './admission.ts';
import { publishPrivate, readPrivate } from './store.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const maxBytes = 8 * 1024 * 1024;
type Kind = 'repair';

/** Corrected-run output is produced by the checks, not the correction worker. */
export function readDecision(root: string, id: string, request: string, now: number) {
  assert.ok(fingerprint(id) && fingerprint(request));
  let text: string;
  try {
    text = readPrivate(join(root, `repair-${id}.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return decodeDecision(text, 'repair', id, request, now);
}

/** Decode only after authenticating custody. A transport digest is not approval. */
export function decodeDecision(text: string, kind: Kind, id: string, request: string, now: number) {
  assert.ok(Buffer.byteLength(text) <= maxBytes);
  const { body } = JSON.parse(text);
  assert.equal(text, JSON.stringify({ version: 1, kind, id, request, body }));
  const { issued, expires, purpose } = body;
  assert.ok([issued, expires, now].every(Number.isSafeInteger) && issued <= now && now < expires);
  assert.equal(purpose, 'turas-repair-receipt/v1');
  const raw = JSON.stringify(body);
  return { raw, reference: sha(raw), issued: issued as number, expires: expires as number };
}

type Capture = {
  root: string;
  grant: NativeRequest;
  records: ReturnType<typeof openRecords>;
  signal: AbortSignal;
  now(): number;
  results(): string;
};

/** Pin the latest automated results against rollback, never using the archive as
 * fallback. Every use rechecks the live source, withdrawal and grant window. */
export function captureEvidence(source: Capture) {
  const { root, records, signal } = source;
  const grant = structuredClone(source.grant);
  const request = sha(JSON.stringify(grant));
  const attempt = attemptId(grant.approved);
  const issuer = sha(`checks:${request}`);
  const slot = 'native.checks';
  function current() {
    signal.throwIfAborted();
    const now = source.now();
    requireNativeGrant(grant, now);
    const text = source.results();
    assert.ok(Buffer.byteLength(text) <= maxBytes);
    const { body } = JSON.parse(text);
    assert.equal(text, JSON.stringify({ request, body }));
    const { issued, expires } = body;
    assert.equal(body.purpose, 'turas-ci-checks/v1');
    assert.equal(body.attempt, attempt);
    assert.ok(
      [issued, expires].every(Number.isSafeInteger) &&
        issued >= grant.requestedAt &&
        issued <= now &&
        now < expires &&
        expires - issued <= 300000 &&
        expires <= grant.approved.expires,
    );
    const raw = JSON.stringify(body);
    const result = { raw, reference: sha(raw), issued, expires };
    assert.ok(
      [
        issuer,
        request,
        attempt,
        grant.challenge,
        grant.operation,
        grant.plan.reference,
        grant.approved.qualification,
        result.reference,
      ].every((ref) => records.available(ref)),
    );
    return result;
  }
  const { raw, reference, issued, expires } = current();
  const proof = { issuer, reference, issued, expires };
  const latest = () =>
    records.current(
      attempt,
      slot,
      source.now(),
      (p) =>
        p.issuer === issuer &&
        p.reference === reference &&
        p.issued === issued &&
        p.expires === expires,
    );
  if (!latest()) records.record(attempt, slot, proof);
  const path = join(root, `capture-checks-${reference}.json`);
  try {
    publishPrivate(path, raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  function read() {
    assert.ok(current().raw === raw && latest() && readPrivate(path) === raw);
    return raw;
  }
  read();
  return { read, path, request };
}
