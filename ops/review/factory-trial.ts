import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { admitCopy, admitCycle } from './factory.ts';

export const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const revision = z.string().regex(/^[a-f0-9]{40}$/);
const shared = {
  base: revision,
  expires: z.number().int().positive(),
  owner: z.literal('engineering'),
  operator: z.literal('receiver'),
};
export const trial = z.discriminatedUnion('cycle', [
  z.strictObject({
    ...shared,
    cycle: z.literal(1),
    key: z.literal('pending'),
    text: z.literal('Deployment assigned. Smoke check pending.'),
  }),
  z.strictObject({
    ...shared,
    cycle: z.literal(2),
    key: z.enum(['unavailable', 'denied', 'passed']),
    text: z.string().regex(/^[A-Za-z0-9 .,!?-]{1,120}$/),
    feedback: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
export type Grant = z.infer<typeof trial>;
export const limits = { calls: 2, cost: 500000, perDispatch: 250000 };
export function grantFor(input: unknown, now: number) {
  const g = trial.parse(input);
  const policy = digest([g.operator, g.key, g.text]);
  if (
    g.expires > now + 86400000 ||
    admitCycle(
      {
        request: keyFor(g, 'cycle'),
        outcome: policy,
        workload: 'deployment-report',
        operator: g.operator,
        grant: digest(g),
        policy,
        deadline: g.expires,
        calls: limits.calls,
        cost: limits.cost,
      },
      null,
      true,
      now,
    ) !== 'start'
  )
    throw Error('Grant unavailable');
  return Object.freeze(g);
}
// Never derive another operation key from a retry, an updated deadline or a new caller.
export function keyFor(g: Grant, action: string) {
  return digest(['turas-004', g.cycle, action]);
}
export const copyPath = 'scripts/baseline/deployment-copy.ts';
export function change(source: string, g: Grant) {
  const line = source.split('\n').find((line) => line.startsWith(`  ${g.key}: `));
  if (!line) throw Error('Missing copy');
  const next = source.replace(line, `  ${g.key}: '${g.text}',`);
  const tree = (bytes: string) => [{ path: copyPath, mode: '100644', bytes }];
  if (!admitCopy(tree(source), tree(next), g)) throw Error('Change outside grant');
  return next;
}

type Binding = { deployment: string; revision: string };
export function verifyRows(rows: unknown, b: Binding) {
  const expected = [
    ['unassigned', 'pending'],
    ['unverified', 'pending'],
    ['unverified', 'denied'],
    ['unverified', 'unavailable'],
    ['failed', 'failed'],
    ['passed', 'passed'],
  ];
  if (
    !Array.isArray(rows) ||
    rows.length !== 7 ||
    !isDeepStrictEqual(rows[0], { state: 'unavailable' })
  )
    return false;
  return expected.every(([state, smoke], i) => {
    const row = rows[i + 1];
    return (
      typeof row?.explanation === 'string' &&
      row.explanation.length > 0 &&
      isDeepStrictEqual(row, {
        state,
        explanation: row.explanation,
        facts: { ...b, version: 1, observedAt: 100, ready: true, assigned: i !== 0, smoke },
      })
    );
  });
}
export function acceptJudgement(value: unknown, ref: string) {
  return (
    /^[a-f0-9]{64}$/.test(ref) &&
    isDeepStrictEqual(value, { security: 'pass', efficacy: 'pass', reference: ref })
  );
}

const ref = z.string().regex(/^[a-f0-9]{64}$/);
export const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('write'), grant: trial }),
  z.strictObject({
    action: z.literal('review'),
    grant: trial,
    pr: z.int().positive(),
    head: revision,
    tree: revision,
    copy: ref,
  }),
  z.strictObject({
    action: z.literal('deliver'),
    grant: trial,
    review: ref,
    revision,
    deployment: z.string().regex(/^dpl_[a-zA-Z0-9_-]{1,128}$/),
    observation: ref,
  }),
]);
export type Request = z.infer<typeof request>;
export function operation(input: unknown, base: string, expires: number, now: number) {
  const job = request.parse(input);
  const g = grantFor(job.grant, now);
  if (
    g.expires > expires ||
    (g.cycle === 1 && g.base !== base) ||
    (g.cycle === 2 && (g.base === base || g.text !== `Deployment assigned. Smoke check ${g.key}.`))
  )
    throw Error('Invalid scope');
  return job;
}
