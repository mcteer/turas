import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { gateBrowser } from '../../scripts/baseline/ci-browser.ts';

const origin = 'https://turas-123.vercel.app';
const projection = 'a'.repeat(64),
  digest = 'b'.repeat(64),
  head = 'c'.repeat(40);
function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' });
  assert.ok(x);
  const key = Buffer.from(x, 'base64url').toString('hex');
  const ref = `refs/heads/ci/managed/${key}`;
  const route = { ref, object: { type: 'commit', sha: head } };
  const lines: string[] = [];
  const f = {
    lines,
    route,
    reads: 0,
    launches: 0,
    signedOrigin: origin,
    controller: new AbortController(),
    state: 'success',
    duplicate: false,
    other: '',
    drift: false,
    change: (s: Record<string, unknown>) => s,
    async run() {
      return gateBrowser(projection, origin, {
        launch: async () => {
          f.launches++;
        },
        signal: f.controller.signal,
        emit: (line) => lines.push(line),
        pause: async () => {
          throw Error('unexpected wait');
        },
        async get(path) {
          if (path === '/git/matching-refs/heads/ci/managed/')
            return f.other
              ? [
                  route,
                  {
                    ref: `refs/heads/ci/managed/${'1'.repeat(64)}`,
                    object: {
                      type: 'commit',
                      sha: f.other === 'duplicate' ? head : 'd'.repeat(40),
                    },
                  },
                ]
              : [route];
          if (path === `/commits/${'d'.repeat(40)}/statuses?per_page=100`) {
            if (f.other === 'moved') f.drift = true;
            return f.other === 'ambiguous'
              ? [{ context: `turas/webkit/${lines[0].split(' ')[1]}` }]
              : [];
          }
          if (path === `/git/ref/heads/ci/managed/${key}`)
            return f.drift ? { ...route, object: { type: 'commit', sha: 'e'.repeat(40) } } : route;
          assert.equal(path, `/commits/${head}/statuses?per_page=100`);
          f.reads++;
          const challenge = lines[0].split(' ')[1];
          const context = `turas/webkit/${challenge}`;
          const message = JSON.stringify([
            'turas-webkit/v1',
            f.signedOrigin,
            1504831682,
            ref,
            head,
            projection,
            challenge,
            f.state,
            digest,
          ]);
          const signature = sign(null, Buffer.from(message), privateKey).toString('base64url');
          const row = f.change({
            context,
            state: f.state,
            description: `v1:${Buffer.from(digest, 'hex').toString('base64url')}:${signature}`,
            id: 17,
            creator: { id: 14141920 },
            target_url: null,
            url: `https://api.github.com/repos/mcteer/turas/statuses/${head}`,
          });
          return f.duplicate ? [row, row] : [{ context: 'turas/webkit/previous' }, row];
        },
      });
    },
  };
  return f;
}
for (const [exit, state] of ['success', 'failure', 'error'].entries())
  test(`native task receives signed ${state} and launches WebKit only on success`, async () => {
    const f = fixture();
    f.state = state;
    assert.equal(await f.run(), exit);
    assert.equal(f.launches, exit === 0 ? 1 : 0);
    assert.equal(f.lines.length, 2);
    assert.match(f.lines[0], new RegExp(`^TURAS_WEBKIT_REQUEST_V1 [a-f0-9]{64} ${projection}$`));
    assert.equal(f.lines[1], `TURAS_WEBKIT_GATE_V1 ${digest}`);
  });
test('native task rejects duplicate, drift, wrong owner and substituted outcomes', async () => {
  for (const options of [
    { signedOrigin: 'https://other.vercel.app' },
    { duplicate: true },
    { drift: true },
    ...['creator', 'state', 'target_url', 'description', 'url', 'id'].map((k) => ({
      change: (s: Record<string, unknown>) => ({ ...s, [k]: k === 'state' ? 'failure' : 'bad' }),
    })),
  ]) {
    const f = Object.assign(fixture(), options);
    await assert.rejects(f.run());
    assert.equal(f.lines.length, 1);
    assert.equal(f.launches, 0);
  }
});
test('withdrawn task cannot emit or accept a result', async () => {
  const f = fixture();
  f.controller.abort();
  await assert.rejects(f.run());
  assert.deepEqual(f.lines, []);
  assert.equal(f.reads, 0);

  const a = fixture(),
    b = fixture();
  await a.run();
  await b.run();
  assert.notEqual(a.lines[0], b.lines[0]);
});

test('separate correction lane cannot move or duplicate the selected head during readback', async () => {
  for (const other of ['moved', 'duplicate', 'ambiguous', 'separate']) {
    const f = fixture();
    f.other = other;
    if (other === 'separate') assert.equal(await f.run(), 0);
    else {
      await assert.rejects(f.run());
      assert.ok(!f.lines.some((line) => line.startsWith('TURAS_WEBKIT_GATE_V1')));
    }
  }
});
