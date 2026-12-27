import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectCutover } from '../host/cutover.ts';
import { cutoverChecks, REQUIRED_CHECKS, singlePage } from '../host/cutover-checks.ts';

const head = 'a'.repeat(40);
const invocationId = 'A1b2C3d4E5f6G7h8I9j0K1l2';
const target = `https://vercel.com/sample-team/~/ci/${invocationId}`;
const nativeOnly = ['Vercel CI'];
const obsolete = 'Turas / release';
function fixture() {
  const status = {
    context: 'Vercel CI',
    sha: head,
    target_url: target,
    state: 'success',
    created_at: '2026-12-24T12:00:00Z',
    creator: { login: 'vercel[bot]', id: 35613825 },
  };
  const run = {
    name: 'Vercel Preview Comments',
    head_sha: head,
    status: 'completed',
    conclusion: 'success',
    app: { id: 8329 },
  };
  const checks = { total_count: 1, check_runs: [run] };
  const protection = {
    required_status_checks: {
      strict: true,
      checks: [{ context: 'Vercel CI', app_id: 8329 }],
    },
  };
  const statuses = [status];
  const read = () => cutoverChecks(head, checks, statuses, protection);
  return { status, statuses, run, checks, protection, read };
}

test('only the latest successful native commit status qualifies, without any check run', () => {
  const f = fixture();
  assert.deepEqual(f.read().nativeStatus, {
    context: 'Vercel CI',
    appId: 8329,
    invocationId: `invo1_${invocationId}`,
    head,
    state: 'success',
  });
  assert.deepEqual(
    REQUIRED_CHECKS.map((row) => row.name),
    nativeOnly,
  );
  assert.deepEqual(f.read().confirmed, nativeOnly);
  f.checks.check_runs.length = f.checks.total_count = 0;
  f.statuses.push({
    ...f.status,
    target_url: target.replace(invocationId, 'different_invocation'),
    state: 'failure',
    created_at: '2026-12-23T12:00:00Z',
  });
  assert.equal(f.read().nativeStatus?.invocationId, `invo1_${invocationId}`);
  assert.ok(!JSON.stringify(f.read()).includes(target));
  assert.deepEqual(f.read().confirmed, nativeOnly);
  Reflect.deleteProperty(f.status, 'sha');
  assert.deepEqual(f.read().confirmed, nativeOnly);
  f.status.sha = 'b'.repeat(40);
  assert.ok(!f.read().confirmed.includes('Vercel CI'));
  f.statuses.length = 0;
  assert.deepEqual(f.read().confirmed, []);
});

test('the actual Vercel bot identity is required even with a pinned policy', () => {
  for (const creator of [
    null,
    {},
    { id: 1, login: 'vercel[bot]' },
    { id: 35613825, login: 'other' },
  ]) {
    const f = fixture();
    Object.assign(f.status, { creator });
    assert.ok(!f.read().confirmed.includes('Vercel CI'));
  }
  const f = fixture();
  f.statuses[0] = {
    ...f.status,
    state: 'failure',
    target_url: target.replace(invocationId, 'different_invocation'),
  };
  f.statuses.push({ ...f.status, created_at: '2026-12-23T12:00:00Z' });
  assert.deepEqual(f.read().confirmed, []);
  assert.equal(f.read().nativeStatus, null);
});

test('newer failure, conflicting issuer or ambiguous ordering cannot reuse a native success', () => {
  // An older valid URL never supplies the identity of a malformed latest status.
  for (const target_url of [
    undefined,
    null,
    42,
    '',
    target.replace('https:', 'http:'),
    target.replace('vercel.com', 'vercel.com.example.invalid'),
    target.replace('vercel.com', 'user@vercel.com'),
    target.replace('vercel.com', 'vercel.com:443'),
    target.replace('sample-team', ''),
    target.replace('sample-team', '..'),
    target.replace('sample-team', 'other/../sample-team'),
    target.replace('~', 'redirect'),
    target.replace('~', '%7E'),
    target.replace('/ci/', '/deployments/'),
    target.replace(invocationId, ''),
    target.replace(invocationId, `invo1_${invocationId}`),
    target.replace(invocationId, 'a'.repeat(161)),
    `${target}/`,
    `${target}%2Fother`,
    `${target}?next=example.invalid`,
    `${target}#fragment`,
    `${target}\n`,
  ]) {
    const f = fixture();
    f.statuses.unshift({ ...f.status, created_at: '2026-12-25T12:00:00Z' });
    Object.assign(f.statuses[0], { target_url });
    assert.deepEqual(f.read().confirmed, []);
    assert.equal(f.read().nativeStatus, null);
  }
  for (const change of [
    { state: 'failure', created_at: '2026-12-25T12:00:00Z' },
    { state: 'pending' },
    { state: 'error' },
    { creator: null },
    { created_at: 'invalid' },
    { state: 'success' },
    { creator: { login: 'other', id: 99 }, created_at: '2026-12-23T12:00:00Z' },
  ]) {
    const f = fixture();
    f.statuses.unshift(Object.assign({}, f.status, change));
    assert.ok(!f.read().confirmed.includes('Vercel CI'));
    f.statuses.reverse();
    assert.ok(!f.read().confirmed.includes('Vercel CI'));
  }
});

