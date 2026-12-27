import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { assertPublic } from './inventory.ts';

export type PublicFile = { path: string; sha256: string; mode: '100644' | '100755' };
type Approval = { base: string; head: string; tree: string; files: readonly PublicFile[] };
const oid = (id: string) => typeof id === 'string' && /^[0-9a-f]{40}$/.test(id);
const text = (bytes: Buffer) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const limit = 128 * 1024 * 1024;

// This is a private publisher scratch repository, not a developer checkout.
// Permit loose and packed objects but no linked worktrees, local configuration,
// replacement refs, alternates, grafts, shallow boundaries or executable hooks.
function inspect(root: string) {
  assert.equal(realpathSync(root), root);
  const git = join(root, '.git');
  const stamp = createHash('sha256');
  function entries(dir: string) {
    assert(lstatSync(dir).isDirectory());
    const names = readdirSync(dir).sort();
    assert(names.length <= 50000);
    return names;
  }
  function regular(path: string) {
    const stat = lstatSync(path, { bigint: true });
    assert(stat.isFile() && stat.nlink === 1n);
    stamp.update(JSON.stringify([path, String(stat.dev), String(stat.ino), String(stat.ctimeNs)]));
    return Number(stat.size);
  }
  assert.deepEqual(entries(git), ['HEAD', 'index', 'objects', 'refs']);
  const head = join(git, 'HEAD');
  assert(regular(head) < 256);
  assert.match(text(readFileSync(head)), /^ref: refs\/heads\/[A-Za-z0-9_-]+\n$/);
  assert.deepEqual(entries(join(git, 'refs')), []);
  const index = join(git, 'index');
  assert(regular(index) <= 16 * 1024 * 1024);
  const bytes = readFileSync(index);
  assert(createHash('sha1').update(bytes.subarray(0, -20)).digest().equals(bytes.subarray(-20)));
  const objects = join(git, 'objects');
  let count = 0;
  for (const part of entries(objects)) {
    assert(/^(?:[0-9a-f]{2}|pack|info)$/.test(part));
    const dir = join(objects, part);
    for (const name of entries(dir)) {
      assert(++count <= 50000 && part !== 'info');
      assert(
        part === 'pack'
          ? /^pack-[0-9a-f]{40}\.(pack|idx|rev)$/.test(name)
          : /^[0-9a-f]{38}$/.test(name),
      );
      regular(join(dir, name));
    }
  }
  return stamp.digest('hex');
}

