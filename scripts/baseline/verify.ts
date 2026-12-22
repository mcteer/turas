import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { report } from './command.ts';
import { fingerprint, type Observation, validate } from './evidence.ts';
import { ids, initial, type Row, validateRows, type Work } from './ledger.ts';

const startup = ['install', 'lint', 'typecheck', 'test', 'build', 'smoke', 'worker', 'settings'];
const references = ['references', 'layouts', 'pdf'];
const offline = ['security', 'check', 'denials', 'deliberate-failure', 'test:gate'];
const ci = ['ci:gate', 'deepsec', 'prompt-diff', 'hosted'];
const fresh = ['fresh-a', 'fresh-b', 'recovery-a', 'cleanup-a', 'cleanup-b'];
const handoff = ['handoff-a', 'read-a', 'read-control', 'cleanup-handoff-a'];
export const required: Record<Work, string[]> = {
  BASE01: ['inventory', 'preservation'],
  BASE02: startup,
  BASE03: [...references, 'review'],
  BASE04: [...offline, ...ci, ...fresh],
  BASE05: ['inventory', ...startup, ...references, ...offline, ...handoff, 'independent-review'],
};
export type Bundle = {
  version: number;
  rows: Row[];
  observations: Observation[];
  author: string;
  second: string;
  reviewer: string;
  revision: string;
  input: string;
};
const bound = (value: string) =>
  typeof value === 'string' &&
  /^[-a-zA-Z0-9_.:]{1,128}$/.test(value) &&
  !['unbound', 'local', 'unknown'].includes(value);

