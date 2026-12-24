#!/bin/bash
# The outer task installs the OS supervisors before starting the trusted launcher.
# Its second invocation prepares only the launcher's disposable browser cache.
set -euo pipefail
[[ $# == 1 ]] || exit 2
exec </dev/null
if [[ $1 != --supervise ]]; then
  umask 077
  exec >/dev/null 2>&1
  [[ $1 =~ ^/tmp/turas-check-[a-zA-Z0-9]{6}/browser$ ]] || exit 2
  parent=${1%/*}
  [[ -d /tmp && -O /tmp && -k /tmp && ! -L /tmp ]] || exit 2
  [[ -d $parent && ! -L $parent && -O $parent ]] || exit 2
  [[ $(stat -c %a "$parent") == 700 && ! -e $1 && ! -L $1 ]] || exit 2
fi
# Keep the provider's certificate trust, not npm's task PATH, custom download
# hosts or cache selectors. The launcher enforces the overall setup deadline.
clean=(/usr/bin/env -i)
for key in SSL_CERT_FILE NODE_EXTRA_CA_CERTS NODE_USE_SYSTEM_CA NPM_CONFIG_CAFILE; do
  if [[ -n ${!key:-} ]]; then clean+=("$key=${!key}"); fi
done
run() {
  local limit=$1
  shift
  # Stay in the launcher's process group so cancellation reaches descendants.
  timeout --foreground -k 5 "$limit" "${clean[@]}" "$@"
}
node=.tools/bin/node
cli=node_modules/playwright/cli.js
verify() {
  local expected=$1 actual
  shift
  actual=$(run 10 "$node" "$@" --version) || exit 2
  [[ $actual == "$expected" ]] || exit 2
}
prepare() {
  [[ $(uname -m) == x86_64 && $(id -u) == 0 ]] || exit 2
  grep -qx 'ID=ubuntu' /etc/os-release || exit 2
  grep -qx 'VERSION_ID="24.04"' /etc/os-release || exit 2
  [[ -d .tools && ! -L .tools && -d node_modules && ! -L node_modules ]] || exit 2
  echo '4d6c3a2c887d9d52dbb4eb7b439ebf9719cf40d9adb304fca871c0e5031bdf56  package-lock.json' | sha256sum -c - || exit 2
  echo '4b8e2e368429c536cf6f709e1a05ea83e5d8323994c7681a93dde55a3a89655c  node_modules/@turbo/linux-64/bin/turbo' | sha256sum -c - || exit 2

  verify v24.24.0
  verify 11.21.3 .tools/bin/npm
  verify 2.11.17 node_modules/turbo/bin/turbo
  verify 'Version 1.66.1' "$cli"
}
# Bubblewrap can exit before namespace init. Keep a subreaper above Node until
# the launcher verifies removal. Only the launcher's stdout reaches the task.
if [[ $1 == --supervise ]]; then
  phase=supervisor
  unavailable() {
    printf 'verification unavailable: %s\n' "$phase"
    exit 2
  }
  # Before Node is running, timeout must own the whole apt process group.
  # A trapped signal interrupts wait; forward it and collect the same job.
  apt() {
    local limit=$1 pid cancelled=0 status=0
    shift
    trap 'cancelled=1' TERM INT
    timeout -k 5 "$limit" "${clean[@]}" apt-get "$@" >/dev/null 2>&1 &
    pid=$!
    if (( !cancelled )); then wait "$pid" || status=$?; fi
    trap - TERM INT
    if (( cancelled )); then
      trap '' TERM INT
      kill -TERM "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
      unavailable
    fi
    (( status == 0 )) || unavailable
  }
  (prepare) >/dev/null 2>&1 || unavailable
  phase=package-index
  apt 120 update --error-on=any
  phase=supervisor
  apt 180 install -y --no-install-recommends bubblewrap tini=0.19.0-1
  (
    [[ $(dpkg-query -W -f='${Status}' tini) == 'install ok installed' ]] || exit 2
    [[ -x /usr/bin/tini && ! -u /usr/bin/tini && ! -L /usr/bin/tini ]] || exit 2
    version=$(run 10 /usr/bin/tini --version) || exit 2
    [[ $version == 'tini version 0.19.0' || $version == 'tini version 0.19.0 - git.'* ]] || exit 2
  ) >/dev/null 2>&1 || unavailable
  exec "${clean[@]}" /usr/bin/tini -s -p SIGTERM -- "$node" scripts/baseline/ci-setup.ts 2>/dev/null
fi
prepare

# Report only the trusted preparation stage, never a subprocess message or code.
stage=41
owned=0
finish() {
  local result=$?
  if (( owned )); then
    rm -rf -- "$cache" && [[ ! -e $cache && ! -L $cache ]] || exit 47
  fi
  if (( result != 0 )); then exit "$stage"; fi
}
trap finish EXIT
[[ $(dpkg-query -W -f='${Status}' bubblewrap) == 'install ok installed' ]] || exit 2
[[ -x /usr/bin/bwrap && ! -u /usr/bin/bwrap ]] || exit 2
version=$(run 10 setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs /usr/bin/bwrap --version)
[[ $version =~ ^bubblewrap\ [0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || exit 2
inspect() {
  local rc=0 output
  output=$(run 45 "$node" "$cli" install-deps --dry-run webkit 2>&1) || rc=$?
  if [[ $rc == 0 && $output == 'All system dependencies are installed.' ]]; then return 0; fi
  if [[ $rc == 1 ]] && grep -Eq '^Missing system dependencies \([1-9][0-9]*\):$' <<<"$output"; then return 1; fi
  return 2
}
stage=42
inspect || {
  # Never confuse a timeout or apt failure with a missing package.
  [[ $? == 1 ]] || exit 2
  stage=43
  run 480 "$node" "$cli" install-deps webkit
  inspect
}

# Start from a fresh provider home. Never overlay or export a pre-existing cache.
stage=44
cache=/root/.cache/ms-playwright
[[ ! -L /root && ! -L /root/.cache && ! -L $cache && ! -e $cache ]] || exit 2
mkdir -p "${cache%/*}"
mkdir "$cache"
# Only this invocation's download tree may be removed. Never touch a restored cache.
owned=1
stage=45
run 180 "$node" "$cli" install webkit
stage=46
run 45 "$node" - "$1" "$cache" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const [, , target, cache] = process.argv;
const browser = 'webkit-2413/pw_run.sh';
const media = 'ffmpeg-1013/ffmpeg-linux';
assert.equal(require('playwright').webkit.executablePath(), path.join(cache, browser));
assert.equal(fs.realpathSync(cache), cache);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const rows = [];
function inspect(name) {
  const file = path.join(cache, name);
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(file);
    assert(entries.length > 0);
    for (const entry of entries) inspect(path.join(name, entry));
  } else if (stat.isSymbolicLink()) {
    // Linux WebKit includes sibling soname aliases. Never dereference them
    // while copying or permit arbitrary link chains, parents or absolute paths.
    const link = fs.readlinkSync(file);
    assert.match(link, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    assert(fs.lstatSync(path.join(path.dirname(file), link)).isFile());
    rows.push([name, 'link', sha(link)]);
  } else {
    assert(stat.isFile() && stat.nlink === 1);
    if (/^[^/]+\/(INSTALLATION_COMPLETE|DEPENDENCIES_VALIDATED)$/.test(name)) {
      assert.equal(stat.size, 0);
    } else rows.push([name, 'file', sha(fs.readFileSync(file))]);
  }
}
const directories = ['webkit-2413', 'ffmpeg-1013'];
for (const name of directories) {
  assert(fs.lstatSync(path.join(cache, name)).isDirectory());
  inspect(name);
}
// Playwright 1.66.1, Ubuntu 24.04 x64: sorted [relative path, kind, SHA-256]
// of the browser and FFmpeg archives, excluding empty installer markers.
rows.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
assert.equal(sha(JSON.stringify(rows)), '04513fb76c63505e5eed785b98f369d9131df5846397e0d3f68b77f9ed4f9ad1');
for (const executable of [browser, media]) fs.accessSync(path.join(cache, executable), fs.constants.X_OK);
fs.mkdirSync(target);
for (const name of directories) {
  fs.cpSync(path.join(cache, name), path.join(target, name), {
    recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true,
  });
}
for (const executable of [browser, media]) fs.accessSync(path.join(target, executable), fs.constants.X_OK);
NODE