// The only process boundary. No caller-controlled options, shell, user Git
// environment, replacement objects, clean/smudge filters or network protocols.
function reader(root: string) {
  const metadata = join(root, '.git');
  function run(args: string[], input = '') {
    const result = spawnSync('/usr/bin/git', args, {
      cwd: root,
      input,
      timeout: 10000,
      maxBuffer: limit,
      env: {
        PATH: '/usr/bin:/bin',
        LC_ALL: 'C',
        HOME: root,
        GIT_DIR: metadata,
        GIT_WORK_TREE: root,
        GIT_INDEX_FILE: join(metadata, 'index'),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    assert(!result.error && result.status === 0 && result.stderr.length === 0);
    return result.stdout;
  }
  function listing(args: string[]) {
    const rows = text(run(args)).split('\0');
    assert.equal(rows.pop(), '');
    return rows;
  }
  return {
    index: () => listing(['ls-files', '-v', '--stage', '-z']),
    tree: (id: string) => listing(['ls-tree', '-rtz', '--full-tree', id]),
    // Batch output is length framed; never split blob data on a delimiter.
    objects(expected: Map<string, string>) {
      const ids = [...expected.keys()];
      assert(ids.every(oid));
      const raw = run(['cat-file', '--batch'], `${ids.join('\n')}\n`);
      const objects = new Map<string, Buffer>();
      let start = 0;
      for (const id of ids) {
        const end = raw.indexOf(10, start);
        assert(end > start && end - start < 80);
        const [actual, kind, size] = text(raw.subarray(start, end)).split(' ');
        assert(actual === id && kind === expected.get(id) && /^\d+$/.test(size));
        start = end + 1 + Number(size);
        assert(start < raw.length && raw[start] === 10);
        const body = raw.subarray(end + 1, start++);
        const hash = createHash('sha1')
          .update(`${kind} ${body.length}\0`)
          .update(body)
          .digest('hex');
        assert.equal(hash, id);
        objects.set(id, body);
      }
      assert.equal(start, raw.length);
      return objects;
    },
  };
}

/** Compare the actual staged index and sole outgoing revision to the separately
 * authenticated public manifest. No staging, branch changes or push authority. */
export function verifyExport(root: string, approval: Approval): boolean {
  try {
    const { base, head, tree, files } = structuredClone(approval);
    assert.deepEqual(approval, { base, head, tree, files });
    assert([base, head, tree].every(oid) && head !== base);
    assert(Array.isArray(files) && files.length > 0 && files.length <= 20000);
    const remaining = new Map<string, PublicFile>();
    for (const row of files) {
      const { path, sha256, mode } = row;
      assert.deepEqual(row, { path, sha256, mode });
      assert(!remaining.has(path) && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256));
      remaining.set(path, row);
    }
    const before = inspect(root);
    const git = reader(root);
    const commits = git.objects(
      new Map([
        [base, 'commit'],
        [head, 'commit'],
      ]),
    );
    // Read raw headers, never a rewritten revision walk. Exactly one direct
    // parent rules out both transient intermediate commits and side branches.
    const parent = text(commits.get(base) ?? Buffer.alloc(0)).match(/^tree ([a-f0-9]{40})\n/);
    assert(parent);
    const commit = text(commits.get(head) ?? Buffer.alloc(0));
    const header = commit.split('\n\n', 1)[0].split('\n');
    assert(commit.includes('\n\n') && header.length === 4);
    assert(header[0] === `tree ${tree}` && header[1] === `parent ${base}`);
    assert(header[2].startsWith('author ') && header[3].startsWith('committer '));
    const staged = new Map<string, string>();
    for (const line of git.index()) {
      const match = /^H (100644|100755) ([a-f0-9]{40}) 0\t(.+)$/.exec(line);
      assert(match);
      const [, mode, id, path] = match;
      assert(remaining.get(path)?.mode === mode && !staged.has(path));
      staged.set(path, id);
    }
    assert.equal(staged.size, files.length);
    const expected = new Map([
      [tree, 'tree'],
      [parent[1], 'tree'],
    ]);
    const names = new Set<string>();
    const emptyDirs = new Set<string>();
    for (const line of git.tree(tree)) {
      const match = /^(040000 tree|100644 blob|100755 blob) ([a-f0-9]{40})\t(.+)$/.exec(line);
      assert(match);
      const [, entry, id, path] = match;
      assert(!names.has(path.toLowerCase()));
      names.add(path.toLowerCase());
      if (path.includes('/')) emptyDirs.delete(path.slice(0, path.lastIndexOf('/')));
      const kind = entry === '040000 tree' ? 'tree' : 'blob';
      // Deduplicate reads, never overwrite a different required object type.
      assert(!expected.has(id) || expected.get(id) === kind);
      expected.set(id, kind);
      if (kind === 'tree') emptyDirs.add(path);
      else {
        assert(entry === `${remaining.get(path)?.mode} blob` && staged.get(path) === id);
        remaining.delete(path);
      }
    }
    assert(!remaining.size && !emptyDirs.size);
    const objects = git.objects(expected);
    for (const { path, sha256, mode } of files) {
      const body = objects.get(staged.get(path) ?? '');
      assert(body && body.length <= 64 * 1024 * 1024);
      assert.equal(createHash('sha256').update(body).digest('hex'), sha256);
      assertPublic(path, body, mode);
    }
    return before === inspect(root);
  } catch {
    return false;
  }
}
