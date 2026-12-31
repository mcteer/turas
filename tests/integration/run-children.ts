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

// Simulate replacing the coordinator while a procedure and two orders are
// outstanding. Only the verified child may be reused across generations.
export async function inspectRestart() {
  const grant = {
    root: randomUUID(),
    actor: randomUUID(),
    workspace: randomUUID(),
    subject: randomUUID(),
    revision: randomUUID(),
    generation: 1,
    purpose: 'fixture' as const,
    audience: 'internal' as const,
    expires: 1000,
  };
  const first: Order = {
    ...grant,
    owner: 'customer-recon',
    intent: 'inspect',
    tools: ['read'],
    output: 'coverage',
    attempts: 1,
  };
  const slow: Order = { ...first, owner: 'product-capabilities' };
  let generation = 1,
    remaining = 4;
  const saved = new Map<string, string>();
  const ports = {
    load: (key: string) => saved.get(key),
    save: (key: string, data: string) => saved.set(key, data),
  };
  const delay = Promise.withResolvers<void>();
  const skill = Promise.withResolvers<void>();
  const activeSkill = skill.promise.then(() => generation === 1);
  const dispatcher = (expected: number) =>
    coordinate(
      { ...grant, generation: expected },
      () => 20,
      () => generation === expected,
      async (work) => {
        assert.ok(remaining > 0);
        remaining--;
        if (expected === 1 && work.owner === slow.owner) await delay.promise;
        return {
          owner: work.owner,
          revision: work.revision,
          coverage: 'fixture',
          outcome: 'complete',
        };
      },
      ports,
    );
  const parent = dispatcher(1);
  const outstanding = parent(slow, []);
  const verified = await parent(first, []);
  assert.equal(verified?.owner, first.owner);
  assert.equal(saved.size, 1);
  for (const key of saved.keys()) assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(remaining, 2);
  generation = 2;
  skill.resolve();
  delay.resolve();
  assert.equal(await activeSkill, false);
  assert.equal(await outstanding, null);
  assert.equal(saved.size, 1);
  const resumed = dispatcher(2);
  assert.deepEqual(await resumed({ ...first, generation: 2 }, []), verified);
  assert.equal(remaining, 2);
  assert.equal(await resumed({ ...slow, generation: 2 }, [first.owner, slow.owner]), null);
  assert.equal(await resumed({ ...slow, generation: 2 }, [first.owner]), null);
  const done = await resumed({ ...slow, generation: 2 }, []);
  assert.equal(done?.owner, slow.owner);
  assert.equal(remaining, 1);
  generation = 3;
  assert.equal(await resumed({ ...first, generation: 2 }, []), null);
  assert.equal(await dispatcher(3)({ ...first, generation: 3, revision: randomUUID() }, []), null);
  assert.equal(remaining, 1);
}
