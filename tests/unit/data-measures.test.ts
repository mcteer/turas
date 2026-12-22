import assert from 'node:assert/strict';
import test from 'node:test';
import type { Client } from 'pg';
import { compareMeasures, postureMeasure, readinessAnswer } from '../../src/server/data-records.ts';
import { measurePlans } from '../integration/data-proof.ts';

const scopeRevisionId = '10000000-0000-4000-8000-000000000001';
const evidenceRevisionId = '10000000-0000-4000-8000-000000000002';
const start = '2026-01-01T00:00:00.000Z';
const middle = '2026-01-08T00:00:00.000Z';
const end = '2026-01-15T00:00:00.000Z';
const baseline = {
  scopeRevisionId,
  outcome: 'Faster approvals',
  definition: 'Elapsed per approval',
  population: 'All completed requests',
  unit: 'days',
  aggregation: 'mean',
  direction: 'lower',
  windowRule: 'seven consecutive days',
  kind: 'baseline',
  periodFrom: start,
  periodTo: middle,
  value: '2',
  missingReason: null,
  evidenceRevisionId,
} as const;
const observed = {
  ...baseline,
  kind: 'observed',
  periodFrom: middle,
  periodTo: end,
  value: '1',
} as const;

test('B01: elapsed improves by one day, effort is unchanged; no causal, margin or staffing claims', () => {
  assert.deepEqual(compareMeasures(baseline, observed), {
    status: 'comparable',
    delta: '-1',
    unit: 'days',
  });
  const effort = { definition: 'Reviewer effort per approval', unit: 'minutes', value: '20' };
  assert.deepEqual(compareMeasures({ ...baseline, ...effort }, { ...observed, ...effort }), {
    status: 'comparable',
    delta: '0',
    unit: 'minutes',
  });
  assert.throws(() =>
    compareMeasures({ ...baseline, ...effort, value: '20.5' }, { ...observed, ...effort }),
  );
});

test('zero is measured, exact decimal changes survive, and missing evidence cannot yield benefit', () => {
  assert.deepEqual(
    compareMeasures({ ...baseline, value: '0.0000000000000000001' }, { ...observed, value: '0' }),
    { status: 'comparable', delta: '-0.0000000000000000001', unit: 'days' },
  );
  for (const field of ['baseline', 'observed']) {
    const missing = { value: null, missingReason: 'Not recorded', evidenceRevisionId: null };
    assert.deepEqual(
      compareMeasures(
        field === 'baseline' ? { ...baseline, ...missing } : baseline,
        field === 'observed' ? { ...observed, ...missing } : observed,
      ),
      { status: 'gap', reason: 'Not recorded' },
    );
  }
  for (const invalid of [
    { value: '0', evidenceRevisionId: null },
    { missingReason: 'Missing' },
    { value: null },
    { value: 'NaN' },
    { periodTo: start },
  ])
    assert.throws(() => compareMeasures({ ...baseline, ...invalid }, observed));
});

test('incompatible series, scopes and windows return explicit gaps, not numeric claims', () => {
  for (const patch of [
    { definition: 'Queue only' },
    { population: 'Urgent only' },
    { unit: 'hours' },
    { aggregation: 'median' },
    { windowRule: 'business week' },
    { periodTo: '2026-01-14T00:00:00.000Z' },
    { direction: 'higher' },
    { scopeRevisionId: evidenceRevisionId },
    { outcome: 'Lower cost' },
  ])
    assert.deepEqual(compareMeasures(baseline, { ...observed, ...patch }), {
      status: 'gap',
      reason: 'incompatible',
    });
});

