import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';

const lock = '4d6c3a2c887d9d52dbb4eb7b439ebf9719cf40d9adb304fca871c0e5031bdf56';
const tree = '04513fb76c63505e5eed785b98f369d9131df5846397e0d3f68b77f9ed4f9ad1';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const webkit = 'webkit-2413/pw_run.sh';
const ffmpeg = 'ffmpeg-1013/ffmpeg-linux';
const link = 'webkit-2413/lib.so';
const fixtureDigest = sha(
  JSON.stringify([
    [ffmpeg, 'file', sha('media')],
    [link, 'link', sha('pw_run.sh')],
    [webkit, 'file', sha('browser')],
  ]),
);

// Exercise the reviewed scripts in an empty disposable checkout. All Linux package,
// download and platform operations are synthetic; no real install or network fallback.
function fixture(t: TestContext, script: 'bootstrap' | 'dependencies') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'native-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path: string) => join(root, path);
  chmodSync(root, 0o1700);
  const parent = file('turas-check-Ab12cD'),
    target = join(parent, 'browser');
  const cache = file('ms-playwright');
  const source = readFileSync(
    new URL(`../../../scripts/baseline/ci-${script}.sh`, import.meta.url),
    'utf8',
  );
  const syntax = spawnSync('/bin/bash', ['-n'], { input: source, env: {} });
  assert.equal(syntax.status, 0);
  assert.ok(source.includes(lock));
  writeFileSync(file('package-lock.json'), 'lock');
  writeFileSync(file('package.json'), '{}');
  writeFileSync(
    file('os-release'),
    script === 'bootstrap' ? 'ID="amzn"\nVERSION_ID="2023"\n' : 'ID=ubuntu\nVERSION_ID="24.04"\n',
  );
  mkdirSync(parent, { mode: 0o700 });
  if (script === 'dependencies') {
    assert.ok(source.includes(tree));
    mkdirSync(file('.tools/bin'), { recursive: true });
    mkdirSync(file('node_modules/playwright'), { recursive: true });
    writeFileSync(file('.tools/bin/node'), '', { mode: 0o700 });
    writeFileSync(
      file('node_modules/playwright/index.js'),
      `exports.webkit={executablePath:()=>${JSON.stringify(join(cache, webkit))}};`,
    );
    writeFileSync(file('bwrap'), '', { mode: 0o700 });
    writeFileSync(
      file('tini'),
      `#!/bin/bash
[[ $* == "-s -p SIGTERM -- .tools/bin/node scripts/baseline/ci-setup.ts" ]] || exit 92
[[ -z \${TINI_VERBOSITY+x} && -z \${TINI_KILL_PROCESS_GROUP+x} ]] || exit 93
echo supervised >>calls
echo launcher-output
exit 17`,
      { mode: 0o700 },
    );
  }
  const setup = String.raw`
uname(){ echo x86_64; }
id(){ echo 0; }
stat(){ if [[ $OSTYPE == darwin* ]]; then command stat -f %Lp "$3"; else command stat "$@"; fi; }
dpkg-query(){ echo 'install ok installed'; }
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
  if [[ -f bwrap && $* != *" apt-get "* ]]; then
    [[ $1 == --foreground ]] || return 89
    shift
  fi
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
    '.tools/bin/node node_modules/playwright/cli.js --version') echo 'Version 1.66.1'; if [[ -e version-error ]]; then return 45; fi ;;
    'apt-get update --error-on=any')
      if [[ -e interrupt ]]; then
        trap 'echo cancelled >>calls; exit 143' TERM
        kill -TERM "$$"
        for i in {1..50}; do sleep 0.02; done
        return 99
      fi
      [[ ! -e index-error ]] ;;
    'apt-get install -y --no-install-recommends bubblewrap tini=0.19.0-1') [[ ! -e install-tini-error ]] ;;
    './tini --version') if [[ -e drift ]]; then echo private-marker; else echo 'tini version 0.19.0'; fi ;;
    'setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs ./bwrap --version') echo 'bubblewrap 0.9.0' ;;
    '.tools/bin/node node_modules/playwright/cli.js install-deps --dry-run webkit')
      if [[ -e bad-dry ]]; then echo private-marker; return 1; fi
      if [[ ! -e present ]]; then echo 'Missing system dependencies (1):'; return 1; fi
      echo 'All system dependencies are installed.' ;;
    '.tools/bin/node node_modules/playwright/cli.js install-deps webkit') touch present ;;
    '.tools/bin/node node_modules/playwright/cli.js install webkit')
      mkdir -p ms-playwright/{webkit-2413,ffmpeg-1013,chromium-100}
      printf browser >ms-playwright/${webkit}; printf media >ms-playwright/${ffmpeg}
      chmod 700 ms-playwright/{${webkit},${ffmpeg}}
      ln -s "$(<link)" ms-playwright/${link}
      if [[ -e extra ]]; then touch ms-playwright/webkit-2413/foreign; fi
      if [[ -e empty ]]; then mkdir ms-playwright/webkit-2413/foreign; fi
      if [[ -e wrong-mode ]]; then chmod 600 ms-playwright/${webkit}; fi
      if [[ -e install-error ]]; then return 124; fi
      if [[ -e cancel ]]; then kill -TERM "$$"; fi ;;
    '.tools/bin/node - '*) shift; "$nodeFixture" "$@" ;;
    *) return 99 ;;
  esac
}
nodeFixture=$1; shift
`;
  writeFileSync(file('link'), 'pw_run.sh');
  writeFileSync(file('calls'), '');
  writeFileSync(
    file('setup'),
    setup +
      source
        .replaceAll('/etc/os-release', 'os-release')
        .replaceAll('/usr/bin/bwrap', './bwrap')
        .replaceAll('/usr/bin/tini', './tini')
        .replaceAll('/root/.cache/ms-playwright', '$PWD/ms-playwright')
        .replaceAll('/tmp', '$PWD')
        .replace(tree, fixtureDigest),
  );
  function run(...args: string[]) {
    const result = spawnSync('/bin/bash', ['setup', process.execPath, ...args], {
      cwd: root,
      env: { TINI_VERBOSITY: '1', TINI_KILL_PROCESS_GROUP: '1' },
      timeout: 5000,
      encoding: 'utf8',
    });
    assert.equal(result.error, undefined);
    if (args[0] === '--supervise') {
      const stage =
        existsSync(file('index-error')) || existsSync(file('interrupt'))
          ? 'package-index'
          : 'supervisor';
      assert.equal(
        result.stdout,
        result.status === 17 ? 'launcher-output\n' : `verification unavailable: ${stage}\n`,
      );
    } else assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private-marker/);
    return result.status;
  }
  return { file, parent, target, run, calls: () => readFileSync(file('calls'), 'utf8') };
}

