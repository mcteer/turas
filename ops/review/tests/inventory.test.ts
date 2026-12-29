import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { buildInput } from '../../../scripts/baseline/prepare.ts';
import { assertPublic, type Coverage, compareInventory } from '../inventory.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const base = 'a'.repeat(40),
  head = 'b'.repeat(40);
const authority = {
  publicKey,
  repository: 'example/application',
  base,
  head,
  policy: sha('policy'),
  now: 100,
};
function source(t: TestContext, revision: string) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'input-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map<string, string>();
  const coverage: Coverage = {
    version: 2,
    repository: authority.repository,
    revision,
    policy: authority.policy,
    expires: 200,
    files: [],
    uses: [],
  };
  function add(
    path: string,
    text: string,
    kind: Coverage['files'][number]['kind'],
    publish: boolean,
  ) {
    files.set(path, text);
    coverage.files.push({ path, digest: sha(text), kind, publish, mode: '100644' });
  }
  add('AGENTS.md', 'tooling', 'excluded', false);
  coverage.files[0].reason = 'unused-fixture';
  add('design-references/example.md', 'private draft', 'reference', false);
  add('src/app.ts', 'export const version=1;', 'source', true);
  add('agent/shared.md', 'Be clear.', 'instruction', true);
  add('agent/other.md', 'Be brief.', 'instruction', true);
  for (let i = 0; i < 10; i++) {
    const path = `agent/a${i}/iNsTrUcTiOnS.md`;
    add(path, `Answer ${i}.`, 'instruction', true);
    coverage.uses.push({
      id: `answer-${i}`,
      purpose: 'answer',
      applicability: `group-${i}`,
      binding: `agent-${i}`,
      parts: [{ path: i < 3 ? 'agent/shared.md' : 'agent/other.md' }, { path }],
    });
  }
  function change(path: string, text: string) {
    files.set(path, text);
    const row = coverage.files.find((r) => r.path === path);
    assert.ok(row);
    row.digest = sha(text);
  }
  function seal() {
    for (const [name, bytes] of files) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    return {
      root,
      coverage,
      signature: sign(null, Buffer.from(JSON.stringify(coverage)), privateKey),
    };
  }
  return { root, files, coverage, add, change, seal };
}
function fixture(t: TestContext) {
  const a = source(t, base),
    b = source(t, head);
  return { a, b, compare: () => compareInventory(a.seal(), b.seal(), authority) };
}

test('ten uses: exclude private drafts, distinguish harmless moves, select one or three consumers', (t) => {
  const f = fixture(t);
  f.b.change('design-references/example.md', 'new draft');
  f.b.change('src/app.ts', 'export const version=2;');
  const clean = f.compare();
  assert.deepEqual(clean.changed, []);
  assert.equal(clean.uses.length, 10);
  assert.equal(clean.manifest.length, 13);
  assert.ok(
    clean.manifest.every(
      (row) => !row.path.includes('design-references') && row.path !== 'AGENTS.md',
    ),
  );
  assert.doesNotMatch(JSON.stringify(clean), /new draft|Be brief/);
  const moved = fixture(t);
  const row = moved.b.coverage.files.at(-1);
  assert.ok(row);
  const bytes = moved.b.files.get(row.path);
  assert.ok(bytes);
  moved.b.files.delete(row.path);
  row.path = 'agent/a9/SKILL.md';
  moved.b.files.set(row.path, bytes);
  moved.b.coverage.uses[9].parts[1].path = row.path;
  const rename = moved.compare();
  assert.deepEqual(rename.changed, []);
  assert.deepEqual(rename.moves, [
    { id: 'answer-9', part: 1, from: 'agent/a9/iNsTrUcTiOnS.md', to: row.path },
  ]);
  assert.notEqual(rename.inventory, clean.inventory);
  f.b.change('agent/a1/iNsTrUcTiOnS.md', 'Answer 1. ');
  assert.deepEqual(f.compare().changed, ['answer-1']);
  f.b.change('agent/shared.md', 'Be clearer.');
  assert.deepEqual(f.compare().changed, ['answer-0', 'answer-1', 'answer-2']);
});

