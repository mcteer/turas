import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Observation, observation } from '../../scripts/baseline/evidence.ts';
import { initial, type Work } from '../../scripts/baseline/ledger.ts';
import { type Bundle, verify } from '../../scripts/baseline/verify.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const approval = (b: unknown) => hash(JSON.stringify(b));
const storageManifest = { version: 1, digest: hash('storage-manifest') } as const;
const history = { scope: 'history-v1' } as const;
const reconcile = (b: Bundle) => verify(b, approval(b), storageManifest, history);
const input = hash('clean');
const startup = ['install', 'lint', 'typecheck', 'test', 'build', 'smoke', 'worker', 'settings'];
const checks = ['security', 'check', 'denials', 'test:gate'];
function fixture() {
  const rows = initial();
  const observations: Observation[] = [];
  function record(
    work: Work,
    command: string,
    contributor = 'author',
    environment = 'local',
    storage = '',
    result = 'pass',
  ) {
    const failed = command === 'deliberate-failure';
    const o = {
      ...observation(work, command, failed ? 'fail' : 'pass'),
      contributor,
      run: `run-${contributor}`,
      environment,
      storage,
      input: failed ? hash('broken') : input,
      observed: result,
      artifacts: [hash(command)],
      timestamp: new Date(1700000000000 + observations.length * 1000).toISOString(),
    };
    if (command === 'test:gate') o.corrects = observations.at(-1)?.id ?? '';
    observations.push(o);
    return o;
  }
  for (const name of ['inventory', 'preservation']) record('BASE01', name);
  for (const name of startup) record('BASE02', name);
  for (const name of ['references', 'layouts', 'pdf']) record('BASE03', name);
  record('BASE03', 'review', 'independent');
  for (const name of checks) {
    if (name === 'test:gate')
      record('BASE04', 'deliberate-failure', 'author', 'local', '', 'assertion-failed');
    record('BASE04', name);
  }
  for (const name of ['ci:gate', 'deepsec', 'prompt-diff', 'hosted'])
    record('BASE04', name, 'ci-runner', 'CI', '', name === 'prompt-diff' ? 'unchanged' : 'pass');
  for (const step of [
    'fresh-a',
    'fresh-b',
    'recovery-a',
    'cleanup-a',
    'cleanup-b',
    'handoff-a',
    'read-a',
    'read-control',
    'cleanup-handoff-a',
  ]) {
    const handoff = step.includes('handoff') || step.startsWith('read');
    const target = step.endsWith('-b') ? 'b' : 'a';
    const o = record(
      handoff ? 'BASE05' : 'BASE04',
      step,
      step.startsWith('read') ? 'second' : 'operator',
      'integration',
      handoff ? 'handoff' : `fresh-${target}`,
      step === 'read-a' ? 'processed:5:ALDER' : step === 'read-control' ? 'unavailable' : 'pass',
    );
    o.artifacts = [
      hash('storage-manifest'),
      hash(target),
      hash(`grant-${step}`),
      hash(`proof-${step}`),
    ];
  }
  for (const name of ['inventory', ...startup, 'references', 'layouts', 'pdf', ...checks]) {
    if (name === 'test:gate')
      record('BASE05', 'deliberate-failure', 'second', 'local', '', 'assertion-failed');
    record('BASE05', name, 'second');
  }
  record('BASE05', 'independent-review', 'independent');
  for (const row of rows) {
    row.status = 'verified';
    row.evidence = observations.filter((o) => o.work === row.id).map((o) => o.id);
  }
  return {
    version: 1,
    rows,
    observations,
    reviewer: 'independent',
    author: 'author',
    second: 'second',
    revision: 'no-commit',
    input,
  };
}
function get(b: Bundle, step: string) {
  const o = b.observations.find((x) => x.command === step);
  assert.ok(o);
  return o;
}

