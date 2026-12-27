import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { verifyExport as verify } from '../export.ts';

// No checkout, branch updates, user config, remote or shell. Construct
// an unborn synthetic repository with the plumbing required by these cases only.
type Mode = '100644' | '100755';
type Entry = { path: string; bytes: string; mode: Mode };
const source: Entry[] = [
  { path: 'package.json', bytes: '{"private":true}\n', mode: '100644' },
  { path: 'scripts/baseline/ci-bootstrap.sh', bytes: '# synthetic control\n', mode: '100755' },
  { path: 'src/index.ts', bytes: 'export const ready = true;\n', mode: '100644' },
];
const manifest = (files: Entry[]) =>
  files.map(({ path, bytes, mode }) => ({
    path,
    mode,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }));
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'git-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const metadata = join(root, '.git');
  mkdirSync(join(metadata, 'objects'), { recursive: true });
  mkdirSync(join(metadata, 'refs'));
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/synthetic\n');
  const index = join(metadata, 'index');
  const git = (args: string[], input = '') =>
    execFileSync('/usr/bin/git', args, {
      cwd: root,
      encoding: 'utf8',
      input,
      timeout: 5000,
      maxBuffer: 65536,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        LC_ALL: 'C',
        GIT_DIR: metadata,
        GIT_WORK_TREE: root,
        GIT_INDEX_FILE: index,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    }).trimEnd();
  const object = (kind: 'blob' | 'commit', bytes: string) =>
    git(['hash-object', '-t', kind, '-w', '--stdin', '--no-filters'], bytes);
  function stage(path: string, mode: string, oid: string) {
    git(['update-index', '-z', '--index-info'], `${mode} ${oid}\t${path}\0`);
  }
  function tree(files: Entry[]) {
    git(['read-tree', '--empty']);
    const rows = files.map((file) => `${file.mode} ${object('blob', file.bytes)}\t${file.path}\0`);
    if (rows.length) git(['update-index', '-z', '--index-info'], rows.join(''));
    return git(['write-tree']);
  }
  function revision(treeId: string, ...parents: string[]) {
    const who = 'Fixture <synthetic@example.invalid> 1000000000 +0000';
    return object(
      'commit',
      [
        `tree ${treeId}`,
        ...parents.map((p) => `parent ${p}`),
        `author ${who}`,
        `committer ${who}`,
        '',
        'Synthetic fixture',
        '',
      ].join('\n'),
    );
  }
  const base = revision(tree([]));
  function approve(files: Entry[], ...parents: string[]) {
    const treeId = tree(files);
    return {
      base,
      head: revision(treeId, ...(parents.length ? parents : [base])),
      tree: treeId,
      files: manifest(files),
    };
  }
  const approved = approve(source);
  return {
    root,
    metadata,
    index,
    approved,
    approve,
    stage,
    blob: (bytes: string) => object('blob', bytes),
    revision,
    parents: (id: string) =>
      git(['cat-file', 'commit', id])
        .split('\n')
        .filter((l) => l.startsWith('parent ')),
    staged: () => git(['ls-files', '--stage', '-z']),
    packBase() {
      const packs = join(metadata, 'objects', 'pack');
      mkdirSync(packs);
      const hash = git(['pack-objects', join(packs, 'pack')], `${base}\n`);
      assert.match(hash, /^[a-f0-9]{40}$/);
      rmSync(join(metadata, 'objects', base.slice(0, 2), base.slice(2)));
    },
    conflict() {
      const path = source[0].path;
      const oid = object('blob', source[0].bytes);
      git(
        ['update-index', '-z', '--index-info'],
        `0 ${'0'.repeat(40)}\t${path}\0` +
          [1, 2, 3].map((n) => `100644 ${oid} ${n}\t${path}\0`).join(''),
      );
    },
  };
}

type Approval = ReturnType<typeof fixture>['approved'];

test('only the reviewed Dependabot control can cross the Git export boundary', async (t) => {
  const f = fixture(t);
  for (const path of ['.github/workflows/ci.yml', '.github/other.yml', '.github/dependabot.yml']) {
    const approval = f.approve([...source, { path, bytes: 'version: 2\n', mode: '100644' }]);
    assert.equal(await verify(f.root, approval), path === '.github/dependabot.yml', path);
  }
});