test('ordered dependencies, applicability, binding and embedded spans matter; unrelated code does not', (t) => {
  const f = fixture(t);
  f.b.coverage.uses[2].parts.reverse();
  f.b.coverage.uses[3].binding = 'new-agent';
  f.b.coverage.uses[4].applicability = 'new-scope';
  for (const side of [f.a, f.b]) {
    side.add(
      'agent/message.ts',
      `const system="hello";const n=${side === f.a ? 1 : 2};`,
      'instruction',
      true,
    );
    side.coverage.uses[5].parts.push({ path: 'agent/message.ts', start: 14, end: 19 });
  }
  assert.deepEqual(f.compare().changed, ['answer-2', 'answer-3', 'answer-4']);
  f.b.change('agent/message.ts', 'const system="HELLO";const n=2;');
  assert.deepEqual(f.compare().changed, ['answer-2', 'answer-3', 'answer-4', 'answer-5']);
});

test('addition and removal remain distinct even with identical effective wording', (t) => {
  const f = fixture(t);
  f.b.coverage.uses[1].id = 'replacement';
  const result = f.compare();
  assert.deepEqual(result.changed, ['answer-1', 'replacement']);
  assert.deepEqual(result.added, ['replacement']);
  assert.deepEqual(result.removed, ['answer-1']);
});

test('both signed coverages must be fresh, complete and independently pinned', (t) => {
  for (const key of ['a', 'b'] as const) {
    const f = fixture(t);
    const left = f.a.seal(),
      right = f.b.seal();
    const signed = key === 'a' ? left : right;
    signed.coverage.uses.pop();
    assert.throws(() => compareInventory(left, right, authority));
    const g = fixture(t);
    g[key].coverage.expires = 100;
    assert.throws(g.compare);
    const h = fixture(t);
    h[key].files.set('untracked.md', 'omitted');
    assert.throws(h.compare);
    const i = fixture(t);
    i[key].coverage.files.pop();
    assert.throws(i.compare);
    const j = fixture(t);
    j[key].coverage.uses[0].parts[0].path = 'agent/unknown.md';
    assert.throws(j.compare);
    const k = fixture(t);
    k[key].coverage.uses.pop();
    assert.throws(k.compare);
  }
  const f = fixture(t);
  assert.throws(() => compareInventory(f.b.seal(), f.a.seal(), authority));
  assert.throws(() =>
    compareInventory(f.a.seal(), f.b.seal(), {
      ...authority,
      publicKey: generateKeyPairSync('ed25519').publicKey,
    }),
  );
});

test('reject hidden inputs, private aliases, archives, secrets, misplaced prompts and unexplained exclusions', (t) => {
  for (const path of [
    'src/alias.ts',
    'src/other.ts',
    'src/Other.ts',
    'src/archive.zip',
    'src/backup.ts',
    'src/.env',
    'src/SKILLS.md',
    'src/TeMpLaTe.ts',
    'src/AgEnTs.md',
    'src/skill.md',
    'src/instruction.md',
    'src/credentials.json',
  ]) {
    const f = fixture(t);
    const bytes =
      path === 'src/alias.ts'
        ? 'private draft'
        : path === 'src/backup.ts'
          ? 'PK\x03\x04data'
          : 'text';
    f.b.add(path, bytes, 'source', true);
    if (path === 'src/other.ts') f.b.files.set(path, 'drift');
    if (path === 'src/Other.ts') f.b.add('src/other.ts', 'different', 'source', true);
    assert.throws(f.compare, path);
  }
  for (const link of [linkSync, symlinkSync]) {
    const f = fixture(t);
    const right = f.b.seal();
    link(join(f.b.root, 'src/app.ts'), join(f.b.root, 'src/alias.ts'));
    assert.throws(() => compareInventory(f.a.seal(), right, authority));
  }
  const f = fixture(t);
  f.b.coverage.files[1].publish = true;
  assert.throws(f.compare);
  const g = fixture(t);
  g.b.add('agent/private.md', 'unknown', 'instruction', true);
  assert.throws(g.compare);
  const h = fixture(t);
  h.b.add('src/misplaced.ts', 'system', 'instruction', true);
  h.b.coverage.uses[0].parts.push({ path: 'src/misplaced.ts' });
  assert.throws(h.compare);
});

