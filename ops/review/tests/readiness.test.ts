import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { reconcileReadiness } from '../readiness.ts';
import { type Candidate, candidateId, initializeRecords, openRecords } from '../records.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function use(id = 'answer-1') {
  return {
    id,
    control: hash('approved'),
    edit: hash('submitted'),
    scope: hash('purpose and binding'),
    model: 'model-1',
    settings: hash('settings'),
    renderer: hash('renderer'),
    tools: hash('tools'),
    cases: hash('cases'),
    rubric: hash('rubric'),
    scoring: hash('scoring'),
    repetitions: 2,
  };
}
type Work = { id: string; use: string; arm: 'control' | 'comparison' };
type Event = { id: number; event: string; created_at: string };
function event(id: number, name: string): Event {
  return { id, event: name, created_at: new Date(id * 1000).toISOString() };
}

// Each wake-up, including a scheduler catch-up, reopens the protected ledger.
// This admission budget counts assessments, not the evaluator's separate model-call limits.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'readiness-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger'),
    anchor = join(root, 'anchor');
  initializeRecords(ledger, anchor);
  const open = () => openRecords(ledger, anchor);
  const candidate: Candidate = {
    repository: 'example/application',
    pr: 3,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    tree: 'c'.repeat(40),
    inventory: hash('inventory'),
    projection: hash('projection'),
    policy: hash('policy'),
    generation: 1,
  };
  const live = {
    repository: candidate.repository,
    pr: 3,
    head: candidate.head,
    base: candidate.base,
    open: true,
    draft: false,
  };
  const events: Event[] = [],
    calls: Work[] = [],
    pages: number[] = [];
  const classification = {
    candidateId: candidateId(candidate),
    complete: true,
    changed: ['answer-1'],
    uses: [use()],
    expires: 200000,
  };
  const grant = {
    candidateId: candidateId(candidate),
    scope: 'review-3',
    limit: 12,
    expires: 200000,
  };
  const f = {
    candidate,
    live,
    events,
    calls,
    pages,
    classification,
    grant,
    open,
    now: 100000,
    authorized: true,
    beforeCall: () => {},
    afterCall: () => {},
    afterPage: () => {},
    validity: new Map<string, 'expired' | 'withdrawn'>(),
    issued: new Map<string, string>(),
    bind() {
      classification.candidateId = grant.candidateId = candidateId(candidate);
    },
    transition(draft: boolean) {
      live.draft = draft;
      events.push(event(events.length + 1, draft ? 'convert_to_draft' : 'ready_for_review'));
      candidate.generation++;
      f.bind();
    },
    push() {
      live.head = candidate.head = 'd'.repeat(40);
      candidate.tree = 'e'.repeat(40);
      candidate.inventory = hash('new inventory');
      candidate.projection = hash('new projection');
      f.bind();
    },
  };
  const ports = {
    now: () => f.now,
    async current() {
      return { ...live };
    },
    async timeline(page: number): Promise<{ events: Event[]; next: number | null }> {
      pages.push(page);
      const result = {
        events: structuredClone(events.slice(page - 1, page)),
        next: page < events.length ? page + 1 : null,
      };
      f.afterPage();
      return result;
    },
    async classification() {
      return structuredClone(classification);
    },
    async grant() {
      return f.authorized ? { ...grant } : null;
    },
    async valid(receipt: string, work: Work) {
      if (f.issued.get(receipt) !== work.id) return 'withdrawn' as const;
      return f.validity.get(receipt) ?? ('current' as const);
    },
    async evaluate(work: Work, guard: () => Promise<void>) {
      f.beforeCall();
      await guard();
      calls.push({ ...work });
      const receipt = `receipt-${calls.length}`;
      f.issued.set(receipt, work.id);
      f.afterCall();
      return receipt;
    },
  };
  return Object.assign(f, {
    ports,
    run: (pin: Candidate = candidate) => reconcileReadiness({ ...pin }, open(), ports),
  });
}

