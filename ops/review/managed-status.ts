import assert from 'node:assert/strict';
import { createPublicKey, type KeyObject, sign } from 'node:crypto';
import type { Handoff } from '../../scripts/baseline/ci-request.ts';
import { responseBytes, verifyResponse } from '../../scripts/baseline/ci-request.ts';
import { type ManagedPin, type ManagedReceipt, managedReceiptDigest, verifyManaged } from './ci.ts';
import type { openRecords } from './records.ts';
import { attemptId } from './release.ts';

export type StatusBody = {
  context: string;
  description: string;
  state: 'success' | 'failure' | 'error';
};
/** Protected installation only. Reads must authenticate repository 1504831682,
 * return the complete unfiltered status page and reject pagination. The writer
 * must be single-send, independently authorized, and never follow redirects. */
export type StatusPorts = {
  key: KeyObject;
  scope(ref: string, signal: AbortSignal): Promise<unknown>;
  // Resolve the live task, exclusive writer, current reservation and retired guest anew.
  authorize(pin: ManagedPin, signal: AbortSignal): Promise<unknown>;
  read(head: string, signal: AbortSignal): Promise<Record<string, unknown>[]>;
  post(head: string, body: StatusBody, signal: AbortSignal): Promise<void>;
};
/** Called only within runManaged's durable publication fence. A lost write
 * acknowledgement permits readback, not another POST or a new reservation. */
export async function publishReceipt(
  input: ManagedPin,
  digest: string,
  status: 0 | 1 | 2,
  signal: AbortSignal,
  ports: StatusPorts,
) {
  const pin = structuredClone(input);
  const context = `turas/handoff/${pin.challenge}`;
  const message = responseBytes(pin, status, digest);
  const { key } = ports;
  assert.ok(key.type === 'private' && key.asymmetricKeyType === 'ed25519');
  const { x } = createPublicKey(key).export({ format: 'jwk' });
  assert.ok(x);
  assert.equal(pin.ref, `refs/heads/ci/managed/${Buffer.from(x, 'base64url').toString('hex')}`);
  async function current() {
    signal.throwIfAborted();
    const checked = verifyManaged(await ports.authorize(structuredClone(pin), signal), pin);
    assert.ok(checked.digest === digest && checked.status === status);
    await checkScope(pin, ports, signal);
    signal.throwIfAborted();
  }
  async function acknowledged() {
    const result = await readStatus(pin, ports, signal);
    if (!result) return false;
    assert.ok(result.digest === digest && result.exit === status);
    return true;
  }
  await current();
  if (await acknowledged()) return;
  await current();
  const signature = sign(null, message, key).toString('base64url');
  const body: StatusBody = {
    context,
    state: status === 0 ? 'success' : status === 1 ? 'failure' : 'error',
    description: `v1:${Buffer.from(digest, 'hex').toString('base64url')}:${signature}`,
  };
  try {
    await ports.post(pin.head, body, signal);
  } catch {
    signal.throwIfAborted();
  }
  assert.ok(await acknowledged());
}

// Treat GitHub discovery as routing only. Require an independent authenticated
// ref and exclusive writer observation, even if the response signature is valid.
type StatusReader = Pick<StatusPorts, 'read' | 'scope'>;
export async function checkScope(
  pin: Pick<Handoff, 'ref' | 'head'>,
  ports: StatusReader,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  assert.deepEqual(await ports.scope(pin.ref, signal), {
    repositoryId: 1504831682,
    ref: pin.ref,
    head: pin.head,
    writer: 14141920,
    exclusive: true,
  });
  signal.throwIfAborted();
}
async function readStatus(pin: Handoff, ports: StatusReader, signal: AbortSignal) {
  const rows = await ports.read(pin.head, signal);
  signal.throwIfAborted();
  assert.ok(Array.isArray(rows) && rows.length < 100);
  const matches = rows.filter((row) => {
    assert.equal(typeof row.context, 'string');
    return String(row.context).toLowerCase() === `turas/handoff/${pin.challenge}`;
  });
  if (!matches.length) return null;
  assert.equal(matches.length, 1);
  return verifyResponse(pin, matches[0]);
}
/** Build the boundary publication field from live status and durable controller
 * confirmation. A native success after an uncertain write is not sufficient. */
export async function confirmedPublication(
  input: unknown,
  records: ReturnType<typeof openRecords>,
  ports: StatusReader,
  signal: AbortSignal,
) {
  const receipt = structuredClone(input) as ManagedReceipt;
  const run = attemptId(receipt),
    digest = managedReceiptDigest(receipt);
  const { challenge, ref, head, projection, summary } = receipt;
  const unchanged = records.fence();
  const effect = records.effect(run, 'managed');
  assert.ok(effect?.state === 'confirmed' && effect.receipt === digest);
  const result = await readStatus({ challenge, ref, head, projection }, ports, signal);
  assert.ok(
    result &&
      result.digest === digest &&
      result.exit === ('failure' in summary ? summary.failure.status : 0),
  );
  await checkScope(receipt, ports, signal);
  assert.ok([run, challenge, digest].every((value) => records.available(value)) && unchanged());
  return { attemptId: run, challenge, digest, statusId: result.id, state: 'confirmed' as const };
}
