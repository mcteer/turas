import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tools } from '../../scripts/baseline/ci-summary.ts';
import { emptyEnvironment } from '../../scripts/baseline/command.ts';
import type { Bundle } from '../../scripts/baseline/verify.ts';
import type { ActionPorts } from './release.ts';

export type { Bundle };
export type Detached = {
  version: number;
  approvedDigest: string;
  policyApproval?: string;
  validUntil: number;
  storageManifest: { version: number; digest: string };
  candidate: string;
  attempt: string;
  reference: string;
};

// Resolve exclusively from the independently approved operator installation.
const verifier = fileURLToPath(new URL('../../scripts/baseline/verify.ts', import.meta.url));

function stage(path: string, bytes: string) {
  writeFileSync(path, bytes, { mode: 0o400, flag: 'wx' });
  const before = lstatSync(path, { bigint: true });
  return () => {
    const after = lstatSync(path, { bigint: true });
    return (
      after.isFile() &&
      after.dev === before.dev &&
      after.ino === before.ino &&
      after.ctimeNs === before.ctimeNs &&
      after.size === BigInt(Buffer.byteLength(bytes)) &&
      readFileSync(path, 'utf8') === bytes
    );
  };
}

async function run(cwd: string, evidence: string, fd: number, signal: AbortSignal) {
  const child = spawn(
    process.execPath,
    [
      '--permission',
      `--allow-fs-read=${dirname(verifier)}`,
      `--allow-fs-read=${evidence}`,
      verifier,
    ],
    { cwd, env: emptyEnvironment(), stdio: [fd, 'pipe', 'ignore'] },
  );
  // The verifier cannot spawn descendants. On cancellation wait for close before
  // retiring either private input, even when the child failed to start.
  let output = '';
  let failed = false;
  const stop = () => {
    failed = true;
    child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve) => {
      child.once('error', () => {
        failed = true;
      });
      child.once('close', resolve);
      child.stdout
        ?.on('error', stop)
        .setEncoding('utf8')
        .on('data', (chunk: string) => {
          if (failed) return;
          if (Buffer.byteLength(output) + Buffer.byteLength(chunk) > 65536) stop();
          else output += chunk;
        });
    });
    if (failed || signal.aborted || code !== 0) return false;
    const result = JSON.parse(output.trimEnd().split('\n').at(-1) ?? '');
    return (
      result.command === 'verify:baseline' && result.work === 'BASE05' && result.status === 'pass'
    );
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** The trusted reader authenticates both inputs. The CLI verifies their join;
 * only its exact frozen decision may be used by the action's second read. */
export async function verifyBaseline(
  bundle: Bundle,
  detached: Detached,
  signal: AbortSignal,
): ReturnType<ActionPorts['verifyBaseline']> {
  const blocked = { status: 2, version: 2, args: [] };
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    if (deadline.aborted || process.versions.node !== tools.node) return blocked;
    const ledger = JSON.stringify(bundle);
    const approval = JSON.stringify(detached);
    if (Buffer.byteLength(ledger) > 8 * 1024 * 1024 || Buffer.byteLength(approval) > 1024)
      return blocked;
    const frozen: Bundle = JSON.parse(ledger);
    const { validUntil } = JSON.parse(approval);
    if (!frozen.decision || frozen.version !== 2 || !(Date.now() < validUntil)) return blocked;
    const root = mkdtempSync(join(realpathSync(os.tmpdir()), 'turas-baseline-'));
    try {
      const cwd = join(root, 'empty');
      const evidence = join(root, 'evidence');
      mkdirSync(cwd, { mode: 0o700 });
      mkdirSync(evidence, { mode: 0o700 });
      const file = join(root, 'approval.json');
      const approved = stage(file, approval);
      const current = stage(join(evidence, 'ledger.json'), ledger);
      deadline.throwIfAborted();
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await run(cwd, evidence, fd, deadline))) return blocked;
      } finally {
        closeSync(fd);
      }
      if (
        !approved() ||
        !current() ||
        ledger !== JSON.stringify(bundle) ||
        approval !== JSON.stringify(detached)
      )
        return blocked;
    } finally {
      rmSync(root, { recursive: true });
    }
    if (deadline.aborted || Date.now() >= validUntil) return blocked;
    return { status: 0, version: 2, args: [], decision: frozen.decision };
  } catch {
    return blocked;
  }
}
