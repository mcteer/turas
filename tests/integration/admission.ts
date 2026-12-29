import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertPackage } from '../../scripts/baseline/prepare.ts';
import { settings } from '../../src/server/settings.ts';
import {
  requireCondition as ensure,
  type Grant,
  operations,
  type ProtectedCase,
  type Request,
  type Role,
  type Run,
  sha,
  type Target,
} from './run.ts';

const label = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(s);
const fingerprint = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
function fields(value: unknown, keys: string[]) {
  ensure(
    value &&
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype &&
      isDeepStrictEqual(Object.keys(value).sort(), keys.toSorted()),
  );
}

// Refuse case and Unicode aliases even when this particular host is case-sensitive.
function disjoint(paths: string[]) {
  const names = paths.map((path) => path.normalize('NFC').toLowerCase());
  return (
    new Set(names).size === names.length &&
    names.every((x) => !names.some((y) => x.startsWith(`${y}${sep}`)))
  );
}
function outside(path: string) {
  return (
    typeof path === 'string' &&
    isAbsolute(path) &&
    normalize(path) === path &&
    !path.endsWith(sep) &&
    !path.includes('\0') &&
    disjoint([process.cwd(), path])
  );
}
function assignmentRevision(value: unknown): value is number {
  // PostgreSQL integer, not an arbitrary JavaScript number.
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}
function checkTarget(t: Target, alias: 'a' | 'b') {
  fields(t, [
    'branch',
    'database',
    'endpoint',
    'host',
    'id',
    'journal',
    'kind',
    'pooled',
    'project',
    'roles',
    'root',
    'tls',
  ]);
  ensure(t.kind === 'dedicated-test' && t.pooled === false && t.tls === 'verify-full');
  ensure([t.id, t.project, t.branch, t.endpoint, t.database].every(label));
  fields(t.roles, ['migrator', 'reader', 'worker']);
  if (t.project === 'orbstack') {
    // The owner attests the complete container ID; its prefix only selects the isolated host.
    ensure(
      fingerprint(t.branch) &&
        t.endpoint === t.branch.slice(0, 32) &&
        t.id === t.endpoint &&
        t.host === `turas-${t.endpoint}.invalid` &&
        t.database === `turas_${alias}` &&
        t.roles.migrator === 'turas_migrator' &&
        t.roles.worker === 'turas_worker' &&
        t.roles.reader === 'turas_reader',
    );
  } else {
    ensure(
      /^ep-[a-z0-9-]+$/.test(t.endpoint) &&
        !t.endpoint.endsWith('-pooler') &&
        t.host.startsWith(`${t.endpoint}.`) &&
        /^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(t.host),
    );
  }
  ensure(new Set(Object.values(t.roles)).size === 3);
  ensure(
    Object.values(t.roles).every(
      (role) => typeof role === 'string' && /^[a-z_][a-z0-9_]{0,62}$/.test(role),
    ),
  );
  ensure(outside(t.root) && outside(t.journal));
}

/** Validate metadata only. Runtime authority comes from authenticate's root-owned descriptor. */
function validateGrantMetadata(input: unknown, approval: unknown): void {
  const request = input as Request;
  const grant = approval as Grant;
  settings('storage', grant);
  fields(request, ['run', 'name', 'actor', 'target']);
  ensure(
    typeof request.name === 'string' &&
      Object.hasOwn(operations, request.name) &&
      request.name === grant.name,
  );
  const recovery = request.name === 'recovery-a';
  fields(grant, [
    'version',
    'id',
    'revision',
    'expires',
    'uid',
    'actor',
    'run',
    'name',
    'operations',
    'aliases',
    'verified',
    'isolatedHost',
    'input',
    'manifest',
    'start',
    'assignmentRevision',
    ...(recovery ? ['nextAssignmentRevision'] : []),
  ]);
  fields(grant.manifest, ['version', 'digest']);
  fields(grant.aliases, ['A', 'B']);
  ensure(request.run === grant.run && label(request.actor) && request.actor === grant.actor);
  ensure(
    grant.version === 1 &&
      label(grant.id) &&
      label(grant.start) &&
      Number.isSafeInteger(grant.revision) &&
      grant.revision > 0,
  );
  ensure(Number.isSafeInteger(grant.uid) && grant.uid > 0);
  ensure(
    grant.manifest.version === 1 && fingerprint(grant.manifest.digest) && fingerprint(grant.input),
  );
  ensure(assignmentRevision(grant.assignmentRevision));
  if (recovery)
    ensure(
      assignmentRevision(grant.nextAssignmentRevision) &&
        grant.nextAssignmentRevision > grant.assignmentRevision,
    );
  const { A, B } = grant.aliases;
  checkTarget(A, 'a');
  checkTarget(B, 'b');
  ensure((A.project === 'orbstack') === (B.project === 'orbstack'));
  ensure(
    A.id !== B.id &&
      (A.project !== B.project || A.branch !== B.branch || A.database !== B.database),
  );
  ensure(A.host !== B.host || A.database !== B.database);
  ensure(disjoint([A.root, B.root, A.journal, B.journal]));
  const target = request.name.endsWith('-b') ? B : A;
  ensure(isDeepStrictEqual(request.target, target) && grant.isolatedHost === target.host);
  const permitted: readonly string[] = operations[request.name];
  ensure(
    Array.isArray(grant.operations) &&
      new Set(grant.operations).size === grant.operations.length &&
      permitted.every((op) => grant.operations.includes(op)) &&
      grant.operations.every(
        (op) => permitted.includes(op) || (request.name.startsWith('fresh-') && op === 'extension'),
      ),
  );
  ensure(
    Array.isArray(grant.verified) &&
      grant.verified.every(label) &&
      new Set(grant.verified).size === grant.verified.length,
  );
  if (request.name === 'fresh-b') ensure(grant.verified.includes('fresh-a'));
  if (request.name === 'recovery-a')
    ensure(['fresh-a', 'fresh-b'].every((id) => grant.verified.includes(id)));
  if (request.name === 'handoff-a' || request.name === 'read-a') {
    ensure(
      ['BASE03', 'BASE04', 'cleanup-a', 'cleanup-b'].every((id) => grant.verified.includes(id)),
    );
    if (request.name === 'read-a') ensure(grant.verified.includes('handoff-a'));
  }
}

