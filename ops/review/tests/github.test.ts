import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { publishGuard } from '../github.ts';
import { initializeRecords, openRecords } from '../records.ts';
import { type Guard, guardFor } from '../release.ts';

const candidate = {
  repository: 'example/turas',
  pr: 7,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  tree: 'c'.repeat(40),
  inventory: 'd'.repeat(64),
  projection: 'e'.repeat(64),
  policy: 'f'.repeat(64),
  generation: 3,
};
const target = {
  repository: candidate.repository,
  pr: candidate.pr,
  head: candidate.head,
  generation: candidate.generation,
  checkId: 751,
  sender: 101,
  name: 'Turas / release',
};
type Check = typeof target & Guard;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'effects');
  const pin = join(root, 'checkpoint');
  initializeRecords(ledger, pin);
  const current = { ...target, sequence: 42, available: true };
  const live = {
    observed: null as Check | null,
    state: 'passed' as Guard['summary']['state'],
    elapsed: 10,
  };
  const writes: Check[] = [];
  function ports() {
    return {
      target: { ...target },
      sequence: current.sequence,
      records: openRecords(ledger, pin),
      current: async () => structuredClone(current),
      decision: async () => ({
        state: live.state,
        guard: guardFor('merge', live.state, live.elapsed),
      }),
      readback: async () => structuredClone(live.observed),
      write: async (check: Check) => {
        writes.push(structuredClone(check));
        live.observed = structuredClone(check);
        return structuredClone(check);
      },
    };
  }
  return { current, live, writes, ports, publish: () => publishGuard(candidate, ports()) };
}

test('only canonical target and redacted coherent guard fields can reach the App', async (t) => {
  const { current, writes, ports } = fixture(t);
  for (const delta of [
    { pr: 8 },
    { name: 'Other' },
    { sender: 0 },
    { checkId: -1 },
    { generation: 2 },
    { url: 'private' },
  ]) {
    const p = ports();
    Object.assign(p.target, delta);
    p.current = async () => ({ ...current, ...delta });
    assert.equal(await publishGuard(candidate, p), 'blocked');
  }
  for (const delta of [
    { status: 'in_progress' },
    { conclusion: 'neutral' },
    { text: 'private' },
    { summary: { ...guardFor('merge', 'passed', 1).summary, next: 'private' } },
    { summary: { ...guardFor('merge', 'passed', 1).summary, elapsed: -1 } },
    { summary: { ...guardFor('merge', 'passed', 1).summary, detail: 'private' } },
  ]) {
    const p = ports();
    p.decision = async () => ({
      state: 'passed',
      guard: Object.assign(guardFor('merge', 'passed', 1), delta),
    });
    assert.equal(await publishGuard(candidate, p), 'blocked');
  }
  assert.deepEqual(writes, []);
});

test('later deliveries cannot overtake a pending write or recover a different elapsed value', async (t) => {
  const { current, live, writes, ports, publish } = fixture(t);
  const first = ports();
  let competing: string | undefined;
  first.write = async (check) => {
    writes.push(structuredClone(check));
    current.sequence += 5;
    live.state = 'blocked';
    live.elapsed++;
    competing = await publish();
    throw Error('transport unavailable');
  };
  assert.equal(await publishGuard(candidate, first), 'blocked');
  assert.equal(competing, 'blocked');
  assert.equal(writes.length, 1);
  live.observed = structuredClone(writes[0]);
  live.observed.summary.elapsed++;
  assert.equal(await publish(), 'blocked');
  assert.equal(writes.length, 1);
  live.observed = structuredClone(writes[0]);
  assert.equal(await publish(), 'confirmed');
  assert.deepEqual(
    writes.map((c) => c.conclusion),
    ['success', 'failure'],
  );
  current.sequence = 42;
  live.state = 'passed';
  assert.equal(await publish(), 'blocked');
  assert.equal(writes.length, 2);
});

test('replay after restart reconciles exact original once despite elapsed drift; same sequence cannot change result', async (t) => {
  const { live, writes, publish } = fixture(t);
  assert.equal(await publish(), 'confirmed');
  live.elapsed++;
  assert.equal(await publish(), 'confirmed');
  live.state = 'failed';
  assert.equal(await publish(), 'blocked');
  assert.equal(writes.length, 1);
});

test('loss of eligibility while the check is in flight cannot confirm a success', async (t) => {
  const { current, live, ports, publish, writes } = fixture(t);
  const p = ports();
  const write = p.write;
  p.write = async (check) => {
    live.state = 'blocked';
    return write(check);
  };
  assert.equal(await publishGuard(candidate, p), 'blocked');
  assert.equal(writes.length, 1);
  current.sequence++;
  assert.equal(await publish(), 'confirmed');
  assert.equal(writes[1].conclusion, 'failure');
});

test('withdrawal or supersession during readback, decision or write cannot confirm stale success', async (t) => {
  for (const phase of ['readback', 'decision', 'write'] as const) {
    const { current, writes, ports } = fixture(t);
    const p = ports();
    const read = p.readback,
      decide = p.decision,
      write = p.write;
    if (phase === 'readback')
      p.readback = async () => {
        current.available = false;
        return read();
      };
    if (phase === 'decision')
      p.decision = async () => {
        current.sequence++;
        return decide();
      };
    if (phase === 'write')
      p.write = async (check) => {
        current.available = false;
        return write(check);
      };
    assert.equal(await publishGuard(candidate, p), 'blocked');
    assert.equal(writes.length, phase === 'write' ? 1 : 0);
  }
});

test('a later generation replaces a prior green on the same check, including lost acknowledgement', async (t) => {
  for (const lost of [false, true]) {
    const { current, live, ports, writes } = fixture(t);
    const first = ports(),
      send = first.write;
    if (lost)
      first.write = async (check) => {
        await send(check);
        throw Error('lost');
      };
    assert.equal(await publishGuard(candidate, first), lost ? 'blocked' : 'confirmed');
    assert.equal(live.observed?.conclusion, 'success');
    current.generation++;
    current.sequence++;
    live.state = 'blocked';
    const next = { ...candidate, generation: current.generation, base: '9'.repeat(40) };
    const issue = () =>
      publishGuard(next, { ...ports(), target: { ...target, generation: current.generation } });
    assert.equal(await issue(), 'confirmed');
    assert.equal(await issue(), 'confirmed');
    assert.deepEqual(
      writes.map((c) => c.conclusion),
      ['success', 'failure'],
    );
    current.generation--;
    current.sequence++;
    live.state = 'passed';
    assert.equal(await publishGuard(candidate, ports()), 'blocked');
    assert.equal(writes.length, 2);
  }
});

test('neither a new subject at the same generation nor a different check owner can replace the receipt', async (t) => {
  const { current, live, ports, writes, publish } = fixture(t);
  assert.equal(await publish(), 'confirmed');
  const other = { ...candidate, policy: '9'.repeat(64) };
  assert.equal(await publishGuard(other, ports()), 'blocked');
  current.sequence++;
  live.state = 'blocked';
  assert.equal(await publishGuard(other, ports()), 'blocked');
  current.generation++;
  current.sender++;
  assert.equal(
    await publishGuard(
      { ...other, generation: current.generation },
      { ...ports(), target: { ...target, generation: current.generation, sender: current.sender } },
    ),
    'blocked',
  );
  assert.equal(writes.length, 1);
});
