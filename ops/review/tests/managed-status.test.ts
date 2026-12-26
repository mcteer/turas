import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { requestChecks, verifyResponse } from '../../../scripts/baseline/ci-request.ts';
import { verifyManaged } from '../ci.ts';
import { runManagedTask } from '../main.ts';
import { confirmedPublication, publishReceipt, type StatusBody } from '../managed-status.ts';
import { epoch, fixture } from './ci-fixture.ts';
import { managedFixture } from './managed-fixture.ts';

test('native challenge drives one authorized guest and signed retirement, never a second execution', async (t) => {
  const s = setup();
  const { f, request, ports, events } = managedFixture(t, s.pin.ref);
  const { head, projection } = request.approved.candidate;
  const lines: string[] = [];
  f.messages = () => lines;
  f.tree.repositories.opaque = { owner: 'mcteer', name: 'turas' };
  for (const row of [f.invocation, ...f.history]) {
    row.status = 'jobs_on_hive_dispatched';
    row.ref = s.pin.ref;
    Reflect.deleteProperty(row, 'completed');
    Reflect.deleteProperty(row, 'runConclusion');
  }
  for (const run of [f.job.run, f.task.run]) Reflect.deleteProperty(run, 'completed');
  const route = { ref: s.pin.ref, object: { type: 'commit', sha: head } };
  const result = await requestChecks(projection, {
    signal: new AbortController().signal,
    emit: (line) => lines.push(line),
    pause: async () => assert.fail(),
    async get(path) {
      if (path.startsWith('/git/matching-refs/')) return [route];
      if (path.startsWith('/git/ref/')) return route;
      request.challenge = f.receipt.challenge = lines[0].split(' ')[1];
      const host = {
        ...ports,
        get: async (path: string) => structuredClone(f.read(path)),
        status: {
          key: s.key,
          scope: async () => ({
            repositoryId: 1504831682,
            ref: route.ref,
            head,
            writer: 14141920,
            exclusive: true,
          }),
          read: async () => structuredClone(s.rows),
          authorize: async () => ({ plan: request.plan, receipt: f.receipt, provider: f.provider }),
          post: async (sha: string, body: StatusBody) => {
            assert.equal(events.at(-1), 'readback');
            assert.equal(sha, head);
            s.rows.push({
              ...body,
              id: 91,
              creator: { id: 14141920 },
              target_url: null,
              url: `https://api.github.com/repos/mcteer/turas/statuses/${head}`,
            });
          },
        },
      };
      const confirmed = () =>
        confirmedPublication(f.receipt, ports.records, host.status, new AbortController().signal);
      await assert.rejects(confirmed());
      assert.equal((await runManagedTask(request, host)).state, 'published');
      const proof = await confirmed();
      assert.equal(proof.statusId, 91);
      assert.equal(proof.challenge, request.challenge);
      assert.equal(proof.state, 'confirmed');
      s.rows.push({ ...s.rows[0] });
      await assert.rejects(confirmed());
      s.rows.pop();
      assert.notEqual((await runManagedTask(request, host)).state, 'published');
      return s.rows;
    },
  });
  assert.equal(result, 0);
  assert.equal(s.rows.length, 1);
  assert.equal(events.filter((e) => e === 'verify').length, 1);
  assert.equal(lines.length, 2);
});

function setup() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' });
  assert.ok(x);
  const {
    boundary: { plan, receipt, provider },
    approved,
  } = fixture();
  receipt.ref = `refs/heads/ci/managed/${Buffer.from(x, 'base64url').toString('hex')}`;
  const pin = {
    ...approved,
    ref: receipt.ref,
    projection: receipt.projection,
    head: receipt.head,
    challenge: receipt.challenge,
    requestedAt: epoch + 5000,
    resultAt: epoch + 6900,
  };
  const evidence = { plan, receipt, provider };
  const { digest } = verifyManaged(evidence, pin);
  const rows: Record<string, unknown>[] = [];
  const s = {
    pin,
    rows,
    digest,
    provider,
    posts: 0,
    active: true,
    exclusive: true,
    key: privateKey,
    lose: false,
    run: () =>
      publishReceipt(pin, digest, 0, new AbortController().signal, {
        key: s.key,
        scope: async () => ({
          repositoryId: 1504831682,
          ref: pin.ref,
          head: pin.head,
          writer: 14141920,
          exclusive: s.exclusive,
        }),
        authorize: async () => (s.active ? evidence : null),
        read: async () => structuredClone(rows),
        async post(head: string, body: StatusBody) {
          s.posts++;
          assert.equal(head, pin.head);
          assert.deepEqual(Object.keys(body).sort(), ['context', 'description', 'state']);
          rows.push({
            ...body,
            url: `https://api.github.com/repos/mcteer/turas/statuses/${head}`,
            target_url: null,
            id: 91,
            creator: { id: 14141920 },
          });
          if (s.lose) throw Error('lost');
        },
      }),
  };
  return s;
}
test('only the signed digest crosses the status channel; lost ACK is read back without reposting', async () => {
  const s = setup();
  s.lose = true;
  await s.run();
  assert.equal(s.posts, 1);
  assert.deepEqual(verifyResponse(s.pin, s.rows[0]), { digest: s.digest, exit: 0, id: 91 });
  await s.run();
  assert.equal(s.posts, 1);
});
test('wrong key, cancellation, missing retirement or withdrawn authority denies publication', async () => {
  for (const mutate of [
    (s: ReturnType<typeof setup>) => {
      s.key = generateKeyPairSync('ed25519').privateKey;
    },
    (s: ReturnType<typeof setup>) => {
      s.provider.canceled = true;
    },
    (s: ReturnType<typeof setup>) => {
      s.provider.retirement.removedAt = 0;
    },
    (s: ReturnType<typeof setup>) => {
      s.exclusive = false;
    },
    (s: ReturnType<typeof setup>) => {
      s.active = false;
    },
  ]) {
    const s = setup();
    mutate(s);
    await assert.rejects(s.run());
    assert.equal(s.posts, 0);
  }
});
test('ambiguous prior response never causes a replacement write', async () => {
  const s = setup();
  await s.run();
  s.rows.push({ ...s.rows[0] });
  await assert.rejects(s.run());
  assert.equal(s.posts, 1);
});
