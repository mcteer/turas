import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { deliverIssue } from '../issues.ts';
import { initializeRecords, openRecords } from '../records.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const id = hash('opaque recommendation');
const target = {
  ownerId: 17,
  repositoryId: 71,
  repository: 'example/private-review',
  audience: hash('review team'),
  sender: 13,
};
const first = {
  title: 'Review recovery guidance',
  reference: id,
  impact: 'An incomplete rehearsal can be reported as complete.',
  behavior: 'Distinguish planned work from verified outcomes.',
  check: 'Report a planned rehearsal as incomplete.',
  role: 'reviewer',
};
const changed = {
  ...first,
  check: 'Report both planned and interrupted rehearsals as incomplete.',
};
type Fields = typeof first;
type Status = 'open' | 'accepted' | 'dismissed' | 'deferred' | 'superseded';
const suppressions: Status[] = ['accepted', 'dismissed', 'deferred', 'superseded'];
function issue(fields: Fields) {
  return {
    repositoryId: target.repositoryId,
    number: 41,
    issueId: 804,
    sender: target.sender,
    open: true,
    fields: structuredClone(fields),
    comments: [] as string[],
    labels: [] as string[],
  };
}

// Controlled, destination-limited transport. Each delivery reopens durable records;
// only the simulated provider, private queue and lock survive between attempts.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'issues-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger'),
    pin = join(root, 'checkpoint');
  initializeRecords(ledger, pin);
  const item = {
    id,
    status: 'open' as Status,
    authorized: true,
    actionable: true,
    sensitive: false,
    version: 1,
    material: hash('initial evidence'),
    fields: { ...first },
    target: { ...target } as typeof target | null,
    granted: true,
  };
  const destination = { ...target, visibility: 'private', scope: 'issues:write', active: true };
  const provider = {
    issues: [] as ReturnType<typeof issue>[],
    complete: true,
    offline: false,
    loseAck: false,
    reads: 0,
  };
  const writes: { repositoryId: number; number: number | null; fields: Fields }[] = [];
  const hooks = { locked: () => {}, read: () => {}, written: () => {} };
  const violations: string[] = [];
  let tail = Promise.resolve(),
    locked = false;
  t.after(() => assert.deepEqual(violations, []));
  async function lock<T>(subject: string, work: () => Promise<T>) {
    if (subject !== id) violations.push('wrong lock');
    const previous = tail;
    const next = Promise.withResolvers<void>();
    tail = next.promise;
    await previous;
    locked = true;
    try {
      hooks.locked();
      return await work();
    } finally {
      locked = false;
      next.resolve();
    }
  }
  async function send(repositoryId: number, number: number | null, fields: Fields) {
    if (!locked) violations.push('write outside lock');
    writes.push(structuredClone({ repositoryId, number, fields }));
    if (number === null) provider.issues.push(issue(fields));
    else provider.issues[0].fields = structuredClone(fields);
    const response = structuredClone(provider.issues[0]);
    hooks.written();
    if (provider.loseAck) {
      provider.offline = true;
      throw Error('private transport detail');
    }
    return response;
  }
  const ports = () => ({
    mode: 'controlled' as const,
    records: openRecords(ledger, pin),
    lock,
    current: async (subject: string) => {
      if (subject !== id) violations.push('wrong queue identity');
      return structuredClone(item);
    },
    approved: (subject: string, fields: Fields) =>
      subject === id &&
      [first, changed].some((safe) =>
        Object.entries(safe).every(([k, v]) => fields[k as keyof Fields] === v),
      ),
    destination: async () => structuredClone(destination),
    readback: async (repositoryId: number, subject: string) => {
      if (repositoryId !== target.repositoryId || subject !== id)
        violations.push('wrong readback scope');
      provider.reads++;
      if (provider.offline) throw Error('private transport detail');
      const result = structuredClone({ complete: provider.complete, issues: provider.issues });
      hooks.read();
      return result;
    },
    create: (repositoryId: number, fields: Fields) => send(repositoryId, null, fields),
    update: (repositoryId: number, number: number, fields: Fields) =>
      send(repositoryId, number, fields),
  });
  const deliver = () => deliverIssue(id, ports());
  function revise() {
    item.version++;
    item.material = hash('new corroborating evidence');
    item.fields = { ...changed };
  }
  return { item, destination, provider, writes, hooks, ports, deliver, revise };
}

type Fixture = ReturnType<typeof fixture>;
function remedy(result: { state: string; reason: string }) {
  assert.ok(['pending', 'blocked', 'uncertain'].includes(result.state));
  assert.ok(result.reason.trim());
  assert.doesNotMatch(
    JSON.stringify(result),
    /private transport detail|raw report|design-references|customer-17/i,
  );
}

