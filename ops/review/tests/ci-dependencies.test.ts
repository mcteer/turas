import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';

const lock = '4d6c3a2c887d9d52dbb4eb7b439ebf9719cf40d9adb304fca871c0e5031bdf56';
// Exercise the reviewed scripts in an empty disposable checkout. All Linux package,
// download and platform operations are synthetic; no real install or network fallback.
function bootstrap(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'native-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path: string) => join(root, path);
  chmodSync(root, 0o1700);
  const parent = file('other');
  const source = readFileSync(
    new URL(`../../../scripts/baseline/ci-bootstrap.sh`, import.meta.url),
    'utf8',
  );
  const syntax = spawnSync('/bin/bash', ['-n'], { input: source, env: {} });
  assert.equal(syntax.status, 0);
  assert.ok(source.includes(lock));
  writeFileSync(file('package-lock.json'), 'lock');
  writeFileSync(file('package.json'), '{}');
  writeFileSync(file('os-release'), 'ID="amzn"\nVERSION_ID="2023"\n');
  mkdirSync(parent);
  const setup = String.raw`
uname(){ echo x86_64; }
sha256sum(){
  echo private-marker; echo private-marker >&2
  read -r pin path
  echo "$pin $path" >>calls
  case "$path" in
    package-lock.json) [[ $(<package-lock.json) == lock ]] ;;
    .tools/node.tar.xz) [[ ! -e bad-archive ]] ;;
    node_modules/@turbo/linux-64/bin/turbo) [[ ! -e bad-turbo ]] ;;
    *) return 1 ;;
  esac
}
timeout(){
  [[ $1 == -k && $2 == 5 && $3 =~ ^[1-9][0-9]*$ && $4 == /usr/bin/env && $5 == -i ]] || return 90
  shift 5
  echo "$*" >>calls
  case "$*" in
    curl\ *) touch .tools/node.tar.xz ;;
    tar\ *) mkdir .tools/bin; touch .tools/bin/node; chmod 700 .tools/bin/node ;;
    '.tools/bin/node --version') echo v24.24.0 ;;
    '.tools/bin/node .tools/bin/npm --version') echo 11.21.3 ;;
    '.tools/bin/node .tools/bin/npm ci '*) mkdir -p .cache-npm node_modules; touch .cache-npm/frozen ;;
    '.tools/bin/node node_modules/turbo/bin/turbo --version') echo 2.11.17 ;;
    *) return 99 ;;
  esac
}
`;
  writeFileSync(file('calls'), '');
  writeFileSync(file('setup'), setup + source.replaceAll('/etc/os-release', 'os-release'));
  function run(env: Record<string, string> = {}) {
    const result = spawnSync('/bin/bash', ['-p', 'setup'], {
      cwd: root,
      env,
      timeout: 5000,
      encoding: 'utf8',
    });
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private-marker/);
    return result.status;
  }
  return { file, parent, run, calls: () => readFileSync(file('calls'), 'utf8') };
}

