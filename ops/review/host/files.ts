/**
 * Guest file materialization for the protected managed host (feature 003).
 *
 * The upload is the exact public tree at the pinned candidate head: git
 * materializes it into a private temporary directory, the canonical
 * `inventoryForCi` recomputes the projection/controls fingerprints (a drift
 * fails closed before anything reaches the sandbox) and the same selection is
 * collected as bytes for upload. The temporary tree never leaves the host.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { inventoryForCi } from '../../../scripts/baseline/ci-setup.ts';
import { dependabotControl, publicInput } from '../../../scripts/baseline/prepare.ts';
import type { GuestFile } from './transport.ts';

const generated = new Set(['.git', '.tools', '.cache-npm', 'node_modules', '.turbo']);
// Mirrors the guest walk allowlist in scripts/baseline/ci-setup.ts.
const topLevel = new Set(['ops', 'src', 'scripts', 'tests', 'agent', 'docs']);

// git archive --format=tar emits uncompressed bytes, including headers and padding.
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_COLLECTION_BYTES = 32 * 1024 * 1024;
const STDERR_CAP = 400;

/** Stop the entire group on first failure, but reap every child before returning. */
async function runGroup(
  signal: AbortSignal,
  start: (
    watch: (child: ChildProcess, label: string) => void,
    stop: AbortSignal,
  ) => Promise<void> | void,
) {
  signal.throwIfAborted();
  const live = new Set<ChildProcess>();
  const closed: Promise<void>[] = [];
  const stop = new AbortController();
  function fail(error: unknown) {
    if (stop.signal.aborted) return;
    stop.abort(error);
    for (const child of live) child.kill('SIGKILL');
  }
  function watch(child: ChildProcess, label: string) {
    live.add(child);
    let diagnostic = '';
    // Continue consuming stderr even when the diagnostic prefix is full.
    child.stderr?.on('data', (chunk: Buffer) => {
      if (diagnostic.length < STDERR_CAP)
        diagnostic += chunk.subarray(0, STDERR_CAP - diagnostic.length).toString('utf8');
    });
    child.stderr?.on('error', fail);
    child.on('error', fail);
    // An exited producer can still have buffered stdout blocked on its peer.
    // Stop the peer on failure immediately; only close proves the pipes drained.
    const exited = (code: number | null) => {
      live.delete(child);
      if (code !== 0) fail(Error(`${label} failed (${code}): ${diagnostic}`));
    };
    child.once('exit', exited);
    closed.push(
      new Promise<void>((resolve) => {
        child.once('close', (code) => {
          if (live.has(child)) exited(code);
          resolve();
        });
      }),
    );
  }
  const abort = () => fail(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    await start(watch, stop.signal);
  } catch (error) {
    fail(error);
  } finally {
    await Promise.all(closed);
    signal.removeEventListener('abort', abort);
  }
  stop.signal.throwIfAborted();
}

function collectPaths(root: string, remaining: number): string[] {
  const files: string[] = [];
  function walk(dir: string) {
    for (const name of readdirSync(join(root, dir))) {
      const path = dir ? `${dir}/${name}` : name;
      if (dir === dirnameOf(dependabotControl) && path !== dependabotControl)
        throw Error(`unexpected entry in ${dirnameOf(dependabotControl)}: ${path}`);
      const file = join(root, path);
      const st = lstatSync(file);
      if (path === dirnameOf(dependabotControl)) {
        if (!st.isDirectory()) throw Error('control directory missing');
        walk(path);
        continue;
      }
      if (generated.has(path)) {
        if (!st.isDirectory()) throw Error(`generated path is not a directory: ${path}`);
        continue;
      }
      if (st.isDirectory()) {
        if (!topLevel.has(path.split('/')[0]))
          throw Error(`unexpected top-level directory: ${path}`);
        walk(path);
        continue;
      }
      if (!st.isFile() || !publicInput(path)) throw Error(`unexpected public file: ${path}`);
      if (st.size > remaining) throw Error('public collection byte limit exceeded');
      remaining -= st.size;
      files.push(path);
    }
  }
  walk('');
  return files.sort();
}
const dirnameOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

export type Materialized = {
  files: GuestFile[];
  projection: string;
  controls: string;
};

/** Materialize `head` (must exist locally) and verify its public fingerprints. */
export async function materializePublicTree(
  repository: string,
  head: string,
  expected: { projection: string; controls: string },
  signal: AbortSignal,
  /** Injectable process launcher (tests drive child failure/abort windows
   * without real git/tar); the default spawns the real binaries. */
  deps: { spawn?: typeof spawn; archiveBytes?: number; collectionBytes?: number } = {},
): Promise<Materialized> {
  const spawnImpl = deps.spawn ?? spawn;
  if (!/^[0-9a-f]{40}$/.test(head)) throw Error('head invalid');
  let remaining = deps.archiveBytes ?? MAX_ARCHIVE_BYTES;
  const collectionBytes = deps.collectionBytes ?? MAX_COLLECTION_BYTES;
  for (const [limit, max] of [
    [remaining, MAX_ARCHIVE_BYTES],
    [collectionBytes, MAX_COLLECTION_BYTES],
  ])
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > max) throw Error('invalid byte limit');
  await runGroup(signal, (watch) => {
    watch(
      spawnImpl('git', ['-C', repository, 'cat-file', '-e', `${head}^{commit}`], {
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
      'git cat-file',
    );
  });
  // The head-keyed name is diagnostic only — the tree is always re-extracted
  // (entry and finally both remove the root) — so the random suffix costs
  // nothing and keeps concurrent materializations of the same head from
  // deleting each other's tree mid-extraction.
  const root = join(
    realpathSync(tmpdir()),
    `turas-host-${createHash('sha256').update(head).digest('hex').slice(0, 16)}-${randomBytes(6).toString('hex')}`,
  );
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    await runGroup(signal, (watch, stop) => {
      const archive = spawnImpl('git', ['-C', repository, 'archive', '--format=tar', head], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      watch(archive, 'git archive');
      const extract = spawnImpl('tar', ['-x', '-C', root], { stdio: ['pipe', 'ignore', 'pipe'] });
      watch(extract, 'tar extract');
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          if (chunk.length > remaining) return done(Error('git archive byte limit exceeded'));
          remaining -= chunk.length;
          done(null, chunk);
        },
      });
      return pipeline(archive.stdout, limit, extract.stdin, { signal: stop });
    });
    signal.throwIfAborted();
    // Preflight aggregate size before inventoryForCi reads any file to hash it.
    const paths = collectPaths(root, collectionBytes);
    const approved = inventoryForCi(root);
    if (approved.projection !== expected.projection || approved.controls !== expected.controls)
      throw Error(
        `public fingerprint drift: ${approved.projection}/${approved.controls} != ${expected.projection}/${expected.controls}`,
      );
    const files = paths.map((path) => ({
      path,
      content: new Uint8Array(readFileSync(join(root, path))),
    }));
    return { files, projection: approved.projection, controls: approved.controls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