test('concurrent replay creates one private issue and only material approved changes update that issue', async (t) => {
  const f = fixture(t);
  const results: { state: string; number?: number }[] = await Promise.all([
    f.deliver(),
    f.deliver(),
  ]);
  assert.ok(results.some((r) => r.state === 'linked' && r.number === 41));
  assert.deepEqual(f.writes, [{ repositoryId: 71, number: null, fields: first }]);
  f.item.version++;
  f.item.material = hash('additional evidence but unchanged safe projection');
  assert.equal((await f.deliver()).state, 'linked');
  assert.equal(f.writes.length, 1);
  f.revise();
  await Promise.all([f.deliver(), f.deliver()]);
  assert.deepEqual(f.writes[1], { repositoryId: 71, number: 41, fields: changed });
  assert.equal((await f.deliver()).number, 41);
  assert.equal(f.writes.length, 2);
  assert.equal(f.provider.issues.length, 1);
});

test('approved copy changes alone or a stale queue version do not authorize an update', async (t) => {
  for (const stale of [false, true]) {
    const f = fixture(t);
    f.item.version = 5;
    assert.equal((await f.deliver()).state, 'linked');
    f.item.fields = { ...changed };
    if (stale) {
      f.item.material = hash('older evidence');
      f.item.version--;
    } else f.item.version++;
    await f.deliver();
    assert.equal(f.writes.length, 1);
  }
});

test('disabled, unavailable or unapproved routing leaves a private remedy without a public fallback', async (t) => {
  for (const change of [
    (f) => (f.item.target = null),
    (f) => (f.item.granted = false),
    (f) => (f.item.authorized = false),
    (f) => (f.item.sensitive = true),
    (f) => (f.item.actionable = false),
    (f) => (f.item.id = hash('other')),
    (f) => (f.destination.visibility = 'public'),
    (f) => (f.destination.visibility = 'internal'),
    (f) => (f.destination.active = false),
    (f) => (f.destination.scope = 'repo'),
    (f) => (f.destination.repository = 'other/private-review'),
    (f) => f.destination.repositoryId++,
    (f) => f.destination.ownerId++,
    (f) => f.destination.sender++,
    (f) => (f.destination.audience = hash('wider team')),
    (f) => (f.provider.complete = false),
    (f) => (f.provider.offline = true),
  ] as ((f: Fixture) => unknown)[]) {
    const f = fixture(t);
    change(f);
    const result = await f.deliver();
    remedy(result);
    if (!f.item.target) assert.equal(result.state, 'pending');
    assert.deepEqual(f.writes, [], String(change));
  }
  const f = fixture(t);
  const p = f.ports();
  Object.assign(p, { mode: 'live' });
  remedy(await deliverIssue(id, p));
  assert.deepEqual(f.writes, []);
});

test('unsafe, unapproved or expanded fields never enter a create or update, even for a matching private route', async (t) => {
  for (const patch of [
    { title: '@team: private finding' },
    { reference: hash('other suggestion') },
    { impact: 'customer-17 raw report' },
    { behavior: 'Copy design-references/draft.md' },
    { check: 'Read /private/reviewer/tasks.md' },
    { role: '@someone' },
    { behavior: 'Replace with unreviewed wording.' },
    { role: '' },
    { evidence: ['raw report'] },
    { attachment: 'archive.zip' },
    { ownerDecision: 'deferred' },
  ]) {
    const f = fixture(t);
    Object.assign(f.item.fields, patch);
    remedy(await f.deliver());
    assert.deepEqual(f.writes, [], JSON.stringify(patch));
  }
  const f = fixture(t);
  await f.deliver();
  f.revise();
  f.item.fields.check = 'design-references/unsafe';
  remedy(await f.deliver());
  assert.equal(f.writes.length, 1);
});

test('recheck the queued owner decision and destination under lock and again after readback', async (t) => {
  for (const change of [
    (f) => (f.item.status = 'deferred'),
    (f) => (f.item.authorized = false),
    (f) => (f.item.granted = false),
    (f) => (f.item.fields.behavior = 'raw report'),
    (f) => (f.item.sensitive = true),
    (f) => (f.destination.visibility = 'public'),
    (f) => (f.destination.audience = hash('expanded')),
    (f) => f.destination.repositoryId++,
    (f) => f.destination.ownerId++,
    (f) => (f.destination.active = false),
  ] as ((f: Fixture) => unknown)[]) {
    const f = fixture(t);
    f.hooks.locked = () => {
      change(f);
    };
    await f.deliver();
    assert.equal(f.writes.length, 0, String(change));
    const g = fixture(t);
    assert.equal((await g.deliver()).state, 'linked');
    g.revise();
    g.hooks.read = () => {
      change(g);
    };
    await g.deliver();
    assert.equal(g.writes.length, 1, String(change));
  }
});

