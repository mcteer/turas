import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { Fields } from '../issues.ts';
import { type AdvisoryState, catchUp } from '../main.ts';
import type { Finding, OwnerAction } from '../recommendations.ts';
import { initializeRecords, openRecords } from '../records.ts';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const week = 604800000;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'advisory-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [join(root, 'ledger'), join(root, 'pin')] as const;
  initializeRecords(...files);
  const scope = { owner: 'reviewer', revision: hash('instruction') };
  const finding = (n: number, patch: Partial<Finding> = {}): Finding => ({
    ...scope,
    instruction: 'recovery',
    expectation: 'Show confirmation.',
    cause: 'prompt',
    impact: 'False success.',
    behavior: 'Require evidence.',
    improvement: 'No false success.',
    check: 'Planned work is not complete.',
    ref: hash(String(n)),
    occurrence: `event-${n}`,
    source: 'check',
    confirmed: true,
    verified: 1,
    sanitized: true,
    critical: false,
    sensitive: false,
    attribution: 'strong',
    ...patch,
  });
  const target = {
    ownerId: 11,
    repositoryId: 13,
    repository: 'fixture/private',
    audience: hash('group'),
    sender: 17,
  };
  const f = {
    now: 100,
    enabled: true,
    allowed: true,
    offline: false,
    lose: true,
    reads: 0,
    writes: 0,
    batch: [] as Finding[],
    revoked: new Set<string>(),
    onRead: () => {},
    state: {
      queue: { items: [], findings: [], escalated: [] },
      lastSweep: 100,
      pending: [],
    } as AdvisoryState,
  };
  let fields: Fields | undefined;
  const run = (reason: 'check' | 'feedback' | 'weekly' | 'owner', action?: OwnerAction) =>
    catchUp(
      reason,
      {
        now: () => f.now,
        enabled: () => f.enabled,
        scope: () => (f.allowed ? scope : null),
        async transaction<T>(apply: (s: AdvisoryState) => T) {
          const next = structuredClone(f.state);
          const value = apply(next);
          f.state = next;
          return value;
        },
        findings() {
          f.reads++;
          return f.batch;
        },
        outcome: () => null,
        authorized: (r) => !f.revoked.has(r),
        delivery: {
          mode: 'controlled',
          records: openRecords(...files),
          lock: async (_id, work) => work(),
          current: async (id) => {
            const row = f.state.queue.items.find((i) => i.id === id);
            assert(row);
            const last = f.state.queue.findings.at(-1);
            assert(last);
            return {
              ...row,
              target,
              authorized: f.allowed,
              granted: true,
              sensitive: false,
              actionable: true,
              fields: {
                title: 'Review recovery guidance',
                reference: id,
                impact: last.impact,
                behavior: last.behavior,
                check: last.check,
                role: 'reviewer',
              },
            };
          },
          approved: () => true,
          destination: async () => ({
            ...target,
            visibility: 'private',
            scope: 'issues:write',
            active: true,
          }),
          readback: async () => {
            f.onRead();
            if (f.offline) throw Error('private');
            return {
              complete: true,
              issues: fields
                ? [{ repositoryId: 13, issueId: 123, number: 4, sender: 17, open: true, fields }]
                : [],
            };
          },
          create: async (_, copy) => {
            f.writes++;
            fields = copy;
            if (f.lose) {
              f.offline = true;
              throw Error('lost');
            }
          },
          update: async (_, number, copy) => {
            assert.equal(number, 4);
            fields = copy;
            f.writes++;
          },
        },
      },
      action,
    );
  return { f, run, finding };
}
test('weekly sweep catches missed feedback at seven days, reconciles loss without duplicate work and tracks one material update', async (t) => {
  const { f, run, finding } = fixture(t);
  f.batch = [finding(1)];
  assert.equal((await run('check')).state, 'reviewed');
  f.batch = [finding(2, { source: 'feedback' })];
  f.now += week - 1;
  assert.equal((await run('weekly')).state, 'idle');
  assert.equal(f.reads, 1);
  f.now++;
  const first = await run('weekly');
  assert.equal(first.notices, 1);
  assert.equal(f.writes, 1);
  assert.equal(f.state.pending.length, 1);
  assert(!JSON.stringify(first).includes('False success'));
  f.offline = false;
  f.batch = [];
  await run('check');
  assert.equal(f.state.pending.length, 0);
  assert.equal(f.writes, 1);
  const id = f.state.queue.items[0].id;
  const due = f.now + week;
  await run('owner', { id, status: 'deferred', reason: 'Await evidence.', due });
  f.now = due;
  assert.equal((await run('weekly')).notices, 0);
  assert.equal(f.writes, 1);
  f.batch = [
    finding(3, { verified: f.now, source: 'feedback', check: 'Interrupted work is not complete.' }),
  ];
  assert.equal((await run('feedback')).notices, 1);
  assert.equal(f.writes, 2);
  assert.equal((await run('feedback')).notices, 0);
  assert.equal(f.writes, 2);
  await run('owner', { id, status: 'dismissed', reason: 'Reviewed.' });
  assert.equal(f.writes, 2);
});
test('inactive schedule and empty sweep do no advisory work; outage routes, confidential incident escalates once', async (t) => {
  const { f, run, finding } = fixture(t);
  f.now += week;
  f.enabled = false;
  assert.equal((await run('weekly')).state, 'idle');
  assert.equal(f.reads, 0);
  f.enabled = true;
  assert.equal((await run('weekly')).notices, 0);
  assert.deepEqual(f.state.queue, { items: [], findings: [], escalated: [] });
  f.batch = [
    finding(1, { cause: 'outage' }),
    finding(2, { critical: true, sensitive: true, cause: 'tool' }),
  ];
  const r = await run('check');
  assert.equal(r.escalations, 1);
  assert.equal(r.routes, 2);
  assert.equal((await run('check')).escalations, 0);
  assert.equal(f.writes, 0);
});
test('withdrawal prevents recovery and owner action, unrelated trigger types cannot import feedback', async (t) => {
  const { f, run, finding } = fixture(t);
  f.batch = [finding(1), finding(2, { source: 'feedback' })];
  await run('check');
  assert.equal(f.writes, 0);
  await run('feedback');
  assert.equal(f.writes, 1);
  f.revoked.add(finding(1).ref);
  f.offline = false;
  f.batch = [];
  assert.equal((await run('check')).visible, 0);
  assert.equal(f.state.pending.length, 1);
  const id = f.state.queue.items[0].id;
  assert.equal((await run('owner', { id, status: 'accepted', reason: 'Stale' })).state, 'blocked');
  f.allowed = false;
  assert.equal((await run('check')).state, 'blocked');
  assert.equal(f.writes, 1);
});

test('revocation during provider readback hides even aggregate totals and stops filing', async (t) => {
  const { f, run, finding } = fixture(t);
  f.batch = [finding(1), finding(2)];
  f.onRead = () => f.revoked.add(finding(2).ref);
  const response = await run('check');
  assert.equal(f.writes, 0);
  assert.equal(response.visible, 0);
  assert.equal(response.notices, 0);
  assert.equal(f.state.outbox?.length, 0);
});
test('a newer material notice supersedes undelivered copy instead of queuing the same reference twice', async (t) => {
  const { f, run, finding } = fixture(t);
  f.batch = [finding(1), finding(2)];
  f.lose = false;
  await run('check');
  f.batch = [finding(3, { check: 'Interrupted work remains incomplete.' })];
  await run('check');
  assert.equal(f.writes, 2);
  assert.equal(f.state.outbox?.flatMap((r) => r.notices).length, 1);
});