test('approved private harness uses are classified before public filtering', (t) => {
  const f = fixture(t);
  for (const side of [f.a, f.b]) {
    side.coverage.files[0].kind = 'instruction';
    delete side.coverage.files[0].reason;
    side.coverage.uses.push({
      id: 'harness',
      purpose: 'review',
      binding: 'fx',
      applicability: 'workspace',
      parts: [{ path: 'AGENTS.md' }],
    });
  }
  f.b.change('AGENTS.md', 'new tooling');
  const result = f.compare();
  assert.deepEqual(result.changed, ['harness']);
  assert.ok(!result.manifest.some((file) => file.path === 'AGENTS.md'));
  const mixed = fixture(t);
  mixed.b.coverage.files[0].kind = 'instruction';
  delete mixed.b.coverage.files[0].reason;
  mixed.b.coverage.uses[0].parts.push({ path: 'AGENTS.md' });
  assert.throws(mixed.compare);
});

test('require explicit reviewed data for embedded spans, source identity, exclusion and mode', (t) => {
  for (const change of [
    (coverage: Coverage) => {
      coverage.uses[1].id = coverage.uses[0].id;
    },
    (coverage: Coverage) => {
      coverage.uses[1].parts[0].start = 1;
    },
    (coverage: Coverage) => {
      Object.assign(coverage.uses[1].parts[0], { start: 0, end: 10000 });
    },
    (coverage: Coverage) => {
      coverage.files[2].mode = '100755';
    },
    (coverage: Coverage) => {
      coverage.files[0].kind = 'source';
    },
    (coverage: Coverage) => {
      coverage.files.push(coverage.files[0]);
    },
    (coverage: Coverage) => {
      coverage.policy = sha('different policy');
    },
    (coverage: Coverage) => {
      coverage.uses[0].purpose = '';
    },
    (coverage: Coverage) => {
      coverage.files[3].publish = false;
    },
    (coverage: Coverage) => {
      coverage.uses[0].parts[0].path = 'design-references/example.md';
    },
  ]) {
    const f = fixture(t);
    change(f.b.coverage);
    assert.throws(f.compare, String(change));
  }
});

test('verbatim skill adoption requires an explicit signed source decision, never a runtime reference lookup', (t) => {
  const f = fixture(t);
  const path = 'agent/review/SKILL.md';
  f.b.add(path, 'private draft', 'instruction', true);
  f.b.coverage.uses.push({
    id: 'review',
    purpose: 'review',
    binding: 'reviewer',
    applicability: 'test',
    parts: [{ path }],
  });
  assert.throws(f.compare);
  const row = f.b.coverage.files.at(-1);
  assert.ok(row);
  row.approvedCopy = 'design-references/example.md';
  assert.deepEqual(f.compare().added, ['review']);
  f.b.change(path, 'read design-references/example.md');
  assert.throws(f.compare);
  delete row.approvedCopy;
  assert.throws(f.compare);
});

test('private bytes remain private across revisions and alias renames', (t) => {
  const f = fixture(t);
  f.b.change('design-references/example.md', 'replacement');
  f.b.add('src/copy.ts', 'private draft', 'source', true);
  assert.throws(f.compare);
  const g = fixture(t);
  g.b.add('src/copied.ts', 'tooling', 'source', true);
  assert.throws(g.compare);
});

