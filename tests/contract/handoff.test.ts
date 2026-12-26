import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { observation } from '../../scripts/baseline/evidence.ts';
import { initial, type Work } from '../../scripts/baseline/ledger.ts';
import type { Bundle } from '../../scripts/baseline/verify.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const storageManifest = { version: 1, digest: hash('unchanged storage closure') };
const storageInput = hash('original package');
const local = ['--local-001'];
const hosted = ['ci:gate', 'deepsec', 'prompt-diff', 'hosted'];
const pair = ['fresh-a', 'fresh-b', 'recovery-a', 'cleanup-a', 'cleanup-b'];

// Model the private collector, independently of the verifier's command lists.
function fixture(release = false): Bundle {
  const b: Bundle = {
    version: 1,
    rows: initial(),
    observations: [],
    author: 'first',
    second: 'second',
    reviewer: 'reviewer',
    revision: 'no-commit',
    input: hash('handoff package'),
  };
  const startup = ['install', 'lint', 'typecheck', 'test', 'build', 'smoke', 'worker', 'settings'];
  const references = ['references', 'layouts', 'pdf'];
  const checks = ['security', 'check', 'denials', 'deliberate-failure', 'test:gate'];
  function add(work: Work, who: string, commands: string[], environment = 'local') {
    const row = b.rows.find((r) => r.id === work);
    assert.ok(row);
    row.status = 'verified';
    for (const command of commands) {
      const failed = command === 'deliberate-failure';
      const o = observation(work, command, failed ? 'fail' : 'pass');
      o.timestamp = new Date(1700000000000 + b.observations.length * 1000).toISOString();
      o.run = who === 'operator' && work === 'BASE05' ? 'operator-handoff' : `run-${who}`;
      o.contributor = who;
      o.environment = environment;
      o.input = failed
        ? hash('broken')
        : pair.includes(command) && !release
          ? storageInput
          : b.input;
      o.artifacts = [hash(command)];
      if (failed) o.observed = 'assertion-failed';
      if (command === 'test:gate') o.corrects = row.evidence.at(-1) ?? '';
      if (command === 'prompt-diff') o.observed = 'unchanged';
      if (command === 'read-a') o.observed = 'processed:5:ALDER';
      if (command === 'read-control') o.observed = 'unavailable';
      if (environment === 'integration') {
        const target = command.endsWith('-b') ? 'b' : 'a';
        o.storage = work === 'BASE04' ? `start-${target}` : 'handoff';
        o.artifacts = [
          storageManifest.digest,
          hash(target),
          hash(`grant-${command}`),
          hash(`proof-${command}`),
        ];
      }
      row.evidence.push(o.id);
      b.observations.push(o);
    }
  }
  add('BASE01', b.author, ['inventory', 'preservation']);
  add('BASE02', b.author, startup);
  add('BASE03', b.author, references);
  add('BASE03', b.reviewer, ['review']);
  add('BASE04', b.author, checks);
  if (release) add('BASE04', 'ci-runner', hosted, 'CI');
  add('BASE04', 'operator', pair, 'integration');
  add('BASE05', b.second, ['inventory', ...startup, ...references, ...checks]);
  add('BASE05', 'operator', ['handoff-a'], 'integration');
  add('BASE05', b.second, ['read-a', 'read-control'], 'integration');
  add('BASE05', 'operator', ['cleanup-handoff-a'], 'integration');
  add('BASE05', b.reviewer, ['independent-review']);
  return b;
}
function step(b: Bundle, command: string) {
  const o = b.observations.findLast((o) => o.command === command);
  assert.ok(o);
  return o;
}

