import assert from 'node:assert/strict';
import test from 'node:test';
import { Sandbox } from '@vercel/sandbox';
import { SdkTransport } from '../sdk-transport.ts';
import { isDenyAllPolicy } from '../transport.ts';
import { response } from './host-fixture.ts';

/**
 * The provider splits one sandbox observation across two records: the sandbox
 * record carries identity/resource fields (name, image, persistent) and the
 * session record carries the runtime fields. The SessionObservation contract
 * requires the flattened view; these tests pin that flattening and its
 * fail-closed behavior (cycle-5 defect: identity fields were absent, so every
 * post-create observation threw 'session observation mismatch').
 */
const CREDS = { token: 'tok', teamId: 'team_test1', projectId: 'prj_test1' };
const NAME = 'turas-test-sandbox';

const SESSION_RECORD = {
  id: 'sbx_1',
  runtime: 'node22',
  architecture: 'amd64',
  requestedAt: 1,
  startedAt: 2,
  status: 'running',
  vcpus: 2,
  memory: 4096,
  timeout: 1_500_000,
  region: 'iad1',
  cwd: '/vercel',
  workloadType: 'sandbox',
  createdAt: 1,
  updatedAt: 2,
  interactivePort: 1,
  networkPolicy: { mode: 'custom', allowedDomains: ['a.example'] },
  sourceSandboxName: NAME,
  projectId: 'prj_test1',
};
const SANDBOX_RECORD = {
  name: NAME,
  currentSessionId: 'sbx_1',
  status: 'running',
  persistent: false,
  architecture: 'amd64',
  image: 'vercel/sandbox/node@sha256:abc',
  timeout: 1_500_000,
  networkPolicy: { mode: 'custom', allowedDomains: ['a.example'] },
};

const noSessions = {
  match: (u: string) => u.includes('/v2/sandboxes/sessions?'),
  body: { sessions: [], pagination: { count: 0, next: null } },
};
const noSnapshots = {
  match: (u: string) => u.includes('/v2/sandboxes/snapshots?'),
  body: { snapshots: [], pagination: { count: 0, next: null } },
};

function stubFetch(routes: Array<{ match: (url: string) => boolean; body: unknown }>) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  const stubbed = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    for (const route of routes) if (route.match(url)) return response(200, route.body);
    return response(404, {});
  }) as typeof fetch;
  globalThis.fetch = stubbed;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('observe flattens identity fields from the sandbox record onto the session observation', async () => {
  const stub = stubFetch([
    noSnapshots,
    noSessions,
    {
      match: (u) => u.includes(`/v2/sandboxes/${NAME}?`),
      body: { sandbox: SANDBOX_RECORD, session: SESSION_RECORD, resumed: false },
    },
  ]);
  try {
    const transport = new SdkTransport(CREDS);
    const out = await transport.observe(NAME, AbortSignal.timeout(5_000));
    assert.equal(out.removed, false);
    assert.ok(out.session);
    // The session record carries the runtime fields...
    assert.equal(out.session.id, 'sbx_1');
    assert.equal(out.session.status, 'running');
    assert.equal(out.session.timeout, 1_500_000);
    assert.equal(out.session.projectId, 'prj_test1');
    // ...the sandbox record carries the identity/resource fields the
    // SessionObservation contract requires.
    assert.equal(out.session.name, NAME);
    assert.equal(out.session.image, 'vercel/sandbox/node@sha256:abc');
    assert.equal(out.session.persistent, false);
    assert.equal((out.session as { resumed?: boolean }).resumed, false);
  } finally {
    stub.restore();
  }
});

test('isDenyAllPolicy accepts the provider read-back shapes only', () => {
  // The provider reads a denied policy back as {mode:'deny-all'}; custom
  // policies and other values are not denials (cycle-5 defect: the string
  // comparison never matched the object read-back).
  assert.equal(isDenyAllPolicy('deny-all'), true);
  assert.equal(isDenyAllPolicy({ mode: 'deny-all' }), true);
  assert.equal(isDenyAllPolicy({ mode: 'custom', allowedDomains: ['a.example'] }), false);
  assert.equal(isDenyAllPolicy('allow-all'), false);
  assert.equal(isDenyAllPolicy(null), false);
  assert.equal(isDenyAllPolicy(undefined), false);
});

test('observe fails closed when the sandbox record is absent', async () => {
  const sessionOnly: Record<string, unknown> = { ...SESSION_RECORD };
  delete sessionOnly.sourceSandboxName;
  const stub = stubFetch([
    noSnapshots,
    noSessions,
    {
      match: (u) => u.includes(`/v2/sandboxes/${NAME}?`),
      body: { session: sessionOnly, resumed: false },
    },
  ]);
  try {
    const transport = new SdkTransport(CREDS);
    const out = await transport.observe(NAME, AbortSignal.timeout(5_000));
    assert.ok(out.session);
    // No provider-sourced name/image/persistent: the port layer must reject
    // these observations instead of passing undefined through silently.
    assert.equal(out.session.name, undefined);
    assert.equal(out.session.image, undefined);
    assert.equal(out.session.persistent, undefined);
  } finally {
    stub.restore();
  }
});
test('a missing sandbox still has an independent, scoped snapshot inventory', async (t) => {
  const snapshots = [{ id: 'leftover' }];
  const stub = stubFetch([
    { ...noSnapshots, body: { snapshots, pagination: { count: 1, next: null } } },
    noSessions,
  ]);
  t.after(stub.restore);
  const out = await new SdkTransport(CREDS).observe(NAME, AbortSignal.timeout(5_000));
  assert.equal(out.removed, true);
  assert.deepEqual(out.snapshots, snapshots);
  const call = stub.calls.find(noSnapshots.match);
  assert.ok(call);
  const query = new URL(call).searchParams;
  assert.equal(query.get('teamId'), CREDS.teamId);
  assert.equal(query.get('project'), CREDS.projectId);
  assert.equal(query.get('name'), NAME);
});

test('unavailable or incomplete snapshot inventories cannot prove absence', async () => {
  for (const body of [
    undefined,
    {},
    { snapshots: [] },
    { snapshots: [], pagination: { count: 1, next: null } },
    { snapshots: [], pagination: { count: 0, next: 'more' } },
  ]) {
    const stub = stubFetch([
      noSessions,
      { match: (u) => body !== undefined && noSnapshots.match(u), body },
    ]);
    try {
      await assert.rejects(
        new SdkTransport(CREDS).observe(NAME, AbortSignal.timeout(5_000)),
        /snapshot/,
      );
    } finally {
      stub.restore();
    }
  }
});

test('stop after lost ACK resolves by name without resuming and checks the session before mutation', async (t) => {
  const signal = AbortSignal.timeout(5_000);
  let stops = 0;
  t.mock.method(Sandbox, 'get', async (options: { name: string; resume: boolean }) => {
    assert.equal(options.name, NAME);
    assert.equal(options.resume, false);
    return {
      name: NAME,
      currentSession: () => ({ sessionId: SESSION_RECORD.id }),
      async stop() {
        stops++;
        return { id: SESSION_RECORD.id, stoppedAt: 10, status: 'stopped' };
      },
    };
  });
  await assert.rejects(
    new SdkTransport(CREDS).stop('other', NAME, signal),
    /stop session mismatch/,
  );
  assert.equal(stops, 0);
  assert.equal(await new SdkTransport(CREDS).stop(SESSION_RECORD.id, NAME, signal), 10);
  assert.equal(stops, 1);
});
