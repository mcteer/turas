import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deploymentReport } from '../../../scripts/baseline/deployment-report.ts';
import { acceptJudgement, change, grantFor, keyFor, verifyRows } from '../factory-trial.ts';

const source = readFileSync(
  new URL('../../../scripts/baseline/deployment-copy.ts', import.meta.url),
  'utf8',
);
const grant = {
  cycle: 1,
  base: 'a'.repeat(40),
  expires: 200,
  owner: 'engineering',
  operator: 'receiver',
  key: 'pending',
  text: 'Deployment assigned. Smoke check pending.',
};
test('restrict intake and keep the delivery key stable across resumed calls', () => {
  const g = grantFor(grant, 100);
  assert.equal(keyFor(g, 'receipt'), keyFor({ ...g, expires: 199 }, 'receipt'));
  assert.notEqual(keyFor(g, 'receipt'), keyFor(g, 'write'));
  for (const update of [
    { cycle: 3 },
    { base: 'main' },
    { operator: 'engineering' },
    { owner: 'other' },
    { expires: 100 },
    { key: 'passed' },
    { text: 'Nothing pending.' },
    { calls: 99 },
  ])
    assert.throws(() => grantFor({ ...grant, ...update }, 100));
});
test('writer changes only the one preapproved literal', () => {
  const g = grantFor(grant, 100);
  const old = source.replace(g.text, 'Smoke check pending.');
  const next = change(old, g);
  assert.equal(next, old.replace('Smoke check pending.', grant.text));
  assert.throws(() => change(next, g));
  assert.throws(() => change(old + old, g));
});
test('the protected scorer checks every fact and all five states', () => {
  const b = { deployment: 'dpl_trial', revision: 'a'.repeat(40) };
  const rows = [
    { revision: 'b'.repeat(40) },
    { assigned: false },
    {},
    { smoke: 'denied' },
    { smoke: 'unavailable' },
    { smoke: 'failed' },
    { smoke: 'passed' },
  ].map((u) =>
    deploymentReport(b, {
      ...b,
      version: 1,
      observedAt: 100,
      ready: true,
      assigned: true,
      smoke: 'pending',
      ...u,
    }),
  );
  assert(verifyRows(rows, b));
  assert(!verifyRows(rows.slice(1), b));
  for (const i of [1, 2, 3, 4, 5, 6]) {
    const altered = structuredClone(rows);
    Object.assign(altered[i], { facts: { smoke: 'passed' } });
    assert(!verifyRows(altered, b));
  }
});
test('reject incomplete, uncertain and mismatched independent verdicts', () => {
  const ref = 'd'.repeat(64),
    pass = { security: 'pass', efficacy: 'pass', reference: ref };
  assert(acceptJudgement(pass, ref));
  for (const u of [
    { security: 'fail' },
    { efficacy: 'abstain' },
    { reference: 'b'.repeat(64) },
    { other: true },
  ])
    assert(!acceptJudgement({ ...pass, ...u }, ref));
});

import { reserve } from '../factory-runtime.ts';
import { operation } from '../factory-trial.ts';

test('the deployment lifetime and qualified revision bound every stage', () => {
  const job = { action: 'write', grant };
  assert.deepEqual(operation(job, grant.base, 200, 100), job);
  for (const update of [
    { action: 'release' },
    { token: 'extra' },
    { grant: { ...grant, expires: 201 } },
    { grant: { ...grant, base: 'b'.repeat(40) } },
  ])
    assert.throws(() => operation({ ...job, ...update }, grant.base, 200, 100));
  const other = {
    ...grant,
    cycle: 2,
    base: 'b'.repeat(40),
    feedback: 'c'.repeat(64),
    key: 'denied',
    text: 'Deployment assigned. Smoke check denied.',
  };
  assert.throws(() =>
    operation({ ...job, grant: { ...other, text: 'Smoke check passed.' } }, grant.base, 200, 100),
  );
  assert.throws(() =>
    operation({ ...job, grant: { ...other, feedback: undefined } }, grant.base, 200, 100),
  );
  assert.deepEqual(operation({ ...job, grant: other }, grant.base, 200, 100).grant, other);
});
test('reconstruct the previous debit and deny expiry between reservations', () => {
  const g = grantFor(grant, 100);
  reserve(g, 'writer', () => 100);
  reserve(g, 'judge', () => 110);
  let now = 198;
  assert.throws(() => reserve(g, 'judge', () => ++now));
});

test('wait for delayed billing without repeating generation or retrying denial', async () => {
  const { readUsage } = await import('../factory-runtime.ts');
  const signal = new AbortController();
  let calls = 0;
  const read = async () => new Response(null, { status: ++calls === 3 ? 200 : 404 });
  const wait = async () => {};
  assert.equal((await readUsage(read, signal.signal, wait)).status, 200);
  assert.equal(calls, 3);
  calls = 0;
  assert.equal(
    (
      await readUsage(
        async () => {
          calls++;
          return new Response(null, { status: 403 });
        },
        signal.signal,
        wait,
      )
    ).status,
    403,
  );
  assert.equal(calls, 1);
  calls = 0;
  assert.equal(
    (
      await readUsage(
        async () => {
          calls++;
          return new Response(null, { status: 404 });
        },
        signal.signal,
        wait,
      )
    ).status,
    404,
  );
  assert.equal(calls, 6);
  calls = 0;
  await assert.rejects(readUsage(read, signal.signal, async () => signal.abort()));
  assert.equal(calls, 1);
});