test('a later draft edit does not revoke an already adopted runtime instruction', (t) => {
  const f = fixture(t);
  for (const side of [f.a, f.b]) {
    side.change('agent/shared.md', 'private draft');
    const row = side.coverage.files.find((r) => r.path === 'agent/shared.md');
    assert.ok(row);
    row.approvedCopy = 'design-references/example.md';
  }
  f.b.change('design-references/example.md', 'edited local draft');
  assert.deepEqual(f.compare().changed, []);
});

test('private reference filenames may contain spaces without expanding the public allowlist', (t) => {
  const f = fixture(t);
  f.b.add('design-references/mockups/Plan v2.pdf', 'private example', 'reference', false);
  assert.deepEqual(f.compare().changed, []);
  f.b.add('src/Plan v2.ts', 'other', 'source', true);
  assert.throws(f.compare);
});

const dependabot = '.github/dependabot.yml';

test('Dependabot is a signed public control, not an application input or prompt change', (t) => {
  const f = fixture(t);
  const before = f.compare();
  const config = 'version: 2\n';
  f.b.add(dependabot, config, 'source', true);
  const result = f.compare();
  assert.equal(buildInput(dependabot), false);
  assert.deepEqual(result.manifest, [
    { path: dependabot, sha256: sha(config), mode: '100644' },
    ...before.manifest,
  ]);
  assert.notEqual(result.projection, before.projection);
  assert.deepEqual(result.changed, []);
  f.b.change(dependabot, `${config}# updated\n`);
  assert.notEqual(f.compare().projection, result.projection);
  for (const bytes of ['private draft', 'tooling', 'PK\x03\x04data', 'bad\0data']) {
    f.b.change(dependabot, bytes);
    assert.throws(f.compare);
  }
});

test('no GitHub siblings, workflows, aliases, executable modes or signed concealment', (t) => {
  for (const path of [
    '.github/workflows/test.yml',
    '.github/actions/setup/action.yml',
    '.github/CODEOWNERS',
    '.github/dependabot.yaml',
    '.github/dependabot.yml.bak',
    '.github/Dependabot.yml',
    '.GitHub/dependabot.yml',
    '.github/sub/dependabot.yml',
    'src/.github/dependabot.yml',
    '.github//dependabot.yml',
    '.github/./dependabot.yml',
    '.github/../.github/dependabot.yml',
    '.github\\dependabot.yml',
  ])
    assert.throws(() => assertPublic(path, Buffer.from('control')), path);
  for (const path of [dependabot, '.github/workflows/test.yml', '.GitHub/dependabot.yml']) {
    const f = fixture(t);
    f.b.add(path, 'control', 'excluded', false);
    const row = f.b.coverage.files.at(-1);
    assert.ok(row);
    row.reason = 'not a control';
    assert.throws(f.compare, path);
  }
  for (const link of [linkSync, symlinkSync]) {
    const f = fixture(t);
    f.b.add(dependabot, 'control', 'source', true);
    const right = f.b.seal();
    const file = join(f.b.root, dependabot);
    rmSync(file);
    const target = join(source(t, base).root, 'outside');
    writeFileSync(target, 'control');
    link(target, file);
    assert.throws(() => compareInventory(f.a.seal(), right, authority));
  }
  const f = fixture(t);
  f.b.add(dependabot, 'control', 'source', true);
  const row = f.b.coverage.files.at(-1);
  assert.ok(row);
  row.mode = '100755';
  const right = f.b.seal();
  chmodSync(join(f.b.root, dependabot), 0o755);
  assert.throws(() => compareInventory(f.a.seal(), right, authority));
});

test('only the six baseline manuals are public read-only controls', (t) => {
  const f = fixture(t);
  for (const name of ['ci', 'ledger', 'runbook', 'settings', 'sources', 'toolchain']) {
    const path = `docs/baseline/${name}.md`;
    f.b.add(path, 'Public operator manual', 'source', true);
    assert.equal(buildInput(path), false);
  }
  assert.equal(f.compare().manifest.filter((row) => row.path.startsWith('docs/')).length, 6);
  for (const path of [
    'docs/other.md',
    'docs/baseline/draft.md',
    'docs/baseline/CI.md',
    'src/docs/baseline/ci.md',
  ])
    assert.throws(() => assertPublic(path, Buffer.from('manual')), path);
  const hidden = fixture(t);
  hidden.b.add('docs/baseline/ci.md', 'manual', 'excluded', false);
  const row = hidden.b.coverage.files.at(-1);
  assert.ok(row);
  row.reason = 'not published';
  assert.throws(hidden.compare);
});