test('draft defers; catch-up without push starts once; old signals never override the current timeline', async (t) => {
  const f = fixture(t);
  f.live.draft = true;
  const draft = { ...f.candidate };
  assert.equal((await f.run()).state, 'pending');
  assert.equal(f.calls.length, 0);
  f.transition(false);
  const ready = { ...f.candidate };
  assert.equal(draft.head, ready.head);
  const first = await f.run();
  assert.equal(first.state, 'assessed');
  assert.equal(first.candidateId, candidateId(ready));
  assert.deepEqual(
    f.calls.map((c) => c.arm),
    ['control', 'comparison'],
  );
  assert.equal((await f.run()).state, 'assessed');
  f.transition(true);
  assert.equal((await f.run()).state, 'pending');
  assert.notEqual((await f.run(ready)).state, 'assessed');
  f.transition(false);
  f.pages.length = 0;
  const fresh = await f.run();
  assert.equal(fresh.state, 'assessed');
  assert.ok(f.pages.includes(3));
  assert.equal(fresh.candidateId, candidateId(f.candidate));
  assert.notEqual(fresh.candidateId, first.candidateId);
  assert.deepEqual(fresh.receipts, first.receipts);
  assert.equal((await f.run(ready)).state, 'blocked');
  assert.equal(f.calls.length, 2);
  assert.equal(f.open().remaining(f.grant.scope), 10);
});

test('opened ready, unrelated timeline events and code-only changes reuse completed evidence, never the old grant', async (t) => {
  const f = fixture(t);
  f.events.push(event(1, 'commented'));
  const first = await f.run();
  assert.equal(first.state, 'assessed');
  f.push();
  f.grant.candidateId = first.candidateId;
  assert.equal((await f.run()).state, 'blocked');
  f.bind();
  const second = await f.run();
  assert.equal(second.state, 'assessed');
  assert.notEqual(second.candidateId, first.candidateId);
  assert.deepEqual(second.receipts, first.receipts);
  assert.equal(f.calls.length, 2);
});

test('later effective edit while ready repeats comparison only', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run()).state, 'assessed');
  f.push();
  f.classification.uses[0].edit = hash('second edit');
  assert.equal((await f.run()).state, 'assessed');
  assert.equal((await f.run()).state, 'assessed');
  assert.deepEqual(
    f.calls.map((c) => c.arm),
    ['control', 'comparison', 'comparison'],
  );
});

test('a shared change selects precisely its three uses and no other work', async (t) => {
  const f = fixture(t);
  f.classification.changed = ['answer-0', 'answer-1', 'answer-2'];
  f.classification.uses = f.classification.changed.map(use);
  assert.equal((await f.run()).state, 'assessed');
  for (const arm of ['control', 'comparison'])
    assert.deepEqual(
      f.calls
        .filter((c) => c.arm === arm)
        .map((c) => c.use)
        .sort(),
      f.classification.changed,
    );
});

test('independent no-change proof needs no model grant and leaves an idempotent durable zero-cost receipt', async (t) => {
  const f = fixture(t);
  f.classification.changed = [];
  f.classification.uses = [];
  f.authorized = false;
  const id = candidateId(f.candidate);
  const result = await f.run();
  assert.equal(result.state, 'exempt');
  assert.equal(result.candidateId, id);
  assert.equal(result.receipts.length, 1);
  assert.deepEqual((await f.run()).receipts, result.receipts);
  assert.deepEqual(f.open().effect(id, 'no-change'), {
    state: 'confirmed',
    reserved: 0,
    cost: 0,
    receipt: result.receipts[0],
  });
  assert.deepEqual(f.calls, []);
});

