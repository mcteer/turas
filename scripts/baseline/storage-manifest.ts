import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { digest, sameFingerprint } from './evidence.ts';
import { sourceEntries } from './prepare.ts';
import type { Manifest } from './proofs.ts';

const baseline = 'tests/integration/migrations/001-baseline.sql';
const customer = 'tests/integration/migrations/002-customer.sql';
const runtime = 'tests/integration/migrations/003-runtime.sql';
const knowledge = 'tests/integration/migrations/004-knowledge.sql';
const research = 'tests/integration/migrations/005-research.sql';
const delivery = 'tests/integration/migrations/007-delivery.sql';
const deliveryTrial = 'tests/integration/delivery-postgres.ts';
const followups = 'tests/integration/migrations/006-research-followups.sql';
const followupsTrial = 'tests/integration/followups-postgres.ts';
const trial = 'tests/integration/research-postgres.ts';
const codec = 'src/worker/knowledge-tokenizer.ts';
const dispatcher = 'tests/integration/dispatch.ts';
// Non-import edges: child process entries, policy, fixed SQL and independent oracle.
const roots = [
  dispatcher,
  'tests/integration/storage.ts',
  'tests/integration/fixtures.ts',
  'tests/integration/storage.test.ts',
  baseline,
  customer,
  runtime,
  knowledge,
  'tests/contract/cases.ts',
  'tests/contract/storage-proof.test.ts',
  'src/worker/main.ts',
  'scripts/baseline/storage-manifest.ts',
  'scripts/baseline/proofs.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
];

// Compare an isolated copy of the parser input against freshly read bytes.
// Avoid repeated UTF-8 conversion, but never reuse a hash or filesystem decision.
const parsed = new Map<string, { input: Buffer; paths: ReadonlySet<string> }>();
function dependencies(file: string, input: Buffer) {
  const previous = parsed.get(file);
  if (previous?.input.equals(input)) return previous.paths;
  const source = input.toString('utf8');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const paths = new Set<string>();
  const unknown = () => {
    throw Error('unresolved storage dependency');
  };
  function add(expression: ts.Expression | undefined, dynamic = false) {
    // The reserved handoff entry may not exist until BASE05. Strip only a type assertion,
    // never resolve a variable or execute the dispatcher to infer the import target.
    if (
      expression &&
      ts.isAsExpression(expression) &&
      expression.type.kind === ts.SyntaxKind.StringKeyword
    )
      expression = expression.expression;
    if (!expression || !ts.isStringLiteralLike(expression)) return unknown();
    const spec = expression.text;
    if (isBuiltin(spec) || spec === 'pg' || spec === 'typescript') return;
    if (!spec.startsWith('.') || !spec.endsWith('.ts')) return unknown();
    const relative = posix.join(posix.dirname(file), spec);
    if (relative.startsWith('tests/integration/handoff')) {
      if (file === dispatcher && dynamic && spec === './handoff.ts') return;
      return unknown();
    }
    paths.add(relative);
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      if (
        file === codec &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === 'gpt-tokenizer/encoding/cl100k_base'
      )
        return;
      add(node.moduleSpecifier);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) add(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node)) unknown();
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], true);
      if (
        ts.isIdentifier(node.expression) &&
        ['require', 'eval', 'createRequire'].includes(node.expression.text)
      )
        unknown();
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (parsed.size >= 128) parsed.clear();
  if (input.length <= 256 * 1024) parsed.set(file, { input: Buffer.from(input), paths });
  return paths;
}