test('read-only, no network or child privileges: missing trust reports all owners and remedies', () => {
  const script = fileURLToPath(new URL('../../scripts/baseline/verify.ts', import.meta.url));
  const r = spawnSync(
    process.execPath,
    ['--permission', `--allow-fs-read=${process.cwd()}`, script],
    { encoding: 'utf8', input: '' },
  );
  assert.equal(r.status, 2, r.stderr);
  for (const row of initial())
    assert.ok(r.stdout.includes(`${row.id} ${row.owner}: outstanding: ${row.next}`));
});
test('runner supplies a private current review on stdin; plain, stale and altered records stay blocked', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-'));
  try {
    const bundle = fixture(),
      partial = { version: 1, approvedDigest: approval(bundle), validUntil: Date.now() + 60000 },
      review = { ...partial, storageManifest };
    const cwd = join(root, 'candidate'),
      ledger = join(root, 'evidence', 'ledger.json');
    mkdirSync(cwd);
    mkdirSync(join(root, 'evidence'), { mode: 0o700 });
    writeFileSync(ledger, JSON.stringify(bundle), { mode: 0o400 });
    const script = fileURLToPath(new URL('../../scripts/baseline/verify.ts', import.meta.url));
    for (const [value, code, mode, partialReport] of [
      [partial, 2, 0o400, true],
      [{ ...partial, storageManifest: { version: 1, digest: hash('changed') } }, 2, 0o400, true],
      [{ ...partial, storageManifest: { ...storageManifest, version: 2 } }, 2, 0o400, true],
      [review, 0, 0o400],
      [bundle, 2, 0o400],
      [{ ...review, bundle }, 2, 0o400],
      [review, 2, 0o600],
      [{ ...review, validUntil: 1 }, 2, 0o400],
      [{ ...review, approvedDigest: hash('another') }, 2, 0o400],
    ] as const) {
      const file = join(root, crypto.randomUUID()),
        bytes = JSON.stringify(value);
      writeFileSync(file, bytes, { mode });
      const fd = openSync(file, 'r');
      try {
        const r = spawnSync(process.execPath, [script, '--history-v1'], {
          cwd,
          encoding: 'utf8',
          stdio: [fd, 'pipe', 'pipe'],
        });
        assert.equal(r.status, code, r.stderr);
        assert.match(r.stdout, /history-v1: historical evidence only/);
        assert.doesNotMatch(r.stdout, /Release gate|CI\/hosted verified/);
        assert.equal(
          JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '').command,
          'verify:baseline --history-v1',
        );
        if (partialReport) {
          for (const row of bundle.rows) {
            const status = row.id === 'BASE04' || row.id === 'BASE05' ? 'outstanding:' : 'verified';
            assert.ok(r.stdout.includes(`${row.id} ${row.owner}: ${status}`), r.stdout);
          }
        }
        assert.equal(readFileSync(file, 'utf8'), bytes);
        assert.equal(readFileSync(ledger, 'utf8'), JSON.stringify(bundle));
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});
function releaseFixture() {
  const b = fixture();
  b.version = 2;
  b.revision = 'c'.repeat(40);
  for (const row of [...b.rows, ...b.observations]) row.revision = b.revision;
  const binding = {
    version: 2,
    candidate: hash('candidate'),
    attempt: hash('attempt'),
    reference: hash('decision'),
  };
  const decision = { ...binding, input: b.input, revision: b.revision, state: 'passed' };
  get(b, 'ci:gate').artifacts = [binding.reference];
  return { bundle: { ...b, decision }, binding };
}

test('release accepts only a closed detached v2 binding and the exact linked gate artifact', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'current-review-'));
  t.after(() => rmSync(root, { recursive: true }));
  const cwd = join(root, 'candidate');
  mkdirSync(cwd);
  const script = fileURLToPath(new URL('../../scripts/baseline/verify.ts', import.meta.url));
  const { bundle, binding } = releaseFixture();
  const { decision } = bundle;
  function run(value: unknown, overrides: Record<string, unknown> = {}) {
    const dir = join(root, 'evidence');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify(value), { mode: 0o400 });
    const file = join(dir, 'detached.json');
    const review = {
      ...binding,
      storageManifest,
      validUntil: Date.now() + 60000,
      approvedDigest: approval(value),
      ...overrides,
    };
    writeFileSync(file, JSON.stringify(review), { mode: 0o400 });
    const fd = openSync(file, 'r');
    try {
      return spawnSync(process.execPath, [script], {
        cwd,
        encoding: 'utf8',
        stdio: [fd, 'pipe', 'pipe'],
      });
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true });
    }
  }
  const result = run(bundle);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Release gate: CI\/hosted verified/);
  assert.equal(
    JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '').command,
    'verify:baseline',
  );
  for (const change of [
    { scope: 'history-v1' },
    { unknown: true },
    { validUntil: 1 },
    { attempt: undefined },
  ])
    assert.equal(run(bundle, change).status, 2);
  for (const change of [{ extra: true }, { state: 'failed' }, { reference: undefined }]) {
    const changed = { ...bundle, decision: { ...decision, ...change } };
    assert.equal(run(changed).status, 2);
  }
  for (const field of ['candidate', 'attempt', 'reference']) {
    const changed = structuredClone(bundle);
    Object.assign(changed.decision, { [field]: 'invalid' });
    if (field === 'reference') get(changed, 'ci:gate').artifacts = ['invalid'];
    assert.equal(run(changed, { [field]: 'invalid' }).status, 2);
  }
  const mixed = { ...bundle, storageInput: bundle.input };
  assert.equal(run(mixed).status, 2);
  const uncommitted = structuredClone(bundle);
  for (const item of [
    uncommitted,
    uncommitted.decision,
    ...uncommitted.rows,
    ...uncommitted.observations,
  ])
    item.revision = 'no-commit';
  assert.equal(run(uncommitted).status, 2);
  const linked = get(bundle, 'ci:gate');
  linked.artifacts.push(hash('extra'));
  assert.equal(run(bundle).status, 2);
  // Retaining history must not let an unlinked passing observation replace the current one.
  bundle.observations.unshift({
    ...linked,
    id: crypto.randomUUID(),
    artifacts: [binding.reference],
  });
  linked.artifacts = [hash('wrong')];
  assert.equal(run(bundle).status, 2);
});