test('both npm manifest and lockfile pairs publish; operator files remain controls only', (t) => {
  const f = fixture(t);
  for (const prefix of ['', 'ops/review/']) {
    for (const file of ['package.json', 'package-lock.json']) {
      const path = prefix + file;
      f.b.add(path, '{}', 'source', true);
      assert.equal(buildInput(path), prefix === '');
    }
  }
  assert.deepEqual(
    f
      .compare()
      .manifest.filter((x) => x.path.endsWith('.json'))
      .map((x) => x.path),
    [
      'ops/review/package-lock.json',
      'ops/review/package.json',
      'package-lock.json',
      'package.json',
    ],
  );
  for (const path of [
    'ops/review/private/package.json',
    'ops/review/.npmrc',
    'private/package.json',
  ])
    assert.throws(() => assertPublic(path, Buffer.from('{}')), path);
});

test('a signed exclusion cannot conceal omitted public controls or nested agent roots', (t) => {
  for (const path of ['package.json', 'turbo.json', 'vercel.json', 'src/agent/index.ts']) {
    const f = fixture(t);
    const publish = path.startsWith('src');
    f.b.add(path, 'unexpected', publish ? 'source' : 'excluded', publish);
    assert.throws(f.compare, path);
  }
});

test('preflight binds both private inventories to exactly the proposed Git objects and index', async (t) => {
  const f = fixture(t);
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['objects', 'refs']) mkdirSync(join(root, '.git', dir), { recursive: true });
  writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/synthetic\n');
  const git = (args: string[], input = '') =>
    execFileSync('/usr/bin/git', args, {
      cwd: root,
      input,
      encoding: 'utf8',
      env: {
        HOME: root,
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: '',
      },
      timeout: 5000,
    }).trim();
  const object = (kind: string, input: string) =>
    git(['hash-object', '-t', kind, '--no-filters', '-w', '--stdin'], input);
  const who = 'Fixture <synthetic@example.invalid> 1000000000 +0000';
  function commit(side: ReturnType<typeof source>, parent?: string) {
    const index = side.coverage.files
      .filter((r) => r.publish)
      .map((r) => `${r.mode} ${object('blob', side.files.get(r.path) ?? '')}\t${r.path}\0`);
    git(['read-tree', '--empty']);
    git(['update-index', '-z', '--index-info'], index.join(''));
    const tree = git(['write-tree']);
    side.coverage.revision = object(
      'commit',
      `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author ${who}\ncommitter ${who}\n\nSynthetic example\n`,
    );
    return tree;
  }
  commit(f.a);
  f.b.change('agent/shared.md', 'Changed wording.');
  const tree = commit(f.b, f.a.coverage.revision);
  const pin = { ...authority, base: f.a.coverage.revision, head: f.b.coverage.revision };
  const { verifyPublication } = await import('../inventory.ts');
  const left = f.a.seal(),
    right = f.b.seal();
  const { inventory, projection } = compareInventory(left, right, pin);
  const approved = { ...pin, inventory, projection, tree, generation: 1 };
  const run = (p = approved) => verifyPublication(root, left, right, p);
  const receipt = await run();
  assert.match(receipt.id, /^preflight:[0-9a-f]{64}$/);
  assert.deepEqual(receipt.changed, ['answer-0', 'answer-1', 'answer-2']);
  await assert.rejects(run({ ...approved, inventory: sha('wrong') }));
  await assert.rejects(run({ ...approved, projection: sha('wrong') }));
  await assert.rejects(run({ ...approved, tree: pin.base }));
  git(['update-index', '-z', '--index-info'], `100644 ${object('blob', 'extra')}\tsrc/extra.ts\0`);
  await assert.rejects(run());
});

