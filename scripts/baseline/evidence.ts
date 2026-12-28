import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { evidenceId, ids, relativePath, revisionPattern, type Work } from './ledger.ts';

// Callers allowlist sources before opening files. Reject unsafe or ambiguous manifests, never silently filter them.
export function digest(entries: [string, string][]) {
  const paths = new Set<string>();
  if (!entries.length) throw Error('empty input list');
  for (const [path, value] of entries) {
    if (
      !relativePath(path) ||
      paths.has(path) ||
      typeof value !== 'string' ||
      path
        .split('/')
        .some((part) =>
          /^(?:\.env.*|\.npmrc|\.git|node_modules|\.next|\.turbo|dist|coverage|test-results|playwright-report|input\.sha256|.*\.(?:pem|key))$/i.test(
            part,
          ),
        )
    )
      throw Error('invalid input list');
    paths.add(path);
  }
  return createHash('sha256')
    .update(JSON.stringify(entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
    .digest('hex');
}
export type Status = 'pass' | 'fail' | 'blocked' | 'not run';
export function observation(work: Work, command: string, status: Status) {
  return {
    version: 1,
    id: randomUUID() as string,
    work,
    command,
    requirement: work,
    scenario: command,
    contributor: 'local',
    run: 'unbound',
    revision: 'no-commit',
    input: 'unbound',
    storage: '',
    timestamp: new Date().toISOString(),
    elapsed: Math.round(process.uptime() * 1000),
    environment: 'local',
    mode: 'real',
    tools: { node: process.version },
    expected: 'pass',
    observed: String(status),
    status,
    artifacts: [] as string[],
    corrects: '',
  };
}
export type Observation = ReturnType<typeof observation>;
export const fingerprint = (value: string) =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
/** Compare fixed-size digest bytes after validating both inputs. */
export function sameFingerprint(a: unknown, b: unknown): boolean {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    fingerprint(a) &&
    fingerprint(b) &&
    timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
  );
}
const fields = new Set(Object.keys(observation('BASE01', 'inventory', 'not run')));
export function validate(o: Observation) {
  if (
    Object.keys(o).some((k) => !fields.has(k)) ||
    o.version !== 1 ||
    !ids.includes(o.work) ||
    !['real', 'simulated'].includes(o.mode) ||
    !['pass', 'fail', 'blocked', 'not run'].includes(o.status) ||
    !Number.isSafeInteger(o.elapsed) ||
    o.elapsed < 0 ||
    typeof o.timestamp !== 'string' ||
    !Number.isFinite(Date.parse(o.timestamp)) ||
    new Date(o.timestamp).toISOString() !== o.timestamp ||
    !Array.isArray(o.artifacts) ||
    !o.artifacts.every(fingerprint) ||
    typeof o.id !== 'string' ||
    !evidenceId.test(o.id)
  )
    throw Error('invalid observation');
  if (
    typeof o.corrects !== 'string' ||
    (o.corrects !== '' && (!evidenceId.test(o.corrects) || o.corrects === o.id)) ||
    typeof o.storage !== 'string' ||
    !/^[-a-zA-Z0-9_.:]{0,128}$/.test(o.storage) ||
    typeof o.revision !== 'string' ||
    !revisionPattern.test(o.revision) ||
    (o.input !== 'unbound' && !fingerprint(o.input))
  )
    throw Error('invalid binding');
  if (
    !o.tools?.node ||
    Object.entries(o.tools).some(
      ([key, value]) =>
        !/^[-a-zA-Z0-9_.]+$/.test(key) ||
        typeof value !== 'string' ||
        !/^v?\d[\w.+-]{0,63}$/.test(value),
    )
  )
    throw Error('invalid tool versions');
  for (const label of [
    o.command,
    o.requirement,
    o.scenario,
    o.contributor,
    o.run,
    o.environment,
    o.expected,
    o.observed,
  ])
    if (
      typeof label !== 'string' ||
      label.trim() !== label ||
      !/^[-a-zA-Z0-9_:. ]{1,128}$/.test(label)
    )
      throw Error('invalid label');
}
export function append(root: string, o: Observation) {
  validate(o);
  const st = lstatSync(root);
  if (
    !st.isDirectory() ||
    st.uid !== process.getuid?.() ||
    st.mode & 0o077 ||
    realpathSync(root) !== resolve(root) ||
    resolve(root).startsWith(`${process.cwd()}/`) ||
    resolve(root) === process.cwd()
  )
    throw Error('private evidence root required');
  if (o.corrects) {
    const path = join(root, `${o.corrects}.json`),
      prior = lstatSync(path);
    if (!prior.isFile() || prior.uid !== st.uid || prior.mode & 0o077 || prior.nlink !== 1)
      throw Error('private failure required');
    const failed: Observation = JSON.parse(readFileSync(path, 'utf8'));
    validate(failed);
    const drill = failed.command === 'deliberate-failure' && o.command === 'test:gate';
    if (
      failed.id !== o.corrects ||
      failed.status !== 'fail' ||
      failed.work !== o.work ||
      failed.contributor !== o.contributor ||
      failed.timestamp > o.timestamp ||
      (!drill && failed.command !== o.command)
    )
      throw Error('unrelated correction');
  }
  writeFileSync(join(root, `${o.id}.json`), `${JSON.stringify(o)}\n`, { flag: 'wx', mode: 0o600 });
}