// The child gets read permission only. Neither these temporary files nor this
// synthetic approval represents a real operator, contributor or hosted result.
function run(b: Bundle, overrides: Record<string, unknown> = {}, args = local) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'handoff-'));
  try {
    const cwd = join(root, 'package'),
      evidence = join(root, 'evidence');
    mkdirSync(cwd);
    mkdirSync(evidence, { mode: 0o700 });
    const ledger = join(evidence, 'ledger.json'),
      approval = join(root, 'review.json');
    const bytes = JSON.stringify(b);
    const review = JSON.stringify({
      version: 1,
      approvedDigest: hash(bytes),
      validUntil: Date.now() + 60000,
      storageManifest,
      scope: 'local-001',
      storageInput,
      ...overrides,
    });
    writeFileSync(ledger, bytes, { mode: 0o400 });
    writeFileSync(approval, review, { mode: 0o400 });
    const fd = openSync(approval, 'r');
    try {
      const script = fileURLToPath(new URL('../../scripts/baseline/verify.ts', import.meta.url));
      const result = spawnSync(
        process.execPath,
        [
          '--permission',
          `--allow-fs-read=${process.cwd()}`,
          `--allow-fs-read=${root}`,
          script,
          ...args,
        ],
        { cwd, encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'], timeout: 10000 },
      );
      assert.equal(readFileSync(ledger, 'utf8'), bytes);
      assert.equal(readFileSync(approval, 'utf8'), review);
      return result;
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(root, { recursive: true });
  }
}

test('read-only local handoff reports five owners, decisions, commands, drills and hosted work pending', () => {
  const b = fixture(),
    r = run(b);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const row of b.rows) assert.ok(r.stdout.includes(`${row.id} ${row.owner}: verified`));
  for (const o of b.observations.filter((o) => o.command === 'test:gate')) {
    assert.ok(r.stdout.includes(o.corrects));
    assert.ok(r.stdout.includes(o.id));
  }
  for (const text of [
    'local-001',
    'hosted pending',
    'simulated',
    'Preview',
    'Production',
    'npm run test:storage',
    'npm run check',
    'npm run verify:baseline',
  ])
    assert.ok(r.stdout.includes(text), text);
  assert.equal(
    JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '').command,
    'verify:baseline --local-001',
  );
});
test('scope, CLI, revision and detached authority must agree; release still requires real hosted evidence', () => {
  const b = fixture();
  for (const overrides of [
    { scope: undefined },
    { scope: 'release' },
    { approvedDigest: hash('other') },
    { validUntil: 1 },
  ])
    assert.equal(run(b, overrides).status, 2);
  for (const args of [[], ['--local'], [...local, ...local]])
    assert.equal(run(b, {}, args).status, 2);
  const release = { scope: undefined, storageInput: undefined };
  const full = fixture(true);
  const history = ['--history-v1'];
  assert.equal(run(full, release, history).status, 0);
  assert.equal(run(full, release, []).status, 2);
  assert.equal(run(full, release, local).status, 2);
  assert.equal(run(full, { storageInput: full.input }, []).status, 2);
  step(full, 'deepsec').input = hash('stale');
  assert.equal(run(full, release, history).status, 2);
  assert.equal(run(full, release, []).status, 2);
  for (const name of pair) step(b, name).input = b.input;
  assert.equal(run(b, release, []).status, 2);
  b.revision = 'a'.repeat(40);
  for (const row of [...b.rows, ...b.observations]) row.revision = b.revision;
  assert.equal(run(b, { storageInput: b.input }).status, 2);
});
// The protected operator supplies the current decision reference out of band.
// BASE rows and observations keep their own schema; a v2 envelope alone is not proof.
function nativeHandoff() {
  const b = fixture(true);
  b.version = 2;
  b.revision = 'b'.repeat(40);
  for (const row of [...b.rows, ...b.observations]) row.revision = b.revision;
  const binding = {
    version: 2,
    candidate: hash('current candidate'),
    attempt: hash('current task run'),
    reference: hash('protected aggregate'),
  };
  const decision = { ...binding, revision: b.revision, input: b.input, state: 'passed' };
  step(b, 'ci:gate').artifacts = [binding.reference];
  return {
    bundle: { ...b, decision },
    approval: { ...binding, scope: undefined, storageInput: undefined },
  };
}

test('v2 handoff joins the current protected decision to BASE04 and fresh BASE05 only', () => {
  const { bundle, approval } = nativeHandoff();
  const result = run(bundle, approval, []);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /BASE04 operator: verified/);
  assert.match(result.stdout, /BASE05 reviewer: verified/);
  for (const key of ['candidate', 'attempt', 'reference']) {
    assert.equal(run(bundle, { ...approval, [key]: hash('stale') }, []).status, 2, key);
  }
  for (const change of [
    { state: 'pending' },
    { state: 'blocked' },
    { revision: 'c'.repeat(40) },
    { input: storageInput },
  ]) {
    const changed = { ...bundle, decision: { ...bundle.decision, ...change } };
    assert.equal(run(changed, approval, []).status, 2);
  }
  for (const command of ['ci:gate', 'fresh-a', 'handoff-a', 'independent-review']) {
    const copy = structuredClone(bundle);
    const receipt = step(copy, command);
    if (command === 'ci:gate') receipt.artifacts = [hash('unrelated gate')];
    else if (command === 'independent-review') receipt.contributor = copy.author;
    else receipt.input = storageInput;
    assert.equal(run(copy, approval, []).status, 2, command);
  }
});

