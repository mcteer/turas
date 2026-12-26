/** Executed from enrolled bytes via Node stdin. This transports independently
 * signed broker output only; capture.ts authenticates it before retention. */
import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

function readDelivery(path = '') {
  const root = lstatSync('.');
  assert.ok(
    root.isDirectory() && root.uid === process.getuid?.() && (root.mode & 0o7777) === 0o700,
  );
  const before = lstatSync(path, { bigint: true });
  assert.ok(before.isFile() && before.nlink === 1n && before.uid === BigInt(root.uid));
  assert.ok([0o400n, 0o600n].includes(before.mode & 0o7777n));
  assert.ok(before.size > 0n && before.size <= 8n * 1024n * 1024n);
  const unchanged = (st = before) =>
    st.dev === before.dev &&
    st.ino === before.ino &&
    st.ctimeNs === before.ctimeNs &&
    st.size === before.size;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    assert.ok(unchanged(fstatSync(fd, { bigint: true })));
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length; ) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      assert.ok(n > 0);
      offset += n;
    }
    assert.ok(unchanged(lstatSync(path, { bigint: true })));
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

try {
  const [role, attempt, request] = process.argv.slice(2);
  assert.ok(process.argv.length === 5 && role === 'review');
  assert.match(attempt, /^[a-f0-9]{64}$/);
  assert.match(request, /^[a-f0-9]{64}$/);
  const raw = readDelivery(`broker-${role}.json`);
  const { evidence } = JSON.parse(raw);
  assert.equal(raw, JSON.stringify({ version: 1, role, attempt, request, evidence }));
  const { body, signature } = evidence;
  assert.ok(typeof signature === 'string' && /^[\w-]{86}$/.test(signature));
  assert.equal(body.purpose, 'turas-baseline-review/v1');
  assert.equal(body.attempt, attempt);
  assert.deepEqual(evidence, { body, signature });
  process.stdout.write(JSON.stringify(evidence));
} catch {
  // Never forward broker output or file diagnostics to the caller.
  process.exitCode = 2;
}
