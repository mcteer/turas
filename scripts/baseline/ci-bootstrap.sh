#!/bin/bash
# Run only in the independently admitted, disposable Amazon Linux checkout.
# Leave the local Turbo tree and npm cache for graph selection and offline staging.
set -euo pipefail
umask 077
exec </dev/null >/dev/null 2>&1
# The provider invokes Bash with -p so startup hooks cannot run before this check.
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
for key in BASH_ENV ENV NODE_OPTIONS NODE_PATH LD_PRELOAD; do
  [[ -z ${!key+x} ]] || exit 2
done
[[ $# == 0 && $(uname -m) == x86_64 ]] || exit 2
grep -Eq '^ID="?amzn"?$' /etc/os-release
grep -Eq '^VERSION_ID="?2023"?$' /etc/os-release
for file in package.json package-lock.json; do
  [[ -f $file && ! -L $file ]] || exit 2
done
for file in .npmrc npm-shrinkwrap.json; do
  [[ ! -e $file && ! -L $file ]] || exit 2
done
echo '10a85aca1a41d51565007acf4a86a8c7fbc9583ddee2ca7963806e097fce5e11  package-lock.json' | sha256sum -c -
for dir in .tools .cache-npm node_modules; do
  [[ ! -L $dir && ( ! -e $dir || -d $dir ) ]] || exit 2
done
# A restored tree must never overlay the verified distribution. npm ci replaces
# node_modules itself. The only reusable input is the integrity-checked npm cache.
if [[ -d .tools ]]; then rm -rf --one-file-system -- .tools; fi
mkdir .tools

# Pass through only existing provider CA settings. No shell/npm overrides, hooks
# or inherited user config are needed to install the public, pinned lock.
clean=(/usr/bin/env -i)
for key in SSL_CERT_FILE CURL_CA_BUNDLE NODE_EXTRA_CA_CERTS NODE_USE_SYSTEM_CA NPM_CONFIG_CAFILE; do
  if [[ -n ${!key:-} ]]; then clean+=("$key=${!key}"); fi
done
timeout -k 5 95 "${clean[@]}" curl -qfsS --proto '=https' --max-time 90 \
  https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz -o .tools/node.tar.xz
echo 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  .tools/node.tar.xz' | sha256sum -c -
timeout -k 5 60 "${clean[@]}" tar -xJf .tools/node.tar.xz -C .tools --strip-components=1
rm .tools/node.tar.xz
node=.tools/bin/node
version=$(timeout -k 5 10 "${clean[@]}" "$node" --version)
[[ $version == v24.24.0 ]] || exit 2
version=$(timeout -k 5 10 "${clean[@]}" "$node" .tools/bin/npm --version)
[[ $version == 11.21.3 ]] || exit 2
timeout -k 5 180 "${clean[@]}" "$node" .tools/bin/npm ci --cache .cache-npm \
  --ignore-scripts --no-audit --no-fund --userconfig=/dev/null --globalconfig=.tools/empty-npmrc \
  --registry=https://registry.npmjs.org/ --strict-ssl
echo '4b8e2e368429c536cf6f709e1a05ea83e5d8323994c7681a93dde55a3a89655c  node_modules/@turbo/linux-64/bin/turbo' | sha256sum -c -
version=$(timeout -k 5 10 "${clean[@]}" "$node" node_modules/turbo/bin/turbo --version)
[[ $version == 2.11.17 ]] || exit 2
# The same bootstrap snapshot is shared by native tasks in this attempt. Its
# random input lets Turbo reuse one successful scan in dependent tasks, while
# a rerun of the same commit must perform a new scan.
timeout -k 5 10 "${clean[@]}" "$node" -e "require('node:fs').writeFileSync('.tools/ci-scan-nonce', require('node:crypto').randomBytes(32).toString('hex')+'\\n', {mode:0o600})"