test('require signed non-use and allow identified public operator instructions', (t) => {
  const f = fixture(t);
  for (const side of [f.a, f.b]) {
    side.add('ops/review/judge.ts', 'Review the text', 'instruction', true);
    side.coverage.uses.push({
      id: 'judge',
      purpose: 'review',
      binding: 'operator',
      applicability: 'ci',
      parts: [{ path: 'ops/review/judge.ts' }],
    });
  }
  f.b.change('ops/review/judge.ts', 'Review wording');
  assert.deepEqual(f.compare().changed, ['judge']);
  delete f.b.coverage.files[0].reason;
  assert.throws(f.compare);
});

test('private harness adoption is never a harmless rename to runtime', (t) => {
  const f = fixture(t);
  f.a.add(
    '.agents/skills/example/embedded.ts',
    'private example additional text',
    'instruction',
    false,
  );
  f.b.add('agent/skills/example/embedded.ts', 'private example', 'instruction', true);
  for (const side of [f.a, f.b])
    side.coverage.uses.push({
      id: 'new',
      purpose: 'review',
      binding: 'example',
      applicability: 'all',
      parts: [{ path: side.coverage.files.at(-1)?.path ?? '', start: 0, end: 15 }],
    });
  assert.throws(f.compare);
});

test('a signed historical adoption remains valid when neither draft still matches', (t) => {
  const f = fixture(t);
  for (const side of [f.a, f.b]) {
    side.change('design-references/example.md', 'updated draft');
    const row = side.coverage.files[3];
    row.approvedCopy = 'design-references/example.md';
    row.adoptedDigest = sha('Be clear.');
  }
  assert.deepEqual(f.compare().changed, []);
  f.b.change('agent/shared.md', 'new wording');
  assert.throws(f.compare);
});

test('standalone instructions cannot exclude changed wording through partial ranges', (t) => {
  const f = fixture(t);
  for (const side of [f.a, f.b])
    Object.assign(side.coverage.uses[1].parts[1], { start: 0, end: 6 });
  f.b.change('agent/a1/iNsTrUcTiOnS.md', 'Answer briefly.');
  assert.throws(f.compare);
  const g = fixture(t);
  g.b.add('src/notes.md', 'unrelated', 'source', true);
  assert.throws(g.compare);
});

test('a copy decision cannot reclassify protected tooling bytes as reference material', (t) => {
  const f = fixture(t);
  f.b.add('src/example.ts', 'tooling', 'source', true);
  const row = f.b.coverage.files.at(-1);
  assert.ok(row);
  row.approvedCopy = 'design-references/unrelated.md';
  row.adoptedDigest = row.digest;
  assert.throws(f.compare);
});

test('shared runtime markdown and template paths cannot be downgraded to plain code', (t) => {
  for (const path of [
    'agent/shared-policy.md',
    'agent/templates/answer.ts',
    'agent/response-template.ts',
    'ops/review/templates/judge.ts',
  ]) {
    const f = fixture(t);
    f.b.add(path, 'Additional wording', 'source', true);
    assert.throws(f.compare, path);
  }
});

test('a new reference adoption cannot assert its own history or use another source', (t) => {
  const f = fixture(t);
  const row = f.b.coverage.files[3];
  f.b.change(row.path, 'private draft');
  row.approvedCopy = 'design-references/missing.md';
  row.adoptedDigest = row.digest;
  assert.throws(f.compare);
});

test('a private-only snapshot is not a code projection', (t) => {
  const f = fixture(t);
  for (const side of [f.a, f.b]) {
    side.coverage.uses = [];
    for (const row of side.coverage.files.splice(2)) side.files.delete(row.path);
  }
  assert.throws(f.compare);
});

