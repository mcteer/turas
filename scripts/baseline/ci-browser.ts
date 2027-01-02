import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { invoke } from './check.ts';
import { sourceForCi } from './ci-changes.ts';
import { checkInstall, inventoryForCi, stageApplication, stageVerifiedNpm } from './ci-setup.ts';
import { previewOrigin, productionOrigin, testPreview } from './ci-webkit.ts';
import { digest, fingerprint } from './evidence.ts';
import { sourceEntries } from './prepare.ts';

/** Vercel schedules this task after checks and the same-commit deployment.
 * Never accept an alternate origin, a local server or a caller-supplied result. */
export async function runPreview(task: {
  urls: string;
  targets: string;
  projection(): string;
  install(): void;
  launch(origin: string): Promise<void>;
  signedIn(): Promise<void>;
}) {
  const origin = previewOrigin(task.urls, task.targets);
  const projection = task.projection();
  assert.ok(fingerprint(projection));
  task.install();
  await task.launch(origin);
  await task.signedIn();
  assert.equal(task.projection(), projection);
  return `TURAS_WEBKIT_V1 passed ${projection}`;
}

/** A protected main push has a Production dependency, so Preview WebKit is inapplicable.
 * The caller must first independently prove HEAD equals the fetched protected main. */
export function mainDeploymentResult(urls: string, targets: string, projection: string) {
  productionOrigin(urls, targets);
  assert.ok(fingerprint(projection));
  return `TURAS_WEBKIT_V1 not-applicable-main ${projection}`;
}

if (import.meta.main) {
  const identity = process.env.VERCEL_OIDC_TOKEN;
  delete process.env.VERCEL_OIDC_TOKEN;
  let stage = 'deployment';
  try {
    assert.equal(process.versions.node, '24.24.0');
    assert.equal(process.argv.length, 2);
    const urls = process.env.VERCEL_DEPLOYMENT_URLS ?? '';
    const targets = process.env.VERCEL_DEPLOYMENT_TARGETS ?? '';
    const inventory = inventoryForCi(process.cwd());
    const { onProtectedMain } = sourceForCi(process.cwd(), inventory.application);
    if (onProtectedMain) {
      console.log(mainDeploymentResult(urls, targets, inventory.projection));
    } else
      console.log(
        await runPreview({
          urls,
          targets,
          projection: () => inventoryForCi(process.cwd()).projection,
          install() {
            stage = 'prerequisites';
            const setup = spawnSync('/bin/bash', ['-p', 'scripts/baseline/ci-dependencies.sh'], {
              stdio: 'ignore',
              // Allow the bounded package retry, browser download and kill grace periods.
              timeout: 1100000,
              killSignal: 'SIGKILL',
            });
            const failures: Record<number, string> = {
              31: 'system packages',
              32: 'browser download',
              34: 'certificate',
              35: 'network timeout',
              36: 'package unavailable',
              37: 'network denied',
              41: 'system package timeout',
              42: 'browser download timeout',
            };
            if (setup.status !== 0) stage = failures[setup.status ?? -1] ?? stage;
            assert.equal(setup.status, 0);
          },
          async signedIn() {
            // The PR never receives a deployed account or an evaluation key.
            // Build the admitted tree separately and discard the whole checkout.
            const root = process.cwd();
            const temp = mkdtempSync(join(tmpdir(), 'signed-in-'));
            const app = join(temp, 'app');
            try {
              stage = 'WebKit staging';
              stageApplication(root, app, inventory);
              await checkInstall(app, root, inventory.input, stageVerifiedNpm(root, temp));
              stage = 'WebKit build';
              const build = await invoke(
                app,
                ['node_modules/next/dist/bin/next', 'build'],
                120000,
                'clean-browser',
              );
              assert.equal(build.code, 0);
              assert.equal(digest(sourceEntries(app, true)), inventory.input);
              stage = 'WebKit signed-in';
              const smoke = await invoke(
                app,
                ['scripts/baseline/smoke.ts'],
                120000,
                'clean-browser',
              );
              // Only forward a known phase. Browser logs can contain credentials.
              const phase = smoke.output
                .split('\n')
                .filter((line) => line.startsWith('browser step '))
                .at(-1)
                ?.slice(13);
              if (
                phase &&
                [
                  'preflight',
                  'executable',
                  'assets',
                  'worker',
                  'startup',
                  'connection',
                  'expired',
                  'launch',
                  'context',
                  'anonymous sign-in',
                  'excluded routes',
                  'login',
                  'navigation',
                  'document',
                  'research startup',
                  'research launch',
                  'form',
                  'composer',
                  'submit',
                  'answer',
                  'profiles',
                  'mobile',
                  'back',
                  'account',
                  'history',
                  'saved conversation',
                  'source review',
                ].includes(phase)
              )
                stage += ' ' + phase;
              assert.equal(smoke.code, 0);
              stage = 'WebKit smoke receipt';
              const receipt = JSON.parse(smoke.output.trim().split('\n').at(-1) ?? '');
              assert.equal(receipt.command, 'smoke');
              assert.equal(receipt.status, 'pass');
              assert.equal(digest(sourceEntries(app, true)), inventory.input);
            } finally {
              rmSync(temp, { recursive: true, force: true });
            }
          },
          async launch(origin) {
            stage = 'WebKit';
            // Match the installer before assertHomePage imports Playwright.
            process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
            await testPreview(
              origin,
              (detail) => {
                stage = `WebKit ${detail}`;
              },
              identity,
            );
          },
        }),
      );
  } catch {
    console.error(`Deployment check failed: ${stage}`);
    process.exitCode = stage.startsWith('WebKit') ? 1 : 2;
  }
}
