#!/bin/bash
# Run only from the separately admitted WebKit task, never during early checks.
set -euo pipefail
exec </dev/null >/dev/null 2>&1
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
[[ $# == 0 ]] || exit 2
for key in BASH_ENV ENV NODE_OPTIONS NODE_PATH LD_PRELOAD; do
  [[ -z ${!key+x} ]] || exit 2
done
echo '4d6c3a2c887d9d52dbb4eb7b439ebf9719cf40d9adb304fca871c0e5031bdf56  package-lock.json' | sha256sum -c -
# Match the browser's default Linux cache without forwarding deployment credentials.
[[ -z ${PLAYWRIGHT_BROWSERS_PATH+x} ]] || exit 2
clean=(/usr/bin/env -i PATH="$PATH")
if [[ -n ${HOME:-} ]]; then clean+=(HOME="$HOME"); fi
if [[ -n ${XDG_CACHE_HOME:-} ]]; then clean+=(XDG_CACHE_HOME="$XDG_CACHE_HOME"); fi
if [[ -n ${NODE_EXTRA_CA_CERTS:-} ]]; then clean+=(NODE_EXTRA_CA_CERTS="$NODE_EXTRA_CA_CERTS"); fi
timeout -k 5 10 "${clean[@]}" .tools/bin/node -e '
  const assert = require("node:assert/strict");
  assert.equal(process.versions.node, "24.24.0");
  assert.equal(require("./node_modules/playwright/package.json").version, "1.66.1");
  const { browsers } = require("./node_modules/playwright-core/browsers.json");
  const webkit = browsers.find(b => b.name === "webkit");
  assert.equal(webkit.browserVersion, "27.2");
  assert.equal(webkit.revision, "2413");
  assert.equal(browsers.find(b => b.name === "ffmpeg").revision, "1013");
'
exec timeout -k 5 215 "${clean[@]}" .tools/bin/node node_modules/playwright/cli.js install --with-deps webkit
