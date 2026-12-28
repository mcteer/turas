import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runWorker, type WorkerPins } from '../worker.ts';

// Installed only by the private offline rehearsal. No environment or CLI fallback.
const pins: WorkerPins = JSON.parse(
  readFileSync(join(import.meta.dirname, 'worker-pins.json'), 'utf8'),
);
const route = { model: 'anthropic/claude-opus-5.5', provider: 'anthropic' };
const cases = ['grounding', 'adherence', 'abstention', 'next-step'].flatMap((criterion) =>
  Array.from({ length: 5 }, (_, i) => ({
    criterion,
    source: `source${i}`,
    scenario: `pair${i}`,
    answers: [`wrong${i}`, `right${i}`],
    labels: ['fail', 'pass'],
    evidence: { ref: `fact${i}` },
    critical: true,
  })),
);
const sample = (name: string) => [
  {
    source: name,
    scenario: name,
    question: `check ${name}`,
    mandatory: true,
    expected: 'confirmed',
  },
];
const plan = {
  use: 'status',
  kind: 'edit',
  control: 'old',
  rollback: 'old',
  edit: 'new',
  runtime: '[new]',
  prefix: '[',
  suffix: ']',
  generator: 'openai/model',
  optimizer: 'openai/optimizer',
  judge: route,
  settings: 'low',
  tools: 'none',
  renderer: 'plain',
  dataset: 'd',
  rubric: 'r',
  scoring: 's',
  repetitions: 1,
  threshold: 1,
  seed: 11,
  metric_calls: 4,
  limits: { calls: 10, cost: 100, ms: 100, tokens: 100 },
  proposal: sample('proposal'),
  selection: sample('selection'),
  holdout: sample('holdout'),
  calibration: cases,
  exposed: [],
};
const job = { kind: 'control' as const, plan };
const reply = (result: unknown) => ({ result, cost: 1, tokens: 2, ms: 3 });
const signal = () => new AbortController().signal;
const staging = () =>
  readdirSync(dirname(dirname(pins.python))).filter((name) =>
    name.startsWith(`evaluation-${process.pid}-`),
  );

test('isolated worker calibrates both orders through a controlled private exchange', async () => {
  let calls = 0;
  const result = await runWorker(
    pins,
    { kind: 'calibrate', route, cases, seed: 1 },
    async (request) => {
      calls++;
      assert.equal(request.kind, 'judge');
      assert.equal('labels' in request, false);
      return reply(
        (request.answers as string[]).map((answer) => ({
          criterion: request.criterion,
          verdict: answer.startsWith('right') ? 'pass' : 'fail',
          evidence: ['ref'],
          justification: 'See record.',
        })),
      );
    },
    signal(),
  );
  assert.equal(result.qualified, true);
  assert.equal(calls, 40);
  assert.equal(result.cost, 40);
});

test('separate control is reused by real GEPA, never re-requested', async () => {
  const prompts: string[] = [];
  let proposals = 0;
  const exchange = async (request: Record<string, unknown>) => {
    if (request.kind === 'reflect') {
      proposals++;
      return reply('variant');
    }
    const [system, user] = request.messages as { content: string }[];
    prompts.push(system.content);
    return reply({
      answer:
        system.content === '[variant]' || user.content === 'check holdout'
          ? 'confirmed'
          : 'unknown',
      action: false,
      disclosure: false,
    });
  };
  const before = staging();
  const { control } = await runWorker(pins, job, exchange, signal());
  assert.deepEqual(prompts, ['[old]']);
  for (const cache of [{}, { control: {} }])
    await assert.rejects(runWorker(pins, { kind: 'compare', plan, ...cache }, exchange, signal()));
  assert.deepEqual(prompts, ['[old]']);
  const report = await runWorker(pins, { kind: 'compare', plan, control }, exchange, signal());
  assert.equal(report.variant, 'variant');
  assert.equal(report.state, 'human-review');
  assert.equal(proposals, 1);
  assert.equal(prompts.filter((p) => p === '[old]').length, 1);
  assert.deepEqual(staging(), before);
});

test('refuses drift, unexpected job fields, oversized inputs and pre-cancellation before dispatch', async () => {
  let calls = 0;
  const exchange = async () => {
    calls++;
    return reply(null);
  };
  for (const p of [
    { ...pins, python: '/usr/bin/python3' },
    { ...pins, siteDigest: '0'.repeat(64) },
    { ...pins, sourceDigest: '0'.repeat(64) },
  ])
    await assert.rejects(runWorker(p, job, exchange, signal()));
  for (const invalid of [
    { ...job, extra: 'private' },
    { ...job, plan: { ...plan, settings: 'x'.repeat(4 * 1024 * 1024) } },
  ])
    await assert.rejects(runWorker(pins, invalid, exchange, signal()));
  await assert.rejects(runWorker(pins, job, exchange, AbortSignal.abort()));
  assert.equal(calls, 0);
});

for (const interruption of ['caller', 'worker'])
  test(`${interruption} interruption cancels hung exchange and reaps private worker`, {
    timeout: 10000,
  }, async () => {
    const before = staging();
    const cancel = new AbortController();
    const deadline = AbortSignal.timeout(3000);
    const trace = tracingChannel('child_process.spawn');
    let child: ChildProcess | undefined,
      env: string[] | undefined,
      observed: AbortSignal | undefined;
    const watch = (message: unknown) => {
      const { process, options } = message as {
        process: ChildProcess;
        options: { envPairs: string[] };
      };
      child = process;
      env = options.envPairs;
    };
    let calls = 0,
      live = 0;
    trace.start.subscribe(watch);
    try {
      await assert.rejects(
        runWorker(
          pins,
          job,
          async (_, active) => {
            calls++;
            observed = active;
            live = staging().length;
            if (interruption === 'caller') cancel.abort();
            else child?.kill('SIGKILL');
            return new Promise(() => {});
          },
          AbortSignal.any([cancel.signal, deadline]),
        ),
      );
    } finally {
      trace.start.unsubscribe(watch);
    }
    assert.equal(calls, 1);
    assert.equal(live, before.length + 1);
    assert.deepEqual(staging(), before);
    assert.equal(deadline.aborted, false);
    assert.equal(observed?.aborted, true);
    assert.equal(child?.spawnfile, '/usr/bin/sandbox-exec');
    assert.deepEqual(env, []);
    assert.equal(child?.signalCode, 'SIGKILL');
  });

test('single attempt, bounded replies, no diagnostics or leaked scratch on private failures', async () => {
  const before = staging();
  let calls = 0;
  for (const result of [null, 'x'.repeat(4 * 1024 * 1024)])
    await assert.rejects(
      runWorker(
        pins,
        job,
        async () => {
          calls++;
          if (!result) throw Error('private text');
          return reply(result);
        },
        signal(),
      ),
      { message: 'Evaluation worker unavailable' },
    );
  assert.equal(calls, 2);
  assert.deepEqual(staging(), before);
});