test('membership binds the active private work order to the frozen head, not another signed file', async (t) => {
  const f = fixture(t),
    path = 'specs/003-example/tasks.md',
    other = 'specs/001-old/tasks.md';
  for (const side of [f.a, f.b]) {
    for (const file of [path, other]) {
      side.add(file, `- [ ] T001 ${file}`, 'excluded', false);
      const row = side.coverage.files.at(-1);
      assert.ok(row);
      row.reason = 'private work order';
    }
  }
  f.b.change(path, '- [ ] T001 revised');
  const { inventory } = f.compare();
  const { taskMembership } = await import('../inventory.ts');
  const member = taskMembership(f.a.coverage, f.b.coverage, path);
  assert.equal(member(inventory, path, sha('- [ ] T001 revised')), true);
  assert.equal(member(inventory, path, sha(`- [ ] T001 ${path}`)), false);
  assert.equal(member(inventory, other, sha(`- [ ] T001 ${other}`)), false);
  assert.equal(member(sha('other'), path, sha('- [ ] T001 revised')), false);
  f.b.change(path, '- [X] T001 changed');
  assert.equal(
    taskMembership(f.a.coverage, f.b.coverage, path)(inventory, path, sha('- [X] T001 changed')),
    false,
  );
});

test('public projection rejects shell and path forms outside the native launcher contract', (t) => {
  for (const path of [
    'scripts/other.sh',
    'src/_unsupported.ts',
    'ops/review/-flag.ts',
    'ops/review/tests/worker-pins.json',
    'ops/review/judge-responses.json',
    'ops/review/ledger.lock',
  ]) {
    const f = fixture(t);
    f.b.add(path, 'source', 'source', true);
    assert.throws(f.compare, path);
  }
});

test('readiness derives work only from the signed candidate and never lets evaluator settings choose a revision', async (t) => {
  const { classifyReview } = await import('../inventory.ts');
  const f = fixture(t);
  f.b.change('agent/shared.md', 'New instruction.');
  const { inventory, projection, uses } = f.compare();
  const candidate = {
    repository: authority.repository,
    head,
    base,
    policy: authority.policy,
    inventory,
    projection,
    tree: 'c'.repeat(40),
    pr: 9,
    generation: 1,
  };
  const settings = {
    model: 'model-1',
    settings: sha('model'),
    renderer: sha('renderer'),
    tools: sha('tools'),
    cases: sha('cases'),
    rubric: sha('rubric'),
    scoring: sha('scoring'),
    repetitions: 2,
  };
  const before = f.a.seal(),
    after = f.b.seal();
  const read = (pin = candidate) =>
    classifyReview(pin, before, after, publicKey, 100, () => ({
      ...settings,
      edit: sha('forged'),
    }));
  const result = read();
  assert.deepEqual(result.changed, ['answer-0', 'answer-1', 'answer-2']);
  assert.equal(result.expires, 200);
  assert.deepEqual(
    result.uses,
    uses.slice(0, 3).map((use) => ({ ...settings, ...use })),
  );
  for (const field of ['inventory', 'projection', 'policy'] as const)
    assert.throws(() => read({ ...candidate, [field]: sha('other') }));
  assert.throws(() => classifyReview(candidate, before, after, publicKey, 200, () => settings));
  after.signature[0] ^= 1;
  assert.throws(() => read());
});

