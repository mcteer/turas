import assert from 'node:assert/strict';
import test from 'node:test';
import { deepsecContextDigest, deepsecContextPath } from '../../scripts/baseline/ci-deepsec.ts';
import {
  classifyPrompts,
  nativePromptLine,
  stagingDecision,
} from '../../scripts/baseline/ci-prompt.ts';
import { knownPromptPath } from '../../scripts/baseline/prepare.ts';

const digest = (n: number) => `${n}`.padStart(64, '0');

test('the shared rule covers instruction paths, not only basenames', () => {
  for (const path of [
    'src/agent/instructions.md',
    'src/worker/SKILL.md',
    'agent/templates.md',
    'agent/shared/context.md',
    'agent/templates/helpers.ts',
    'agent/tools/search.ts',
    'src/worker/prompt.ts',
    'src/worker/system-prompt.ts',
    'src/worker/customer_instructions.ts',
    'scripts/prompts/system.ts',
    'scripts/runtime/agent-skill.ts',
    deepsecContextPath,
  ])
    assert.ok(knownPromptPath(path), path);
  for (const path of [
    'src/worker/main.ts',
    'scripts/baseline/ci-prompt.ts',
    'tests/unit/x.test.ts',
    'tests/unit/system-prompt.test.ts',
  ])
    assert.ok(!knownPromptPath(path), path);
});

// A verified diff with no changed instruction path needs no model evaluation.
test('unchanged scanner context is a known dependency without runtime evaluation', () => {
  const classification = classifyPrompts(
    [
      ['src/worker/main.ts', digest(1)],
      ['scripts/baseline/ci-prompt.ts', digest(2)],
      ['scripts/baseline/deepsec-info.md', digest(3)],
    ],
    ['src/worker/main.ts'],
  );
  assert.equal(classification.changed, false);
  assert.deepEqual(classification.dependencies, [[deepsecContextPath, digest(3)]]);
  assert.equal(classification.scannerContextChanged, false);
  assert.equal(classification.version, 1);
});

test('changed scanner context requires the reviewed digest and is recorded separately', () => {
  const reviewed = classifyPrompts(
    [[deepsecContextPath, deepsecContextDigest]],
    [deepsecContextPath],
  );
  assert.equal(reviewed.changed, false);
  assert.equal(reviewed.scannerContextChanged, true);
  assert.deepEqual(reviewed.dependencies, [[deepsecContextPath, deepsecContextDigest]]);
  assert.throws(() => classifyPrompts([[deepsecContextPath, digest(7)]], [deepsecContextPath]));
});

test('a prompt dependency requires the evaluation', () => {
  const classification = classifyPrompts(
    [
      ['src/worker/main.ts', digest(1)],
      ['agent/shared/context.md', digest(2)],
    ],
    ['agent/shared/context.md'],
  );
  assert.equal(classification.changed, true);
  assert.deepEqual(classification.dependencies, [['agent/shared/context.md', digest(2)]]);
  const renamed = 'src/worker/system-prompt.ts';
  assert.deepEqual(classifyPrompts([[renamed, digest(3)]], [renamed]), {
    version: 1,
    changed: true,
    scannerContextChanged: false,
    dependencies: [[renamed, digest(3)]],
  });
});

test('an agent tool renamed without instruction keywords still requires evaluation', () => {
  const path = 'agent/tools/search.ts';
  const classification = classifyPrompts([[path, digest(2)]], [path]);
  assert.equal(classification.changed, true);
  assert.deepEqual(classification.dependencies, [[path, digest(2)]]);
});

test('dependencies are sorted and never duplicated', () => {
  const classification = classifyPrompts(
    [
      ['src/agent/skills.md', digest(3)],
      ['src/agent/instructions.md', digest(2)],
    ],
    [],
  );
  assert.deepEqual(
    classification.dependencies.map(([path]) => path),
    ['src/agent/instructions.md', 'src/agent/skills.md'],
  );
  assert.throws(() =>
    classifyPrompts(
      [
        ['src/agent/instructions.md', digest(2)],
        ['src/agent/instructions.md', digest(3)],
      ],
      [],
    ),
  );
});

test('unchanged prompt dependencies pass but removed prompts require evaluation', () => {
  const files: [string, string][] = [['agent/shared/context.md', digest(2)]];
  assert.equal(classifyPrompts(files, ['src/app/page.tsx']).changed, false);
  assert.equal(classifyPrompts([], ['agent/removed.md']).changed, true);
  assert.throws(() =>
    classifyPrompts(files, ['agent/shared/context.md', 'agent/shared/context.md']),
  );
});

test('a non-fingerprint digest is a caller error', () => {
  assert.throws(() => classifyPrompts([['src/agent/instructions.md', 'nope']], []));
});

test('the published line is bounded machine output', () => {
  const line = nativePromptLine(
    classifyPrompts([['src/agent/instructions.md', digest(2)]], ['src/agent/instructions.md']),
  );
  assert.ok(line.startsWith('TURAS_PROMPT_V1 '));
  assert.ok(Buffer.byteLength(line) < 65_536);
  assert.equal(JSON.parse(line.slice('TURAS_PROMPT_V1 '.length)).changed, true);
});

