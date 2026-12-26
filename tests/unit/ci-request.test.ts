import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { requestChecks } from '../../scripts/baseline/ci-request.ts';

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
    controller: new AbortController(),
    state: 'success',
    duplicate: false,
    other: '',
    drift: false,
    change: (s: Record<string, unknown>) => s,
    async run() {
      return requestChecks(projection, {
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
              ? [{ context: `turas/handoff/${lines[0].split(' ')[1]}` }]
              : [];
          }
          if (path === `/git/ref/heads/ci/managed/${key}`)
            return f.drift ? { ...route, object: { type: 'commit', sha: 'e'.repeat(40) } } : route;
          assert.equal(path, `/commits/${head}/statuses?per_page=100`);
          f.reads++;
          const challenge = lines[0].split(' ')[1];
          const context = `turas/handoff/${challenge}`;
          const message = JSON.stringify([
            'turas-managed/v1',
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
          return f.duplicate ? [row, row] : [{ context: 'turas/handoff/previous' }, row];
        },
      });
    },
  };
  return f;
}
for (const [exit, state] of ['success', 'failure', 'error'].entries())
  test(`native task receives signed ${state} without forwarding guest output`, async () => {
    const f = fixture();
    f.state = state;
    assert.equal(await f.run(), exit);
    assert.equal(f.lines.length, 2);
    assert.match(f.lines[0], new RegExp(`^TURAS_CI_REQUEST_V1 [a-f0-9]{64} ${projection}$`));
    assert.equal(f.lines[1], `TURAS_CI_RESULT_V1 ${digest}`);
  });
test('native task rejects duplicate, drift, wrong owner and substituted outcomes', async () => {
  for (const options of [
    { duplicate: true },
    { drift: true },
    ...['creator', 'state', 'target_url', 'description', 'url', 'id'].map((k) => ({
      change: (s: Record<string, unknown>) => ({ ...s, [k]: k === 'state' ? 'failure' : 'bad' }),
    })),
  ]) {
    const f = Object.assign(fixture(), options);
    await assert.rejects(f.run());
    assert.equal(f.lines.length, 1);
  }
});
test('withdrawn task cannot emit or accept a result', async () => {
  const f = fixture();
  f.controller.abort();
  await assert.rejects(f.run());
  assert.deepEqual(f.lines, []);
  assert.equal(f.reads, 0);
});
test('two attempts never share a challenge', async () => {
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
      assert.ok(!f.lines.some((line) => line.startsWith('TURAS_CI_RESULT_V1')));
    }
  }
});

test('two lanes stay inside the anonymous request budget through a full managed run', async () => {
  const routes = ['1', '2'].map((c) => ({
    ref: `refs/heads/ci/managed/${c.repeat(64)}`,
    object: { type: 'commit', sha: c.repeat(40) },
  }));
  let requests = 0;
  let elapsed = 0;
  await assert.rejects(
    requestChecks(projection, {
      signal: new AbortController().signal,
      emit() {},
      async pause(ms) {
        elapsed = Math.max(elapsed, ms);
      },
      async get(path) {
        requests++;
        return path.startsWith('/git/') ? routes : [];
      },
    }),
    /controller unavailable/,
  );
  assert.ok(requests + 1 <= 60, `including final ref check: ${requests + 1}`);
  assert.ok(elapsed > 1_800_000 && elapsed < 1_860_000);
});

test('public reads respect bounded rate-limit delays and reject other denials', async () => {
  const { publicReader } = await import('../../scripts/baseline/ci-request.ts');
  for (const status of [403, 429]) {
    const delays: number[] = [];
    let calls = 0;
    const get = publicReader(
      new AbortController().signal,
      async () =>
        ++calls === 1
          ? new Response(null, { status, headers: { 'Retry-After': '3' } })
          : Response.json([]),
      async (ms) => {
        delays.push(ms);
      },
    );
    assert.deepEqual(await get('/status'), []);
    assert.deepEqual(delays, [3000]);
  }
  let calls = 0;
  const limited = publicReader(
    new AbortController().signal,
    async () => {
      calls++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
    },
    async () => {},
  );
  await assert.rejects(limited('/status'), /public status unavailable/);
  assert.equal(calls, 5);
  for (const status of [304, 403, 429]) {
    const get = publicReader(
      new AbortController().signal,
      async () => new Response(null, { status }),
    );
    await assert.rejects(get('/status'));
  }
});
