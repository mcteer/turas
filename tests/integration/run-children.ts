import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { coordinate, type Order } from '../../src/server/run-children.ts';

export async function inspectChildren() {
  const root = randomUUID(),
    subject = randomUUID(),
    revision = randomUUID();
  const grant = {
    root,
    actor: randomUUID(),
    workspace: randomUUID(),
    generation: 1,
    subject,
    revision,
    purpose: 'fixture' as const,
    audience: 'internal' as const,
    expires: 100,
  };
  const base: Order = {
    ...grant,
    owner: 'customer-recon',
    intent: 'inspect',
    tools: ['read'],
    output: 'coverage',
    attempts: 1,
  };
  const other: Order = { ...base, owner: 'product-capabilities' };
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let current = true;
  const dispatch = coordinate(
    grant,
    () => 10,
    () => current,
    async (work) => {
      calls++;
      await gate.promise;
      return {
        owner: work.owner,
        revision: work.revision,
        coverage: 'fixture',
        outcome: 'complete',
      };
    },
  );
  for (const change of [
    { actor: randomUUID() },
    { workspace: randomUUID() },
    { revision: randomUUID() },
    { subject: randomUUID() },
    { audience: 'other' },
    { generation: 2 },
    { expires: 101 },
    { attempts: 2 },
    { tools: ['write'] },
    { output: 'unknown' },
  ])
    assert.equal(await dispatch({ ...base, ...change }, []), null);
  assert.equal(await dispatch(base, ['customer-recon']), null);
  assert.equal(calls, 0);
  const a = dispatch(base, []);
  const duplicate = dispatch(structuredClone(base), []);
  const shortened = dispatch({ ...base, expires: 90 }, []);
  const b = dispatch(other, []);
  assert.equal(await dispatch({ ...other, intent: 'verify' }, []), null);
  assert.equal(calls, 2);
  gate.resolve();
  const results = await Promise.all([a, duplicate, b, shortened]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0]?.owner, base.owner);
  assert.equal(results[2]?.owner, other.owner);
  assert.equal(results[3], null);
  assert.equal(await dispatch(base, []), results[0]);
  assert.equal(calls, 2);
  current = false;
  assert.equal(await dispatch(base, []), null);
  assert.equal(calls, 2);
  const forged = coordinate(
    grant,
    () => 10,
    () => true,
    async () => ({ owner: other.owner, revision, coverage: 'fixture', outcome: 'complete' }),
  );
  assert.equal(await forged(base, []), null);
  current = true;
  const revoked = coordinate(
    grant,
    () => 10,
    () => current,
    async (work) => {
      current = false;
      return { owner: work.owner, revision, coverage: 'fixture', outcome: 'complete' };
    },
  );
  assert.equal(await revoked(base, []), null);
}