test('retired checks and case-insensitive cross-channel collisions deny confirmation', () => {
  for (const name of [
    'Vercel CI',
    'vercel ci',
    obsolete,
    obsolete.toUpperCase(),
    'Vercel CI (native //#ci:checks)',
  ]) {
    const f = fixture();
    f.run.name = name;
    assert.deepEqual(f.read().confirmed, [], name);
    if (name === 'Vercel CI') continue;
    f.run.name = 'Vercel Preview Comments';
    f.statuses.push({ ...f.status, context: name });
    assert.deepEqual(f.read().confirmed, [], name);
  }
});

test('incomplete check counts and full pages fail closed instead of accepting partial results', () => {
  const f = fixture();
  const body = JSON.stringify(f.statuses);
  assert.deepEqual(
    singlePage(`HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${body}`),
    f.statuses,
  );
  assert.throws(() =>
    singlePage(`HTTP/2.0 200 OK\nlink: <https://example.invalid>; rel="next"\n\n${body}`),
  );
  assert.throws(() => singlePage(body));
  f.checks.total_count++;
  assert.throws(f.read);
  f.checks.total_count--;
  f.statuses.push(...Array(99).fill(f.status));
  assert.throws(f.read);
  f.statuses.length = 1;
  f.checks.check_runs.push(...Array(99).fill(f.run));
  f.checks.total_count = 100;
  assert.throws(f.read);
});

test('only strict protection pinned to Vercel App 8329 qualifies; stale requirements deny', () => {
  const f = fixture();
  const policy = f.protection.required_status_checks;
  const [native] = policy.checks;
  for (const required_status_checks of [
    null,
    { strict: true, contexts: nativeOnly },
    { ...policy, strict: false },
    ...[
      [],
      [native, native],
      [native, { ...native, context: 'vercel ci' }],
      [native, { context: obsolete, app_id: 301 }],
      [native, { ...native, context: 'Vercel CI (native //#ci:checks)' }],
      [{ ...native, app_id: -1 }],
      [{ ...native, app_id: null }],
      [{ ...native, app_id: 301 }],
    ].map((checks) => ({ strict: true, checks })),
  ]) {
    const result = cutoverChecks(head, f.checks, f.statuses, { required_status_checks });
    assert.equal(result.enforced, false);
    assert.deepEqual(result.confirmed, []);
    assert.equal(result.nativeStatus, null);
  }
});

test('the private decision receives only verified native evidence with admin enforcement', async () => {
  const f = fixture();
  const branch = `ci/managed/${'d'.repeat(64)}`;
  const base = 'e'.repeat(40);
  const read = (enabled: boolean) =>
    inspectCutover(
      11,
      async () => [{ number: 11, head, branch, base, draft: false }],
      async (path) => {
        switch (path) {
          case 'branches/main':
            return { commit: { sha: base } };
          case 'branches/main/protection':
            return { ...f.protection, enforce_admins: { enabled } };
          case `commits/${head}/check-runs?filter=all&per_page=100`:
            return f.checks;
          case `commits/${head}/statuses?per_page=100`:
            return f.statuses;
          default:
            assert.fail('unexpected read');
        }
      },
    );
  const result = await read(true);
  assert.equal(result.checksConfirmed, true);
  assert.deepEqual(result.nativeStatus, {
    context: 'Vercel CI',
    appId: 8329,
    invocationId: `invo1_${invocationId}`,
    head,
    state: 'success',
  });
  assert.equal((await read(false)).nativeStatus, null);
  f.status.state = 'failure';
  assert.equal((await read(true)).nativeStatus, null);
  f.status.state = 'success';
  f.run.name = obsolete;
  assert.equal((await read(true)).nativeStatus, null);
});
