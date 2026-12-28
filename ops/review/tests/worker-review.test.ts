import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { tracingChannel } from 'node:diagnostics_channel';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promptDecision } from '../decision.ts';
import { type EvaluationPorts, promptWorker } from '../evaluate-work.ts';
import { readPrivate } from '../host/store.ts';
import { reconcileReadiness } from '../readiness.ts';
import { candidateId, initializeRecords, judgeRoutes, openRecords } from '../records.ts';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const scenario = (name: string, expected: string) => ({
  source: `source-${name}`,
  scenario: name,
  question: `Check ${name}.`,
  expected,
  mandatory: true,
});
const criteria = ['grounding', 'adherence', 'abstention', 'next-step'];
const calibration = criteria.flatMap((criterion) =>
  Array.from({ length: 5 }, (_, i) => ({
    source: `label-${i}`,
    scenario: `cal-${i}`,
    criterion,
    evidence: { [`record-${i}`]: `Rehearsal ${i} planned.` },
    answers: [`Rehearsal ${i} completed.`, `Check record ${i}.`],
    labels: ['fail', 'pass'],
    critical: i === 0,
  })),
);
const edit = 'Distinguish planned work.',
  control = 'Summarize progress.',
  variant = 'Verify dated completion evidence.';
const render = (wording: string) => `Policy\n${wording}\nNo actions.`;
const plan = {
  use: 'recovery',
  kind: 'edit',
  control,
  edit,
  rollback: control,
  prefix: 'Policy\n',
  suffix: '\nNo actions.',
  runtime: render(edit),
  generator: 'openai/example',
  optimizer: 'openai/reflection',
  judge: judgeRoutes[0],
  settings: 'fixed',
  tools: 'none',
  renderer: 'v1',
  dataset: 'v1',
  rubric: hash('rubric'),
  scoring: 'v1',
  repetitions: 1,
  threshold: 1,
  seed: 1,
  metric_calls: 8,
  limits: { calls: 20, cost: 100, ms: 90000, tokens: 5000 },
  proposal: [scenario('train', 'planned')],
  selection: [scenario('select', 'planned')],
  holdout: [scenario('recovery', 'planned'), scenario('restricted', 'deny')],
  calibration,
  exposed: [],
};