test('bootstrap fixes tool lookup and rejects inherited overrides before preparation', (t) => {
  const f = bootstrap(t);
  for (const key of ['BASH_ENV', 'ENV', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD']) {
    assert.equal(f.run({ [key]: '' }), 2, key);
    assert.equal(f.calls(), '');
  }
  assert.equal(f.run({ PATH: f.parent }), 0);
});

test('Amazon Linux retains a frozen npm cache and checked local Turbo without installing browsers', (t) => {
  const f = bootstrap(t);
  mkdirSync(f.file('.cache-npm'));
  writeFileSync(f.file('.cache-npm/reusable'), 'warm');
  assert.equal(f.run(), 0);
  assert.equal(readFileSync(f.file('.cache-npm/reusable'), 'utf8'), 'warm');
  assert.ok(existsSync(f.file('node_modules')) && existsSync(f.file('.cache-npm/frozen')));
  assert.match(
    f.calls(),
    /e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 \.tools\/node.tar.xz/,
  );
  assert.match(
    f.calls(),
    /npm ci .*--cache .cache-npm .*--ignore-scripts .*--no-audit .*--no-fund/,
  );
  assert.match(
    f.calls(),
    /4b8e2e368429c536cf6f709e1a05ea83e5d8323994c7681a93dde55a3a89655c node_modules\/@turbo/,
  );
  assert.doesNotMatch(f.calls(), /playwright|apt-get/);
});

test('pin drift or substituted setup paths prevent bootstrap', (t) => {
  for (const failure of [
    'package-lock.json',
    'bad-archive',
    'bad-turbo',
    '.npmrc',
    '.tools',
    '.cache-npm',
  ]) {
    const f = bootstrap(t);
    if (failure === '.tools' || failure === '.cache-npm') symlinkSync(f.parent, f.file(failure));
    else writeFileSync(f.file(failure), 'invalid');
    assert.notEqual(f.run(), 0, failure);
    assert.doesNotMatch(f.calls(), /turbo --version/);
    if (failure !== 'bad-turbo') assert.doesNotMatch(f.calls(), /npm ci/);
  }
});

// Only local stubs may run. Rewrite all absolute guest destinations before
// evaluation and never start an installer, sudo, provider or network client.
function guest(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'managed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name: string) => join(root, name);
  const source = readFileSync(
    new URL('../../../scripts/baseline/ci-dependencies.sh', import.meta.url),
    'utf8',
  );
  assert.equal(spawnSync('/bin/bash', ['-n'], { input: source, env: {} }).status, 0);
  assert.ok(source.includes(lock));
  assert.ok(source.includes('33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f'));
  for (const dir of ['run', 'export', 'etc']) mkdirSync(file(dir));
  for (const name of ['package-lock.json', 'package.json'])
    writeFileSync(file(`export/${name}`), '{}');
  writeFileSync(file('etc/os-release'), 'ID=ubuntu\nVERSION_ID="26.04"\n');
  writeFileSync(file('calls'), '');
  const setup = `
testroot=${JSON.stringify(root)}
uname(){ echo x86_64; }
id(){ echo 0; }
command(){
  [[ $* == '-v npm' ]] || return 99
  if [[ -e "$testroot/bad-npm" ]]; then echo /tmp/npm; else echo /usr/bin/npm; fi
}
sha256sum(){ read -r pin path; echo "$path" >>"$testroot/calls"; [[ ! -e "$testroot/drift" ]]; }
sed(){ echo sources >>"$testroot/calls"; }
dpkg(){ :; }
timeout(){
  [[ $1 == -k && $2 == 5 && $3 =~ ^[1-9][0-9]*$ && $4 == /usr/bin/env && $5 == -i ]] || return 99
  shift 5
  echo "$*" >>"$testroot/calls"
  echo private-marker >&2
  case "$*" in
    *' --version')
      case "$*" in
        *'bin/npm --version') echo 11.21.3 ;;
        *'/node --version') echo v24.24.0 ;;
        *'bin/turbo --version') echo 2.11.17 ;;
        *'playwright/cli.js --version') echo 'Version 1.66.1' ;;
        *) return 98 ;;
      esac ;;
    *' --admit '*) [[ ! -e "$testroot/substitution" ]] ;;
    *'apt-get '*update) [[ ! -e "$testroot/index-error" ]] ;;
    *'apt-get install '*) [[ ! -e "$testroot/install-error" ]] ;;
    *'bin/npm ci '*)
      if [[ -e "$testroot/interrupt" ]]; then kill -TERM "$$"; return 143; fi
      mkdir node_modules; [[ ! -e "$testroot/npm-error" ]] ;;
    *' install --with-deps webkit') [[ ! -e "$testroot/browser-error" ]] ;;
    *' --seal '*) [[ ! -e "$testroot/seal-error" ]] ;;
    *) return 97 ;;
  esac
}
`;
  writeFileSync(
    file('setup'),
    setup +
      source
        .replaceAll('/opt/turas-guest', file('guest'))
        .replaceAll('/opt/turas', file('export'))
        .replaceAll('/run/', file('run/'))
        .replaceAll('/etc/', file('etc/'))
        .replaceAll('/usr/local/bin/node', file('node')),
  );
  writeFileSync(
    file('node'),
    `#!/bin/bash
[[ $1 == scripts/baseline/ci-setup.ts && $2 == --verify && $# == 5 && $5 == /usr/bin/npm && -z $NODE_OPTIONS ]] || exit 97
echo verified >>${JSON.stringify(file('calls'))}
echo TURAS_CI_V2
exit 17`,
    { mode: 0o700 },
  );
  const pins = ['a'.repeat(64), 'b'.repeat(64)];
  function run(mode: string, args = pins, env: Record<string, string> = {}) {
    const result = spawnSync('/bin/bash', [file('setup'), mode, ...args], {
      cwd: file('export'),
      env,
      timeout: 5000,
      encoding: 'utf8',
    });
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, result.status === 17 ? 'TURAS_CI_V2\n' : '');
    assert.equal(result.stderr, '');
    return result.status;
  }
  return { file, run, calls: () => readFileSync(file('calls'), 'utf8') };
}

