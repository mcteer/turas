import assert from 'node:assert/strict';
import { changedPathsForCi } from './ci-changes.ts';
import { deepsecContextDigest, deepsecContextPath } from './ci-deepsec.ts';
import { inventoryForCi } from './ci-setup.ts';
import { fingerprint } from './evidence.ts';
import { knownPromptPath } from './prepare.ts';

// Prompt evaluation gate (FR-006/FR-007). Vercel CI runs this after DeepSec and
// before the browser task, which is the only ordering `orderedChecks` accepts:
// max(prerequisites, deepsec) <= prompt <= browser.
//
// A PR can stage the isolated Turi package after deterministic checks.
// Selection for actual model use is a separate protected promotion.
// DeepSec's own instruction context is recorded separately: the prerequisite
// scan evaluates it with GLM 5.2, and its reviewed content digest is pinned.
//
export type PromptClassification = {
  version: 1;
  changed: boolean;
  scannerContextChanged: boolean;
  /** Effective prompt dependencies, sorted by path with their digests. */
  dependencies: [string, string][];
};

/** Classify current dependencies and actual prompt changes, including removals. */
export function classifyPrompts(
  files: [string, string][],
  changedPaths: string[],
): PromptClassification {
  assert.ok(files.every(([, digest]) => fingerprint(digest)));
  assert.equal(new Set(changedPaths).size, changedPaths.length);
  const scannerContextChanged = changedPaths.includes(deepsecContextPath);
  if (scannerContextChanged)
    assert.equal(files.find(([path]) => path === deepsecContextPath)?.[1], deepsecContextDigest);
  const dependencies = files
    .filter(([path]) => knownPromptPath(path))
    .map(([path, digest]) => [path, digest] as [string, string])
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  assert.equal(new Set(dependencies.map(([path]) => path)).size, dependencies.length);
  return {
    version: 1,
    changed: changedPaths.some((path) => path !== deepsecContextPath && knownPromptPath(path)),
    scannerContextChanged,
    dependencies,
  };
}

const childPaths = [
  'agent/tools/coordinate.ts',
  'agent/subagents/customer-recon/agent.ts',
  'agent/subagents/customer-recon/instructions.md',
  'agent/subagents/product-capabilities/agent.ts',
  'agent/subagents/product-capabilities/instructions.md',
];
const requiredPaths = [
  'agent/agent.ts',
  'agent/instructions.md',
  'agent/skills/customer-posture/SKILL.md',
  'agent/skills/customer-maturity-journey/SKILL.md',
  'agent/tools/posture.ts',
];
// Later groups depend on the complete earlier package. Keep their tests
// through rollback so the remaining package can still be exercised.
const stages = [
  { group: childPaths, suites: ['tests/browser/run-roles.ts'] },
  {
    group: [
      'agent/subagents/best-practices/agent.ts',
      'agent/subagents/best-practices/instructions.md',
      'agent/subagents/best-practices/skills/governed-learning/SKILL.md',
    ],
    suites: [
      'tests/contract/research.test.ts',
      'tests/contract/research-routing.test.ts',
      'tests/unit/research-recon.test.ts',
      'tests/unit/research-product.test.ts',
      'tests/unit/research-practice.test.ts',
    ],
  },
  {
    group: [
      'agent/subagents/solution-builder/agent.ts',
      'agent/subagents/solution-builder/instructions.md',
    ],
    suites: ['tests/contract/research-solution.test.ts'],
  },
  {
    group: ['agent/skills/product-expansion/SKILL.md'],
    suites: ['tests/contract/research-turn.test.ts'],
  },
  {
    group: [
      'agent/skills/execution-explanation/SKILL.md',
      'agent/skills/engagement-health-and-risk/SKILL.md',
      'agent/skills/tam-support-guidance/SKILL.md',
    ],
    suites: [
      'tests/contract/delivery-review.test.ts',
      'tests/contract/delivery-policy.test.ts',
      'tests/contract/delivery-handoff.test.ts',
      'tests/contract/delivery-list.test.ts',
    ],
  },
];
const stagedPaths = new Set([...requiredPaths, ...stages.flatMap((stage) => stage.group)]);

/** This result can never authorize activation. Require the complete isolated
 * package and both test surfaces. Unknown instruction locations stay blocked. */
export function stagingDecision(files: [string, string][], changedPaths: string[]) {
  const paths = new Set(files.map(([path]) => path));
  const hasAgent = files.some(([path]) => path.startsWith('agent/'));
  const changed = changedPaths.filter(
    (path) => path !== deepsecContextPath && knownPromptPath(path),
  );
  assert.ok(changed.every((path) => stagedPaths.has(path)));
  if (changed.length) assert.ok(changedPaths.every((path) => stagedPaths.has(path)));
  let predecessor = true;
  for (const { group, suites } of stages) {
    const present = group.some((path) => paths.has(path));
    const touched = group.some((path) => changed.includes(path));
    if (present) assert.ok(predecessor && group.every((path) => paths.has(path)));
    else if (touched) assert.ok(group.every((path) => changed.includes(path)));
    if (present || touched) assert.ok(suites.every((path) => paths.has(path)));
    predecessor = present;
  }
  // A standalone control update is never evidence that a registered
  // runtime remains approved. Even the initial bootstrap stays inactive.
  const controls = changedPaths.some((path) =>
    /^(ops\/(review|orbstack)\/|scripts\/baseline\/|turbo\.json$|vercel\.json$)/.test(path),
  );
  const config = changedPaths.some((path) =>
    ['package.json', 'package-lock.json', 'tsconfig.json', 'biome.json', 'next.config.ts'].includes(
      path,
    ),
  );
  if (!hasAgent && !changed.length) return controls || config ? 'inactive' : 'unchanged';
  for (const path of paths) if (path.startsWith('agent/')) assert.ok(stagedPaths.has(path));
  for (const path of [
    ...requiredPaths,
    ...(childPaths.some((path) => paths.has(path))
      ? [
          ...childPaths,
          'tests/browser/run-roles.ts',
          'tests/integration/run-children.ts',
          'tests/unit/run-children.test.ts',
          'src/server/run-children.ts',
        ]
      : []),
    'tests/contract/run-turn.test.ts',
    'tests/integration/run-turn.ts',
    'tests/browser/run-eve.ts',
    'src/server/run-binding.ts',
    'src/server/run-session.ts',
  ])
    assert.ok(paths.has(path));
  const runtimeChanged =
    changed.length > 0 || config || changedPaths.some((path) => path.startsWith('src/server/'));
  assert.ok(!(controls && runtimeChanged));
  if (!controls && !runtimeChanged) return 'unchanged';
  return 'inactive';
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
    const changedPaths = changedPathsForCi(process.cwd(), application);
    const classification = classifyPrompts(application, changedPaths);
    console.log(nativePromptLine(classification));
    const decision = stagingDecision(application, changedPaths);
    console.log(`TURAS_STAGE_V1 ${decision}`);
  } catch {
    console.error('Prompt check failed: classification');
    process.exitCode = 2;
  }
}
