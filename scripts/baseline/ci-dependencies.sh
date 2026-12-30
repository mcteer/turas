#!/bin/bash
# Run only from the native WebKit task, never during early checks.
set -euo pipefail
exec </dev/null >/dev/null 2>&1
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
[[ $# == 0 ]] || exit 2
for key in BASH_ENV ENV NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT; do
  [[ -z ${!key+x} ]] || exit 2
done
for file in package.json package-lock.json; do
  [[ -f $file && ! -L $file ]] || exit 2
done
# Exact pairs only during the reviewed tokenizer transition.
manifest=$(sha256sum package.json)
lock=$(sha256sum package-lock.json)
case "${manifest%% *}:${lock%% *}" in
  '583a2a0b0b5750a639d28a57a53638b0cc50f515c38e123a6a494382f941356a:3d039cf5546e9168221adc5102bcafe3d1ee69b9a3cdb7fff66bc140a466181f'|'27a9f4940255d55732a234032249ee6f92aee9cdbea3576dde3c21cb35b378e1:731ccdd4d1b72db87889a7f0545d47f2966ae633932d40f2cc4b46cb4c24c921') ;;
  *) exit 2 ;;
esac
# Playwright 0 mode installs inside the freshly locked playwright-core tree.
# Never reuse a previous browser directory, including a dangling symlink.
[[ -z ${PLAYWRIGHT_BROWSERS_PATH+x} ]] || exit 2
cache=node_modules/playwright-core/.local-browsers
[[ ! -e $cache && ! -L $cache ]] || exit 2
clean=(/usr/bin/env -i PATH="$PATH" PLAYWRIGHT_BROWSERS_PATH=0)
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
# Skip apt only when Playwright confirms that all required packages are installed.
# Keep raw installer output private. Return only bounded diagnostic categories.
cli=("${clean[@]}" .tools/bin/node node_modules/playwright/cli.js)
install_step() {
  local seconds=$1 failure=$2
  shift 2
  local codes
  timeout -k 5 "$seconds" "${cli[@]}" "$@" 2>&1 | /usr/bin/awk '
    /[Cc]ertificate|UNABLE_TO_VERIFY/ { code=34 }
    /[Tt]imed out|[Tt]imeout|Could not connect|Temporary failure resolving/ { code=35 }
    /Unable to locate package|no installation candidate/ { code=36 }
    /403 Forbidden|407 Proxy/ { code=37 }
    END { exit code+0 }' && return 0
  codes=("${PIPESTATUS[@]}")
  # Match diagnostics only after a failed installer. A successful install may
  # mention certificates, timeouts or packages in ordinary progress output.
  if [[ ${codes[0]} == 0 ]]; then return 0; fi
  if [[ ${codes[0]} == 124 ]]; then return $((failure + 10)); fi
  if (( codes[1] >= 34 && codes[1] <= 37 )); then return "${codes[1]}"; fi
  return "$failure"
}
if ! timeout -k 5 20 "${cli[@]}" install-deps --dry-run webkit; then
  # A slow mirror can exhaust the first window. Retry only a timeout or
  # transient transport error, with a shorter window for remaining packages.
  install_step 540 31 install-deps webkit || {
    status=$?
    case "$status" in
      35|41) sleep 2; install_step 300 31 install-deps webkit ;;
      *) exit "$status" ;;
    esac
  }
fi
install_step 180 32 install webkit