test('Amazon Linux retains a frozen npm cache and checked local Turbo without installing browsers', (t) => {
  const f = fixture(t, 'bootstrap');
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
    const f = fixture(t, 'bootstrap');
    if (failure === '.tools' || failure === '.cache-npm') symlinkSync(f.parent, f.file(failure));
    else writeFileSync(f.file(failure), 'invalid');
    assert.notEqual(f.run(), 0, failure);
    assert.doesNotMatch(f.calls(), /turbo --version/);
    if (failure !== 'bad-turbo') assert.doesNotMatch(f.calls(), /npm ci/);
  }
});

test('trusted Ubuntu setup installs Bubblewrap and only missing dependencies for WebKit', (t) => {
  for (const failure of [
    'bad-turbo',
    'version-error',
    'index-error',
    'interrupt',
    'install-tini-error',
    'drift',
    'missing-tini',
  ]) {
    const f = fixture(t, 'dependencies');
    if (failure === 'missing-tini') rmSync(f.file('tini'));
    else writeFileSync(f.file(failure), '');
    assert.equal(f.run('--supervise'), 2);
    assert.doesNotMatch(f.calls(), /supervised/);
    if (failure === 'interrupt') assert.match(f.calls(), /cancelled/);
  }
  for (const ready of [true, false]) {
    const f = fixture(t, 'dependencies');
    if (ready) writeFileSync(f.file('present'), '');
    assert.equal(f.run('--supervise'), 17);
    assert.match(
      f.calls(),
      /apt-get install -y --no-install-recommends bubblewrap tini=0\.19\.0-1/,
    );
    assert.match(f.calls(), /supervised/);
    assert.equal(f.run(f.target), 0);
    assert.equal(f.calls().match(/apt-get update/g)?.length, 1);
    assert.match(f.calls(), /--no-new-privs .*bwrap --version/);
    assert.equal(f.calls().includes('install-deps webkit'), !ready);
    assert.doesNotMatch(f.calls(), /next|npm ci|chromium|firefox/);
    assert.deepEqual(readdirSync(f.target).sort(), ['ffmpeg-1013', 'webkit-2413']);
    assert.equal(readlinkSync(join(f.target, link)), 'pw_run.sh');
    assert.equal(readFileSync(join(f.target, link), 'utf8'), 'browser');
    assert.equal(readFileSync(join(f.target, ffmpeg), 'utf8'), 'media');
    assert.ok(!existsSync(f.file('ms-playwright')));
  }
});