test('ten signed uses through readiness: code-only, individual and shared edits admit 0/1/3 comparisons exactly once', async (t) => {
  const { classifyReview } = await import('../inventory.ts');
  const { reconcileReadiness } = await import('../readiness.ts');
  const { candidateId, initializeRecords, openRecords } = await import('../records.ts');
  for (const selected of [[], ['answer-1'], ['answer-0', 'answer-1', 'answer-2']]) {
    const f = fixture(t);
    f.b.change('src/app.ts', 'export const version=3;');
    f.b.change('design-references/example.md', 'new draft');
    if (selected.length)
      f.b.change(
        selected.length === 1 ? 'agent/a1/iNsTrUcTiOnS.md' : 'agent/shared.md',
        'Use evidence.',
      );
    const { inventory, projection } = f.compare();
    const left = f.a.seal(),
      right = f.b.seal();
    const candidate = {
      repository: authority.repository,
      head,
      base,
      policy: authority.policy,
      inventory,
      projection,
      tree: 'c'.repeat(40),
      pr: 9,
      generation: 1,
    };
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'use-selection-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const files = [join(root, 'store'), join(root, 'anchor')] as const;
    initializeRecords(...files);
    const calls: string[] = [];
    let grants = 0;
    const run = () =>
      reconcileReadiness(candidate, openRecords(...files), {
        now: () => 100,
        current: async () => ({
          repository: authority.repository,
          head,
          base,
          pr: 9,
          open: true,
          draft: false,
        }),
        timeline: async () => ({ events: [], next: null }),
        classification: async () =>
          classifyReview(candidate, left, right, publicKey, 100, () => ({
            model: 'openai/example',
            settings: sha('settings'),
            renderer: sha('renderer'),
            tools: sha('tools'),
            cases: sha('cases'),
            rubric: sha('rubric'),
            scoring: sha('scoring'),
            repetitions: 1,
          })),
        grant: async () => {
          grants++;
          return { scope: 'grant', limit: 6, expires: 200, candidateId: candidateId(candidate) };
        },
        valid: async (ref, work) => (ref === work.id ? 'current' : 'withdrawn'),
        evaluate: async (work, guard) => {
          await guard();
          calls.push(`${work.arm}:${work.use}`);
          return work.id;
        },
      });
    const first = await run();
    assert.equal(first.state, selected.length ? 'assessed' : 'exempt');
    assert.deepEqual(await run(), first);
    const { promptDecision } = await import('../decision.ts');
    const attempt = sha('native attempt');
    const snapshots = { base: left, head: right, publicKey };
    const unchanged = (withdrawn: string[] = []) =>
      promptDecision(
        candidate,
        attempt,
        {
          candidate: candidateId(candidate),
          attempt,
          issued: 90,
          now: 100,
          expires: 300,
          withdrawn,
          snapshots,
        },
        [],
      );
    if (selected.length) assert.throws(() => unchanged());
    else {
      const proof = unchanged();
      assert.equal(proof.status, 'not-applicable');
      assert.equal(proof.expires, 200);
      assert.equal(proof.attempt, attempt);
      assert.throws(() => unchanged([proof.reference]));
      assert.throws(() => unchanged([inventory]));
      right.signature[0] ^= 1;
      assert.throws(() => unchanged());
    }
    assert.equal(grants > 0, selected.length > 0);
    assert.deepEqual(
      calls,
      selected.flatMap((use) => [`control:${use}`, `comparison:${use}`]),
    );
  }
});

test('only intact runtime Markdown wording slots qualify, not changed bindings, shared controls or code', async (t) => {
  const { runtimeWording } = await import('../inventory.ts');
  const f = fixture(t);
  const path = 'agent/a4/iNsTrUcTiOnS.md';
  f.b.change(path, 'Describe 4.');
  function inspect() {
    const { inventory, projection } = f.compare();
    return runtimeWording(
      { ...authority, inventory, projection, tree: 'c'.repeat(40), pr: 5, generation: 1 },
      f.a.seal(),
      f.b.seal(),
      publicKey,
      100,
    );
  }
  const [slot] = inspect();
  assert.equal(slot.use, 'answer-4');
  assert.equal(slot.revision, sha('Describe 4.'));
  assert.equal(slot.rollback, sha('Answer 4.'));
  f.b.coverage.uses[4].binding = 'new';
  assert.throws(inspect);
  f.b.coverage.uses[4].binding = 'agent-4';
  f.b.change('agent/other.md', 'New shared content.');
  assert.throws(inspect);
  f.b.change('agent/other.md', 'Be brief.');
  f.b.change('src/app.ts', 'new implementation');
  assert.throws(inspect);
});
