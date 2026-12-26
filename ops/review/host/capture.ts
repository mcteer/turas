import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { NativeRequest } from '../managed.ts';
import type { openRecords } from '../records.ts';
import { attemptId } from '../release.ts';
import { requireNativeGrant } from './admission.ts';
import { publishPrivate, readPrivate } from './store.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const maxBytes = 8 * 1024 * 1024;
type Kind = 'review' | 'repair';

function readOnly(path: string) {
  try {
    accessSync(path, constants.W_OK);
  } catch (error) {
    if (['EACCES', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
  throw Error('Decision source is writable');
}

/** Only the independently owned ledger is authoritative. Never take its path,
 * owner or contents from the checkout, a task, stdin, or a retained capture. */
export function readDecision(
  root: string,
  reviewerUid: number,
  kind: Kind,
  id: string,
  request: string,
  now: number,
) {
  assert.ok(
    Number.isSafeInteger(reviewerUid) &&
      reviewerUid > 0 &&
      reviewerUid !== process.getuid?.() &&
      reviewerUid !== process.geteuid?.(),
  );
  assert.ok(isAbsolute(root) && realpathSync(root) === root && root !== '/');
  assert.ok(kind === 'repair' || kind === 'review');
  for (const ref of [id, request]) assert.match(ref, /^[a-f0-9]{64}$/);
  // Reject substitutable parent directories, including writable ACLs.
  for (let dir = root; ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    assert.ok(stat.isDirectory() && (stat.uid === reviewerUid || (dir !== root && stat.uid === 0)));
    assert.equal(stat.mode & (dir === root ? 0o027 : 0o022), 0);
    readOnly(dir);
    if (dir === '/') break;
  }
  const path = join(root, `${kind}-${id}.json`);
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (!prior) return null;
  assert.ok(prior.isFile() && prior.uid === reviewerUid && prior.nlink === 1);
  readOnly(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    assert.ok(
      file.isFile() &&
        file.uid === reviewerUid &&
        file.ino === prior.ino &&
        file.dev === prior.dev &&
        file.nlink === 1,
    );
    assert.ok((file.mode & 0o7777) === 0o440 && file.size > 0 && file.size <= maxBytes);
    const bytes = Buffer.alloc(file.size);
    for (let pos = 0; pos < bytes.length; ) {
      const n = readSync(fd, bytes, pos, bytes.length - pos, null);
      assert.ok(n > 0);
      pos += n;
    }
    const after = lstatSync(path);
    assert.ok(
      after.dev === file.dev &&
        after.ino === file.ino &&
        after.ctimeMs === file.ctimeMs &&
        after.size === file.size,
    );
    return decodeDecision(
      new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes),
      kind,
      id,
      request,
      now,
    );
  } finally {
    closeSync(fd);
  }
}

/** Decode only after authenticating custody. A transport digest is not approval. */
export function decodeDecision(text: string, kind: Kind, id: string, request: string, now: number) {
  assert.ok(Buffer.byteLength(text) <= maxBytes);
  const { body } = JSON.parse(text);
  assert.equal(text, JSON.stringify({ version: 1, kind, id, request, body }));
  const { issued, expires, purpose } = body;
  assert.ok([issued, expires, now].every(Number.isSafeInteger) && issued <= now && now < expires);
  if (kind === 'review') {
    assert.equal(purpose, 'turas-baseline-review/v1');
    assert.ok(body.attempt === id && expires - issued <= 300000);
  } else assert.equal(purpose, 'turas-repair-receipt/v1');
  const raw = JSON.stringify(body);
  return { raw, reference: sha(raw), issued: issued as number, expires: expires as number };
}

type Capture = {
  root: string;
  decisionRoot: string;
  reviewerUid: number;
  grant: NativeRequest;
  records: ReturnType<typeof openRecords>;
  signal: AbortSignal;
  now(): number;
  readDecision?: typeof readDecision;
};

/** Record the latest independently read decision, never using the archive as
 * fallback. Every use rechecks the live source, withdrawal and grant window. */
export function captureEvidence(source: Capture) {
  const { root, decisionRoot, reviewerUid, records, signal } = source;
  const grant = structuredClone(source.grant);
  const request = sha(JSON.stringify(grant));
  const attempt = attemptId(grant.approved);
  const issuer = sha(JSON.stringify([decisionRoot, reviewerUid, request]));
  const slot = 'independent.review';
  function current() {
    signal.throwIfAborted();
    const now = source.now();
    requireNativeGrant(grant, now);
    const result = (source.readDecision ?? readDecision)(
      decisionRoot,
      reviewerUid,
      'review',
      attempt,
      request,
      now,
    );
    assert.ok(
      result && result.issued >= grant.requestedAt && result.expires <= grant.approved.expires,
    );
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
  const path = join(root, `capture-review-${reference}.json`);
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