test('the Git export admits reviewed manuals but refuses executable or unrelated docs', (t) => {
  const f = fixture(t);
  for (const mode of ['100644', '100755'] as const) {
    const approval = f.approve([...source, { path: 'docs/baseline/ci.md', bytes: 'Manual', mode }]);
    assert.equal(verify(f.root, approval), mode === '100644');
  }
  const extra = f.approve([...source, { path: 'docs/private.md', bytes: 'Draft', mode: '100644' }]);
  assert.equal(verify(f.root, extra), false);
});

test('approved public bytes and executable bit match both the real index and a single outgoing tree', async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.parents(f.approved.head), [`parent ${f.approved.base}`]);
  assert.match(f.staged(), /100755 [0-9a-f]{40} 0\tscripts\/baseline\/ci-bootstrap\.sh\0/);
  const initial = readFileSync(f.index);
  assert.equal(await verify(f.root, f.approved), true);
  assert.deepEqual(readFileSync(f.index), initial);
  assert.equal(readFileSync(join(f.metadata, 'HEAD'), 'utf8'), 'ref: refs/heads/synthetic\n');
});

test('packed base history and reviewed negative fixtures use the same verification path', async (t) => {
  const f = fixture(t);
  const approved = f.approve([
    ...source,
    ...['tests/negative.ts', 'ops/review/tests/negative.ts'].map((path) => ({
      path,
      mode: '100644' as const,
      bytes: "const denied = 'design-references/draft';\n",
    })),
  ]);
  f.packBase();
  assert.deepEqual(f.parents(approved.base), []);
  assert.equal(await verify(f.root, approved), true);
});

test('object store indirection and modified loose bytes under a pinned ID are rejected', async (t) => {
  const f = fixture(t);
  const info = join(f.metadata, 'objects', 'info');
  mkdirSync(info);
  writeFileSync(join(info, 'alternates'), '\n');
  assert.equal(await verify(f.root, f.approved), false);
  rmSync(info, { recursive: true });
  const forged = f.blob('different object');
  const oid = f.blob(source[0].bytes);
  const loose = (id: string) => join(f.metadata, 'objects', id.slice(0, 2), id.slice(2));
  rmSync(loose(oid));
  writeFileSync(loose(oid), readFileSync(loose(forged)));
  const approval = structuredClone(f.approved);
  approval.files[0].sha256 = createHash('sha256').update('different object').digest('hex');
  assert.equal(await verify(f.root, approval), false);
});

test('approval must cover the exact public path set, SHA-256 bytes and Git modes in both directions', async (t) => {
  const { root, approved } = fixture(t);
  for (const mutate of [
    (a) => a.files.pop(),
    (a) => a.files.push({ ...a.files[0], path: 'src/extra.ts' }),
    (a) => a.files.push(a.files[0]),
    (a) => (a.files[0].path = './package.json'),
    (a) => (a.files[0].path = 'src/../package.json'),
    (a) => (a.files[0].path = 'Package.json'),
    (a) => (a.files[0].sha256 = '0'.repeat(64)),
    (a) => (a.files[1].mode = '100644'),
    (a) => (a.tree = a.base),
    (a) => (a.head = a.base),
    (a) => (a.base = a.head),
    (a) => (a.head = 'HEAD'),
    (a) => (a.base = '--help'),
    (a) => (a.tree = 'HEAD^{tree}'),
    (a) => Object.assign(a, { command: 'status', args: [] }),
  ] as ((a: Approval) => unknown)[]) {
    const changed = structuredClone(approved);
    mutate(changed);
    assert.equal(await verify(root, changed), false, String(mutate));
  }
});

test('a clean approved revision cannot conceal drift in the staged index or vice versa', async (t) => {
  const f = fixture(t);
  const clean = f.approved;
  for (const files of [
    source.slice(1),
    [...source, { ...source[2], path: 'src/extra.ts' }],
    [{ ...source[0], bytes: source[0].bytes.trimEnd() }, ...source.slice(1)],
    [{ ...source[0], mode: '100755' as const }, ...source.slice(1)],
  ]) {
    const altered = f.approve(files);
    assert.equal(await verify(f.root, clean), false, 'unreviewed index');
    f.approve(source);
    assert.equal(
      await verify(f.root, { ...altered, files: clean.files }),
      false,
      'unreviewed outgoing tree',
    );
    assert.equal(
      await verify(f.root, { ...clean, head: altered.head }),
      false,
      'substituted commit',
    );
  }
});