test('v2 handoff rejects version mixing, downgrade and local-001 as release proof', () => {
  const { bundle, approval } = nativeHandoff();
  const history = fixture(true);
  const historicalApproval = { scope: undefined, storageInput: undefined };
  assert.equal(run(history, approval, []).status, 2);
  assert.equal(run(bundle, historicalApproval, []).status, 2);
  assert.equal(run(bundle, approval, ['--history-v1']).status, 2);
  assert.equal(run(bundle, approval, local).status, 2);
  assert.equal(run(fixture(), { ...approval, scope: 'local-001', storageInput }).status, 2);
  for (const version of [1, 3]) {
    const mixed = { ...bundle, decision: { ...bundle.decision, version } };
    assert.equal(run(mixed, approval, []).status, 2);
  }
  // A v1 reader must not silently discard a v2 decision, even on reapproval.
  const downgrade = { ...history, decision: { ...bundle.decision, state: 'failed' } };
  assert.equal(run(downgrade, historicalApproval, []).status, 2);
  assert.equal(run(downgrade, historicalApproval, ['--history-v1']).status, 2);
  assert.equal(run(history, historicalApproval, []).status, 2);
});

test('local evidence never consumes hosted verdicts even if unlinked or relabelled', () => {
  for (const name of [...hosted, 'human-approval', 'policy-approval', 'dspy-gepa']) {
    const b = fixture();
    b.observations.push({
      ...step(b, 'check'),
      id: crypto.randomUUID(),
      command: name,
      scenario: name,
    });
    assert.equal(run(b).status, 2, name);
  }
  const b = fixture(true);
  assert.equal(run(b, { storageInput: b.input }).status, 2);
});
test('bind all five prior storage results to detached original package and current closure only', () => {
  const b = fixture();
  for (const overrides of [
    { storageInput: undefined },
    { storageInput: hash('different') },
    { storageManifest: undefined },
    { storageManifest: { version: 1, digest: hash('changed storage') } },
  ])
    assert.equal(run(b, overrides).status, 2);
  for (const name of [...pair, 'handoff-a', 'read-a', 'read-control', 'cleanup-handoff-a']) {
    const copy = structuredClone(b);
    step(copy, name).input = pair.includes(name) ? copy.input : storageInput;
    assert.equal(run(copy).status, 2, name);
  }
  b.rows[4] = initial()[4];
  b.second = '';
  b.observations = b.observations.filter((o) => o.work !== 'BASE05');
  const result = run(b);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /BASE04 operator: verified/);
  assert.match(result.stdout, /BASE05 reviewer: outstanding:/);
});
test('missing ownership, partial runs, stale or simulated results, self-review and missing cleanup block handoff', () => {
  const mutations: ((b: Bundle) => void)[] = [
    (b) => {
      step(b, 'cleanup-handoff-a').run = 'split';
    },
    (b) => {
      step(b, 'recovery-a').run = 'split';
    },
    (b) => {
      step(b, 'read-control').run = 'operator-handoff';
    },
    (b) => {
      step(b, 'independent-review').run = 'split';
    },
    (b) => {
      step(b, 'handoff-a').artifacts[1] = hash('b');
    },
    (b) => {
      b.rows[4].owner = '';
    },
    (b) => {
      step(b, 'worker').revision = 'b'.repeat(40);
    },
    (b) => {
      step(b, 'install').contributor = b.author;
    },
    (b) => {
      step(b, 'test').run = 'other';
    },
    (b) => {
      step(b, 'smoke').mode = 'simulated';
    },
    (b) => {
      step(b, 'lint').status = 'not run';
    },
    (b) => {
      step(b, 'security').input = storageInput;
    },
    (b) => {
      step(b, 'deliberate-failure').status = 'pass';
    },
    (b) => {
      step(b, 'test:gate').corrects = '';
    },
    (b) => {
      step(b, 'read-control').observed = 'pass';
    },
    (b) => {
      b.reviewer = b.second;
      for (const o of b.observations)
        if (o.contributor === 'reviewer') {
          o.contributor = b.second;
          o.run = 'run-second';
        }
    },
    (b) => {
      b.observations = b.observations.filter((o) => o.command !== 'cleanup-handoff-a');
    },
  ];
  for (const change of mutations) {
    const b = fixture();
    change(b);
    assert.equal(run(b).status, 2, String(change));
  }
});
