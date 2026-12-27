import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inventoryForCi } from './ci-setup.ts';
import { fingerprint } from './evidence.ts';

// DeepSec is the independent security gate for this repository (FR-002). Vercel
// CI runs it as its own task after checks, so a finding fails the attempt before
// any Preview is exercised. Only a bounded verdict crosses the boundary: the
// scanned paths with their digests and the redacted summary the host revalidates.
//
// The scan is bound to the same public projection the check task pins, so a
// verdict can never describe bytes the candidate did not carry. Every listed
// file is investigated (`--no-ignore`); the partition the issuer requires is
// therefore exact and never depends on a hidden filter.
export const deepsecProject = 'turas';
export const deepsecAgent = 'pi';
export const deepsecModel = 'zai/glm-5.2';
const gateway = 'https://ai-gateway.vercel.sh/v1';
const keyVariable = 'AI_GATEWAY_API_KEY';
const maxCommentBytes = 65_536;
const maxTimeoutMs = 1_800_000;
// Control characters and absolute local paths must never reach the repair
// notification, even though DeepSec's own summary is already redacted.
function hasControlChars(text: string) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}
// Match a path shape rather than guessing which root a CI provider mounts.
const absolute = /(^|[\s`"'(:=])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/;

export type DeepsecNative = {
  code: number | null;
  projectId: string;
  scanned: string[];
  ignored: string[];
  comment: string;
  evidence: [string, string][];
};

export type DeepsecLaunch = { code: number | null; comment: string };

/** Run the pinned scanner over the projection and reduce it to a bounded verdict. */
export function deepsecScan(
  files: [string, string][],
  launch: (paths: string[], comment: string) => DeepsecLaunch,
): DeepsecNative {
  assert.ok(files.length > 0 && files.every(([, digest]) => fingerprint(digest)));
  assert.equal(new Set(files.map(([path]) => path)).size, files.length);
  const paths = files.map(([path]) => path);
  const { code, comment } = launch(paths, join(tmpdir(), 'turas-deepsec-comment.md'));
  // Exit 0 is clean, 1 is a finding; anything else is an unobserved run.
  assert.ok(code === 0 || code === 1, `deepsec exit ${String(code)}`);
  assert.ok(typeof comment === 'string' && !hasControlChars(comment) && !absolute.test(comment));
  assert.ok(Buffer.byteLength(comment) <= maxCommentBytes);
  return {
    code,
    projectId: deepsecProject,
    scanned: paths,
    ignored: [],
    comment,
    evidence: files,
  };
}

/** Publish the machine-readable verdict the host issuer consumes. Never relay a
 * child stream: even a tool failure can carry private paths and values. */
export function nativeDeepsecLine(scan: DeepsecNative) {
  const line = `TURAS_DEEPSEC_V1 ${JSON.stringify(scan)}`;
  assert.ok(Buffer.byteLength(line) < 65_536);
  return line;
}

function launchCli(paths: string[], comment: string): DeepsecLaunch {
  // The scanner reads the key itself; the task never sees or relays its value.
  const key = process.env[keyVariable];
  assert.ok(typeof key === 'string' && key.length > 0);
  const directory = mkdtempSync(join(tmpdir(), 'turas-deepsec-'));
  const list = join(directory, 'files.txt');
  writeFileSync(list, `${paths.join('\n')}\n`, { mode: 0o600 });
  try {
    const result = spawnSync(
      process.execPath,
      [
        'node_modules/deepsec/dist/cli.mjs',
        'process',
        '--project-id',
        deepsecProject,
        '--agent',
        deepsecAgent,
        '--model',
        deepsecModel,
        '--ai-provider',
        'openai',
        '--ai-base-url',
        gateway,
        '--ai-api-key-env',
        keyVariable,
        '--thinking-level',
        'medium',
        // The first 102-file hosted scan used 886 seconds of a 900-second task.
        // Parallel batches retain the same file partition and review depth.
        '--concurrency',
        '4',
        '--no-ignore',
        '--files-from',
        list,
        '--comment-out',
        comment,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: maxTimeoutMs,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    // The scanner writes a summary only when it has findings.
    const written = existsSync(comment) ? readFileSync(comment, 'utf8') : '';
    return { code: result.status, comment: written.length > 0 ? written : 'no findings' };
  } catch {
    return { code: null, comment: 'scanner unavailable' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let stage = 'prerequisites';
  try {
    assert.equal(process.argv.length, 2);
    const { application } = inventoryForCi(process.cwd());
    stage = 'DeepSec';
    const scan = deepsecScan(application, launchCli);
    console.log(nativeDeepsecLine(scan));
    // A finding fails the gate; a clean projection passes it.
    process.exitCode = scan.code === 1 ? 1 : 0;
  } catch {
    console.error(`DeepSec check failed: ${stage}`);
    // An unobserved or malformed run is unavailable, never a pass.
    process.exitCode = 2;
  }
}