test('a restored final tree never hides intermediate, side-parent or unrelated outgoing history', async (t) => {
  const f = fixture(t);
  const hidden = f.approve([...source, { ...source[2], path: 'design-references/draft.ts' }]);
  const unrelated = f.revision(f.approved.tree);
  for (const parents of [
    [hidden.head],
    [f.approved.base, hidden.head],
    [unrelated],
    [f.approved.head],
  ]) {
    const restored = f.approve(source, ...parents);
    assert.equal(restored.tree, f.approved.tree);
    assert.equal(await verify(f.root, restored), false, parents.join(','));
  }
});

test('the exact approved parent must exist as an actual commit, not a matching header alone', async (t) => {
  const f = fixture(t);
  for (const base of ['a'.repeat(40), f.approved.tree, f.blob('not a revision')]) {
    const head = f.revision(f.approved.tree, base);
    assert.deepEqual(f.parents(head), [`parent ${base}`]);
    assert.equal(await verify(f.root, { ...f.approved, base, head }), false);
  }
});

test('a parent root must be a tree even if it shares a requested blob ID', async (t) => {
  const f = fixture(t);
  const base = f.revision(f.blob(source[0].bytes));
  const head = f.revision(f.approved.tree, base);
  assert.equal(await verify(f.root, { ...f.approved, base, head }), false);
});

test('unmerged index stages are not stage zero, even when all three blobs match the approved bytes', async (t) => {
  const f = fixture(t);
  f.conflict();
  const staged = f.staged();
  for (const n of [1, 2, 3]) assert.ok(staged.includes(` ${n}\tpackage.json\0`));
  assert.ok(!staged.includes(' 0\tpackage.json\0'));
  assert.equal(await verify(f.root, f.approved), false);
});

test('no symlink or gitlink may stand in for a regular staged path', async (t) => {
  const f = fixture(t);
  for (const [mode, oid] of [
    ['120000', f.blob('design-references/draft')],
    ['160000', f.approved.base],
  ]) {
    f.stage(source[0].path, mode, oid);
    assert.ok(f.staged().includes(`${mode} ${oid} 0\tpackage.json\0`));
    assert.equal(await verify(f.root, f.approved), false, mode);
  }
});

test('even a matching manifest cannot export the reference collection, aliases, archives or local control state', async (t) => {
  const f = fixture(t);
  const forbidden = [
    ['design-references/guide.md', 'local reference'],
    ['public/Design-References/draft.md', 'local draft'],
    ['src/INDEX.ts', 'different on case-sensitive hosts'],
    ['src/index.ts\nother', 'ambiguous listing'],
    ['src/lookup.ts', "export const source = '../design-references/guide.md';"],
    ['public/bundle.TAR.GZ', 'archive'],
    ['public/asset.dat', `PK\x05\x06${'\0'.repeat(18)}`],
    ['.vercel/project.json', '{}'],
    ['.env.local', 'SYNTHETIC=fixture'],
  ];
  for (const [path, bytes] of forbidden) {
    const approval = f.approve([...source, { path, bytes, mode: '100644' }]);
    assert.equal(await verify(f.root, approval), false, path);
  }
});

test('Git indirection, replacement history and unavailable index fail closed', async (t) => {
  const f = fixture(t);
  const hidden = f.approve([...source, { ...source[0], path: 'design-references/old.json' }]);
  const restored = f.approve(source, hidden.head);
  const replacements = join(f.metadata, 'refs', 'replace');
  mkdirSync(replacements);
  writeFileSync(join(replacements, restored.head), `${f.approved.head}\n`);
  assert.equal(await verify(f.root, restored), false);
  rmSync(replacements, { recursive: true });
  writeFileSync(join(f.metadata, 'config'), '[include]\n\tpath = local-settings\n');
  writeFileSync(join(f.metadata, 'local-settings'), '[core]\n\tbare = false\n');
  assert.equal(await verify(f.root, f.approved), false);
  rmSync(join(f.metadata, 'config'));
  rmSync(f.index);
  assert.equal(await verify(f.root, f.approved), false);
});