test('only isolated Turi candidates with behavior suites can be staged', () => {
  const agent = [
    'agent/agent.ts',
    'agent/instructions.md',
    'agent/skills/customer-posture/SKILL.md',
    'agent/skills/customer-maturity-journey/SKILL.md',
    'agent/tools/posture.ts',
  ];
  const required = [
    ...agent,
    'tests/contract/run-turn.test.ts',
    'tests/integration/run-turn.ts',
    'tests/browser/run-eve.ts',
    'src/server/run-binding.ts',
    'src/server/run-session.ts',
  ];
  const files: [string, string][] = required.map((name, i) => [name, digest(i + 1)]);
  const stage = (changes: string[], entries = files) => stagingDecision(entries, changes);
  for (const path of [
    'scripts/baseline/ci-prompt.ts',
    'ops/orbstack/view.py',
    'ops/review/decision.ts',
    'turbo.json',
    'vercel.json',
  ]) {
    assert.equal(stage([path]), 'inactive');
    assert.equal(stage([path], []), 'inactive');
    assert.throws(() => stage([path, 'src/server/run-store.ts']));
    assert.throws(() => stage([path, agent[1]]));
  }
  const roles = [
    'agent/tools/coordinate.ts',
    'agent/subagents/customer-recon/agent.ts',
    'agent/subagents/customer-recon/instructions.md',
    'agent/subagents/product-capabilities/agent.ts',
    'agent/subagents/product-capabilities/instructions.md',
  ];
  const harness = [
    'tests/browser/run-roles.ts',
    'tests/integration/run-children.ts',
    'tests/unit/run-children.test.ts',
    'src/server/run-children.ts',
  ];
  const complete: [string, string][] = [
    ...files,
    ...[...roles, ...harness].map((path, i): [string, string] => [path, digest(i + 20)]),
  ];
  for (const other of ['src/server/run-store.ts', 'src/app/page.tsx', 'ops/orbstack/data.py'])
    assert.throws(() => stage([agent[1], other], complete));
  const practices = [
    'agent/subagents/best-practices/agent.ts',
    'agent/subagents/best-practices/instructions.md',
    'agent/subagents/best-practices/skills/governed-learning/SKILL.md',
  ];
  const builder = [
    'agent/subagents/solution-builder/agent.ts',
    'agent/subagents/solution-builder/instructions.md',
  ];
  const groups = [
    [practices, 'tests/unit/research-practice.test.ts'],
    [builder, 'tests/contract/research-solution.test.ts'],
    [['agent/skills/product-expansion/SKILL.md'], 'tests/contract/research-turn.test.ts'],
    [
      [
        'agent/skills/execution-explanation/SKILL.md',
        'agent/skills/engagement-health-and-risk/SKILL.md',
        'agent/skills/tam-support-guidance/SKILL.md',
      ],
      'tests/contract/delivery-review.test.ts',
    ],
  ] as const;
  const research = [
    'tests/contract/research.test.ts',
    'tests/contract/research-routing.test.ts',
    'tests/unit/research-recon.test.ts',
    'tests/unit/research-product.test.ts',
  ];
  const delivery = [
    'tests/contract/delivery-policy.test.ts',
    'tests/contract/delivery-handoff.test.ts',
    'tests/contract/delivery-list.test.ts',
  ];
  let staged = [
    ...complete,
    ...[...delivery, ...research].map((path): [string, string] => [path, digest(32)]),
  ];
  for (const [group, suite] of groups) {
    const next = [
      ...staged,
      ...[...group, suite].map((path): [string, string] => [path, digest(33)]),
    ];
    assert.equal(stage([...group], next), 'inactive');
    assert.equal(
      stage(
        [...group],
        next.filter(([path]) => !group.some((name) => name === path)),
      ),
      'inactive',
    );
    for (const missing of [...(group.length > 1 ? group : []), suite, ...research, ...roles])
      assert.throws(() =>
        stage(
          [...group],
          next.filter(([path]) => path !== missing),
        ),
      );
    if (group.length > 1) assert.throws(() => stage(group.slice(1), staged));
    staged = next;
  }
  for (const suite of delivery)
    assert.throws(() =>
      stage(
        [...groups[3][0]],
        staged.filter(([path]) => path !== suite),
      ),
    );
  assert.throws(() =>
    stage(
      builder,
      staged.filter(([path]) => !practices.includes(path)),
    ),
  );
  assert.equal(stage(roles, complete), 'inactive');
  const rollback = complete.filter(([path]) => !roles.includes(path));
  assert.equal(stage(roles, rollback), 'inactive');
  assert.throws(() => stage(roles.slice(1), rollback));
  for (const path of [...roles, ...harness])
    assert.throws(() =>
      stage(
        roles,
        complete.filter(([name]) => name !== path),
      ),
    );
  assert.throws(() => stage([...roles, 'tests/browser/run-roles.ts'], complete));
  assert.throws(() => stage(roles, files));
  assert.equal(stage([agent[1]]), 'inactive');
  assert.equal(stage(['src/server/run-route.ts']), 'inactive');
  assert.equal(stage(['package-lock.json']), 'inactive');
  assert.equal(stage(['src/app/page.tsx']), 'unchanged');
  for (const name of required)
    assert.throws(() =>
      stage(
        [agent[1]],
        files.filter(([path]) => path !== name),
      ),
    );
  for (const name of [
    'agent/other.ts',
    'tests/contract/run-turn.test.ts',
    'package.json',
    'tsconfig.json',
    'biome.json',
    'src/worker/prompt.ts',
    'ops/review/decision.ts',
    'scripts/baseline/ci-prompt.ts',
    'turbo.json',
  ]) {
    assert.throws(() => stage([agent[1], name]));
  }
  assert.throws(() => stage(['agent/removed.md'], []));
  for (const path of [
    'package-lock.json',
    'package.json',
    'biome.json',
    'next.config.ts',
    'tsconfig.json',
  ]) {
    assert.equal(stage([path], []), 'inactive');
    assert.equal(stage([path]), 'inactive');
    assert.throws(() => stage([path, agent[1]]));
    for (const control of ['ci-bootstrap.sh', 'ci-dependencies.sh', 'security.ts'])
      assert.throws(() => stage([path, `scripts/baseline/${control}`]));
  }
});
