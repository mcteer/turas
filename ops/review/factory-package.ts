import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { copyPath, revision } from './factory-trial.ts';

// Run from the verified release checkout. Export only committed operator
// sources, never the application's environment or an unreviewed PR checkout.
const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 });
const base = revision.parse(process.argv[2]);
if (['HEAD', 'refs/remotes/origin/main'].some((ref) => git('rev-parse', ref).trim() !== base))
  throw Error('Expected the verified release');
const read = (path: string) => git('show', `${base}:${path}`);
const source = {
  base,
  expires: Date.now() + 86400000,
  copy: read(copyPath),
  report: read('scripts/baseline/deployment-report.ts'),
};
const dest = mkdtempSync(resolve('.git', 'delivery-'));
mkdirSync(`${dest}/workflows`, { mode: 0o700 });
for (const file of [
  'package.json',
  'package-lock.json',
  'factory-trial.ts',
  'factory.ts',
  'factory-status.ts',
  'factory-runtime.ts',
  'records.ts',
  'gateway.ts',
  'workflows/delivery.ts',
]) {
  let body = read(`ops/review/${file}`);
  if (file === 'workflows/delivery.ts') {
    const marker = "'__QUALIFIED_SOURCE__'";
    if (body.split(marker).length !== 2) throw Error('Missing source binding');
    body = body.replace(marker, () => JSON.stringify(JSON.stringify(source)));
  }
  writeFileSync(`${dest}/${file}`, body, { mode: 0o600, flag: 'wx' });
}
console.log(dest);