// record_page returns JSON timestamps with a UTC offset and numeric values as text.
const series = {
  parent_id: '10000000-0000-4000-8000-000000000003',
  number: 1,
  scope_revision_id: scopeRevisionId,
  outcome: 'Faster approvals',
  definition: 'Elapsed per approval',
  population: 'All completed requests',
  unit: 'days',
  aggregation: 'mean',
  direction: 'lower',
  window_rule: 'seven consecutive days',
};
const before = {
  kind: 'baseline',
  period_from: '2026-01-01T00:00:00+00:00',
  period_to: '2026-01-08T00:00:00+00:00',
  value: '2',
  missing_reason: null,
  evidence_revision_id: evidenceRevisionId,
  locator: 'entry-1',
};
const after = {
  ...before,
  kind: 'observed',
  period_from: '2026-01-08T00:00:00+00:00',
  period_to: '2026-01-15T00:00:00+00:00',
  value: '1',
};
const period = { from: start, to: end };

test('posture projects only approved SQL fields and compares in-period readings, never targets', () => {
  const target = { ...after, kind: 'target', value: '0' };
  const prior = { ...before, period_from: '2025-12-25T00:00:00Z', period_to: start, value: '99' };
  const later = { ...after, period_from: end, period_to: '2026-01-22T00:00:00Z' };
  const points = [prior, before, { ...after, private_note: 'hidden' }, target, later];
  assert.deepEqual(postureMeasure({ ...series, points, margin: 'hidden' }, period), {
    ...series,
    points: [before, after, target],
    comparisons: [{ baseline: 0, observed: 1, status: 'comparable', delta: '-1', unit: 'days' }],
  });
  assert.deepEqual(postureMeasure({ ...series, points }, { from: middle, to: end }), {
    ...series,
    points: [after, target],
    comparisons: [{ baseline: null, observed: 0, status: 'gap', reason: 'missing baseline' }],
  });
  assert.deepEqual(postureMeasure({ ...series, points: [before, target] }, period).comparisons, [
    { baseline: 0, observed: null, status: 'gap', reason: 'missing observation' },
  ]);
});

test('posture preserves measured zero, explicit gaps and incompatible windows per observation', () => {
  const missing = {
    ...before,
    value: null,
    evidence_revision_id: null,
    locator: null,
    missing_reason: 'No baseline',
  };
  const zero = { ...after, value: '0' };
  const short = { ...after, period_to: '2026-01-14T00:00:00Z' };
  assert.deepEqual(postureMeasure({ ...series, points: [missing, zero] }, period).comparisons, [
    { baseline: 0, observed: 1, status: 'gap', reason: 'No baseline' },
  ]);
  const points = [{ ...before, value: '0.0000000000000000001' }, zero, short];
  assert.deepEqual(postureMeasure({ ...series, points }, period).comparisons, [
    {
      baseline: 0,
      observed: 1,
      status: 'comparable',
      delta: '-0.0000000000000000001',
      unit: 'days',
    },
    { baseline: 0, observed: 2, status: 'gap', reason: 'incompatible' },
  ]);
  const effort = { ...series, definition: 'Reviewer effort', unit: 'minutes' };
  const labor = [before, after].map((p) => ({ ...p, value: '20' }));
  assert.deepEqual(postureMeasure({ ...effort, points: labor }, period).comparisons, [
    { baseline: 0, observed: 1, status: 'comparable', delta: '0', unit: 'minutes' },
  ]);
});

const question = {
  scopeRevisionId,
  questionKey: 'rollback',
  questionVersion: 2,
  originalQuestion: ' Who can roll back? ',
  originalAnswer: '  We can.\nExcept on weekends.  ',
  answeredAt: end,
  interpretation: 'Partial coverage',
  evidenceRevisionId,
};
test('readiness preserves versioned wording and distinguishes unanswered from negative', () => {
  assert.deepEqual(readinessAnswer(question), question);
  const unanswered = {
    ...question,
    originalAnswer: null,
    answeredAt: null,
    interpretation: null,
    evidenceRevisionId: null,
  };
  assert.deepEqual(readinessAnswer(unanswered), unanswered);
  for (const patch of [
    { interpretation: 'Exempt' },
    { answeredAt: end },
    { originalAnswer: '  ' },
    { questionVersion: 0 },
  ])
    assert.throws(() => readinessAnswer({ ...unanswered, ...patch }));
  assert.throws(() => readinessAnswer({ ...question, answeredAt: null }));
});