export type Session = {
  database: string;
  sessionUser: string;
  currentUser: string;
  host: string;
  tls: boolean;
  postgres: number;
  leastPrivilege: boolean;
};
export function verifySession(target: Target, role: Role, session: Session) {
  ensure(
    session.database === target.database &&
      session.host === target.host &&
      session.tls === true &&
      session.postgres === 18,
  );
  ensure(
    session.currentUser === target.roles[role] &&
      session.sessionUser === target.roles[role] &&
      session.leastPrivilege === true,
  );
}

// An isolated owner supervisor opens a private regular file as root, passes only its read-only
// descriptor on stdin and drops privileges before execution. Revocation unlinks the record.
// A candidate-owned file, pipe, environment setting or self-asserted approval is never authority.
function ownerRecord(): Buffer {
  const stat = fstatSync(0);
  ensure(
    process.getuid &&
      process.getuid() !== 0 &&
      stat.isFile() &&
      stat.uid === 0 &&
      stat.nlink === 1 &&
      (stat.mode & 0o7777) === 0o400 &&
      stat.size > 0 &&
      stat.size <= 65536,
  );
  const bytes = Buffer.alloc(stat.size);
  ensure(readSync(0, bytes, 0, bytes.length, 0) === bytes.length);
  return bytes;
}

export function privateDirectory(path: string) {
  ensure(outside(path) && realpathSync(path) === path);
  const st = lstatSync(path);
  ensure(st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o7777) === 0o700);
}
export function roleFile(root: string, role: Role) {
  privateDirectory(root);
  return openSync(
    join(root, role),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
}
function credential(fd: number) {
  try {
    const stat = fstatSync(fd);
    ensure(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o7777) === 0o400 &&
        stat.size > 0 &&
        stat.size <= 4096,
    );
    const bytes = Buffer.alloc(stat.size);
    ensure(readSync(fd, bytes, 0, bytes.length, 0) === bytes.length);
    const value = bytes.toString('utf8');
    ensure(!/[\r\n\0]/.test(value));
    return value;
  } finally {
    closeSync(fd);
  }
}

type Envelope = { request: Request; grant: Grant; credentialRoot: string };

/** Validate metadata before opening any role material. This does not authenticate an owner. */
export function validateEnvelopeMetadata(value: unknown): asserts value is Envelope {
  fields(value, ['request', 'grant', 'credentialRoot']);
  const { request, grant, credentialRoot } = value as Envelope;
  validateGrantMetadata(request, grant);
  const { A, B } = grant.aliases;
  ensure(
    outside(credentialRoot) && disjoint([credentialRoot, A.root, A.journal, B.root, B.journal]),
  );
}

// fd 0 contains no credentials. A child receives just its opened worker credential on fd 3.
export function authenticate(
  name: ProtectedCase,
  frozen: (approval: Grant['manifest']) => void,
  child = false,
): Run {
  const raw = ownerRecord();
  const envelope: unknown = JSON.parse(raw.toString('utf8'));
  validateEnvelopeMetadata(envelope);
  const { request, grant, credentialRoot } = envelope;
  ensure(request.name === name && grant.uid === process.getuid?.());
  const check = () => {
    ensure(ownerRecord().equals(raw));
    validateEnvelopeMetadata(envelope);
    if (name === 'recovery-a') frozen(grant.manifest);
  };
  // Cleanup must still be from the retained, reviewed package, not a changed candidate.
  frozen(grant.manifest);
  assertPackage(grant.input);
  // Project only owner-supplied authority, never spread request fields into the run.
  const target = name.endsWith('-b') ? grant.aliases.B : grant.aliases.A;
  const { project, branch, database, root, journal } = target;
  const credentials: Run['credentials'] = {};
  if (name !== 'read-a') {
    privateDirectory(root);
    if (child) {
      ensure(grant.operations.includes('worker'));
      credentials.worker = credential(3);
    } else {
      privateDirectory(journal);
      const roles: Role[] = name.startsWith('cleanup-')
        ? ['worker']
        : name.startsWith('fresh-')
          ? ['migrator', 'worker', 'reader']
          : name === 'handoff-a'
            ? ['worker']
            : ['worker', 'reader'];
      for (const role of roles) credentials[role] = credential(roleFile(credentialRoot, role));
    }
  }
  check();
  return {
    ...grant,
    target,
    credentialRoot,
    credentials,
    check,
    mode: 'real',
    caseRevision: 1,
    clock: '2026-12-21T12:00:00Z',
    fingerprint: sha(JSON.stringify([project, branch, database])),
    grant: sha(JSON.stringify(grant)),
  };
}