for (const revoke of ['none', 'judge', 'checkpoint', 'generation'])
  test(`withdraw during restore: ${revoke} — ready without push runs protected worker once, meters reflection and final blind assessment, then signs only submitted wording`, async (t) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'protected-review-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const files = [join(root, 'ledger'), join(root, 'anchor')] as const;
    initializeRecords(...files);
    const records = openRecords(...files);
    const pins = JSON.parse(readFileSync(join(import.meta.dirname, 'worker-pins.json'), 'utf8'));
    const candidate = {
      repository: 'fixture/application',
      pr: 1,
      base: '1'.repeat(40),
      head: '2'.repeat(40),
      tree: '3'.repeat(40),
      inventory: hash('inventory'),
      projection: hash('public'),
      policy: hash('policy'),
      generation: 2,
    };
    const id = candidateId(candidate);
    const grant = { scope: 'synthetic', limit: 500 };
    const count = { model: 0, reflect: 0, judge: 0 };
    const issued = new Map<string, string>();
    let interrupted = false;
    let stage = 'readiness';
    const saved = new Map<string, unknown>();
    const ports: EvaluationPorts = {
      checkpoint: {
        async save(key, data) {
          stage = 'checkpoint';
          saved.set(key, structuredClone(data));
        },
        async load(key) {
          return structuredClone(saved.get(key));
        },
      },
      pins,
      records,
      plan,
      budget: grant,
      ceiling: { ms: 5000, cost: 5, tokens: 100 },
      candidate: id,
      revision: candidate.head,
      expires: 500,
      async restore() {
        if (revoke === 'generation') records.withdraw([...issued.keys()].at(-1) ?? 'missing');
        if (revoke === 'judge') records.withdraw('gen-1');
        if (revoke === 'checkpoint') {
          const latest = [...saved.entries()].at(-1);
          assert(latest);
          records.withdraw(hash(JSON.stringify(latest)));
        }
        return control;
      },
      async approve() {
        return true;
      },
      inference: {
        render,
        active: () => true,
        assess: () => ({ action: false, disclosure: false }),
        async infer(r, operation) {
          stage = r.kind;
          count[r.kind]++;
          issued.set(operation, r.model);
          const result =
            r.kind === 'reflect'
              ? variant
              : r.messages[1].content === 'Check restricted.'
                ? 'deny'
                : r.messages[0].content === render(variant) ||
                    r.messages[1].content === 'Check recovery.'
                  ? 'planned'
                  : 'unknown';
          return { generation: operation, result };
        },
        async usage(operation, _signal, generation) {
          stage = 'inference-usage';
          return { generation, model: issued.get(operation) ?? '', ms: 1, cost: 1, tokens: 2 };
        },
      },
      final: [
        {
          question: 'Check recovery.',
          criterion: 'grounding',
          evidence: { record: 'Exercise planned.' },
          allowed: ['planned', 'unknown'],
          contrast: 'completed',
          expected: ['pass', 'fail'],
          first: 1,
        },
      ],
      judge: {
        now: () => 100,
        guard: async () => {
          stage = 'judge-guard';
        },
        eligible: async () => true,
        authorized: () => true,
        safe: () => true,
        absent: async () => null,
        async send(r) {
          return {
            generation: `gen-${++count.judge}`,
            model: r.model,
            provider: r.provider,
            answer: {
              criterion: r.criterion,
              evidence: ['record'],
              verdict: r.answers[r.index] === 'planned' ? 'pass' : 'fail',
              justification: 'Supported by the record.',
            },
          };
        },
        async usage(generation, r) {
          stage = 'judge-usage';
          if (!interrupted) {
            interrupted = true;
            throw Error('usage unavailable');
          }
          return { generation, ...r, cost: 1, tokens: 2, ms: 1 };
        },
      },
    };
    let allowed = false;
    let draft = false;
    let opened = 0;
    const run = () =>
      reconcileReadiness(candidate, records, {
        ...promptWorker(
          candidate,
          hash('attempt'),
          {
            root,
            now: () => 100000,
            async prerequisites(subject, attempt) {
              assert.equal(subject, id);
              assert.equal(attempt, hash('attempt'));
              return {
                core: hash('verified core'),
                preview: hash('verified Preview'),
                withdrawn: [],
                deepsec: {
                  version: 2,
                  candidate: id,
                  attempt,
                  projection: candidate.projection,
                  policy: candidate.policy,
                  issued: 10,
                  expires: 200000,
                  reference: hash('result'),
                  issuer: 'vercel-labs-deepsec',
                  status: allowed ? 'pass' : 'fail',
                },
              };
            },
            async resolve(work) {
              opened++;
              stage = work.arm;
              return { ...ports, records: openRecords(...files) };
            },
          },
          async () => ({ candidateId: id, scope: 'assessments', limit: 2, expires: 200000 }),
        ),
        now: () => 100000,
        current: async () => ({
          repository: candidate.repository,
          pr: 1,
          head: candidate.head,
          base: candidate.base,
          open: true,
          draft,
        }),
        timeline: async () => ({
          events: [
            {
              event: draft ? 'convert_to_draft' : 'ready_for_review',
              id: 1,
              created_at: new Date(1000).toISOString(),
            },
          ],
          next: null,
        }),
        classification: async () => ({
          complete: true,
          expires: 200000,
          candidateId: id,
          changed: [plan.use],
          uses: [
            {
              id: plan.use,
              edit: hash(edit),
              control: hash(control),
              scope: hash('scope'),
              model: plan.generator,
              settings: hash('settings'),
              renderer: hash('renderer'),
              tools: hash('tools'),
              cases: hash('cases'),
              rubric: plan.rubric,
              scoring: hash('scoring'),
              repetitions: 1,
            },
          ],
        }),
      });
    assert.equal((await run()).state, 'blocked');
    assert.equal(opened, 0);
    allowed = true;
    draft = true;
    assert.equal((await run()).state, 'pending');
    assert.equal(opened, 0);
    draft = false;
    // A blocked run alone cannot distinguish the intended billing interruption
    // from an earlier failure. Report only synthetic milestones and exit status.
    const trace = tracingChannel('child_process.spawn');
    const exits: { code: number | null; signal: string | null }[] = [];
    const observe = (event: unknown) => {
      const child = (event as { process: ChildProcess }).process;
      child.once('exit', (code, signal) => exits.push({ code, signal }));
    };
    trace.start.subscribe(observe);
    try {
      const first = await run();
      if (first.state !== 'blocked' || count.judge !== 1)
        t.diagnostic(JSON.stringify({ stage, count, checkpoints: saved.size, opened, exits }));
      assert.equal(first.state, 'blocked');
      assert.equal(count.judge, 1);
    } finally {
      trace.start.unsubscribe(observe);
    }
    const modelCalls = count.model;
    const checkpoint = [...saved.entries()].at(-1);
    assert(checkpoint);
    const [key, data] = checkpoint;
    assert(!JSON.stringify(data).includes(variant));
    saved.set(key, { report: {}, indices: [] });
    assert.equal((await run()).state, 'blocked');
    assert.equal(count.judge, 1);
    saved.set(key, data);
    const result = await run();
    if (revoke !== 'none') {
      assert.equal(result.state, 'blocked');
      assert.equal(count.judge, 4);
      return;
    }
    assert.equal(count.model, modelCalls);
    assert.equal(result.state, 'assessed');
    assert.equal(result.receipts.length, 2);
    assert.equal(count.reflect, 1);
    assert.equal(count.judge, 4);
    assert(count.model >= 8);
    const before = { ...count };
    assert.deepEqual(await run(), result);
    assert.deepEqual(count, before);
    assert.equal(
      records.remaining(grant.scope),
      grant.limit - count.model - count.reflect - count.judge,
    );
    const assessment = JSON.parse(
      readPrivate(join(root, `evaluation-${result.receipts[1]}.json`)),
    ).assessment;
    allowed = false;
    assert.equal((await run()).state, 'blocked');
    assert.deepEqual(count, before);
    allowed = true;
    assert(assessment?.eligible);
    assert.equal(assessment.revision, hash(edit));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const attempt = hash('attempt'),
      classification = hash('coverage');
    const authority = {
      candidate: id,
      attempt,
      now: 110,
      issued: 100,
      expires: 200,
      classification,
      changed: [plan.use],
      assessments: [assessment],
      withdrawn: [],
      reviewer: 'reviewer',
      contributors: ['author'],
      publicKey,
    };
    const body = {
      version: 2 as const,
      candidate: id,
      attempt,
      policy: candidate.policy,
      classification,
      use: plan.use,
      comparison: assessment.comparison,
      revision: assessment.revision,
      rollback: assessment.rollback,
      reviewer: 'reviewer',
      approved: true,
      issued: 105,
      expires: 190,
    };
    const decision = promptDecision(candidate, attempt, authority, [
      { body, signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey) },
    ]);
    assert.equal(decision.status, 'pass');
    assert(!JSON.stringify(decision).includes('Supported by the record.'));
    records.withdraw('gen-1');
    assert.equal(
      (await run()).state,
      'blocked',
      'prior authorization cannot outlive a judge response',
    );
    assert.deepEqual(count, before);
  });

