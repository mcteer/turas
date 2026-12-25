/**
 * Grant admission for the protected managed host (feature 003).
 *
 * The owner-custody store holds at most one active grant. Admission binds the
 * stored request to the live clock and returns the SAME `ManagedRequest` the
 * driver was issued; a missing, expired or malformed grant yields null so the
 * run stays blocked instead of guessing. Task identity, the qualification
 * digest and ledger uniqueness are re-checked independently by
 * `runManagedTask`/`runManaged`; admission only owns store state and time.
 */
import type { ManagedRequest } from '../managed.ts';
import type { HostStore } from './store.ts';

export function admissionFor(store: HostStore, now: () => number) {
  return async (signal: AbortSignal): Promise<ManagedRequest | null> => {
    signal.throwIfAborted();
    const grant = store.loadGrant();
    if (!grant) return null;
    const { request } = grant;
    const { approved, requestedAt } = request;
    const at = now();
    if (
      !Number.isSafeInteger(at) ||
      at < 0 ||
      !Number.isSafeInteger(requestedAt) ||
      requestedAt < approved.issued ||
      requestedAt >= approved.expires ||
      at >= approved.expires
    )
      return null;
    return request;
  };
}

/** Persist one grant. The issuer owns issuance/expiry; the store only records. */
export function saveGrant(store: HostStore, request: ManagedRequest, now: () => number) {
  store.saveGrant({ version: 1, savedAt: now(), request });
}