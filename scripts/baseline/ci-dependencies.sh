#!/bin/bash
# Fixed commands in a fresh managed guest. The controller authenticates this
# export and verifies the live network policy before dispatching each command.
set -euo pipefail
exec </dev/null 2>/dev/null
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
[[ $# == 3 && ( $1 == --prepare || $1 == --verify ) ]] || exit 2
[[ $2 =~ ^[a-f0-9]{64}$ && $3 =~ ^[a-f0-9]{64}$ ]] || exit 2
for key in BASH_ENV ENV NODE_OPTIONS NODE_PATH LD_PRELOAD; do
  [[ -z ${!key+x} ]] || exit 2
done
root=/opt/turas
scratch=/opt/turas-guest
node=/usr/local/bin/node
npm=$(command -v npm)
[[ $npm == /usr/local/bin/npm || $npm == /usr/bin/npm ]] || exit 2
launcher=scripts/baseline/ci-setup.ts
[[ $(pwd -P) == "$root" && $(id -u) == 0 && $(uname -m) == x86_64 ]] || exit 2
# Never remove a fence. Even a lost command acknowledgement cannot repeat work.
mkdir -m 0700 -- "/run/turas-003-${1#--}"
{
  grep -qx 'ID=ubuntu' /etc/os-release
  grep -qx 'VERSION_ID="26.04"' /etc/os-release
  echo '33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f  /usr/local/bin/node' | sha256sum -c -
  echo '4d6c3a2c887d9d52dbb4eb7b439ebf9719cf40d9adb304fca871c0e5031bdf56  package-lock.json' | sha256sum -c -
} >/dev/null
if [[ $1 == --verify ]]; then
  [[ -d /run/turas-003-prepared && ! -L /run/turas-003-prepared ]] || exit 2
  exec /usr/bin/env -i "$node" "$launcher" "$@" "$npm"
fi

# Preparation exposes neither child streams nor raw installation failures.
exec >/dev/null
mkdir -m 0700 -- "$scratch"
mkdir "$scratch/install"
clean=(/usr/bin/env -i PATH="$PATH" HOME=/root)
run() {
  local limit=$1 pid status=0 cancelled=0
  shift
  # timeout owns the process group. Forward cancellation and reap the same job.
  trap 'cancelled=1' TERM INT
  timeout -k 5 "$limit" "${clean[@]}" "$@" &
  pid=$!
  if (( !cancelled )); then wait "$pid" || status=$?; fi
  trap - TERM INT
  if (( cancelled )); then
    trap '' TERM INT
    kill -TERM "$pid" 2>/dev/null || :
    wait "$pid" 2>/dev/null || :
    exit 2
  fi
  return "$status"
}
version=$(run 10 "$node" --version); [[ $version == v24.24.0 ]]
version=$(run 10 "$node" "$npm" --version); [[ $version == 11.21.3 ]]
run 30 "$node" "$launcher" --admit "$2" "$3" "$npm"
sed -i 's|http://archive.ubuntu.com|https://archive.ubuntu.com|g;s|http://security.ubuntu.com|https://security.ubuntu.com|g' /etc/apt/sources.list.d/ubuntu.sources
run 120 apt-get -o Acquire::Retries=0 -o APT::Update::Error-Mode=any update
run 180 apt-get install -y --no-install-recommends bubblewrap iproute2 tini
# No application source in the online install. Verification repeats npm ci
# offline against the same pinned lock, not this disposable node_modules tree.
cp package.json package-lock.json "$scratch/install/"
cd "$scratch/install"
run 180 "$node" "$npm" ci --cache "$scratch/.cache-npm" --include=dev --ignore-scripts --no-audit --no-fund \
  --userconfig=/dev/null --globalconfig="$scratch/empty-npmrc" --registry=https://registry.npmjs.org/ \
  --strict-ssl --fetch-retries=1 --fetch-timeout=25000
version=$(run 10 "$node" node_modules/playwright/cli.js --version); [[ $version == 'Version 1.66.1' ]]
run 360 PLAYWRIGHT_BROWSERS_PATH="$scratch/download" "$node" node_modules/playwright/cli.js install --with-deps webkit
audit=$(dpkg --audit); [[ -z $audit ]]
cd "$root"
run 60 "$node" "$launcher" --seal "$2" "$3" "$npm"
mkdir -m 0700 -- /run/turas-003-prepared