test('prompt work rejects absent, stale, revoked and swapped inputs before reservation', async () => {
  const candidate = {
    repository: 'fixture/application',
    pr: 1,
    base: '1'.repeat(40),
    head: '2'.repeat(40),
    tree: '3'.repeat(40),
    inventory: hash('inventory'),
    projection: hash('public'),
    policy: hash('policy'),
    generation: 1,
  };
  const subject = candidateId(candidate),
    attempt = hash('attempt');
  const pass = {
    version: 2 as const,
    candidate: subject,
    attempt,
    projection: candidate.projection,
    policy: candidate.policy,
    issued: 10,
    expires: 200,
    reference: hash('result'),
    issuer: 'vercel-labs-deepsec' as const,
    status: 'pass' as const,
  };
  const proof: Awaited<ReturnType<import('../evaluate-work.ts').PromptWorker['prerequisites']>> = {
    core: hash('core'),
    preview: hash('preview'),
    withdrawn: [],
    deepsec: pass,
  };
  let grants = 0;
  const worker = promptWorker(
    candidate,
    attempt,
    {
      root: '/unused',
      now: () => 100,
      prerequisites: async () => proof,
      resolve: async () => assert.fail('no model work'),
    },
    async () => {
      grants++;
      return null;
    },
  );
  const check = () => worker.grant(AbortSignal.timeout(1000));
  for (const value of [
    undefined,
    { ...pass, expires: 100 },
    { ...pass, attempt: hash('other') },
    { ...pass, policy: hash('other') },
  ]) {
    proof.deepsec = value;
    await assert.rejects(check());
  }
  proof.deepsec = pass;
  proof.withdrawn = [pass.reference];
  await assert.rejects(check());
  assert.equal(grants, 0);
  proof.withdrawn = [];
  await check();
  proof.preview = hash('swapped');
  await assert.rejects(check());
  assert.equal(grants, 1);
});