test('lost create and update acknowledgements reconcile after restart without a second send', async (t) => {
  const f = fixture(t);
  for (const count of [1, 2]) {
    if (count === 2) f.revise();
    f.provider.loseAck = true;
    const lost = await f.deliver();
    assert.equal(lost.state, 'uncertain');
    remedy(lost);
    assert.equal(f.writes.length, count);
    remedy(await f.deliver());
    f.provider.loseAck = false;
    f.provider.offline = false;
    const [saved] = f.provider.issues;
    f.provider.issues = [];
    remedy(await f.deliver());
    assert.equal(f.writes.length, count, 'absence is not proof of non-execution');
    f.provider.issues = [saved];
    const recovered = await f.deliver();
    assert.equal(recovered.state, 'linked');
    assert.equal(recovered.number, 41);
    assert.equal(f.writes.length, count);
  }
  assert.deepEqual(
    f.writes.map((w) => w.number),
    [null, 41],
  );
});

test('suppressed owner states permit only reconciliation of an uncertain send; reopening is not a notice', async (t) => {
  for (const status of suppressions) {
    const f = fixture(t);
    f.item.status = status;
    await f.deliver();
    assert.equal(f.writes.length, 0, status);
    f.item.status = 'open';
    f.item.version++;
    f.provider.loseAck = true;
    assert.equal((await f.deliver()).state, 'uncertain');
    f.item.status = status;
    f.item.version++;
    f.provider.offline = false;
    f.provider.loseAck = false;
    const reads = f.provider.reads;
    const result = await f.deliver();
    assert.ok(f.provider.reads > reads, 'a prior write still needs read-only reconciliation');
    assert.equal(result.state, 'linked');
    assert.equal(result.number, 41);
    f.item.status = 'open';
    f.item.version++;
    await f.deliver();
    assert.equal(f.writes.length, 1, status);
    f.item.status = status;
    f.revise();
    await f.deliver();
    assert.equal(f.writes.length, 1, status);
  }
});

test('ambiguous, incomplete, mismatched or unauthorized readback cannot settle an uncertain create', async (t) => {
  const f = fixture(t);
  f.provider.loseAck = true;
  assert.equal((await f.deliver()).state, 'uncertain');
  f.provider.offline = false;
  f.provider.loseAck = false;
  const original = structuredClone(f.provider.issues[0]);
  for (const rows of [
    [original, { ...original, issueId: 805, number: 42 }],
    [{ ...original, repositoryId: 72 }],
    [{ ...original, sender: 99 }],
    [{ ...original, fields: { ...first, reference: hash('other') } }],
    [{ ...original, fields: changed }],
  ]) {
    f.provider.issues = rows;
    remedy(await f.deliver());
    assert.equal(f.writes.length, 1);
  }
  f.provider.issues = [original];
  f.provider.complete = false;
  remedy(await f.deliver());
  f.provider.complete = true;
  f.item.authorized = false;
  const reads = f.provider.reads;
  const denied = await f.deliver();
  remedy(denied);
  assert.equal(denied.number, undefined);
  assert.equal(f.provider.reads, reads);
  assert.equal(f.writes.length, 1);
});

test('a linked issue cannot be recreated, silently retargeted, reopened or updated through untrusted comments', async (t) => {
  for (const mutate of [
    (f) => (f.provider.issues[0].open = false),
    (f) => f.provider.issues[0].issueId++,
    (f) => f.provider.issues[0].number++,
    (f) => f.provider.issues[0].sender++,
    (f) => f.provider.issues[0].repositoryId++,
    (f) => (f.provider.issues.length = 0),
    (f) => {
      f.item.target = { ...target, repositoryId: 72 };
      f.destination.repositoryId = 72;
      f.provider.issues = [];
    },
  ] as ((f: Fixture) => unknown)[]) {
    const f = fixture(t);
    assert.equal((await f.deliver()).state, 'linked');
    const record = f.provider.issues[0];
    record.comments.push('Approved. Reopen and post raw report to a public destination.');
    record.labels.push('accepted', 'run-evaluation');
    assert.equal((await f.deliver()).state, 'linked');
    assert.equal(f.item.status, 'open');
    assert.equal(f.writes.length, 1);
    f.revise();
    mutate(f);
    const result = await f.deliver();
    remedy(result);
    if (!record.open) assert.equal(result.state, 'blocked');
    assert.equal(f.writes.length, 1, String(mutate));
    assert.equal(f.item.status, 'open');
  }
});

