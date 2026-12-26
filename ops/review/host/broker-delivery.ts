import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { NativeRequest } from '../managed.ts';
import { attemptId } from '../release.ts';
import { requireNativeGrant } from './admission.ts';
import { readPrivate, replacePrivate } from './store.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** Existing trusted broker callback, not a signer or an approval. The broker
 * serializes deliveries against grant changes and passes the current request
 * and the independent issuer's original compact output, never a candidate path. */
export function deliverEvidence(
  root: string,
  grant: NativeRequest,
  role: 'review',
  raw: string,
  now = Date.now(),
) {
  assert.equal(role, 'review');
  requireNativeGrant(grant, now);
  const { approved } = grant;
  const attempt = attemptId(approved);
  assert.ok(typeof raw === 'string' && Buffer.byteLength(raw) <= 8 * 1024 * 1024);
  const evidence = JSON.parse(raw);
  const request = digest(JSON.stringify(grant));
  const { body, signature } = evidence;
  assert.equal(raw, JSON.stringify({ body, signature }));
  assert.ok(typeof signature === 'string' && /^[\w-]{86}$/.test(signature));
  const sig = Buffer.from(signature, 'base64url');
  const pem = readPrivate(join(root, 'baseline-reviewer.pem'));
  assert.ok(pem.startsWith('-----BEGIN PUBLIC KEY-----'));
  const key = createPublicKey(pem);
  assert.ok(
    key.asymmetricKeyType === 'ed25519' &&
      sig.toString('base64url') === signature &&
      verify(null, Buffer.from(JSON.stringify(body)), key, sig),
  );
  assert.ok(body.purpose === 'turas-baseline-review/v1' && body.attempt === attempt);
  assert.ok(
    Number.isSafeInteger(body.issued) &&
      Number.isSafeInteger(body.expires) &&
      approved.issued <= body.issued &&
      body.issued <= now &&
      now < body.expires &&
      body.expires <= approved.expires &&
      body.expires - body.issued <= 300000,
  );
  const file = join(root, `broker-${role}.json`);
  const data = JSON.stringify({ version: 1, role, attempt, request, evidence });
  // The scheduler serializes delivery. For one attempt, an identical retry
  // is harmless; a different statement must be strictly newer.
  let prior: string | undefined;
  try {
    prior = readPrivate(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (prior === data) return file;
  if (prior !== undefined) {
    const previous = JSON.parse(prior);
    if (previous.attempt === attempt) {
      assert.equal(previous.request, request);
      const issued = previous.evidence.body.issued;
      assert.ok(Number.isSafeInteger(issued) && issued < body.issued);
    }
  }
  replacePrivate(file, data);
  assert.ok(readPrivate(file) === data);
  return file;
}

/** The authenticated scheduler pipes one issuer response, never a path or command.
 * Recheck the binding after EOF so a slow sender cannot outlive its grant. */
export async function receiveDelivery(
  input: Readable,
  signal: AbortSignal,
  source: {
    root: string;
    role: 'review';
    grant: NativeRequest;
    active(): boolean;
    now(): number;
  },
) {
  signal.throwIfAborted();
  assert.ok(source.active());
  const abort = () => input.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input) {
      assert.ok(Buffer.isBuffer(chunk));
      size += chunk.length;
      assert.ok(size <= 8 * 1024 * 1024);
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    const raw = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks, size),
    );
    assert.ok(source.active());
    const file = deliverEvidence(source.root, source.grant, source.role, raw, source.now());
    // A subsequent delivery (including withdrawal) invalidates this callback.
    // Never silently switch the statement during provider reads.
    const expected = JSON.stringify({
      version: 1,
      role: source.role,
      attempt: attemptId(source.grant.approved),
      request: digest(JSON.stringify(source.grant)),
      evidence: JSON.parse(raw),
    });
    return {
      read() {
        signal.throwIfAborted();
        assert.ok(source.active() && readPrivate(file) === expected);
        return raw;
      },
    };
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
