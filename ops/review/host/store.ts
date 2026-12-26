/**
 * Owner-custody store for protected review records (feature 003).
 *
 * One 0700 directory holds everything the host must recover after a restart:
 * the Ed25519 signing key, the review ledger and checkpoint, the retained
 * managed grant, the `ci/managed` ref registry and historical evidence.
 * Stored files are 0600, single-link and owned by the host user;
 * every load revalidates shape and permissions so a substituted file fails
 * closed instead of granting authority.
 */
import { createPrivateKey, generateKeyPairSync, type KeyObject, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedEvidence, ManagedReceipt } from '../ci.ts';
import type { ManagedRequest, NativeRequest } from '../managed.ts';

const MAX_BYTES = 8 * 1024 * 1024;

/** Stored v2 data shapes only. Reading an archive confers no execution authority. */
export type HostDriverResult =
  { state: 'published'; digest: string; status: 0 | 1 | 2 } | { state: 'blocked' | 'uncertain' };

export type PreRemovalObservation = Pick<
  ManagedEvidence['provider'],
  'commands' | 'preparation' | 'verification' | 'mounts' | 'credentials' | 'ports' | 'snapshots'
> & {
  challenge: string;
  session: ManagedReceipt['session'];
  stoppedAt: number;
  summary: ManagedReceipt['summary'];
  audit: {
    scope: Pick<ManagedReceipt, 'teamId' | 'invocationId' | 'attempt' | 'challenge'> & {
      projectId: string;
      name: string;
      sessionId: string;
      phase: 'running' | 'stopped';
    };
    complete: true;
    writers: [string];
    environment: Record<string, never>;
    resumed: false;
    canceled: false;
    commands: Pick<
      ManagedReceipt['commands'][number],
      'id' | 'sessionId' | 'writer' | 'sudo' | 'name' | 'args' | 'cwd'
    >[];
    uploadIds: string[];
    transferredAt: number | null;
    denyAt: number | null;
  };
};

export type RefEntry = {
  ref: string;
  head: string;
  writer: 14141920;
  createdAt: number;
};
export type Grant = {
  version: 1;
  savedAt: number;
  request: ManagedRequest | NativeRequest;
};
export type Evidence = { version: 1; challenge: string; savedAt: number; body: unknown };

