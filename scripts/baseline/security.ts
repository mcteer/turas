import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { report } from './command.ts';
import { sourceEntries } from './prepare.ts';
import { verifyWeb } from './web-boundary.ts';

// Update only after a reviewed dependency refresh. CI separately authenticates
// the source inventory, including this checker and the lockfile.
const reviewedPairs = new Set([
  '27a9f4940255d55732a234032249ee6f92aee9cdbea3576dde3c21cb35b378e1:731ccdd4d1b72db87889a7f0545d47f2966ae633932d40f2cc4b46cb4c24c921',
]);

export function assertReviewedPair(manifest: string, lock: string) {
  const hash = (raw: string) => createHash('sha256').update(raw).digest('hex');
  const locked = hash(lock);
  if (!reviewedPairs.has(`${hash(manifest)}:${locked}`)) throw Error('unreviewed dependency pair');
  assertLock(JSON.parse(manifest), lock, locked);
}
type Pins = { dependencies: Record<string, string>; devDependencies: Record<string, string> };

export function assertLock(manifest: Pins, raw: string, expected: string) {
  if (createHash('sha256').update(raw).digest('hex') !== expected) throw Error('lock drift');
  const lock = JSON.parse(raw);
  if (lock.lockfileVersion !== 3) throw Error('unknown lock');
  for (const section of ['dependencies', 'devDependencies'] as const) {
    const pins = manifest[section];
    if (!isDeepStrictEqual(lock.packages[''][section], pins)) throw Error('manifest drift');
    for (const [name, pin] of Object.entries(pins)) {
      if (!/^\d+\.\d+\.\d+$/.test(pin) || lock.packages[`node_modules/${name}`]?.version !== pin)
        throw Error('unlocked dependency');
    }
  }
  for (const name of Object.keys(lock.packages)) {
    if (!name) continue;
    const entry = lock.packages[name];
    if (
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity) ||
      !entry.resolved.startsWith('https://registry.npmjs.org/')
    )
      throw Error('unreviewed package source');
  }
}

/** Shared by the source check and smoke's fresh server/static and response scans. */
export function inspectAsset(bytes: Buffer) {
  const text = bytes.toString('utf8').replaceAll('\\', '/');
  // Next's own source maps contain node_modules/next/src/server/ references.
  // Exempt that prefix only, never a DATA path or the rest of the asset.
  if (
    /(?<!node_modules\/next\/)src\/server\/|src\/server\/data-/i.test(text) ||
    /Synthetic account brief|Synthetic user|Rollback basics|private-marker|TURAS_TEST_SECRET_MARKER|design-references\/|tests\/(?:integration|contract|browser|unit)\/|src\/worker\/|scripts\/baseline\/|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i.test(
      text,
    ) ||
    /customer_data\.|fallback outstanding|restricted observation|other delivery|Engineering rollback passed independently|Approvals stall during an outage|Verified operating log|Contradictory ownership report|Manual case reconciled|Independently checked\.|Competing recovery account/i.test(
      text,
    )
  )
    throw Error('forbidden web asset');
}

if (import.meta.main) {
  let remedy = 'maintainer: verify source boundaries and reviewed lock';
  try {
    const files = sourceEntries('.', true);
    verifyWeb(process.cwd());
    for (const file of ['package.json', 'package-lock.json'])
      if (!lstatSync(file).isFile()) throw Error('invalid dependency input');
    assertReviewedPair(
      readFileSync('package.json', 'utf8'),
      readFileSync('package-lock.json', 'utf8'),
    );
    for (const [file] of files) {
      if (
        file.startsWith('src/app/') ||
        file.startsWith('src/view/') ||
        file === 'src/proxy.ts' ||
        file === 'src/access.ts' ||
        file === 'next.config.ts'
      )
        inspectAsset(readFileSync(file));
    }
    remedy = 'maintainer: verify synthetic destination and role denials';
    const result = spawnSync(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${process.cwd()}/`,
        'tests/integration/dispatch.ts',
        '--case',
        'denials',
      ],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        timeout: 30_000,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
      },
    );
    const summary = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '');
    if (result.status !== 0 || summary.command !== 'denials' || summary.status !== 'pass')
      throw Error('denials failed');
    report('BASE04', 'security', 0);
  } catch {
    report('BASE04', 'security', 1, remedy);
  }
}
