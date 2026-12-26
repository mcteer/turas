/** Synthetic public-tree materialization and process lifecycle (R183 #13–15). */
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { inventoryForCi } from '../../../../scripts/baseline/ci-setup.ts';
import { setupInputs } from '../../../../scripts/baseline/prepare.ts';
import { materializePublicTree } from '../files.ts';

type SpawnFn = typeof import('node:child_process').spawn;
const HEAD = 'a'.repeat(40);
const NOISE = 'x'.repeat(100 * 1024);

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: string[] = [];
  closed = false;
  kill(signal: string) {
    this.killed.push(signal);
    setImmediate(() => this.close(null));
    return true;
  }
  close(code: number | null) {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code);
  }
}

function scenario(
  options: { archiveBytes?: number; collectionBytes?: number; tarThrows?: boolean } = {},
) {
  const cat = new FakeChild();
  const archive = new FakeChild();
  const tar = new FakeChild();
  const controller = new AbortController();
  const expected = { projection: '', controls: '' };
  const started = Promise.withResolvers<string>();
  const spawn = ((command: string, args: string[]) => {
    if (command === 'tar') {
      started.resolve(args[2]);
      if (options.tarThrows) throw Error('tar unavailable');
      return tar;
    }
    return args.includes('cat-file') ? cat : archive;
  }) as unknown as SpawnFn;
  const result = materializePublicTree('repo', HEAD, expected, controller.signal, {
    spawn,
    ...options,
  });
  async function start() {
    cat.close(0);
    return started.promise;
  }
  async function failed(reason: RegExp) {
    await assert.rejects(result, reason);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.ok(archive.closed && (options.tarThrows || tar.closed));
    assert.ok(!existsSync(await started.promise));
  }
  return { cat, archive, tar, controller, start, failed, result, expected };
}

test('rejects the crossing chunk before forwarding it to tar and stops both peers', async () => {
  const s = scenario({ archiveBytes: 4 });
  await s.start();
  const received: Buffer[] = [];
  s.tar.stdin.on('data', (chunk) => received.push(chunk));
  s.archive.stdout.write('1234');
  s.archive.stdout.write('5');
  await s.failed(/archive byte limit/);
  assert.equal(Buffer.concat(received).toString(), '1234');
  assert.deepEqual(s.archive.killed, ['SIGKILL']);
  assert.deepEqual(s.tar.killed, ['SIGKILL']);
});

for (const overflow of [false, true]) {
  test(`exact archive limit, collection ${overflow ? 'one byte over' : 'at'} aggregate limit`, async () => {
    const paths = [
      ...setupInputs,
      'turbo.json',
      'tests/unit/demo.test.ts',
      ...['check', 'ci-isolation', 'ci-request', 'ci-summary', 'ci-setup'].map(
        (name) => `scripts/baseline/${name}.ts`,
      ),
    ];
    const s = scenario({ archiveBytes: 4, collectionBytes: paths.length });
    const root = await s.start();
    for (const path of paths) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, overflow && path === 'turbo.json' ? 'xx' : 'x');
    }
    Object.assign(s.expected, inventoryForCi(root));
    s.archive.stdout.end('1234');
    s.archive.close(0);
    s.tar.close(0);
    if (overflow) await s.failed(/collection byte limit/);
    else {
      const { files } = await s.result;
      assert.deepEqual(
        files.map((file) => file.path),
        paths.sort(),
      );
      assert.ok(files.every((file) => file.content.byteLength === 1));
      assert.ok(!existsSync(root));
      assert.equal(getEventListeners(s.controller.signal, 'abort').length, 0);
    }
  });
}

for (const kind of ['archive', 'tar'] as const) {
  test(`${kind} failure drains bounded stderr and kills and awaits its peer`, async () => {
    const s = scenario();
    await s.start();
    const peer = kind === 'archive' ? s.tar : s.archive;
    s[kind].stderr.write(`diagnostic ${NOISE}`);
    peer.stderr.write(NOISE);
    s[kind].close(2);
    await s.failed(/failed \(2\): diagnostic x{1,900}$/);
    assert.equal(s[kind].stderr.readableLength, 0);
    assert.equal(peer.stderr.readableLength, 0);
    assert.deepEqual(peer.killed, ['SIGKILL']);
  });
}

test('failed exit stops a blocked peer before close, but cleanup still waits for close', async () => {
  const s = scenario();
  const root = await s.start();
  s.archive.emit('exit', 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(s.tar.killed, ['SIGKILL']);
  assert.ok(existsSync(root));
  s.archive.close(1);
  await s.failed(/git archive failed/);
});

test('abort stops both children and waits for close before removing the root', async () => {
  const s = scenario();
  const root = await s.start();
  s.controller.abort();
  assert.ok(existsSync(root));
  await s.failed(/aborted/);
  assert.deepEqual(s.archive.killed, ['SIGKILL']);
  assert.deepEqual(s.tar.killed, ['SIGKILL']);
});

test('tar stdin failure stops both peers', async () => {
  const s = scenario();
  await s.start();
  s.tar.stdin.destroy(Error('EPIPE'));
  await s.failed(/EPIPE/);
});

test('synchronous tar spawn failure still reaps git', async () => {
  const s = scenario({ tarThrows: true });
  await s.start();
  await s.failed(/tar unavailable/);
  assert.deepEqual(s.archive.killed, ['SIGKILL']);
});

test('asynchronous spawn error is not a close event', async () => {
  const s = scenario();
  await s.start();
  s.tar.emit('error', Error('tar ENOENT'));
  await s.failed(/tar ENOENT/);
});

test('cat-file spawn error removes the abort listener', async () => {
  const s = scenario();
  s.cat.emit('error', Error('git ENOENT'));
  s.cat.close(null);
  await assert.rejects(s.result, /git ENOENT/);
  assert.equal(getEventListeners(s.controller.signal, 'abort').length, 0);
});
