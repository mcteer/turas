import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { change, copyPath, digest, grantFor, request, revision } from './factory-trial.ts';

// Run the qualified version against Git objects. Do not execute candidate code.
// Comparing raw paths catches mode, deletion, hidden-file and rename changes.
const grant = grantFor(JSON.parse(readFileSync(0, 'utf8')), Date.now());
const head = revision.parse(process.argv[2]);
const git = (...args: string[]) =>
  execFileSync('git', ['--no-replace-objects', ...args], { maxBuffer: 1024 * 1024 });
const paths = git(
  'diff-tree',
  '--no-commit-id',
  '--no-renames',
  '--no-ext-diff',
  '--ignore-submodules=none',
  '--name-only',
  '-r',
  '-z',
  grant.base,
  head,
);
if (!paths.equals(Buffer.from(`${copyPath}\0`))) throw Error('Scope mismatch');
function copy(sha: string) {
  const entry = git('ls-tree', sha, '--', copyPath).toString();
  if (!entry.startsWith('100644 blob ')) throw Error('Mode mismatch');
  return git('show', `${sha}:${copyPath}`);
}
const before = copy(grant.base);
const expected = change(before.toString(), grant);
if (!Buffer.from(before.toString()).equals(before) || !copy(head).equals(Buffer.from(expected)))
  throw Error('Literal mismatch');
const tree = git('rev-parse', `${head}^{tree}`).toString().trim();
console.log(
  JSON.stringify(
    request.parse({
      action: 'review',
      grant,
      pr: Number(process.argv[3]),
      head,
      tree,
      copy: digest(expected),
    }),
  ),
);
