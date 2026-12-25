/**
 * Guest file materialization for the protected managed host (feature 003).
 *
 * The upload is the exact public tree at the pinned candidate head: git
 * materializes it into a private temporary directory, the canonical
 * `inventoryForCi` recomputes the projection/controls fingerprints (a drift
 * fails closed before anything reaches the sandbox) and the same selection is
 * collected as bytes for upload. The temporary tree never leaves the host.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inventoryForCi } from '../../../scripts/baseline/ci-setup.ts';
import { dependabotControl, publicInput } from '../../../scripts/baseline/prepare.ts';
import type { GuestFile } from './transport.ts';

const generated = new Set(['.git', '.tools', '.cache-npm', 'node_modules', '.turbo']);
// Mirrors the guest walk allowlist in scripts/baseline/ci-setup.ts.
const topLevel = new Set(['ops', 'src', 'scripts', 'tests', 'agent', 'docs']);

function run(args: string[], cwd: string | undefined, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', abort, { once: true });
    let failure = '';
    child.stderr.on('data', (chunk: Buffer) => {
      failure += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      code === 0
        ? resolvePromise()
        : rejectPromise(Error(`git ${args[0]} failed: ${failure.slice(0, 400)}`));
    });
  });
}

function collect(root: string): GuestFile[] {
  const files: GuestFile[] = [];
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
      files.push({ path, content: new Uint8Array(readFileSync(file)) });
    }
  }
  walk('');
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return files;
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
): Promise<Materialized> {
  if (!/^[0-9a-f]{40}$/.test(head)) throw Error('head invalid');
  await run(['-C', repository, 'cat-file', '-e', `${head}^{commit}`], undefined, signal);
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
    const archive = spawn('git', ['-C', repository, 'archive', '--format=tar', head], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const extract = spawn('tar', ['-x', '-C', root], { stdio: ['pipe', 'ignore', 'pipe'] });
    // Spawned children always carry these pipes; narrow once so the stream
    // wiring below is assertion-free.
    const archiveOut = archive.stdout;
    const extractIn = extract.stdin;
    if (!archiveOut || !extractIn) throw Error('archive pipes unavailable');
    archiveOut.pipe(extractIn);
    // Both ends must exit before the tree is inspected: resolving on the
    // archive alone races the still-writing extractor.
    const exited = (child: ReturnType<typeof spawn>, label: string) =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        child.on('error', rejectPromise);
        child.on('close', (code) =>
          code === 0 ? resolvePromise() : rejectPromise(Error(`${label} failed (${code})`)),
        );
      });
    const closed = Promise.all([exited(archive, 'git archive'), exited(extract, 'tar extract')]);
    const abort = () => {
      archive.kill('SIGKILL');
      extract.kill('SIGKILL');
    };
    signal.addEventListener('abort', abort, { once: true });
    extractIn.on('error', () => {});
    await closed;
    signal.removeEventListener('abort', abort);
    signal.throwIfAborted();
    const approved = inventoryForCi(root);
    if (approved.projection !== expected.projection || approved.controls !== expected.controls)
      throw Error(
        `public fingerprint drift: ${approved.projection}/${approved.controls} != ${expected.projection}/${expected.controls}`,
      );
    return { files: collect(root), projection: approved.projection, controls: approved.controls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
