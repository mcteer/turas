import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { invoke } from '../../scripts/baseline/check.ts';
import { emptyEnvironment } from '../../scripts/baseline/command.ts';

test('preparation timeout stops the shell and its stdout-holding child', async () => {
  // A surviving descendant would keep the pipe open and emit the second line.
  const script = `"$1" -e 'console.log("ready"); setTimeout(() => console.log("survived"), 3000)' & wait`;
  const result = await invoke(
    process.cwd(),
    ['-c', script, 'prep', process.execPath],
    1000,
    '/bin/bash',
  );
  assert.deepEqual(result, { code: null, output: 'ready\n' });
});

const check = new URL('../../scripts/baseline/check.ts', import.meta.url).href;
const order = ['lint', 'typecheck', 'test', 'security'];
const marker = 'PRIVATE_CHILD_DIAGNOSTIC';
const security = 'scripts/baseline/security.ts';
const smoke = 'scripts/baseline/smoke.ts';
const lint = 'node_modules/@biomejs/biome/bin/biome';
const noisy = `console.log('TURAS_CI_V3 ${marker}'); console.error('${marker}');`;

// The tools are inert fixtures, but the subprocesses, Node reporter, manifest
// checks are real. Never run the checkout's own tests recursively.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ci-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(path: string, source: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  const { scripts } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  write('package.json', JSON.stringify({ type: 'module', scripts }));
  for (const file of ['package-lock.json', 'tsconfig.json', 'biome.json', 'next.config.ts'])
    write(file, '{}');
  write(lint, noisy);
  write('node_modules/typescript/bin/tsc', noisy);
  write(security, `${noisy} console.log(JSON.stringify({command:'security',status:'pass'}));`);
  const ids = ['contract', 'unit'].flatMap((group) =>
    readdirSync(new URL(`../${group}/`, import.meta.url))
      .filter((file) => file.endsWith('.test.ts'))
      .map((file) => `tests/${group}/${file}`),
  );
  const suites = ids.sort().map((id, index) => {
    const passed = 40 + index;
    write(
      id,
      `import test from 'node:test'; ${noisy}
       for(let i=0;i<${passed};i++) test('case '+i,()=>{});`,
    );
    return { id, passed, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  });
  function run() {
    // Start outside the enclosing test runner's NODE_TEST_CONTEXT, with no
    // inherited configuration. Any unexpected stdout/stderr is a test failure.
    const script = `import * as checks from ${JSON.stringify(check)};
      try { console.log(JSON.stringify(await checks.runHostedCheck(process.cwd()))); }
      catch (error) {
        if (!checks.HostedCheckError || !(error instanceof checks.HostedCheckError)) throw error;
        const {step, status, exit} = error;
        console.log(JSON.stringify({step, status, exit, leaked: String(error).includes('${marker}') ||
          JSON.stringify(error).includes('${marker}') || error.cause !== undefined}));
      }`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      encoding: 'utf8',
      env: Object.assign(emptyEnvironment(), { PRIVATE_TEST_VALUE: 'not-for-tools' }),
      timeout: 30000,
      maxBuffer: 65536,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    assert.doesNotMatch(child.stdout, /TURAS_CI_V3|PRIVATE_CHILD_DIAGNOSTIC/);
    return JSON.parse(child.stdout);
  }
  return { root, write, scripts, run, suites };
}

test('hosted checks report only ordered native exits, exact suite counts', (t) => {
  const { run, suites } = fixture(t);
  assert.deepEqual(run(), {
    steps: order.map((name) => ({ name, exit: 0 })),
    suites,
  });
});

test('native checks neither build nor run smoke, even with stale output', (t) => {
  const { write, run, root, suites } = fixture(t);
  write(smoke, 'process.exit(42)');
  write('node_modules/next/dist/bin/next', 'process.exit(42)');
  write('.next/BUILD_ID', 'stale');
  assert.deepEqual(run().suites, suites);
  assert.equal(readFileSync(join(root, '.next/BUILD_ID'), 'utf8'), 'stale');
});

test('hosted failures preserve the native exit and distinguish unavailable setup without logs', (t) => {
  const { run, write, scripts } = fixture(t);
  write(lint, `${noisy} process.exit(7);`);
  assert.deepEqual(run(), { step: 'lint', status: 1, exit: 7, leaked: false });
  write(lint, `${noisy} process.exit(2);`);
  assert.deepEqual(run(), { step: 'lint', status: 1, exit: 2, leaked: false });
  write(lint, noisy);
  write('node_modules/typescript/bin/tsc', 'process.exit(2);');
  assert.deepEqual(run(), { step: 'typecheck', status: 1, exit: 2, leaked: false });
  write('package.json', JSON.stringify({ scripts: { ...scripts, lint: 'other' } }));
  assert.deepEqual(run(), { step: 'lint', status: 2, exit: null, leaked: false });
});

test('a skipped assertion cannot pass on a zero test exit or permit a build', (t) => {
  const { root, run, write } = fixture(t);
  write('tests/unit/skipped.test.ts', `import test from 'node:test';test.skip('skip',()=>{});`);
  assert.deepEqual(run(), { step: 'test', status: 1, exit: 0, leaked: false });
  assert.equal(existsSync(join(root, '.next/BUILD_ID')), false);
});

test('a malformed security report never reaches build or escapes through the typed error', (t) => {
  const { root, run, write } = fixture(t);
  write(security, noisy);
  assert.deepEqual(run(), { step: 'security', status: 1, exit: 0, leaked: false });
  assert.equal(existsSync(join(root, '.next/BUILD_ID')), false);
});

test('all four native tools start concurrently with no inherited settings', (t) => {
  const { write, run, suites } = fixture(t);
  const barrier = `const fs = require('node:fs');
    if (process.env.PRIVATE_TEST_VALUE) process.exit(8);
    fs.writeFileSync('node_modules/'+process.argv[1].split('/').pop()+'.started','');
    const until=Date.now()+5000;
    while(fs.readdirSync('node_modules').filter(n=>n.endsWith('.started')).length!==4){
      if(Date.now()>until)process.exit(9);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    }`;
  write(lint, barrier);
  write('node_modules/typescript/bin/tsc', barrier);
  const moduleBarrier = barrier.replace(
    "const fs = require('node:fs');",
    "import fs from 'node:fs';",
  );
  write(
    security,
    `${moduleBarrier} console.log(JSON.stringify({command:'security',status:'pass'}))`,
  );
  write(
    suites[0].id,
    `${moduleBarrier} import test from 'node:test';for(let i=0;i<40;i++)test('case '+i,()=>{});`,
  );
  assert.deepEqual(run().suites, suites);
});