function checkDirectory(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (
    !st?.isDirectory() ||
    resolve(path) !== path ||
    realpathSync(path) !== path ||
    st.uid !== process.getuid?.() ||
    (st.mode & 0o7777) !== 0o700
  )
    throw Error(`host store directory invalid: ${path}`);
}
export function readPrivate(path: string): string {
  checkDirectory(dirname(path));
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) {
    // Absent is a normal state (no grant/key/evidence yet); callers that
    // distinguish it rely on the ENOENT code, the rest see it as missing.
    const missing = Error(`host store file missing: ${path}`) as NodeJS.ErrnoException;
    missing.code = 'ENOENT';
    throw missing;
  }
  if (
    !st.isFile() ||
    st.nlink !== 1 ||
    st.uid !== process.getuid?.() ||
    ![0o400, 0o600].includes(st.mode & 0o7777) ||
    st.size === 0 ||
    st.size > MAX_BYTES
  )
    throw Error(`host store file invalid: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const observed = fstatSync(fd, { bigint: true });
    if (
      !observed.isFile() ||
      observed.nlink !== 1n ||
      observed.dev !== BigInt(st.dev) ||
      Number(observed.uid) !== process.getuid?.() ||
      ![0o400n, 0o600n].includes(observed.mode & 0o7777n) ||
      observed.size !== BigInt(st.size) ||
      observed.ino !== BigInt(st.ino)
    )
      throw Error(`host store file changed under read: ${path}`);
    const bytes = Buffer.alloc(st.size);
    for (let offset = 0; offset < bytes.length; ) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw Error(`host store file truncated: ${path}`);
      offset += n;
    }
    const end = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (end?.dev !== observed.dev || end.ino !== observed.ino || end.ctimeNs !== observed.ctimeNs)
      throw Error(`host store file changed under read: ${path}`);
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}
/** Publish one complete private record without replacing any earlier evidence. */
export function publishPrivate(path: string, data: string) {
  writePrivate(path, data, true);
}

/** Replace a rotating private delivery, never a retained evidence record. */
export function replacePrivate(path: string, data: string) {
  writePrivate(path, data);
}

function writePrivate(path: string, data: string, exclusive = false) {
  const parent = dirname(path);
  checkDirectory(parent);
  const size = Buffer.byteLength(data);
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (
    !size ||
    size > MAX_BYTES ||
    (prior &&
      (!prior.isFile() ||
        prior.nlink !== 1 ||
        prior.uid !== process.getuid?.() ||
        (prior.mode & 0o7777) !== 0o600))
  )
    throw Error(`host store write invalid: ${path}`);

  const temp = join(parent, `.store-${randomUUID()}`);
  const fd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let published = false;
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
    const written = fstatSync(fd);
    if (
      !written.isFile() ||
      written.nlink !== 1 ||
      written.uid !== process.getuid?.() ||
      (written.mode & 0o7777) !== 0o600 ||
      written.size !== size
    )
      throw Error(`host store write invalid: ${path}`);
    // Linking a fully synced file publishes atomically without replacing a winner.
    // A crash between link/unlink leaves two links and fails closed on read.
    if (exclusive) {
      linkSync(temp, path);
      unlinkSync(temp);
    } else renameSync(temp, path);
    published = true;
    const end = lstatSync(path);
    if (
      end.dev !== written.dev ||
      end.ino !== written.ino ||
      end.nlink !== 1 ||
      (end.mode & 0o7777) !== 0o600
    )
      throw Error(`host store write invalid: ${path}`);
    const dir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } finally {
    closeSync(fd);
    if (!published) unlinkSync(temp);
  }
}
function json(value: unknown): unknown {
  const parsed = JSON.parse(value as string);
  if (JSON.stringify(parsed) !== value) throw Error('host store file not canonical');
  return parsed;
}

export type HostStore = {
  root: string;
  ledgerPath: string;
  checkpointPath: string;
  loadKey(): KeyObject;
  loadGrant(): Grant | null;
  saveGrant(grant: Grant): void;
  listRefs(): RefEntry[];
  findRef(ref: string): RefEntry | null;
  addRef(entry: RefEntry): void;
  rebindRef(ref: string, head: string): void;
  saveObservation(challenge: string, body: PreRemovalObservation): void;
  loadObservation(challenge: string): PreRemovalObservation | null;
  saveManagedEvidence(challenge: string, body: ManagedEvidence): void;
  loadManagedEvidence(challenge: string): ManagedEvidence | null;
  saveResult(challenge: string, body: HostDriverResult): void;
  loadResult(challenge: string): HostDriverResult | null;
  hasLegacyEvidence(challenge: string): boolean;
  /** Legacy archive only. Never accepted by a v2 reader. */
  saveEvidence(challenge: string, body: unknown): void;
  loadEvidence(challenge: string): unknown | null;
};

export function ensureStore(root: string): HostStore {
  if (resolve(root) !== root) throw Error('host store path must be absolute');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  checkDirectory(root);
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const st = lstatSync(path);
    if (st.isDirectory()) {
      checkDirectory(path);
      continue;
    }
    if ((st.mode & 0o7777) !== 0o600) throw Error(`host store entry not private: ${name}`);
  }
  const ledgerPath = join(root, 'ledger'),
    checkpointPath = join(root, 'checkpoint');
  const keyPath = join(root, 'signing-key.pem');
  const refsPath = join(root, 'refs.json'),
    evidenceDir = join(root, 'evidence');
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  checkDirectory(evidenceDir);

  function loadJson(path: string): unknown | null {
    try {
      return json(readPrivate(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  type Bodies = {
    observation: PreRemovalObservation;
    managed: ManagedEvidence;
    result: HostDriverResult;
  };
  function hasLegacyEvidence(challenge: string) {
    if (!/^[0-9a-f]{64}$/.test(challenge)) throw Error('evidence challenge invalid');
    checkDirectory(evidenceDir);
    return !!lstatSync(join(evidenceDir, `${challenge}.json`), { throwIfNoEntry: false });
  }
  function location(challenge: string, kind: keyof Bodies) {
    if (hasLegacyEvidence(challenge))
      throw Error('legacy evidence cannot establish managed execution');
    return join(evidenceDir, `${challenge}.${kind}.json`);
  }
  function checkBody(challenge: string, kind: keyof Bodies, body: Bodies[keyof Bodies]) {
    if (!body || typeof body !== 'object') throw Error('invalid evidence body');
    if (kind === 'managed') {
      const evidence = body as ManagedEvidence;
      if (!evidence.plan || !evidence.provider || evidence.receipt?.challenge !== challenge)
        throw Error('managed evidence mismatch');
      const observed = read(challenge, 'observation');
      const { receipt, provider } = evidence;
      if (
        !observed ||
        observed.audit.scope.invocationId !== receipt.invocationId ||
        observed.audit.scope.attempt !== receipt.attempt ||
        observed.audit.scope.teamId !== receipt.teamId ||
        observed.stoppedAt !== provider.retirement.stoppedAt ||
        observed.stoppedAt !== receipt.retirement.stoppedAt ||
        !isDeepStrictEqual(observed.session, receipt.session) ||
        !isDeepStrictEqual(observed.commands, receipt.commands) ||
        !isDeepStrictEqual(provider, {
          sessions: [observed.session],
          commands: observed.commands,
          retirement: receipt.retirement,
          writers: observed.audit.writers,
          preparation: observed.preparation,
          verification: observed.verification,
          mounts: observed.mounts,
          credentials: observed.credentials,
          ports: observed.ports,
          snapshots: observed.snapshots,
          remaining: [],
          resumed: observed.audit.resumed,
          canceled: observed.audit.canceled,
        }) ||
        !isDeepStrictEqual(observed.summary, receipt.summary)
      )
        throw Error('independent observation mismatch');
    } else if (kind === 'observation') {
      const observed = body as PreRemovalObservation;
      const scope = observed.audit?.scope;
      if (
        observed.challenge !== challenge ||
        scope?.challenge !== challenge ||
        scope.phase !== 'stopped' ||
        observed.audit.complete !== true ||
        scope.sessionId !== observed.session?.id ||
        scope.name !== observed.session?.name ||
        scope.projectId !== observed.session?.projectId
      )
        throw Error('observation mismatch');
    } else {
      const result = body as HostDriverResult;
      if (result.state === 'published') {
        if (!/^[a-f0-9]{64}$/.test(result.digest) || ![0, 1, 2].includes(result.status))
          throw Error('invalid published result');
      } else if (result.state !== 'blocked' && result.state !== 'uncertain')
        throw Error('invalid terminal result');
    }
  }
  function retain<K extends keyof Bodies>(challenge: string, kind: K, body: Bodies[K]) {
    const path = location(challenge, kind);
    checkBody(challenge, kind, body);
    writePrivate(path, JSON.stringify({ version: 2, challenge, kind, body }), true);
  }
  function read<K extends keyof Bodies>(challenge: string, kind: K): Bodies[K] | null {
    const path = location(challenge, kind);
    const value = loadJson(path) as {
      version: number;
      challenge: string;
      kind: K;
      body: Bodies[K];
    } | null;
    if (value === null && !lstatSync(path, { throwIfNoEntry: false })) return null;
    if (value?.version !== 2 || value.challenge !== challenge || value.kind !== kind)
      throw Error('evidence envelope mismatch');
    checkBody(challenge, kind, value.body);
    return value.body;
  }

  return {
    root,
    ledgerPath,
    checkpointPath,
    loadKey(): KeyObject {
      const pem = readPrivate(keyPath);
      const key = createPrivateKey(pem);
      if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')
        throw Error('host signing key must be Ed25519');
      return key;
    },
    loadGrant(): Grant | null {
      const value = loadJson(join(root, 'grant.json'));
      if (value === null) return null;
      const grant = value as Grant;
      if (grant.version !== 1 || !grant.request?.approved?.qualification)
        throw Error('grant shape invalid');
      return grant;
    },
    saveGrant(grant: Grant): void {
      writePrivate(join(root, 'grant.json'), JSON.stringify(grant));
    },
    listRefs(): RefEntry[] {
      const value = loadJson(refsPath);
      if (value === null) return [];
      const refs = (value as { version: 1; refs: RefEntry[] }).refs;
      if (!Array.isArray(refs)) throw Error('ref registry invalid');
      for (const entry of refs)
        if (
          !/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(entry.ref) ||
          !/^[0-9a-f]{40}$/.test(entry.head) ||
          entry.writer !== 14141920
        )
          throw Error('ref entry invalid');
      return refs;
    },
    findRef(ref: string): RefEntry | null {
      return this.listRefs().find((entry) => entry.ref === ref) ?? null;
    },
    addRef(entry: RefEntry): void {
      const refs = this.listRefs();
      if (refs.some((existing) => existing.ref === entry.ref || existing.head === entry.head))
        throw Error(`ref or head already registered: ${entry.ref}`);
      writePrivate(refsPath, JSON.stringify({ version: 1, refs: [...refs, entry] }));
    },
    /** Move a registered managed lane to a new candidate head. The lane,
     * writer, and registration time persist; the head uniqueness invariant of
     * addRef applies, so a head can never be claimed by two lanes. */
    rebindRef(ref: string, head: string): void {
      if (!/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(ref)) throw Error('ref invalid');
      if (!/^[0-9a-f]{40}$/.test(head)) throw Error('head invalid');
      const refs = this.listRefs();
      const index = refs.findIndex((entry) => entry.ref === ref);
      if (index < 0) throw Error(`ref not registered: ${ref}`);
      if (refs.some((entry, i) => i !== index && entry.head === head))
        throw Error(`head already registered: ${head}`);
      const next = [...refs];
      next[index] = { ...refs[index], head };
      writePrivate(refsPath, JSON.stringify({ version: 1, refs: next }));
    },
    hasLegacyEvidence,
    saveObservation: (challenge, body) => retain(challenge, 'observation', body),
    loadObservation: (challenge) => read(challenge, 'observation'),
    saveManagedEvidence: (challenge, body) => retain(challenge, 'managed', body),
    loadManagedEvidence: (challenge) => read(challenge, 'managed'),
    saveResult: (challenge, body) => retain(challenge, 'result', body),
    loadResult: (challenge) => read(challenge, 'result'),
    saveEvidence(challenge: string, body: unknown): void {
      if (!/^[0-9a-f]{64}$/.test(challenge)) throw Error('evidence challenge invalid');
      writePrivate(
        join(evidenceDir, `${challenge}.json`),
        JSON.stringify({ version: 1, challenge, savedAt: Date.now(), body }),
        true,
      );
    },
    loadEvidence(challenge: string): unknown | null {
      if (!/^[0-9a-f]{64}$/.test(challenge)) return null;
      const value = loadJson(join(evidenceDir, `${challenge}.json`));
      if (value === null) return null;
      const evidence = value as Evidence;
      if (evidence.version !== 1 || evidence.challenge !== challenge)
        throw Error('evidence shape invalid');
      return evidence.body;
    },
  };
}

/** One-time bootstrap: generate the Ed25519 signing key if absent. The public
 * half determines the `ci/managed` ref name; the private half never leaves the
 * store. Existing keys are loaded, never replaced. */
export function ensureSigningKey(root: string): KeyObject {
  const store = ensureStore(root);
  const path = join(root, 'signing-key.pem');
  try {
    return store.loadKey();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  writePrivate(path, typeof pem === 'string' ? pem : pem.toString('utf8'));
  return store.loadKey();
}