// Synthetic plans exercise projection and rejection only. The verifier must
// still run all eight EXPLAIN ANALYZE statements against each real target.
function measurementClient(
  eligible = true,
  patch: Record<string, unknown> = {},
  milliseconds = 0.125,
) {
  const queries: string[] = [];
  const client = {
    async query(sql: string) {
      queries.push(sql);
      if (queries.length === 1) return { rows: [{ eligible }] };
      const plan = {
        'Node Type': 'Limit',
        'Actual Rows': queries.length === 8 ? 0 : 1,
        'Actual Loops': 1,
        'Shared Hit Blocks': 11,
        'Shared Read Blocks': 3,
        Plans: [
          {
            'Node Type': 'Seq Scan',
            'Actual Loops': 2,
            'Rows Removed by Filter': 3,
            'Shared Hit Blocks': 11,
            Filter: 'private synthetic value',
          },
          { 'Node Type': 'Index Only Scan', 'Actual Loops': 1, 'Rows Removed by Index Recheck': 2 },
          {
            'Node Type': 'Nested Loop',
            'Actual Loops': 1,
            'Rows Removed by Join Filter': 1,
            Plans: [{ 'Node Type': 'Bitmap Index Scan', 'Actual Loops': 1 }],
          },
        ],
        ...patch,
      };
      return { rows: [{ 'QUERY PLAN': [{ Plan: plan, 'Execution Time': milliseconds }] }] };
    },
  } as unknown as Client;
  return { client, queries };
}

test('DATA05 records eight ordered, bounded verifier reads and only numeric plan evidence', async () => {
  const { client, queries } = measurementClient();
  const vectors = await measurePlans(client);
  assert.equal(queries.length, 9);
  assert.match(queries[0], /turas_verifier/);
  assert.match(queries[0], /current_run\(\)/);
  const order = [
    'customer_profile_revision',
    'evidence_revision',
    'assessment',
    'evidence_link',
    'evidence_link',
    'draft_dependency',
    'delivery',
    'operation',
  ];
  for (const [index, table] of order.entries()) {
    const sql = queries[index + 1];
    assert.match(sql, /^EXPLAIN \(ANALYZE, BUFFERS, FORMAT JSON\)\s+SELECT/i);
    assert.ok(sql.includes(`customer_data.${table}`));
    for (const constraint of ['workspace_id', 'customer_id', 'current_run()', 'LIMIT'])
      assert.ok(sql.includes(constraint));
  }
  assert.match(queries[4], /record_revision_id\s*=/);
  assert.match(queries[5], /evidence_revision_id\s*=/);
  assert.deepEqual(
    vectors,
    order.map((_, i) => [i === 6 ? 0 : 1, 125, 14, 1, 2, 9]),
  );
});

test('DATA05 refuses absent verifier scope or skew before running plans', async () => {
  const { client, queries } = measurementClient(false);
  await assert.rejects(measurePlans(client), /invariant failed/);
  assert.equal(queries.length, 1);
});

test('DATA05 rejects missing, invalid or out-of-bounds measurements without exposing plan text', async () => {
  for (const patch of [
    { 'Actual Rows': 0 },
    { 'Actual Rows': 17 },
    { 'Actual Rows': 0.5 },
    { 'Shared Read Blocks': -1 },
    { 'Shared Hit Blocks': Number.MAX_SAFE_INTEGER },
    { 'Shared Read Blocks': undefined },
    { Plans: 'private synthetic value' },
    { Plans: [{ 'Node Type': 'Seq Scan', 'Actual Loops': 1, 'Rows Removed by Filter': '10' }] },
  ])
    await assert.rejects(
      measurePlans(measurementClient(true, patch).client),
      /^Error: storage prerequisite or invariant failed$/,
    );
  for (const duration of [-1, Number.NaN, 5000, Infinity, Number.MAX_SAFE_INTEGER])
    await assert.rejects(
      measurePlans(measurementClient(true, {}, duration).client),
      /invariant failed/,
    );
});
