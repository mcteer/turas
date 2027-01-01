import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

// Compare the runtime pins with the shipped bytes, not a second copy of the pin.
const lock = createHash('sha256')
  .update(readFileSync(new URL('../../../package-lock.json', import.meta.url)))
  .digest('hex');
function pair(file: (name:string)=>string) {
  for (const name of ['package.json','package-lock.json'])
    writeFileSync(file(name), readFileSync(new URL('../../../'+name, import.meta.url)));
}
// Run real digest checks on both dependency files, including on macOS.
const checksum = `if [[ -x /usr/bin/sha256sum ]]; then /usr/bin/sha256sum "$@"; else /usr/bin/shasum -a 256 "$@"; fi`;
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
  pair(file);
  writeFileSync(file('os-release'), 'ID="amzn"\nVERSION_ID="2023"\n');
  mkdirSync(parent);
  const setup = String.raw`
uname(){ echo x86_64; }
sha256sum(){
  if [[ $1 != -c ]]; then ${checksum}; return; fi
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
  const setup = readFileSync(f.file('setup'), 'utf8');
  writeFileSync(f.file('setup'), setup.replace(lock, '*'));
  assert.equal(f.run(), 2);
  assert.equal(f.calls(), '');
  writeFileSync(f.file('setup'), setup.replace(lock, lock.slice(1)));
  assert.equal(f.run(), 2);
  assert.equal(f.calls(), '');
  writeFileSync(f.file('setup'), setup);
  for (const key of [
    'BASH_ENV',
    'ENV',
    'NODE_OPTIONS',
    'NODE_PATH',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'LD_AUDIT',
  ]) {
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
    'package.json',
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

// No network or package manager is invoked. Record only the clean installer argv.
function installer(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'webkit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name: string) => join(root, name);
  const source = readFileSync(
    new URL('../../../scripts/baseline/ci-dependencies.sh', import.meta.url),
    'utf8',
  );
  assert.equal(spawnSync('/bin/bash', ['-n'], { input: source, env: {} }).status, 0);
  assert.ok(source.includes(lock));
  pair(file);
  writeFileSync(file('calls'), '');
  writeFileSync(
    file('setup'),
    `sha256sum(){ [[ ! -e bad-lock ]] || return 1; ${checksum}; }
  timeout(){
    [[ $1 == -k && $2 == 5 && $3 =~ ^[1-9][0-9]*$ && $4 == /usr/bin/env && $5 == -i ]] || return 90
    shift 5
    echo "$*" >>calls
    echo private-marker >&2
    case "$*" in
      *' .tools/bin/node -e '*) [[ ! -e bad-tool ]] ;;
      *' .tools/bin/node node_modules/playwright/cli.js install-deps --dry-run webkit') [[ -e ready ]] ;;
      *' .tools/bin/node node_modules/playwright/cli.js install-deps webkit')
        if [[ -e timeout ]]; then return 124; fi
        if [[ -e transient && ! -e retried ]]; then touch retried; echo 'Could not connect'; return 1; fi
        [[ ! -e missing ]] ;;
      *' .tools/bin/node node_modules/playwright/cli.js install webkit') echo 'certificate cache updated' >&2; [[ ! -e failed ]] ;;
      *) return 99 ;;
    esac
  }
  ${source.replace('exec timeout ', 'timeout ')}`,
  );
  function run(args: string[] = [], env: Record<string, string> = {}) {
    const r = spawnSync('/bin/bash', ['-p', 'setup', ...args], {
      cwd: root,
      env: { HOME: root, PRIVATE_VALUE: 'private-marker', ...env },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(r.error);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /private-marker/);
    return r.status;
  }
  return { file, run, calls: () => readFileSync(file('calls'), 'utf8') };
}

test('the separate WebKit installer uses the reviewed CLI without forwarding credentials', (t) => {
  const f = installer(t);
  assert.equal(f.run([], { HOME: 'ambient-home', XDG_CACHE_HOME: 'ambient-cache' }), 0);
  assert.doesNotMatch(f.calls(), /ambient-home|ambient-cache/);
  assert.match(f.calls(), /PLAYWRIGHT_BROWSERS_PATH=0 /);
  mkdirSync(f.file('node_modules/playwright-core/.local-browsers'), { recursive: true });
  assert.notEqual(f.run(), 0);
  assert.match(
    f.calls(),
    /install-deps --dry-run webkit[\s\S]*install-deps webkit[\s\S]*install webkit/,
  );
  assert.doesNotMatch(f.calls(), /private-marker|npm ci|bubblewrap/);
});
test('WebKit rejects tool substitution and unexpected invocation before installation', (t) => {
  const f = installer(t);
  const setup = readFileSync(f.file('setup'), 'utf8');
  writeFileSync(f.file('setup'), setup.replace(lock, '*'));
  assert.equal(f.run(), 2);
  assert.equal(f.calls(), '');
  writeFileSync(f.file('setup'), setup.replace(lock, lock.slice(1)));
  assert.equal(f.run(), 2);
  assert.equal(f.calls(), '');
  writeFileSync(f.file('setup'), setup);
  assert.notEqual(f.run(['--prepare']), 0);
  for (const key of ['NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT'])
    assert.notEqual(f.run([], { [key]: 'private-marker' }), 0);
  assert.notEqual(f.run([], { PLAYWRIGHT_BROWSERS_PATH: 'override' }), 0);
  for (const name of ['bad-lock', 'bad-tool']) {
    writeFileSync(f.file(name), '');
    assert.notEqual(f.run(), 0);
    rmSync(f.file(name));
  }
  assert.doesNotMatch(f.calls(), /cli.js install/);
});
test('preinstalled system packages skip apt but not the pinned browser', (t) => {
  const f = installer(t);
  writeFileSync(f.file('ready'), '');
  assert.equal(f.run(), 0);
  assert.doesNotMatch(f.calls(), /install-deps webkit/);
  assert.match(f.calls(), /install webkit/);
});
test('missing system dependencies stop before browser download', (t) => {
  const f = installer(t);
  writeFileSync(f.file('missing'), '');
  assert.equal(f.run(), 31);
  assert.doesNotMatch(f.calls(), /install webkit/);
});
test('system dependency recovery is bounded and cannot mask a timeout', (t) => {
  const ok = installer(t);
  writeFileSync(ok.file('transient'), '');
  assert.equal(ok.run(), 0);
  assert.equal(ok.calls().match(/install-deps webkit/g)?.length, 2);
  assert.match(ok.calls(), /install webkit/);
  const stuck = installer(t);
  writeFileSync(stuck.file('timeout'), '');
  assert.equal(stuck.run(), 41);
  assert.equal(stuck.calls().match(/install-deps webkit/g)?.length, 2);
  assert.doesNotMatch(stuck.calls(), /install webkit/);
});
test('WebKit installation failures do not pass', (t) => {
  const f = installer(t);
  writeFileSync(f.file('failed'), '');
  assert.equal(f.run(), 34);
  assert.match(
    f.calls(),
    /install-deps --dry-run webkit[\s\S]*install-deps webkit[\s\S]*install webkit/,
  );
});

test('native WebKit requires ordered checks and the automatic Preview', () => {
  const load = (file: string) =>
    JSON.parse(readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8'));
  const { scripts } = load('package.json');
  assert.equal(scripts['ci:checks'], '.tools/bin/node scripts/baseline/ci-request.ts');
  assert.equal(scripts['ci:webkit'], '.tools/bin/node scripts/baseline/ci-browser.ts');
  assert.equal(scripts['ci:deepsec'], 'node scripts/baseline/ci-deepsec.ts');
  assert.equal(scripts['ci:prompt'], 'node scripts/baseline/ci-prompt.ts');
  for (const task of ['ci:checks', 'ci:deepsec', 'ci:prompt', 'ci:webkit']) {
    assert.equal(scripts[`pre${task}`], undefined);
    assert.equal(scripts[`post${task}`], undefined);
  }
  assert.deepEqual(load('turbo.json'), {
    $schema: './node_modules/turbo/schema.json',
    remoteCache: { enabled: false },
    tasks: {
      deployment: { passThroughEnv: ['!VERCEL_OIDC_TOKEN'] },
      'ci:deepsec': {
        cache: false,
        dependsOn: ['ci:checks'],
        tags: ['ci', 'ci:os:ubuntu', 'ci:oidc:none'],
        passThroughEnv: ['AI_GATEWAY_API_KEY', '!VERCEL_OIDC_TOKEN'],
      },
      'ci:prompt': {
        cache: false,
        dependsOn: ['ci:checks', 'ci:deepsec'],
        passThroughEnv: ['!VERCEL_OIDC_TOKEN'],
        tags: ['ci', 'ci:os:ubuntu', 'ci:oidc:none'],
      },
      'ci:webkit': {
        cache: false,
        dependsOn: ['ci:checks', 'ci:deepsec', 'ci:prompt', '//#deployment'],
        tags: ['ci', 'ci:os:ubuntu', 'ci:oidc:deployments', 'ci:oidc:token'],
        passThroughEnv: ['VERCEL_DEPLOYMENT_URLS', 'VERCEL_DEPLOYMENT_TARGETS'],
      },
      'ci:checks': {
        cache: false,
        tags: ['ci', 'ci:os:ubuntu', 'ci:oidc:none'],
        passThroughEnv: ['!VERCEL_OIDC_TOKEN'],
      },
    },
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

test('installer refuses altered manifest bytes or a linked dependency file', (t) => {
 for(const name of ['package.json','package-lock.json']){
  for(const linked of [true,false]){
   const f=installer(t);
   const path=f.file(name);
   const bytes=readFileSync(path);
   if(linked){
    writeFileSync(f.file('copy'),bytes);
    rmSync(path);
    symlinkSync(f.file('copy'),path);
   }else writeFileSync(path,Buffer.concat([bytes, Buffer.from(' ')]));
   assert.notEqual(f.run(),0);
   assert.equal(f.calls(),'');
  }
 }
});
