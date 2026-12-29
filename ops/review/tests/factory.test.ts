import assert from 'node:assert/strict';
import test from 'node:test';
import { admitCopy, type PilotFacts, pilotReady } from '../factory.ts';
import { candidateId } from '../records.ts';

const path = 'scripts/baseline/deployment-copy.ts';
const original = "export const explanations = {\n  pending: 'Waiting.',\n} as const;\n";
const replacement = original.replace('Waiting.', 'Smoke pending.');
const edit = { path, mode: '100644', bytes: replacement };
const grant = { key: 'pending', text: 'Smoke pending.' } as const;

test('only approved literal bytes may differ in the complete tree', () => {
  const base = [{ ...edit, bytes: original }];
  assert(admitCopy(base, [edit], grant));
  for (const changes of [
    [],
    [edit, edit],
    [edit, { ...edit, path: 'turbo.json' }],
    [{ ...edit, mode: '100755' }],
    [{ ...edit, bytes: `${replacement}// extra` }],
    [{ ...edit, bytes: original }],
    [{ ...edit, path: 'other' }],
  ]) {
    assert(!admitCopy(base, changes, grant));
  }
  assert(!admitCopy(base, [edit], { ...grant, text: "';" }));
});

const candidate = {
  repository: 'mcteer/turas',
  pr: 17,
  head: '1'.repeat(40),
  base: '2'.repeat(40),
  tree: '3'.repeat(40),
  inventory: '4'.repeat(64),
  projection: '5'.repeat(64),
  policy: '6'.repeat(64),
  generation: 1,
};
const publication = { head: candidate.head, statusId: 42, invocationId: 'test' };
const pin = { subject: candidateId(candidate), publication };
const facts: PilotFacts = {
  candidate,
  publication,
  base: candidate.base,
  head: candidate.head,
  policy: candidate.policy,
  isolated: true,
  authorized: true,
  grantExpires: 200,
  judge: { ...pin, model: 'google/gemini-4-argon', security: 'passed', efficacy: 'passed' },
  writer: 'generator',
  retention: 'zero',
  live: false,
  control: false,
  peerReview: false,
};
test('latest run, independent assessment and current base are all required', () => {
  assert(pilotReady(pin, facts, 100));
  for (const change of [
    { head: candidate.base },
    { base: candidate.head },
    { publication: { ...publication, statusId: 43 } },
    { policy: '0'.repeat(64) },
    { publication: null },
    { publication: { ...publication, invocationId: 'other' } },
    { authorized: false },
    { judge: { ...facts.judge, publication: { ...publication, statusId: 43 } } },
    { judge: null },
    { judge: { ...facts.judge, model: 'generator' } },
    { judge: { ...facts.judge, security: 'unknown' } },
    { grantExpires: 100 },
    { isolated: false },
    { retention: 'unknown' },
  ])
    assert(!pilotReady(pin, { ...facts, ...change } as PilotFacts, 100));
});
test('no control is ever eligible under routine policy, including after go-live', () => {
  for (const live of [true, false])
    for (const peerReview of [true, false])
      assert(!pilotReady(pin, { ...facts, control: true, live, peerReview }, 100));
});

test('intake reauthorizes duplicates and rejects changed limits or scope', async () => {
  const { admitCycle, controlReview } = await import('../factory.ts');
  const c = {
    request: 'request1',
    outcome: 'copy1',
    workload: 'deployment-report',
    operator: 'receiver',
    grant: 'grant1',
    policy: candidate.policy,
    deadline: 101,
    calls: 2,
    cost: 30,
  };
  assert.equal(admitCycle(c, null, true, 100), 'start');
  assert.equal(admitCycle(c, c, true, 100), 'resume');
  assert.equal(admitCycle(c, c, false, 100), 'hold');
  assert.equal(admitCycle(c, c, true, 101), 'hold');
  for (const change of [
    { operator: 'other' },
    { deadline: Infinity },
    { calls: 0 },
    { cost: NaN },
    { cost: 32 },
  ])
    assert.equal(admitCycle({ ...c, ...change }, c, true, 100), 'hold');
  const review = {
    live: false,
    peerReview: false,
    independent: true,
    denied: true,
    rollback: true,
    revision: candidate.head,
  };
  assert(controlReview(candidate.head, review));
  assert(!controlReview(candidate.head, { ...review, live: true }));
  assert(controlReview(candidate.head, { ...review, live: true, peerReview: true }));
  for (const change of [
    { revision: candidate.base },
    { rollback: false },
    { independent: false },
    { denied: false },
  ])
    assert(!controlReview(candidate.head, { ...review, ...change }));
});

test('isolated rehearsal captures before cleanup, holds on cleanup loss and rejects extra edits', async () => {
  const { rehearse } = await import('../factory-workflow.ts');
  const events: string[] = [];
  const c = {
    request: 'one',
    outcome: 'edit',
    workload: 'deployment-report',
    operator: 'receiver',
    grant: 'one',
    policy: facts.policy,
    deadline: 200,
    calls: 3,
    cost: 50,
  };
  const sandbox = {
    run: async () => {
      events.push('run');
    },
    capture: async () => {
      events.push('capture');
      return { base: [{ ...edit, bytes: original }], head: [edit], pin };
    },
    close: async () => {
      events.push('close');
      return true;
    },
  };
  const host = {
    now: () => 100,
    current: () => true,
    claim: () => null,
    open: async () => sandbox,
    github: async (path: string) => {
      const repo = { full_name: candidate.repository };
      if (path === 'pulls/17')
        return {
          number: 17,
          state: 'open',
          base: { repo, sha: candidate.base, ref: 'main' },
          head: { repo, sha: candidate.head },
        };
      return [
        {
          context: 'Vercel CI',
          state: 'success',
          id: 42,
          creator: { login: 'vercel[bot]', type: 'Bot', id: 35613825 },
          target_url: 'https://vercel.com/turas-6e414af3/~/ci/test',
          url: `https://api.github.com/repos/mcteer/turas/statuses/${candidate.head}`,
        },
      ];
    },
    assess: async () => {
      events.push('judge');
      return facts;
    },
  };
  assert.equal(await rehearse(c, grant, host), 'simulated');
  assert.deepEqual(events, ['run', 'capture', 'close', 'judge']);
  assert.equal(await rehearse(c, grant, { ...host, github: async () => null }), 'hold');
  assert.equal(await rehearse(c, grant, { ...host, claim: () => c }), 'resume');
  assert.equal(
    await rehearse(c, grant, {
      ...host,
      open: async () => ({ ...sandbox, close: async () => false }),
    }),
    'hold',
  );
  assert.equal(
    await rehearse(c, grant, {
      ...host,
      open: async () => ({ ...sandbox, capture: async () => ({ base: [], head: [edit], pin }) }),
    }),
    'hold',
  );
  assert.equal(
    await rehearse(c, grant, {
      ...host,
      open: async () => ({
        ...sandbox,
        run: async () => {
          throw Error();
        },
      }),
    }),
    'hold',
  );
  assert.equal(events.at(-1), 'close');
});
