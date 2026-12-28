import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPrompts, nativePromptLine } from '../../scripts/baseline/ci-prompt.ts';
import { knownPromptPath } from '../../scripts/baseline/prepare.ts';

const digest = (n: number) => `${n}`.padStart(64, '0');

test('the shared rule covers instruction paths, not only basenames', () => {
  for (const path of [
    'src/agent/instructions.md',
    'src/worker/SKILL.md',
    'agent/templates.md',
    'agent/shared/context.md',
    'agent/templates/helpers.ts',
  ])
    assert.ok(knownPromptPath(path), path);
  for (const path of [
    'src/worker/main.ts',
    'scripts/baseline/ci-prompt.ts',
    'scripts/baseline/deepsec-info.md',
    'tests/unit/x.test.ts',
  ])
    assert.ok(!knownPromptPath(path), path);
});

// No effective prompt dependency means nothing could have changed. This is the
// only case that may pass without a DSPy/GEPA evaluation.
test('a projection without prompt dependencies is unchanged', () => {
  const classification = classifyPrompts([
    ['src/worker/main.ts', digest(1)],
    ['scripts/baseline/ci-prompt.ts', digest(2)],
    ['scripts/baseline/deepsec-info.md', digest(3)],
  ]);
  assert.equal(classification.changed, false);
  assert.deepEqual(classification.dependencies, []);
  assert.equal(classification.version, 1);
});

test('a prompt dependency requires the evaluation', () => {
  const classification = classifyPrompts([
    ['src/worker/main.ts', digest(1)],
    ['agent/shared/context.md', digest(2)],
  ]);
  assert.equal(classification.changed, true);
  assert.deepEqual(classification.dependencies, [['agent/shared/context.md', digest(2)]]);
});

test('dependencies are sorted and never duplicated', () => {
  const classification = classifyPrompts([
    ['src/agent/skills.md', digest(3)],
    ['src/agent/instructions.md', digest(2)],
  ]);
  assert.deepEqual(
    classification.dependencies.map(([path]) => path),
    ['src/agent/instructions.md', 'src/agent/skills.md'],
  );
  assert.throws(() =>
    classifyPrompts([
      ['src/agent/instructions.md', digest(2)],
      ['src/agent/instructions.md', digest(3)],
    ]),
  );
});

test('a non-fingerprint digest is a caller error', () => {
  assert.throws(() => classifyPrompts([['src/agent/instructions.md', 'nope']]));
});

test('the published line is bounded machine output', () => {
  const line = nativePromptLine(classifyPrompts([['src/agent/instructions.md', digest(2)]]));
  assert.ok(line.startsWith('TURAS_PROMPT_V1 '));
  assert.ok(Buffer.byteLength(line) < 65_536);
  assert.equal(JSON.parse(line.slice('TURAS_PROMPT_V1 '.length)).changed, true);
});
