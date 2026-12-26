/**
 * Owner-custody store for the protected managed host (feature 003).
 *
 * One 0700 directory holds everything the host must recover after a restart:
 * the Ed25519 signing key, the review ledger and checkpoint, the active
 * managed grant, the created `ci/managed` ref registry and the retained
 * execution evidence. Files are 0600, single-link and owned by the host user;
 * every load revalidates shape and permissions so a substituted file fails
 * closed instead of granting authority.
 */
import { createPrivateKey, generateKeyPairSync, type KeyObject, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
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
import type { ManagedRequest } from '../managed.ts';

const MAX_BYTES = 8 * 1024 * 1024;

export type RefEntry = {
  ref: string;
  head: string;
  writer: 14141920;
  createdAt: number;
};
export type Grant = {
  version: 1;
  savedAt: number;
  request: ManagedRequest;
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
function readPrivate(path: string): string {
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
function writePrivate(path: string, data: string) {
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
    renameSync(temp, path);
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
    saveEvidence(challenge: string, body: unknown): void {
      if (!/^[0-9a-f]{64}$/.test(challenge)) throw Error('evidence challenge invalid');
      writePrivate(
        join(evidenceDir, `${challenge}.json`),
        JSON.stringify({ version: 1, challenge, savedAt: Date.now(), body }),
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
