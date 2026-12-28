import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedCheckError, runHostedCheck } from './check.ts';
import { checkInstall, inventoryForCi, stageApplication, stageVerifiedNpm } from './ci-setup.ts';
import { checkedResults, tools, verifyFailure } from './ci-summary.ts';
import { fingerprint } from './evidence.ts';

type Inventory = Pick<ReturnType<typeof inventoryForCi>, 'projection' | 'controls' | 'suites'>;
/** Publish only a closed, bounded record, never a child stream or diagnostic. */
export function nativeLine(result: unknown, { projection, controls, suites }: Inventory) {
  assert.ok(fingerprint(projection) && fingerprint(controls));
  const identity = { version: 3, projection, controls, tools };
  const failed = result !== null && typeof result === 'object' && Object.hasOwn(result, 'status');
  const summary = failed
    ? { ...identity, failure: result }
    : { ...identity, ...checkedResults(result, suites) };
  if (failed) verifyFailure(summary, identity);
  const line = `TURAS_CI_V3 ${JSON.stringify(summary)}`;
  assert.ok(Buffer.byteLength(line) < 65536);
  return line;
}

async function requestChecks(root: string) {
  const before = inventoryForCi(root);
  const temp = mkdtempSync(join(tmpdir(), 'native-checks-'));
  const app = join(temp, 'app');
  let result:
    | Awaited<ReturnType<typeof runHostedCheck>>
    | Pick<HostedCheckError, 'step' | 'status' | 'exit'>;
  try {
    assert.equal(process.versions.node, tools.node);
    stageApplication(root, app, before);
    const npm = stageVerifiedNpm(root, temp);
    await checkInstall(app, root, before.input, npm);
    result = await runHostedCheck(app);
  } catch (error) {
    const { step, status, exit } =
      error instanceof HostedCheckError ? error : new HostedCheckError('input', 2, null);
    result = { step, status, exit };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  assert.deepEqual(inventoryForCi(root), before);
  console.log(nativeLine(result, before));
  return 'status' in result ? result.status : 0;
}
if (import.meta.main) {
  try {
    process.exitCode = await requestChecks(process.cwd());
  } catch {
    process.exitCode = 2;
  }
}