/** Recompute in the runner's reviewed, read-only clean package, never in an untrusted reference tree. */
function snapshot(
  root: string,
  migration?: { path: string; bytes: Uint8Array },
  live?: { files: Map<string, Buffer>; hashes: Map<string, string> },
): Manifest {
  const entries = new Map<string, string>();
  // The admitted package is read-only. Enumerate each directory once in this
  // snapshot. Recheck every link, file and byte and discard listings on return.
  const listings = new Map<string, Set<string>>();
  function names(path: string) {
    let names = listings.get(path);
    if (!names) {
      names = new Set(readdirSync(path));
      listings.set(path, names);
    }
    return names;
  }
  function include(file: string) {
    if (entries.has(file)) return;
    if (
      !roots.includes(file) &&
      file !== research &&
      file !== followups &&
      file !== delivery &&
      file !== 'src/view/contracts.ts' &&
      !/^(?:src\/(?:server|worker)|tests\/(?:integration|contract)|scripts\/baseline)\/[a-zA-Z0-9_.-]+\.ts$/.test(
        file,
      )
    )
      throw Error('unapproved storage dependency');
    let bytes: Buffer;
    if (live) {
      // The exact-case tree walk already rejected aliases, links, non-files and
      // unexpected roots. Require the exact dependency in that same observation.
      const captured = live.files.get(file);
      if (!captured) throw Error('missing live dependency');
      bytes = captured;
    } else {
      let path = root;
      for (const part of file.split('/')) {
        if (!/^[a-zA-Z0-9][\w.-]*$/.test(part) || !names(path).has(part))
          throw Error('missing dependency');
        path = join(path, part);
        if (lstatSync(path).isSymbolicLink()) throw Error('linked dependency');
      }
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1) throw Error('invalid storage input');
      bytes = readFileSync(path);
    }
    if (file === migration?.path && !bytes.equals(migration.bytes))
      throw Error('migration differs from reviewed input');
    entries.set(file, live?.hashes.get(file) ?? createHash('sha256').update(bytes).digest('hex'));
    if (file.endsWith('.ts')) for (const child of dependencies(file, bytes)) include(child);
    if (file === 'package.json') {
      const cfg = JSON.parse(bytes.toString('utf8'));
      if (
        cfg.type !== 'module' ||
        ['pretest:storage', 'posttest:storage'].some((key) => Object.hasOwn(cfg.scripts, key)) ||
        cfg.engines.node !== process.versions.node ||
        cfg.engines.npm !== '11.21.3' ||
        cfg.packageManager !== 'npm@11.21.3' ||
        cfg.scripts['test:storage'] !== 'node tests/integration/dispatch.ts'
      )
        throw Error('unsupported storage toolchain');
    }
  }
  for (const file of roots) include(file);
  // File, child-process and SQL edges need not be imports. Cover the complete storage
  // implementation directories, excluding only the two reserved, separately loaded entries.
  for (const dir of [
    'src/server',
    'src/worker',
    'tests/integration',
    'tests/integration/migrations',
  ]) {
    const base = join(root, dir);
    if (!lstatSync(base).isDirectory()) throw Error('invalid storage directory');
    for (const name of names(base)) {
      const path = `${dir}/${name}`;
      if (
        [
          'tests/integration/migrations',
          'tests/integration/handoff.ts',
          'tests/integration/handoff-reader.ts',
        ].includes(path)
      )
        continue;
      include(path);
    }
  }
  // During rollout admit only complete prefixes of the rehearsal chain.
  if (
    entries.has(delivery) !== entries.has(deliveryTrial) ||
    (entries.has(delivery) && !entries.has(followups)) ||
    entries.has(followups) !== entries.has(followupsTrial) ||
    (entries.has(followups) && !entries.has(research)) ||
    entries.has(research) !== entries.has(trial) ||
    (migration && !entries.has(migration.path))
  )
    throw Error('incomplete migration rehearsal');
  // Resolve the installation being attested, not the verifier's enclosing package.
  function installed(name: string) {
    const modules = join(root, 'node_modules');
    const dir = join(modules, name);
    const file = join(dir, 'package.json');
    if (
      !lstatSync(modules).isDirectory() ||
      !lstatSync(dir).isDirectory() ||
      !lstatSync(file).isFile()
    )
      throw Error('unverified storage installation');
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    if (pkg.name !== name) throw Error('unexpected storage dependency');
    return pkg.version;
  }
  if (
    entries.has(codec) &&
    entries.get('package-lock.json') !==
      '731ccdd4d1b72db87889a7f0545d47f2966ae633932d40f2cc4b46cb4c24c921'
  )
    throw Error('unreviewed tokenizer lock');
  const pg = installed('pg');
  const tokenizer = installed('gpt-tokenizer');
  if (
    pg !== '8.23.1' ||
    tokenizer !== '4.1.2' ||
    ts.version !== '6.0.3' ||
    installed('typescript') !== ts.version ||
    process.version !== 'v24.24.0'
  )
    throw Error('storage runtime drift');
  const tools = [
    pg,
    tokenizer,
    1,
    process.version,
    '11.21.3',
    process.platform,
    process.arch,
    ts.version,
    digest([...entries]),
  ];
  return { version: 1, digest: createHash('sha256').update(JSON.stringify(tools)).digest('hex') };
}
// One read-only tree observation per grant check, including fresh installed
// tool versions. Pure parsing and hashing use private byte copies.
export function livePackage(root = process.cwd()) {
  const files = new Map<string, Buffer>();
  const entries = sourceEntries(root, true, files);
  const storage = snapshot(root, undefined, { files, hashes: new Map(entries) });
  return { input: digest(entries), storage: storage.digest };
}
export function storageManifest(root = process.cwd()): Manifest {
  return snapshot(root);
}

/** Bind each opened SQL buffer to its own path in the reviewed tree before DDL. */
function migrationCheck(path: string, failure: string) {
  return (approved: Manifest, bytes: Uint8Array, root = process.cwd()) => {
    if (
      !bytes?.byteLength ||
      approved?.version !== 1 ||
      !sameFingerprint(approved.digest, snapshot(root, { path, bytes }).digest)
    )
      throw Error(failure);
  };
}
export const assertMigration = migrationCheck(baseline, 'unreviewed migration');
export const assertDataMigration = migrationCheck(customer, 'unreviewed customer migration');
export const assertRuntimeMigration = migrationCheck(runtime, 'unreviewed runtime migration');
export const assertKnowledgeMigration = migrationCheck(knowledge, 'unreviewed knowledge migration');
export function assertFrozen(approved: Manifest, root = process.cwd()) {
  if (approved?.version !== 1 || !sameFingerprint(approved.digest, storageManifest(root).digest))
    throw Error('storage inputs changed; stop and obtain independent review');
}

/** The check must synchronously reauthenticate the grant and recompute the frozen inputs. */
export function guardMutation<T>(check: () => void, effect: () => T): T {
  check();
  return effect();
}
export const assertResearchMigration = migrationCheck(research, 'unreviewed research migration');

export const assertDeliveryMigration = migrationCheck(delivery, 'unreviewed delivery migration');
export const assertFollowupsMigration = migrationCheck(followups, 'unreviewed follow-up migration');
