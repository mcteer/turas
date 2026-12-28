import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

// Keep full-width filesystem identities lossless in the private cleanup manifest.
export type FileBinding = Readonly<{
  fileId: string;
  digest: string;
  byteCount: number;
  rootDev: string;
  rootIno: string;
  dev: string;
  ino: string;
  ctimeNs: string;
}>;

function requireFile(ok: boolean): asserts ok {
  if (!ok) throw new Error('Unverified private file');
}

function ownerUid(): bigint {
  const uid = process.geteuid?.();
  requireFile(uid !== undefined);
  return BigInt(uid);
}

function location(root: string, fileId: string) {
  requireFile(
    typeof fileId === 'string' &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(fileId),
  );
  requireFile(realpathSync(root) === root);
  const dir = lstatSync(root, { bigint: true });
  requireFile(dir.isDirectory() && dir.uid === ownerUid() && (dir.mode & 0o7777n) === 0o700n);
  return { path: join(root, fileId), rootDev: String(dir.dev), rootIno: String(dir.ino) };
}

function checkIdentity(stat: BigIntStats, binding: FileBinding) {
  requireFile(
    stat.isFile() &&
      stat.uid === ownerUid() &&
      stat.nlink === 1n &&
      (stat.mode & 0o7777n) === 0o400n &&
      stat.size === BigInt(binding.byteCount) &&
      String(stat.dev) === binding.dev &&
      String(stat.ino) === binding.ino &&
      String(stat.ctimeNs) === binding.ctimeNs,
  );
}

function checkedPath(root: string, binding: FileBinding) {
  const { path, rootDev, rootIno } = location(root, binding.fileId);
  requireFile(rootDev === binding.rootDev && rootIno === binding.rootIno);
  checkIdentity(lstatSync(path, { bigint: true }), binding);
  return path;
}

/** Caller journals the exclusive run-owned ID before staging, even if the row insert later fails. */
export function stageFile(root: string, fileId: string, bytes: Uint8Array): FileBinding {
  const { path, rootDev, rootIno } = location(root, fileId);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o400,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const stat = fstatSync(fd, { bigint: true });
    const binding = Object.freeze({
      fileId,
      rootDev,
      rootIno,
      dev: String(stat.dev),
      ino: String(stat.ino),
      ctimeNs: String(stat.ctimeNs),
      digest,
      byteCount: bytes.byteLength,
    });
    checkIdentity(stat, binding);
    checkedPath(root, binding);
    return binding;
  } finally {
    closeSync(fd);
  }
}

/** Reject substituted names and changed open files. Never read past the manifest byte count. */
export function readFileBytes(root: string, binding: FileBinding): Buffer {
  const path = checkedPath(root, binding);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkIdentity(fstatSync(fd, { bigint: true }), binding);
    const bytes = Buffer.alloc(binding.byteCount);
    requireFile(readSync(fd, bytes, 0, bytes.length, 0) === bytes.length);
    requireFile(typeof binding.digest === 'string' && /^[a-f0-9]{64}$/.test(binding.digest));
    requireFile(
      timingSafeEqual(
        createHash('sha256').update(bytes).digest(),
        Buffer.from(binding.digest, 'hex'),
      ),
    );
    checkIdentity(fstatSync(fd, { bigint: true }), binding);
    checkedPath(root, binding);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function verifyFile(root: string, binding: FileBinding): void {
  readFileBytes(root, binding);
}

/** Requires quiesced writers and the run lock; POSIX unlink does not accept an expected inode. */
export function removeFile(root: string, binding: FileBinding): void {
  verifyFile(root, binding);
  unlinkSync(checkedPath(root, binding));
}