test('a protected v2 decision cannot replace any original proof or upgrade a historical envelope', () => {
  const { bundle, binding } = releaseFixture();
  const current = (value: Bundle) => verify(value, approval(value), storageManifest, binding);
  assert.deepEqual(current(bundle), []);
  assert.ok(reconcile(bundle).length);
  assert.ok(current(fixture()).length);
  for (const version of [1, 3]) {
    assert.ok(current({ ...bundle, version }).length);
    assert.ok(current({ ...bundle, decision: { ...bundle.decision, version } }).length);
    assert.ok(verify(bundle, approval(bundle), storageManifest, { ...binding, version }).length);
  }
  for (const o of bundle.observations) {
    const missing = structuredClone(bundle);
    missing.observations = missing.observations.filter((item) => item.id !== o.id);
    for (const row of missing.rows) row.evidence = row.evidence.filter((id) => id !== o.id);
    assert.ok(current(missing).includes(o.work), `${o.work} ${o.command}`);
  }
});

test('candidate JSON cannot authenticate itself or alter an approved snapshot', () => {
  const b = fixture(),
    trusted = approval(b);
  assert.deepEqual(reconcile(b), []);
  assert.ok(verify(b).length);
  assert.ok(verify(b, trusted, storageManifest).length);
  b.rows[0].owner = 'forged';
  assert.ok(verify(b, trusted, storageManifest, history).length);
});
test('matching old storage proofs cannot attest the current storage closure', () => {
  const b = { ...fixture(), storageManifest };
  const trusted = approval(b);
  for (const current of [
    undefined,
    null,
    { version: 2, digest: storageManifest.digest },
    { version: 1, digest: 'unbound' },
    { version: 1, digest: hash('changed dependency') },
  ]) {
    assert.deepEqual(verify(b, trusted, current, history), ['BASE04', 'BASE05']);
  }
  assert.deepEqual(verify(b, trusted, storageManifest, history), []);
  get(b, 'read-control').artifacts[0] = hash('other');
  assert.deepEqual(reconcile(b), ['BASE05']);
});
test('every required proof must be present even in an independently supplied ledger', () => {
  const b = fixture();
  for (const missing of b.observations) {
    const copy = structuredClone(b);
    copy.observations = copy.observations.filter((o) => o.id !== missing.id);
    for (const row of copy.rows) row.evidence = row.evidence.filter((id) => id !== missing.id);
    assert.ok(reconcile(copy).includes(missing.work), missing.command);
  }
});
test('BASE04 can close without second contributor, but cannot close without hosted or fresh proof', () => {
  const b = fixture();
  b.second = '';
  b.rows[4] = initial()[4];
  b.observations = b.observations.filter((o) => o.work !== 'BASE05');
  assert.deepEqual(reconcile(b), ['BASE05']);
  get(b, 'hosted').environment = 'local';
  assert.deepEqual(reconcile(b), ['BASE04', 'BASE05']);
});
test('mixed runs, conflicting results, stale or unbound identities and self-approval fail closed', () => {
  for (const mutate of [
    (b: Bundle) => {
      b.input = 'unbound';
      for (const o of b.observations) o.input = b.input;
    },
    (b: Bundle) => {
      b.reviewer = b.author;
    },
    (b: Bundle) => {
      get(b, 'review').contributor = b.author;
    },
    (b: Bundle) => {
      get(b, 'build').run = 'partial';
    },
    (b: Bundle) => {
      get(b, 'inventory').run = 'unbound';
    },
    (b: Bundle) => {
      for (const o of b.observations) if (o.contributor === b.second) o.run = 'run-author';
    },
    (b: Bundle) => {
      get(b, 'read-a').run = 'other';
    },
    (b: Bundle) => {
      get(b, 'read-a').contributor = b.author;
    },
    (b: Bundle) => {
      get(b, 'smoke').mode = 'simulated';
    },
    (b: Bundle) => {
      get(b, 'worker').observed = 'skipped';
    },
    (b: Bundle) => {
      get(b, 'test:gate').corrects = '';
    },
    (b: Bundle) => {
      get(b, 'deliberate-failure').input = input;
    },
    (b: Bundle) => {
      get(b, 'deepsec').input = hash('old');
    },
    (b: Bundle) => {
      get(b, 'prompt-diff').observed = 'changed';
    },
    (b: Bundle) => {
      get(b, 'fresh-b').artifacts[1] = hash('a');
    },
    (b: Bundle) => {
      get(b, 'fresh-b').storage = 'fresh-a';
    },
    (b: Bundle) => {
      get(b, 'cleanup-a').storage = 'fresh-b';
    },
    (b: Bundle) => {
      get(b, 'cleanup-b').artifacts[0] = hash('stale');
    },
    (b: Bundle) => {
      get(b, 'recovery-a').artifacts.splice(2, 1);
    },
    (b: Bundle) => {
      get(b, 'handoff-a').storage = 'fresh-a';
    },
    (b: Bundle) => {
      get(b, 'read-control').observed = 'pass';
    },
    (b: Bundle) => {
      get(b, 'read-a').observed = 'pass';
    },
    (b: Bundle) => {
      get(b, 'handoff-a').timestamp = get(b, 'fresh-a').timestamp;
    },
    (b: Bundle) => {
      const failed = { ...get(b, 'check'), id: crypto.randomUUID(), status: 'fail' as const };
      b.observations.push(failed);
      b.rows[3].evidence.push(failed.id);
    },
  ]) {
    const b = fixture();
    mutate(b);
    assert.ok(reconcile(b).length, String(mutate));
  }
});

test('a protected storage operator cannot also be the author, even with a matching review digest', () => {
  const b = fixture();
  const operator = b.rows.find((row) => row.id === 'BASE04');
  assert.ok(operator);
  operator.owner = b.author;
  for (const o of b.observations) {
    if (o.contributor === 'operator') o.contributor = b.author;
  }
  assert.ok(reconcile(b).includes('BASE04'));
  assert.ok(reconcile(b).includes('BASE05'));
});

test('machine handoff reconciles all observations including an omitted conflicting result', () => {
  const b = fixture();
  b.second = 'receipt-worker';
  for (const o of b.observations) {
    if (o.contributor === 'second') o.contributor = b.second;
  }
  assert.deepEqual(reconcile(b), []);
  const failed = { ...get(b, 'check'), id: crypto.randomUUID(), status: 'fail' as const };
  b.observations.push(failed);
  assert.ok(reconcile(b).includes('BASE04'));
  assert.ok(reconcile(b).includes('BASE05'));
});
