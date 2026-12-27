import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { signingRef } from '../bootstrap.ts';
import { hostCommand } from '../cli.ts';
import { managedPulls } from '../routing.ts';

const repo = { id: 1504831682, full_name: 'mcteer/turas' };
const head = 'a'.repeat(40);
const base = 'c'.repeat(40);
const branch = `ci/managed/${'b'.repeat(64)}`;
const pr = {
  number: 9,
  state: 'open',
  draft: false,
  head: { repo, ref: branch, sha: head },
  base: { repo, ref: 'main', sha: base },
};
test('authenticated open pull snapshot preserves competing heads, but never binds a foreign PR', () => {
  assert.deepEqual(managedPulls([[pr]]), [{ number: 9, branch, head, base, draft: false }]);
  const other = {
    ...pr,
    number: 10,
    head: { ...pr.head, repo: { id: 7, full_name: 'other/turas' } },
  };
  const rows = managedPulls([[pr, other]]);
  assert.equal(rows[1].head, head);
  assert.notEqual(rows[1].branch, branch);
  assert.notEqual(managedPulls([[{ ...pr, base: { ...pr.base, ref: 'next' } }]])[0].branch, branch);
});

test('partial, duplicated, malformed or unexpectedly paginated PR snapshots are rejected', () => {
  for (const pages of [
    null,
    [],
    [null],
    [[pr, pr]],
    [[{ ...pr, draft: undefined }]],
    [[{ ...pr, base: { repo, ref: 'main' } }]],
    [[{ ...pr, base: { ...pr.base, sha: base.slice(1) } }]],
    [[pr], []],
    [[{ ...pr, state: 'closed' }]],
    [[{ ...pr, base: { repo: { id: 9 } } }]],
    [[{ ...pr, head: { ...pr.head, sha: head.slice(1) } }]],
  ])
    assert.throws(() => managedPulls(pages));
});

test('review can identify the pinned writer from public material alone', () => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').publicKey;
  const ref = `refs/heads/ci/managed/${publicKey.export({ format: 'raw-public' }).toString('hex')}`;
  assert.equal(signingRef(publicKey), ref);
  assert.notEqual(signingRef(other), ref);
  assert.throws(() => signingRef(generateKeyPairSync('x25519').publicKey));
});

test('retired execution commands fail closed before any credential, store or remote access', async () => {
  for (const command of [
    'run',
    'browser',
    'terminal',
    'inspect',
    'deliver-custody',
    'deliver-browser',
    'deliver-terminal',
    'deliver-review',
    'stage',
  ])
    assert.equal(await hostCommand([command]), 2);
  assert.equal(await hostCommand(['bootstrap', '--push']), 2);
  for (const args of [
    [],
    ['--store', 'relative', '--baseline', '/base'],
    ['--baseline', 'relative', '--store', '/store'],
    ['--store', '/a', '--store', '/b'],
    ['--store', '/a', '--baseline', '/b', '--reader', '/tool'],
    ['--request', '/input'],
    ['--cwd', '/checkout'],
    ['--baseline', '/b', '--store'],
  ])
    assert.equal(await hostCommand(['verify', ...args]), 2);
});

test('cutover inspects the exact managed PR, not main, and denies drift and ambiguous issuers', async () => {
  const { inspectCutover } = await import('../cutover.ts');
  const [target] = managedPulls([[pr]]);
  const protection = {
    enforce_admins: { enabled: true },
    required_status_checks: {
      strict: true,
      checks: [{ context: 'Vercel CI', app_id: 8329 }],
    },
  };
  const runs: { name: string }[] = [];
  const invocationId = 'A1b2C3d4E5f6G7h8I9j0K1l2';
  const statuses = [
    {
      context: 'Vercel CI',
      creator: { id: 35613825, login: 'vercel[bot]' },
      state: 'success',
      created_at: '2026-12-26T00:00:00Z',
      target_url: `https://vercel.com/sample-team/~/ci/${invocationId}`,
    },
  ];
  const read = async (path: string) => {
    if (path === 'branches/main/protection') return protection;
    if (path === 'branches/main') return { commit: { sha: base } };
    if (path === `commits/${head}/check-runs?filter=all&per_page=100`)
      return { total_count: runs.length, check_runs: runs };
    if (path === `commits/${head}/statuses?per_page=100`) return statuses;
    throw Error('unexpected read');
  };
  const inspect = (rows = [target]) => inspectCutover(9, async () => rows, read);
  const qualified = await inspect();
  assert.equal(qualified.checksConfirmed, true);
  assert.deepEqual(qualified.nativeStatus, {
    context: 'Vercel CI',
    appId: 8329,
    invocationId: `invo1_${invocationId}`,
    head,
    state: 'success',
  });
  const original = statuses[0].target_url;
  statuses[0].target_url = `${original}?redirect=other`;
  assert.equal((await inspect()).nativeStatus, null);
  statuses[0].target_url = original;
  protection.required_status_checks.checks[0].app_id = 301;
  assert.equal((await inspect()).nativeStatus, null);
  protection.required_status_checks.checks[0].app_id = 8329;
  protection.enforce_admins.enabled = false;
  const unenforced = await inspect();
  assert.equal(unenforced.checksConfirmed, false);
  assert.equal(unenforced.nativeStatus, null);
  protection.enforce_admins.enabled = true;
  statuses.push({ ...statuses[0], context: 'vercel ci' });
  assert.equal((await inspect()).checksConfirmed, false);
  statuses.pop();
  runs.push({ name: 'Vercel CI' });
  assert.equal((await inspect()).checksConfirmed, false);
  await assert.rejects(inspect([target, { ...target, number: 10 }]));
  await assert.rejects(inspect([{ ...target, base: head }]));
  await assert.rejects(inspect([{ ...target, branch: 'other' }]));
  let calls = 0;
  await assert.rejects(inspectCutover(9, async () => [{ ...target, draft: ++calls > 1 }], read));
});