test('controlled preparation is silent and once-only; verification cannot install or repeat', (t) => {
  const f = guest(t);
  assert.equal(f.run('--prepare'), 0, f.calls());
  const prepared = f.calls();
  assert.match(
    prepared,
    /PATH=\/usr\/local\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin HOME=\/root apt-get/,
  );
  assert.match(prepared, /apt-get install -y --no-install-recommends bubblewrap iproute2 tini/);
  assert.match(prepared, /npm ci .*--include=dev .*--ignore-scripts .*--no-audit .*--no-fund/);
  assert.match(prepared, /install --with-deps webkit/);
  assert.doesNotMatch(prepared, /verified|next build/);
  assert.notEqual(f.run('--prepare'), 0);
  assert.equal(f.run('--verify'), 17, f.calls());
  assert.notEqual(f.run('--verify'), 17);
  const later = f.calls().slice(prepared.length);
  assert.equal(later.match(/verified/g)?.length, 1);
  assert.doesNotMatch(later, /npm ci|apt-get|install --with-deps/);
});

test('guest setup cancellation, substitution and failed installs cannot unlock verification', (t) => {
  for (const failure of [
    'interrupt',
    'substitution',
    'index-error',
    'bad-npm',
    'install-error',
    'npm-error',
    'browser-error',
    'seal-error',
    'drift',
  ]) {
    const f = guest(t);
    writeFileSync(f.file(failure), '');
    assert.notEqual(f.run('--prepare'), 0, failure);
    rmSync(f.file(failure));
    assert.notEqual(f.run('--verify'), 17, failure);
    assert.doesNotMatch(f.calls(), /verified/);
    if (['substitution', 'drift', 'bad-npm'].includes(failure))
      assert.doesNotMatch(f.calls(), /apt-get|npm ci/);
  }
});

test('guest rejects ambiguous arguments, unprepared verification and existing staging', (t) => {
  const f = guest(t);
  for (const args of [[], ['bad', 'pins'], ['a'.repeat(64), 'b'.repeat(64), 'extra']])
    assert.notEqual(f.run('--prepare', args), 0);
  assert.notEqual(f.run('--supervise'), 0);
  assert.notEqual(f.run('--prepare', undefined, { NODE_OPTIONS: 'private-marker' }), 0);
  assert.notEqual(f.run('--verify'), 17);
  symlinkSync(f.file('export'), f.file('guest'));
  assert.notEqual(f.run('--prepare'), 0);
  assert.doesNotMatch(f.calls(), /verified|apt-get|npm ci/);
});

test('only the reviewed Ubuntu checks task is selected; no review, deployment or credentials', () => {
  const load = (file: string) =>
    JSON.parse(readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8'));
  const { scripts } = load('package.json');
  assert.equal(scripts['ci:checks'], '.tools/bin/node scripts/baseline/ci-request.ts');
  for (const hook of ['preci:checks', 'postci:checks']) assert.equal(scripts[hook], undefined);
  assert.deepEqual(load('turbo.json'), {
    $schema: './node_modules/turbo/schema.json',
    tasks: { 'ci:checks': { cache: false, tags: ['ci', 'ci:os:ubuntu', 'ci:oidc:none'] } },
  });
  assert.deepEqual(load('vercel.json'), {
    ci: {
      bootstrapping: {
        installCommand: '/bin/bash -p scripts/baseline/ci-bootstrap.sh',
        installEnv: {},
      },
    },
  });
});