// Aggregate only independently reviewed summaries. Detailed grant, storage and CI validation belongs to their issuers.
type LocalReview = { scope: 'local-001'; storageInput?: string };
const hostedSteps = [...ci, 'dspy-gepa', 'human-approval'];
function reconcile(
  b: Bundle,
  currentStorageDigest: string | undefined,
  local?: LocalReview,
): Work[] {
  validateRows(b.rows);
  if (
    b.version !== 1 ||
    (local &&
      (local.scope !== 'local-001' ||
        b.revision !== 'no-commit' ||
        (local.storageInput !== undefined && !fingerprint(local.storageInput)))) ||
    !fingerprint(b.input) ||
    !bound(b.author) ||
    !bound(b.reviewer) ||
    b.author === b.reviewer ||
    !Array.isArray(b.observations)
  )
    return [...ids];
  const observations = new Map<string, Observation>();
  for (const o of b.observations) {
    validate(o);
    if (
      observations.has(o.id) ||
      (local &&
        (hostedSteps.includes(o.command) ||
          o.environment === 'CI' ||
          o.contributor === 'ci-runner'))
    )
      return [...ids];
    observations.set(o.id, o);
  }
  const blocked: Work[] = [];
  const runs = new Map<string, string>();
  const runOwners = new Map<string, string>();
  const storage = new Map<string, Observation>();
  const grants = new Set<string>(),
    proofs = new Set<string>();
  const operator = b.rows.find((r) => r.id === 'BASE04')?.owner;
  for (const id of ids) {
    const row = b.rows.find((r) => r.id === id);
    if (
      row?.status !== 'verified' ||
      row.needs.some((n) => blocked.includes(n)) ||
      row.revision !== b.revision
    ) {
      blocked.push(id);
      continue;
    }
    const linked = new Map<string, Observation>();
    for (const key of row.evidence) {
      const o = observations.get(key);
      if (o?.work === id) linked.set(o.command, o);
    }
    const steps = local && id === 'BASE04' ? [...offline, ...fresh] : [...required[id]];
    if (id === 'BASE04' && linked.get('prompt-diff')?.observed === 'changed')
      steps.push('dspy-gepa', 'human-approval');
    if (
      row.evidence.length !== steps.length ||
      linked.size !== steps.length ||
      !steps.every((step) => {
        const o = linked.get(step);
        if (
          !o ||
          o.requirement !== id ||
          o.scenario !== step ||
          o.mode !== 'real' ||
          o.revision !== b.revision ||
          !bound(o.run) ||
          !bound(o.contributor) ||
          !o.artifacts.length ||
          o.expected !== 'pass'
        )
          return false;
        if (step === 'deliberate-failure') {
          const correction = linked.get('test:gate');
          if (
            o.status !== 'fail' ||
            o.observed !== 'assertion-failed' ||
            !fingerprint(o.input) ||
            o.input === b.input ||
            correction?.corrects !== o.id ||
            correction.timestamp <= o.timestamp
          )
            return false;
        } else {
          const expected =
            step === 'read-a'
              ? 'processed:5:ALDER'
              : step === 'read-control'
                ? 'unavailable'
                : 'pass';
          if (
            o.status !== 'pass' ||
            // Only the original five results may predate the handoff package. The
            // independent review binds their exact input as well as today's closure.
            o.input !== (fresh.includes(step) ? (local?.storageInput ?? b.input) : b.input) ||
            (step === 'prompt-diff'
              ? !['changed', 'unchanged'].includes(o.observed)
              : o.observed !== expected)
          )
            return false;
        }
        if (step !== 'test:gate' && o.corrects !== '') return false;
        const hosted = hostedSteps.includes(step);
        const protectedCase = fresh.includes(step) || handoff.includes(step);
        const review = step === 'review' || step === 'independent-review';
        const who = review
          ? b.reviewer
          : hosted
            ? 'ci-runner'
            : protectedCase && !step.startsWith('read')
              ? operator
              : id === 'BASE05'
                ? b.second
                : b.author;
        if (
          o.contributor !== who ||
          o.environment !== (hosted ? 'CI' : protectedCase ? 'integration' : 'local')
        )
          return false;
        if (
          id === 'BASE05' &&
          (!bound(b.second) || [b.author, b.reviewer, operator, 'ci-runner'].includes(b.second))
        )
          return false;
        if (hosted && [b.author, b.reviewer, operator].includes('ci-runner')) return false;
        // The operator can return for a separate handoff invocation. Never split
        // either phase, either contributor's clean run, or the reviewer's run.
        const operatorStep = protectedCase && !step.startsWith('read');
        if (operatorStep && who === b.reviewer) return false;
        const phase = operatorStep ? `operator/${id}` : who;
        if (runs.has(phase) && runs.get(phase) !== o.run) return false;
        if (runOwners.has(o.run) && runOwners.get(o.run) !== who) return false;
        runs.set(phase, o.run);
        runOwners.set(o.run, who);
        if (!protectedCase) return o.storage === '';
        const [, , grant, proof] = o.artifacts;
        if (!bound(o.storage) || o.artifacts.length !== 4 || grants.has(grant) || proofs.has(proof))
          return false;
        grants.add(grant);
        proofs.add(proof);
        storage.set(step, o);
        return true;
      })
    ) {
      blocked.push(id);
      continue;
    }
    if (id === 'BASE04' || id === 'BASE05') {
      const a = storage.get('fresh-a'),
        bStart = storage.get('fresh-b'),
        h = storage.get('handoff-a');
      if (
        !a ||
        !bStart ||
        a.storage === bStart.storage ||
        a.artifacts[1] === bStart.artifacts[1] ||
        (h && [a.storage, bStart.storage].includes(h.storage))
      ) {
        blocked.push(id);
        continue;
      }
      // Cleanup may finish in either order, but both must precede handoff.
      const before = (x: string, y: string) =>
        (storage.get(x)?.timestamp ?? '') < (storage.get(y)?.timestamp ?? '');
      const order =
        before('fresh-a', 'fresh-b') &&
        before('fresh-b', 'recovery-a') &&
        ['cleanup-a', 'cleanup-b'].every(
          (c) => before('recovery-a', c) && (!h || before(c, 'handoff-a')),
        ) &&
        (!h ||
          ['read-a', 'read-control'].every(
            (r) => before('handoff-a', r) && before(r, 'cleanup-handoff-a'),
          ));
      if (
        !order ||
        [...storage].some(([step, o]) => {
          const target = step.endsWith('-b') ? bStart : a;
          return (
            o.storage !== (handoff.includes(step) ? h : target)?.storage ||
            o.artifacts[0] !== currentStorageDigest ||
            o.artifacts[1] !== target.artifacts[1]
          );
        })
      )
        blocked.push(id);
    }
  }
  return blocked;
}

// Unavailable storage evidence must not invalidate earlier independent work.
function storageDigest(manifest: unknown): string | undefined {
  if (
    manifest &&
    typeof manifest === 'object' &&
    Object.keys(manifest).length === 2 &&
    'version' in manifest &&
    manifest.version === 1 &&
    'digest' in manifest &&
    typeof manifest.digest === 'string' &&
    fingerprint(manifest.digest)
  )
    return manifest.digest;
  return undefined;
}