type Fixture = ReturnType<typeof fixture>;
const invalid: Record<string, (f: Fixture) => void> = {
  'timeline unavailable': (f) => {
    f.ports.timeline = async () => {
      throw Error('unavailable');
    };
  },
  'second page unavailable': (f) => {
    f.events.push(event(1, 'commented'), event(2, 'commented'));
    const page = f.ports.timeline;
    f.ports.timeline = async (n) => {
      if (n === 2) throw Error('unavailable');
      return page(n);
    };
  },
  'cursor loop': (f) => {
    f.ports.timeline = async (n) => {
      if (n !== 1 || f.pages.length > 1) throw Error('stop');
      f.pages.push(n);
      return { events: [event(1, 'commented')], next: 1 };
    };
  },
  'truncated readiness generation': (f) => {
    f.candidate.generation = 3;
    f.bind();
  },
  'old generation despite matching SHA and old grant': (f) => {
    f.events.push(event(1, 'convert_to_draft'), event(2, 'ready_for_review'));
  },
  'timeline disagrees with current ready state': (f) => {
    f.events.push(event(1, 'convert_to_draft'));
    f.candidate.generation = 2;
    f.bind();
  },
  'duplicate transition across pages': (f) => {
    f.events.push(event(1, 'ready_for_review'), event(1, 'ready_for_review'));
    f.candidate.generation = 3;
    f.bind();
  },
  'head changed during pagination': (f) => {
    f.afterPage = () => {
      f.live.head = '9'.repeat(40);
    };
  },
  'repository changed': (f) => {
    f.live.repository = 'example/other';
  },
  'wrong PR': (f) => {
    f.live.pr++;
  },
  'closed PR': (f) => {
    f.live.open = false;
  },
  'base changed on same revision': (f) => {
    f.live.base = '9'.repeat(40);
  },
  'revoked spend authority': (f) => {
    f.authorized = false;
  },
  'expired grant': (f) => {
    f.grant.expires = f.now;
  },
  'expired classification': (f) => {
    f.classification.expires = f.now;
  },
  'stale classification': (f) => {
    f.classification.candidateId = hash('stale');
  },
  'no-change without complete coverage': (f) => {
    f.classification.complete = false;
    f.classification.changed = [];
    f.classification.uses = [];
  },
  'changed use omitted': (f) => {
    f.classification.uses = [];
  },
  'unrelated comparison': (f) => {
    f.classification.uses.push(use('unrelated'));
  },
  'duplicate use': (f) => {
    f.classification.changed.push('answer-1');
    f.classification.uses.push(use());
  },
  'zero assessment capacity': (f) => {
    f.grant.limit = 0;
  },
};
for (const [reason, alter] of Object.entries(invalid))
  test(`no work: ${reason}`, async (t) => {
    const f = fixture(t);
    alter(f);
    assert.equal((await f.run()).state, 'blocked');
    assert.deepEqual(f.calls, []);
    assert.equal(f.open().effect(candidateId(f.candidate), 'no-change'), undefined);
  });

const interrupted: Record<string, (f: Fixture) => void> = {
  'returned to draft': (f) => {
    f.transition(true);
  },
  'superseded head': (f) => {
    f.push();
  },
  closed: (f) => {
    f.live.open = false;
  },
  revoked: (f) => {
    f.authorized = false;
  },
  expired: (f) => {
    f.now = f.grant.expires;
  },
  'timeline outage': (f) => {
    f.ports.timeline = async () => {
      throw Error('unavailable');
    };
  },
};
for (const [reason, interrupt] of Object.entries(interrupted)) {
  test(`guard rechecks immediately before dispatch: ${reason}`, async (t) => {
    const f = fixture(t);
    f.beforeCall = () => interrupt(f);
    assert.ok(['pending', 'blocked'].includes((await f.run()).state));
    assert.deepEqual(f.calls, []);
  });
  test(`no second assessment after control: ${reason}`, async (t) => {
    const f = fixture(t);
    f.afterCall = () => interrupt(f);
    assert.ok(['pending', 'blocked'].includes((await f.run()).state));
    assert.deepEqual(
      f.calls.map((c) => c.arm),
      ['control'],
    );
  });
}

test('recheck authority before returning a decision even after the last effect', async (t) => {
  const f = fixture(t);
  f.afterCall = () => {
    if (f.calls.length === 2) f.authorized = false;
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.calls.length, 2);
});

for (const phase of ['final', 'pre-dispatch'])
  for (const during of ['later receipt', 'grant'])
    test(`${phase} guard rejects earlier withdrawal during ${during} validation`, async (t) => {
      const f = fixture(t);
      let armed = false,
        withdrew = false;
      if (phase === 'pre-dispatch') {
        f.classification.changed.push('answer-2');
        f.classification.uses.push(use('answer-2'));
        f.beforeCall = () => {
          armed = f.calls.length === 2;
        };
      }
      const withdraw = () => {
        if (!armed || withdrew) return;
        f.open().withdraw('receipt-1');
        withdrew = true;
      };
      const { valid, grant } = f.ports;
      f.ports.valid = async (receipt, work) => {
        const status = await valid(receipt, work);
        // Only target the guard after both assessments have settled.
        if (phase === 'final' && f.calls.length === 2 && receipt === 'receipt-1') armed = true;
        if (during === 'later receipt' && receipt === 'receipt-2') withdraw();
        return status;
      };
      f.ports.grant = async () => {
        const current = await grant();
        if (during === 'grant') withdraw();
        return current;
      };
      const result = await f.run();
      assert.equal(withdrew, true);
      assert.equal(f.calls.length, 2);
      assert.equal(result.state, 'blocked');
      assert.deepEqual(result.receipts, []);
    });

