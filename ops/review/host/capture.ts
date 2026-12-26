import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, type KeyObject, verify } from 'node:crypto';
import { join } from 'node:path';
import type { NativeRequest } from '../managed.ts';
import { attemptId } from '../release.ts';
import { requireNativeGrant } from './admission.ts';
import { publishPrivate, readPrivate } from './store.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
type Capture = {
  root: string;
  reader: string;
  role: 'review';
  grant: NativeRequest;
  publicKey: KeyObject;
  signal: AbortSignal;
  now(): number;
  available(ref: string): boolean;
};

/** One pinned, independently enrolled adapter, never a checkout command. The
 * reader retrieves current signed records from the operator's existing broker.
 * No access token, private key, approval or caller-provided URL crosses argv. */
function invoke(
  root: string,
  moduleBytes: string,
  args: string[],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--input-type=module', '-', ...args],
      {
        cwd: root,
        env: {},
        signal,
        timeout: 10000,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'buffer',
      },
      (error, stdout, stderr) => {
        if (error || stderr.length) return reject(Error('Enrolled evidence reader unavailable'));
        try {
          resolve(new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(stdout));
        } catch {
          reject(Error('Invalid evidence encoding'));
        }
      },
    );
    // Execute only the verified bytes. The child never inherits the broker's stdin.
    child.stdin?.on('error', () => reject(Error('Evidence reader input unavailable')));
    child.stdin?.end(moduleBytes);
  });
}

/** Capture is not an approval. Re-authenticate on every invocation, even after
 * restart; an identical answer may reuse its immutable archive, never vice versa.
 * The consuming staging path still verifies all underlying facts. */
export async function captureEvidence(source: Capture) {
  const { root, reader, role, publicKey, signal } = source;
  const grant = structuredClone(source.grant);
  const adapter = join(root, 'evidence-reader.mjs');
  const request = sha(JSON.stringify(grant));
  assert.equal(role, 'review');
  requireNativeGrant(grant, source.now());
  const attempt = attemptId(grant.approved);
  assert.ok(publicKey.type === 'public' && publicKey.asymmetricKeyType === 'ed25519');
  const refs = [
    reader,
    attempt,
    grant.challenge,
    grant.operation,
    grant.plan.reference,
    grant.approved.qualification,
    createHash('sha256')
      .update(publicKey.export({ format: 'der', type: 'spki' }))
      .digest('hex'),
  ];
  let issued = grant.requestedAt,
    expires = grant.approved.expires;
  function current() {
    const now = source.now();
    assert.ok(
      Number.isSafeInteger(now) &&
        grant.approved.issued <= grant.requestedAt &&
        grant.requestedAt <= now &&
        issued <= now &&
        now < expires,
    );
    const moduleBytes = readPrivate(adapter);
    assert.equal(sha(moduleBytes), reader);
    assert.ok(refs.every((ref) => source.available(ref) === true));
    return moduleBytes;
  }
  const raw = await invoke(root, current(), [role, attempt, request], signal);
  signal.throwIfAborted();
  const answer = JSON.parse(raw);
  const { body, signature } = answer;
  assert.equal(raw, JSON.stringify({ body, signature }));
  assert.ok(typeof signature === 'string' && /^[\w-]{86}$/.test(signature));
  const sig = Buffer.from(signature, 'base64url');
  assert.equal(sig.toString('base64url'), signature);
  const bytes = JSON.stringify(body);
  assert.ok(verify(null, Buffer.from(bytes), publicKey, sig));
  const ref = sha(bytes);
  refs.push(ref);
  assert.equal(body.purpose, 'turas-baseline-review/v1');
  assert.equal(body.attempt, attempt);
  issued = body.issued;
  expires = body.expires;
  assert.ok(
    Number.isSafeInteger(issued) &&
      Number.isSafeInteger(expires) &&
      grant.approved.issued <= issued &&
      expires <= grant.approved.expires &&
      expires - issued <= 300000,
  );
  current();
  const path = join(root, `capture-${role}-${ref}.json`);
  function read() {
    current();
    const value = readPrivate(path);
    assert.equal(value, raw);
    return value;
  }
  try {
    publishPrivate(path, raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  read();
  return { read, path };
}