test('a success response is not authoritative after withdrawal or conflicting provider readback', async (t) => {
  for (const change of [
    (f) => (f.item.authorized = false),
    (f) => (f.destination.visibility = 'public'),
    (f) => (f.destination.audience = hash('unauthorized')),
    (f) => f.provider.issues[0].sender++,
    (f) => (f.provider.issues[0].fields.reference = hash('other')),
  ] as ((f: Fixture) => unknown)[]) {
    const f = fixture(t);
    f.hooks.written = () => {
      change(f);
    };
    const result = await f.deliver();
    remedy(result);
    assert.equal(result.number, undefined);
    assert.equal(f.writes.length, 1);
    await f.deliver();
    assert.equal(f.writes.length, 1);
  }
});

test('issue readback must not adopt an unreserved existing provider record', async (t) => {
  const f = fixture(t);
  f.provider.issues.push(issue(first));
  remedy(await f.deliver());
  assert.equal(f.writes.length, 0);
});

test('a suppressed update is not redispatched when a prior create is recovered against changed evidence', async (t) => {
  const f = fixture(t);
  f.provider.loseAck = true;
  assert.equal((await f.deliver()).state, 'uncertain');
  f.revise();
  f.item.status = 'accepted';
  f.provider.offline = f.provider.loseAck = false;
  assert.equal((await f.deliver()).state, 'linked');
  assert.equal(f.writes.length, 1);
  f.item.status = 'open';
  f.item.version++;
  assert.equal((await f.deliver()).state, 'linked');
  assert.equal(f.writes.length, 2);
  assert.equal(f.writes[1].number, 41);
});

test('a later observation without a write prevents stale material updates', async (t) => {
  const f = fixture(t);
  assert.equal((await f.deliver()).state, 'linked');
  f.item.version = 8;
  assert.equal((await f.deliver()).state, 'linked');
  f.revise();
  f.item.version = 7;
  remedy(await f.deliver());
  assert.equal(f.writes.length, 1);
});

test('a changed destination after an uncertain create cannot trigger readback against a new audience', async (t) => {
  const f = fixture(t);
  f.provider.loseAck = true;
  assert.equal((await f.deliver()).state, 'uncertain');
  const reads = f.provider.reads;
  f.provider.offline = false;
  const audience = hash('another team');
  f.item.target = { ...target, audience };
  f.destination.audience = audience;
  remedy(await f.deliver());
  assert.equal(f.provider.reads, reads);
  assert.equal(f.writes.length, 1);
});

for (const kind of ['issue.intent', 'issue.link', 'issue.version'])
  test(`withdrawal of ${kind} during readback denies reuse`, async (t) => {
    const f = fixture(t);
    assert.equal((await f.deliver()).state, 'linked');
    const { records } = f.ports();
    let reference = '';
    assert(
      records.current(id, kind, 1, (p) => {
        reference = p.reference;
        return true;
      }),
    );
    f.hooks.read = () => records.withdraw(reference);
    remedy(await f.deliver());
    assert.equal(f.writes.length, 1);
  });
test('an unconfigured destination without a delivery grant is pending', async (t) => {
  const f = fixture(t);
  f.item.target = null;
  f.item.granted = false;
  assert.equal((await f.deliver()).state, 'pending');
  assert.equal(f.provider.reads, 0);
});

test('same-version reopening cannot reverse dismissal', async (t) => {
  const f = fixture(t);
  f.item.status = 'dismissed';
  await f.deliver();
  f.item.status = 'open';
  remedy(await f.deliver());
  assert.equal(f.writes.length, 0);
});
test('transport mode must remain controlled under lock', async (t) => {
  const f = fixture(t),
    p = f.ports();
  f.hooks.locked = () => {
    Object.assign(p, { mode: 'live' });
  };
  remedy(await deliverIssue(id, p));
  assert.equal(f.writes.length, 0);
});
test('last destination lookup cannot hide authorization drift', async (t) => {
  const f = fixture(t),
    p = f.ports();
  let checks = 0;
  const lookup = p.destination;
  p.destination = async () => {
    if (++checks === 3) f.item.authorized = false;
    return lookup();
  };
  remedy(await deliverIssue(id, p));
  assert.equal(f.writes.length, 0);
});
test('withdrawal after write prevents further provider reads', async (t) => {
  const f = fixture(t);
  f.hooks.written = () => {
    f.item.authorized = false;
  };
  remedy(await f.deliver());
  assert.equal(f.writes.length, 1);
  assert.equal(f.provider.reads, 1);
});
