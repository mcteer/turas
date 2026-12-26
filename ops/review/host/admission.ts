import assert from 'node:assert/strict';
import { checkDispatch } from '../ci.ts';
import type { NativeRequest } from '../managed.ts';
import { candidateId, preflightId } from '../records.ts';
import { attemptId } from '../release.ts';
import type { HostStore } from './store.ts';

/** The store can decode both generations. Only a current native grant may
 * authorize the reviewer; never strip legacy fields to upgrade an archive. */
export function requireNativeGrant(value: unknown, now: number): asserts value is NativeRequest {
  assert.ok(value && typeof value === 'object');
  const { approved, plan, challenge, operation, requestedAt } = value as NativeRequest;
  assert.match(challenge, /^[a-f0-9]{64}$/);
  assert.match(operation, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(plan).sort(), ['projectId', 'reference']);
  assert.match(plan.projectId, /^prj_[\w-]{1,128}$/);
  assert.match(plan.reference, /^[a-f0-9]{64}$/);
  checkDispatch(approved);
  assert.match(approved.ref, /^refs\/heads\/ci\/managed\/[a-f0-9]{64}$/);
  assert.match(approved.invocationId, /^[\w-]{1,160}$/);
  attemptId(approved);
  const { candidate } = approved;
  assert.equal(candidate.repository, 'mcteer/turas');
  if ('pr' in candidate) candidateId(candidate);
  else preflightId(candidate);
  assert.ok(
    Number.isSafeInteger(now) &&
      Number.isSafeInteger(requestedAt) &&
      approved.issued <= requestedAt &&
      requestedAt <= now &&
      now < approved.expires,
  );
}

export function admissionFor(store: HostStore, now: () => number) {
  return async (signal: AbortSignal): Promise<NativeRequest | null> => {
    signal.throwIfAborted();
    const request = store.loadGrant()?.request;
    try {
      requireNativeGrant(request, now());
      return request;
    } catch {
      return null;
    }
  };
}

/** Persist one validated grant. This does not issue a release approval. */
export function saveGrant(store: HostStore, request: unknown, now: () => number) {
  const savedAt = now();
  requireNativeGrant(request, savedAt);
  store.saveGrant({ version: 1, savedAt, request });
  return request;
}
