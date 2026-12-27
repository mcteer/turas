import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { inventoryForCi } from './ci-setup.ts';
import { previewOrigin, testPreview } from './ci-webkit.ts';
import { fingerprint } from './evidence.ts';

/** Vercel schedules this task after checks and the same-commit deployment.
 * Never accept an alternate origin, a local server or a caller-supplied result. */
export async function runPreview(task: {
  urls: string;
  targets: string;
  projection(): string;
  install(): void;
  launch(origin: string): Promise<void>;
}) {
  const origin = previewOrigin(task.urls, task.targets);
  const projection = task.projection();
  assert.ok(fingerprint(projection));
  task.install();
  await task.launch(origin);
  assert.equal(task.projection(), projection);
  return `TURAS_WEBKIT_V1 passed ${projection}`;
}

if (import.meta.main) {
  let stage = 'deployment';
  try {
    assert.equal(process.versions.node, '24.24.0');
    assert.equal(process.argv.length, 2);
    const result = await runPreview({
      urls: process.env.VERCEL_DEPLOYMENT_URLS ?? '',
      targets: process.env.VERCEL_DEPLOYMENT_TARGETS ?? '',
      projection: () => inventoryForCi(process.cwd()).projection,
      install() {
        stage = 'prerequisites';
        const setup = spawnSync('/bin/bash', ['-p', 'scripts/baseline/ci-dependencies.sh'], {
          stdio: 'ignore',
          timeout: 240000,
          killSignal: 'SIGKILL',
        });
        assert.equal(setup.status, 0);
      },
      async launch(origin) {
        stage = 'WebKit';
        await testPreview(origin);
      },
    });
    console.log(result);
  } catch {
    console.error(`Preview check failed: ${stage}`);
    process.exitCode = stage === 'WebKit' ? 1 : 2;
  }
}
