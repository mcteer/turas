import assert from 'node:assert/strict';
import { inventoryForCi } from './ci-setup.ts';
import { fingerprint } from './evidence.ts';

// Prompt evaluation gate (FR-006/FR-007). Vercel CI runs this after DeepSec and
// before the browser task, which is the only ordering `orderedChecks` accepts:
// max(prerequisites, deepsec) <= prompt <= browser.
//
// The step classifies; it never tunes. A projection that carries no effective
// prompt dependency cannot have changed one, and costs no model call. A
// projection that does carry one requires the DSPy/GEPA evaluation the protected
// worker issues, so an unevaluated change fails the attempt instead of silently
// passing. That gate is deliberately coarse until the worker's evaluation is
// wired to this task; revisit when a prompt file first lands in the projection.
//
// The name rule is shared with the private inventory reader so a prompt file can
// never be public here and invisible there.
export const promptName = /(^|\/)(agents?|instructions?|skills?|templates?)(\.|$)/i;

export type PromptClassification = {
  version: 1;
  changed: boolean;
  /** Effective prompt dependencies, sorted by path with their digests. */
  dependencies: [string, string][];
};

/** Classify the effective prompt dependencies of one projection. */
export function classifyPrompts(files: [string, string][]): PromptClassification {
  assert.ok(files.every(([, digest]) => fingerprint(digest)));
  const dependencies = files
    .filter(([path]) => promptName.test(path.split('/').at(-1) ?? ''))
    .map(([path, digest]) => [path, digest] as [string, string])
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  assert.equal(new Set(dependencies.map(([path]) => path)).size, dependencies.length);
  return { version: 1, changed: dependencies.length > 0, dependencies };
}

/** Bounded machine output. Never relay a Git or model diagnostic. */
export function nativePromptLine(classification: PromptClassification) {
  const line = `TURAS_PROMPT_V1 ${JSON.stringify(classification)}`;
  assert.ok(Buffer.byteLength(line) < 65_536);
  return line;
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 2);
    const { application } = inventoryForCi(process.cwd());
    const classification = classifyPrompts(application);
    console.log(nativePromptLine(classification));
    // An unevaluated prompt change fails the attempt; the protected worker
    // issues the evaluation, and only then may the attempt be resubmitted.
    process.exitCode = classification.changed ? 1 : 0;
  } catch {
    console.error('Prompt check failed: classification');
    process.exitCode = 2;
  }
}