// Authority is supplied out of band, never by a field on the candidate bundle.
export function verify(
  b: Bundle,
  approvedDigest?: string,
  storageManifest?: unknown,
  local?: LocalReview,
): Work[] {
  try {
    if (
      !approvedDigest ||
      createHash('sha256').update(JSON.stringify(b)).digest('hex') !== approvedDigest
    )
      return [...ids];
    return reconcile(b, storageDigest(storageManifest), local);
  } catch {
    return [...ids];
  }
}
function readPrivate(fd: number, limit: number) {
  const st = fstatSync(fd);
  if (!st.isFile() || (st.mode & 0o777) !== 0o400 || st.nlink !== 1 || st.size > limit)
    throw Error('private record required');
  return JSON.parse(readFileSync(fd, 'utf8'));
}
if (import.meta.main) {
  const defaults = initial();
  const args = process.argv.slice(2);
  const local = args.length === 1 && args[0] === '--local-001';
  let rows = defaults,
    blocked = [...ids];
  let observations: Observation[] = [];
  try {
    // npm forwards stdin. Require a detached approval; never wait on a pipe.
    if (args.length && !local) throw Error('unsupported verification scope');
    const review = readPrivate(0, 1024);
    const { version, approvedDigest, validUntil, storageManifest, scope, storageInput } = review;
    const keys = ['version', 'approvedDigest', 'validUntil', 'storageManifest'];
    if (local) keys.push('scope', 'storageInput');
    if (
      (local && scope !== 'local-001') ||
      Object.keys(review).some((key) => !keys.includes(key)) ||
      version !== 1 ||
      !Number.isSafeInteger(validUntil) ||
      validUntil <= Date.now() ||
      !fingerprint(approvedDigest)
    )
      throw Error('missing current review');
    const root = lstatSync('../evidence');
    if (!root.isDirectory() || ![0o500, 0o700].includes(root.mode & 0o777))
      throw Error('private ledger required');
    const fd = openSync(
      '../evidence/ledger.json',
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const bundle: Bundle = readPrivate(fd, 8 * 1024 * 1024);
      blocked = verify(
        bundle,
        approvedDigest,
        storageManifest,
        local ? { scope, storageInput } : undefined,
      );
      if (blocked.length < ids.length) {
        rows = bundle.rows;
        observations = bundle.observations;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    /* Absent and malformed records must not create a passing gate. */
  }
  console.log(
    local
      ? 'local-001: local development only; CI/hosted pending (DeepSec and prompt reviews required before Preview)'
      : `Release gate: CI/hosted ${blocked.includes('BASE04') ? 'unverified' : 'verified'}`,
  );
  console.log(
    `Local verification: ${blocked.length ? 'outstanding' : 'passed'}; simulated evidence excluded; Preview: unverified; Production: unverified`,
  );
  console.log(
    'Supported commands: npm ci, npm test; npm run inventory, lint, typecheck, build, start, smoke, worker, references, security; npm run check, npm run test:gate, npm run ci:gate, npm run test:storage -- --case NAME, npm run verify:baseline [-- --local-001]',
  );
  for (const row of rows) {
    const remedy =
      local && row.id === 'BASE04'
        ? 'Verify offline checks, fresh A and B, recovery and both cleanups'
        : defaults.find((r) => r.id === row.id)?.next;
    console.log(
      `${row.id} ${row.owner}: ${blocked.includes(row.id) ? `outstanding: ${remedy}` : 'verified'}`,
    );
    for (const o of observations) {
      if (o.work === row.id && row.evidence.includes(o.id) && o.status === 'fail') {
        const correction = observations.find(
          (c) => c.work === row.id && row.evidence.includes(c.id) && c.corrects === o.id,
        );
        console.log(
          `  failure ${o.command} ${o.id}; ${correction ? `linked ${correction.command} ${correction.id}: ${correction.status}` : 'no linked correction'}`,
        );
      }
    }
  }
  report(
    'BASE05',
    local ? 'verify:baseline --local-001' : 'verify:baseline',
    blocked.length ? 2 : 0,
    'owners must supply outstanding independent evidence',
  );
}