test('first exhausted limit survives restart, later edits and attempted grant enlargement', async (t) => {
  const f = fixture(t);
  f.grant.limit = 1;
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.open().remaining(f.grant.scope), 0);
  assert.equal((await f.run()).state, 'blocked');
  f.push();
  f.classification.uses[0].edit = hash('new');
  f.grant.limit = 10;
  assert.equal((await f.run()).state, 'blocked');
  assert.deepEqual(
    f.calls.map((c) => c.arm),
    ['control'],
  );
});

test('lost acknowledgment leaves a durable reservation and freezes spending across operations', async (t) => {
  const f = fixture(t);
  f.afterCall = () => {
    throw Error('lost receipt');
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.open().remaining(f.grant.scope), 11);
  f.afterCall = () => {};
  assert.equal((await f.run()).state, 'blocked');
  f.push();
  f.classification.uses[0].control = hash('different control');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.calls.length, 1);
});

test('concurrent duplicate wake-ups cannot duplicate either effect', async (t) => {
  const f = fixture(t);
  await Promise.all([f.run(), f.run()]);
  assert.equal((await f.run()).state, 'assessed');
  assert.deepEqual(
    f.calls.map((c) => c.arm),
    ['control', 'comparison'],
  );
  assert.equal(f.open().remaining(f.grant.scope), 10);
});

for (const field of [
  'control',
  'scope',
  'model',
  'settings',
  'renderer',
  'tools',
  'cases',
  'rubric',
  'scoring',
  'repetitions',
] as const) {
  test(`incompatible ${field} requires a fresh control and comparison exactly once`, async (t) => {
    const f = fixture(t);
    assert.equal((await f.run()).state, 'assessed');
    f.push();
    const item = f.classification.uses[0];
    if (field === 'repetitions') item.repetitions++;
    else item[field] = field === 'model' ? 'model-2' : hash('different');
    assert.equal((await f.run()).state, 'assessed');
    assert.equal((await f.run()).state, 'assessed');
    assert.deepEqual(
      f.calls.map((c) => c.arm),
      ['control', 'comparison', 'control', 'comparison'],
    );
  });
}

test('expired control requires one reassessment and invalidates its dependent comparison', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run()).state, 'assessed');
  f.validity.set('receipt-1', 'expired');
  assert.equal((await f.run()).state, 'assessed');
  assert.equal((await f.run()).state, 'assessed');
  assert.deepEqual(
    f.calls.map((c) => c.arm),
    ['control', 'comparison', 'control', 'comparison'],
  );
});

for (const receipt of ['receipt-1', 'receipt-2'])
  test(`withdrawal of ${receipt} invalidates reuse without spending`, async (t) => {
    const f = fixture(t);
    assert.equal((await f.run()).state, 'assessed');
    f.validity.set(receipt, 'withdrawn');
    assert.equal((await f.run()).state, 'blocked');
    assert.equal(f.calls.length, 2);
  });

for (const side of ['control', 'edit'] as const)
  test(`missing ${side} is not an invented assessment arm`, async (t) => {
    const f = fixture(t);
    Object.assign(f.classification.uses[0], { [side]: null });
    assert.equal((await f.run()).state, 'assessed');
    assert.deepEqual(
      f.calls.map((work) => work.arm),
      ['comparison'],
    );
  });

test('a classification with neither side cannot trigger a comparison', async (t) => {
  const f = fixture(t);
  Object.assign(f.classification.uses[0], { edit: null, control: null });
  assert.equal((await f.run()).state, 'blocked');
  assert.deepEqual(f.calls, []);
});

test('a comparison cannot start after its control is withdrawn', async (t) => {
  const f = fixture(t);
  f.beforeCall = () => {
    if (f.calls.length === 1) f.validity.set('receipt-1', 'withdrawn');
  };
  assert.equal((await f.run()).state, 'blocked');
  assert.deepEqual(
    f.calls.map((work) => work.arm),
    ['control'],
  );
});

test('withdrawing a returned receipt prevents confirmation as well as registration', async (t) => {
  const f = fixture(t);
  f.afterCall = () => f.open().withdraw('receipt-1');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.open().effect(f.calls[0].id, 'assessment')?.state, 'uncertain');
  assert.equal((await f.run()).state, 'blocked');
  assert.equal(f.calls.length, 1);
});
test('an interrupted zero-cost local reservation settles after fresh classification without model work', async (t) => {
  const f = fixture(t);
  f.classification.changed = [];
  f.classification.uses = [];
  f.open().reserve(candidateId(f.candidate), 'no-change', 0);
  assert.equal((await f.run()).state, 'exempt');
  assert.equal(f.calls.length, 0);
});
