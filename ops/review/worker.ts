import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** Supplied by protected provisioning, never by a job or an inference response.
 * The runtime and installed tree must remain under exclusive operator custody. */
export type WorkerPins = { python: string; site: string; siteDigest: string; sourceDigest: string };
export type WorkerJob =
  | { kind: 'compare'; plan: unknown; control?: unknown }
  | { kind: 'control'; plan: unknown }
  | { kind: 'calibrate'; route: unknown; cases: unknown; seed: number };
type Exchange = (request: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
const limit = 2 * 1024 * 1024;
const runtimeDigest = '7007fec40d96286ba120013b38fdd5f64198a8686dd0c296936c72cbac0c7406';
const installedDigest = '222be61e84d2c7b6d698e3eb47a8f1a824b3064f79119fc3c75a43650a586194';
const lockDigest = '8be2f41b9521923e7504a285aa3ddb2c93e4772ee22842163666543a590f29aa';
const denied = () => Error('Evaluation worker unavailable');
function check(ok: unknown): asserts ok {
  if (!ok) throw denied();
}
function directory(path: string, privateRoot = false) {
  const st = lstatSync(path);
  check(
    /^\/[a-zA-Z0-9._/-]+$/.test(path) &&
      realpathSync(path) === path &&
      st.isDirectory() &&
      !(st.mode & (privateRoot ? 0o077 : 0o022)) &&
      st.uid === process.getuid?.(),
  );
}
// Reject aliases and extras, including injected bytecode and native extensions.
function files(root: string, rel = ''): string[] {
  const dir = join(root, rel);
  directory(dir);
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = join(rel, entry.name);
    return entry.isDirectory() ? files(root, name) : [name];
  });
}
function digest(root: string, names: string[], copy?: string) {
  const h = createHash('sha256');
  for (const name of names.sort()) {
    const file = join(root, name);
    const st = lstatSync(file);
    check(
      st.isFile() &&
        st.nlink === 1 &&
        !(st.mode & 0o022) &&
        st.uid === process.getuid?.() &&
        st.size <= 32 * 1024 * 1024,
    );
    const bytes = readFileSync(file);
    const hash = createHash('sha256').update(bytes).digest();
    if (name === 'requirements.lock') check(hash.toString('hex') === lockDigest);
    h.update(name).update('\0').update(hash);
    if (copy && name.endsWith('.py'))
      writeFileSync(join(copy, name), bytes, { mode: 0o400, flag: 'wx' });
  }
  return h.digest('hex');
}
function profile({ python, site, siteDigest }: WorkerPins, work: string) {
  const root = dirname(dirname(python));
  directory(root);
  directory(join(root, 'lib'));
  directory(join(root, 'bin'));
  check(python === join(root, 'bin/python3.12') && realpathSync(python) === python);
  const library = join(root, 'lib/python3.12');
  const dylib = join(root, 'lib/libpython3.12.dylib');
  check(
    digest(root, [
      'bin/python3.12',
      'lib/libpython3.12.dylib',
      ...files(root, 'lib/python3.12'),
    ]) === runtimeDigest,
  );
  check(siteDigest === installedDigest && digest(site, files(site)) === siteDigest);
  // Only the reviewed interpreter, standard library, installed wheels and three
  // staged sources are readable. No home, network, shell, subprocesses or writes.
  return `(version 1)
 (deny default)
 (allow process-exec (literal "${python}"))
 (allow sysctl-read)
 (allow file-read* file-map-executable (literal "/") (literal "/dev/null")
 (subpath "/System") (subpath "/usr/lib") (literal "${python}") (literal "${dylib}")
 (subpath "${library}") (subpath "${site}"))
 (allow file-read* (subpath "${work}"))`;
}
function frame(value: unknown) {
  const data = JSON.stringify(value);
  check(
    typeof data === 'string' &&
      Buffer.byteLength(data) < limit &&
      isDeepStrictEqual(JSON.parse(data), value),
  );
  return `${data}\n`;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function invoke(
  pins: WorkerPins,
  work: string,
  input: string,
  exchange: Exchange,
  signal: AbortSignal,
) {
  const policy = profile(pins, work);
  signal.throwIfAborted();
  const child = spawn(
    '/usr/bin/sandbox-exec',
    ['-p', policy, pins.python, '-IBS', join(work, 'worker.py'), pins.site],
    { cwd: work, env: {}, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(600_000)]);
  const fail = () => stop.abort();
  child.on('error', fail);
  child.once('exit', (code) => {
    if (code !== 0) fail();
  });
  child.stdin.on('error', fail);
  const kill = () => {
    child.kill('SIGKILL');
  };
  active.addEventListener('abort', kill, { once: true });
  let result: Record<string, unknown> | undefined;
  let pending = Buffer.alloc(0);
  let calls = 0;
  try {
    child.stdin.write(input);
    for await (const chunk of child.stdout) {
      active.throwIfAborted();
      check(!result && pending.length + chunk.length <= limit);
      pending = Buffer.concat([pending, chunk]);
      const newline = pending.indexOf(10);
      if (newline < 0) continue;
      check(newline === pending.length - 1);
      const message: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(pending),
      );
      pending = Buffer.alloc(0);
      check(record(message) && Object.keys(message).length === 1);
      if (record(message.result)) {
        result = message.result;
        continue;
      }
      check(record(message.request) && ++calls <= 10000);
      // Cancellation must reap the worker even if an exchange never settles.
      let cancel: () => void = () => {};
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(denied());
        active.addEventListener('abort', cancel, { once: true });
      });
      try {
        const reply = await Promise.race([cancelled, exchange(message.request, active)]);
        active.throwIfAborted();
        child.stdin.write(frame(reply));
      } finally {
        active.removeEventListener('abort', cancel);
      }
    }
    check((await closed) === 0 && !active.aborted && result && pending.length === 0);
    return result;
  } finally {
    fail();
    await closed;
    active.removeEventListener('abort', kill);
  }
}

/** A single private worker per assessment; no fallback or automatic retry. */
export async function runWorker(
  pins: WorkerPins,
  job: WorkerJob,
  exchange: Exchange,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  try {
    signal.throwIfAborted();
    const input = frame(job);
    const bound = structuredClone(pins);
    directory(bound.site, true);
    directory(dirname(bound.site), true);
    // Stage the sources at the tree root, outside the digested library tree and the
    // policy's library/site subpaths, so the worker's isolation probe can deny its
    // parent directory (the sandbox allows the work subpath but not its parent).
    const work = mkdtempSync(join(dirname(dirname(bound.python)), `evaluation-${process.pid}-`));
    try {
      const source = join(import.meta.dirname, 'evaluation');
      directory(source);
      directory(work, true);
      check(
        digest(source, ['worker.py', 'optimizer.py', 'compare.py', 'requirements.lock'], work) ===
          bound.sourceDigest,
      );
      return await invoke(bound, work, input, exchange, signal);
    } finally {
      rmSync(work, { recursive: true });
    }
  } catch {
    throw denied();
  }
}