test('ambiguous version, failed install or unpinned files cannot publish a partial cache', (t) => {
  for (const failure of [
    'version-error',
    'empty',
    'wrong-mode',
    'stale',
    'install-error',
    'cancel',
  ]) {
    const f = fixture(t, 'dependencies');
    if (failure === 'stale') mkdirSync(f.file('ms-playwright'));
    else writeFileSync(f.file(failure), '');
    const status = f.run(f.target);
    assert.notEqual(status, 0, failure);
    if (failure === 'version-error') assert.equal(status, 2);
    if (failure === 'install-error') assert.equal(status, 45);
    if (failure === 'wrong-mode' || failure === 'empty') assert.equal(status, 46);
    if (failure === 'stale') assert.equal(status, 44);
    assert.ok(!existsSync(f.target));
    assert.equal(existsSync(f.file('ms-playwright')), failure === 'stale');
  }
});

test('reject unsafe browser destination or setup ambiguity before handoff', (t) => {
  for (const failure of [
    'absent',
    'wrong',
    'extra-arg',
    'occupied',
    'linked',
    'open',
    'bad-dry',
    'extra',
    'escape',
    'absolute',
  ]) {
    const f = fixture(t, 'dependencies');
    let args = [f.target];
    if (failure === 'absent') args = [];
    if (failure === 'wrong') args = [join(f.parent, 'other')];
    if (failure === 'extra-arg') args.push('other');
    if (failure === 'occupied') mkdirSync(f.target);
    if (failure === 'linked') symlinkSync(f.parent, f.target);
    if (failure === 'open') chmodSync(f.parent, 0o755);
    if (failure === 'bad-dry' || failure === 'extra') writeFileSync(f.file(failure), '');
    if (failure === 'escape' || failure === 'absolute')
      writeFileSync(
        f.file('link'),
        failure === 'escape' ? '../ffmpeg-1013/ffmpeg-linux' : f.file('link'),
      );
    assert.notEqual(f.run(...args), 0, failure);
    if (!['occupied', 'linked'].includes(failure)) assert.ok(!existsSync(f.target), failure);
    if (!['extra', 'escape', 'absolute'].includes(failure))
      assert.doesNotMatch(f.calls(), / install webkit/);
  }
});

test('only the reviewed Ubuntu checks task is selected; no review, deployment or credentials', () => {
  const load = (file: string) =>
    JSON.parse(readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8'));
  const { scripts } = load('package.json');
  assert.equal(scripts['ci:checks'], '/bin/bash scripts/baseline/ci-dependencies.sh --supervise');
  for (const hook of ['preci:checks', 'postci:checks']) assert.equal(scripts[hook], undefined);
  assert.deepEqual(load('turbo.json'), {
    $schema: './node_modules/turbo/schema.json',
    tasks: { 'ci:checks': { cache: false, tags: ['ci', 'ci:os:ubuntu', 'ci:oidc:none'] } },
  });
  assert.deepEqual(load('vercel.json'), {
    ci: {
      bootstrapping: { installCommand: 'bash scripts/baseline/ci-bootstrap.sh', installEnv: {} },
    },
  });
});
