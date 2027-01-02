import { hash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, sameFingerprint } from './evidence.ts';

const required = [
  'package.json',
  'package-lock.json',
  'next.config.ts',
  'biome.json',
  'tsconfig.json',
];
const roots = ['src', 'tests', 'scripts', 'agent'];
// Memoize only the spelling rules. Every tree walk still reads and validates
// each path, entry type, link count and file contents.
const validParts = new Set<string>();
function sourcePart(name: string) {
  if (validParts.has(name)) return true;
  const valid =
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) &&
    !name.endsWith('.') &&
    !/\.(pem|key|p12|pfx)$/i.test(name) &&
    !/^(credentials?|secrets?|tokens?|id_rsa|id_ed25519)(\.|$)/i.test(name) &&
    !/^(design-references|private|specs|docs|dist|build|coverage|node_modules|test-results|playwright-report|input\.sha256)$/i.test(
      name,
    );
  if (valid && name.length <= 255 && validParts.size < 1024) validParts.add(name);
  return valid;
}

// The full-source review and the staged package must project the same files.
export function buildInput(path: string) {
  if (!path.split('/').every(sourcePart) || /^src\/agent\//i.test(path)) return false;
  if (path.startsWith('agent/')) return /\.(md|ts)$/.test(path);
  return (
    required.includes(path) ||
    path === 'turbo.json' ||
    path === 'src/app/shell.css' ||
    path === 'src/app/profile.css' ||
    path === 'scripts/baseline/deepsec-info.md' ||
    path === 'scripts/baseline/ci-bootstrap.sh' ||
    path === 'scripts/baseline/ci-dependencies.sh' ||
    /^(src|tests|scripts)\/.+\.tsx?$/.test(path) ||
    path === 'tests/integration/migrations/001-baseline.sql' ||
    path === 'tests/integration/migrations/002-customer.sql' ||
    path === 'tests/integration/migrations/003-runtime.sql' ||
    path === 'tests/integration/migrations/004-knowledge.sql' ||
    path === 'tests/integration/migrations/005-research.sql' ||
    path === 'tests/integration/migrations/006-research-followups.sql' ||
    path === 'tests/integration/migrations/007-delivery.sql'
  );
}

/** Paths that must be reviewed as instruction material even without a private coverage label. */
export function knownPromptPath(path: string) {
  return (
    path === 'scripts/baseline/deepsec-info.md' ||
    // Every admitted agent file can carry tool descriptions or instructions,
    // regardless of extension or basename. Do not let naming bypass review.
    /^agent\//i.test(path) ||
    /template/i.test(path) ||
    /(^|\/)(agents?|instructions?|prompts?|skills?)(\/|\.|$)/i.test(path) ||
    // Runtime instruction filenames often use word separators. The exact CI
    // classifier source and test files are not effective prompt dependencies.
    ((path.startsWith('src/') || path.startsWith('scripts/')) &&
      path !== 'scripts/baseline/ci-prompt.ts' &&
      /[-_](agents?|instructions?|prompts?|skills?)(?=[-_.]|$)/i.test(path))
  );
}
// This exact hidden path is a required public control, never an application root.
export const dependabotControl = '.github/dependabot.yml';
export const setupInputs = Object.freeze([
  dependabotControl,
  'vercel.json',
  'scripts/baseline/ci-bootstrap.sh',
  'scripts/baseline/ci-dependencies.sh',
]);
// Keep the publisher and the hosted launcher on one public path contract.
export function publicInput(path: string) {
  if (path === '.gitignore') return true;
  // Operator documentation (public, read-only Markdown); the directory is
  // allowed in the guest walk but is not a source-projection input.
  if (/^docs\/[a-z0-9._/-]+\.md$/.test(path)) return true;
  return (
    setupInputs.includes(path) ||
    (path.split('/').every(sourcePart) &&
      (buildInput(path) ||
        /^ops\/public-research\/(schema|lifecycle|vectors|patterns|history|profiles|excerpts|workspace|guidance|continuity)\.sql$/.test(
          path,
        ) ||
        /^ops\/(review|orbstack)\/.+\.(ts|py|sh)$/.test(path) ||
        /^ops\/review\/(package(-lock)?\.json|evaluation\/requirements\.lock)$/.test(path)))
  );
}
// The DATA runner repeatedly verifies the same read-only installation. Reuse
// only the pure SHA-256 calculation after comparing every fresh byte. Never
// retain a caller-owned buffer or infer equality from a stat or filename.
const observed = new Map<string, { bytes: Buffer; digest: string }>();
let retained = 0;
function contentDigest(file: string, bytes: Buffer) {
  const prior = observed.get(file);
  if (prior?.bytes.equals(bytes)) return prior.digest;
  const digest = hash('sha256', bytes, 'hex');
  if (!prior && observed.size < 512 && retained + bytes.length <= 8 * 1024 * 1024) {
    const copy = Buffer.alloc(bytes.length);
    bytes.copy(copy);
    observed.set(file, { bytes: copy, digest });
    retained += bytes.length;
  }
  return digest;
}

// Only post-install checks may ignore generated roots. Initial admission always
// uses the stricter inputs() below; neither mode follows links into other trees.
export function sourceEntries(root: string, installed = false, capture?: Map<string, Buffer>) {
  const entries: [string, string][] = [];
  function walk(relative: string) {
    const path = join(root, relative),
      stat = lstatSync(path);
    if (stat.isDirectory()) {
      if (relative && !roots.includes(relative.split('/')[0])) throw Error('unexpected directory');
      const files = readdirSync(path);
      if (!files.length) throw Error('empty directory');
      if (new Set(files.map((name) => name.toLowerCase())).size !== files.length)
        throw Error('aliased input');
      for (const name of files) {
        if (
          installed &&
          !relative &&
          ['node_modules', '.next', '.turbo', 'next-env.d.ts'].includes(name)
        ) {
          const output = lstatSync(join(path, name));
          if (
            name === 'next-env.d.ts'
              ? !output.isFile() || output.nlink !== 1
              : !output.isDirectory()
          )
            throw Error('unexpected output');
          continue;
        }
        if (!sourcePart(name)) throw Error('unapproved path');
        walk(relative ? `${relative}/${name}` : name);
      }
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1 || !buildInput(relative))
      throw Error('unexpected input');
    const bytes = readFileSync(path);
    const checksum =
      installed && capture ? contentDigest(relative, bytes) : hash('sha256', bytes, 'hex');
    entries.push([relative, checksum]);
    capture?.set(relative, bytes);
  }
  walk('');
  if (!required.every((name) => entries.some(([file]) => file === name)))
    throw Error('missing configuration');
  return entries;
}
export function inputs(root: string) {
  return digest(sourceEntries(root));
}
// Only a trusted launcher may supply isolation evidence, a reviewed digest and the durable run registry.
export function prepare(
  root: string,
  review: { run: string; node: string; npm: string; isolated: boolean; digest: string },
  used: Set<string>,
) {
  if (
    review.isolated !== true ||
    review.node !== process.version ||
    review.node !== 'v24.24.0' ||
    review.npm !== '11.21.3' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(review.run) ||
    used.has(review.run)
  )
    throw Error('runner: require isolation, pinned tools and unused run ID');
  const value = inputs(root);
  if (!sameFingerprint(value, review.digest)) throw Error('reviewer: input drift');
  used.add(review.run);
  return value;
}

/** Bind every protected process to the complete reviewed tree, independently of storage-only drift. */
export function assertPackage(expected: string) {
  if (realpathSync(join(import.meta.dirname, '../..')) !== realpathSync(process.cwd()))
    throw Error('storage launcher outside reviewed package');
  if (!sameFingerprint(digest(sourceEntries(process.cwd(), true)), expected))
    throw Error('unapproved package');
}

/** The parent entry point requires the installed npm launcher. Worker children
 * are spawned directly by that admitted parent and have no npm environment. */
export function assertNpmLauncher() {
  const launcher = process.env.npm_execpath;
  const pinned = realpathSync(join(dirname(process.execPath), 'npm'));
  if (!launcher || realpathSync(launcher) !== pinned) throw Error('untrusted package launcher');
  const npm = JSON.parse(readFileSync(join(dirname(pinned), '..', 'package.json'), 'utf8'));
  if (npm.name !== 'npm' || npm.version !== '11.21.3') throw Error('unapproved package manager');
}
