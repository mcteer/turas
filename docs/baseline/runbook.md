# Private baseline runbook

For pull requests start with [native CI](ci.md#execution) and [action gates](ci.md#action-gates). The Vercel-owned status on the current revision is the required check. Separate authority governs release and Production smoke. A control change also needs independent denial and rollback evidence. No manual ledger assembly, operator login, second signature or issuer is part of routine CI.

The delivery workflow observes the newest GitHub `Vercel CI` status for the pinned PR head through [the read-only adapter](../../ops/review/factory-status.ts). Production uses the existing `turas-read` connection. A superseding publication invalidates an earlier decision, even when the run URL stays the same. Hold on unavailable access, pending results or mismatches. Internal task logs can help diagnose a failure. GitHub still enforces the required app, and a successful observation never grants permission to merge. Control qualification and release checks remain separate.

The original spec 001 authorization covered local completion only. Its [independent clean run](#independent-clean-run), [protected handoff on retained A](#protected-handoff-on-retained-a) and local reconciliation are preserved below. A separate fx agent can act as the second contributor, distinct from author, operator and reviewer. The startup and reference sections describe what the launcher and reviewers must establish, not additional runs to splice into the proof.

## Temporary delivery trials

Use the merged, independently qualified operator checkout. After verifying the production commit and fetching main, run `node ops/review/factory-package.ts <merged-sha>`. The resulting private directory contains only the workflow, pinned operator package and two reviewed report sources. Install with `npm ci --ignore-scripts`. Build with the installed Workflow CLI using `build --target vercel-build-output-api`. Use only the approved protected, unpromoted deployment. Check its project, protection and absence of production aliases before starting a run. Remove the deployment and staging directory after the two trials or on withdrawal. Cancel active operations first. The package expires after one day.

Use authenticated Workflow starts on that exact deployment. Submit the [strict request](../../ops/review/factory-trial.ts) to [submit](../../ops/review/workflows/delivery.ts), then inspect the returned child run. For review, pipe the original grant to `node ops/review/factory-candidate.ts <head-sha> <pr-number>` from the trusted checkout. Use its result unchanged. Require both independent verdicts and compare the latest status, PR base, head and tree again before the separately authorized merge. Bind delivery to the verified merged tree and the assigned deployment observation after smoke. For the interrupted second acknowledgement invoke `recover` with that delivery request. Never resend the effect. Unknown outcomes require private reconciliation.

## Offline startup

Use a disposable macOS arm64 runner with the [reviewed toolchain](toolchain.md), matching Playwright WebKit and system fonts. The runner owner must prepare an integrity-checked npm cache and native binaries before disconnecting. No install scripts. Use a clean profile with telemetry disabled, empty npm configuration, no inherited application credentials and OS-enforced egress denial except loopback. Test denial against a reserved documentation address before startup. Never change a developer profile, set application environment variables, or start Next in the private checkout.

1. Start from independently reviewed Git bytes on the pinned runner. From the operator checkout run `python3 -B ops/orbstack/package.py REPO HEAD_SHA PINNED_NODE NEW_DIRECTORY` for the installed export. This uses the selector in `ops/orbstack/approve.py`, including the two CI shell inputs and DeepSec context. Require parity with `buildInput` in `scripts/baseline/prepare.ts`. Exclude developer settings, operator code, private materials and Git metadata. Keep evidence outside the package. For the separate pre-install procedure below use an empty directory populated with the same reviewed source list.
2. For pre-install admission compare `node --version` and `npm --version` to the pins. In the trusted launcher, call `prepare(root, review, used)` from a trusted copy of `scripts/baseline/prepare.ts`. Supply independent `{run, digest, isolated, node, npm}` and an exclusive registry of previously used IDs. Persist the new ID before launching npm. The digest is SHA-256 of compact JSON of sorted `[relative path, lowercase SHA-256 of bytes]` rows. Never approve the staged tree against itself. Stop if isolation, identity or input hashes are uncertain.
3. After pre-install admission in that directory run each command below. For an already installed Git export skip the install line and verify the exact source bytes with the independent supervisor. Capture exit status, elapsed time and non-sensitive outcomes under the same ID. Any nonzero status stops acceptance. On a cache miss return to controlled preparation; do not enable network during verification.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm run lint
npm run typecheck
npm test
npm run build
npm run smoke
npm run worker
```

The tests include malformed/missing [owner settings](settings.md) and invalid job handles. Smoke owns loopback port 3109 and must release it. The standalone start command uses port 3000. If occupied, stop and ask the listener owner; never reuse or kill it. Expect the general-only Turi shell, private uncached HTML, fresh script and style nonce, theme and composer controls, title and language in WebKit, 404 for private routes, and an idle worker with a passing observation. For manual inspection only, use `npm run start` and stop it before smoke. Rehash the exact input list after execution and compare with the review, including the lock. Preserve failures and discard only disposable runner outputs; use a fresh run ID after changes. This local sequence is not hosted, storage, reference or independent handoff acceptance.

## Private reference comparison

In a separate offline copy mount the private originals and register (`docs/baseline/sources.md`) at sibling `../reference`, read-only. Keep `../evidence` and `../evidence/visual` private, canonical, mode 0700. Never copy those directories to build inputs, caches or CI. Use `npm run inventory` first: without a reviewed list, expect exit 2 and a new `candidate.json`. An independent maintainer must compare all records and cases and supply the exact approved records, cases, version and reviewer as `inventory.json` (0400). Resolve omissions at the owner; never edit sources to make them match.

For first review only, `node scripts/baseline/corrections.ts` creates a separate overlay and proposal and exits 2. A different reviewer checks every original/corrected digest and label change, supplies `corrections.json` and independently measures the browser and font calibration for `platform.json`. See `Approval` in `scripts/baseline/corrections.ts` and `Calibration` in `tests/browser/references.config.ts`. Keep the reviewed host in platform.json and record the actual host on each new capture. A different OS can replay the approved baseline only when WebKit, measured fonts, all image digests, interactions and every other comparison field match exactly. Both sides of each pair must come from the same host. If rendering differs, reproduce on the reviewed environment before considering a new baseline. Run `npm run inventory` then `npm run references`. Capture results are private per-run directories. Review the original layout results, separate PDF digest, paths, focus, blocked dependencies and every pixel difference before providing `baseline.json` per `verifyImages` and `reviewed`. The first run cannot approve itself. Rerun against that immutable review; stop on drift or unexplained differences. Keep original defects separate from the narrow correction.

## Final package evidence

The detached v2 instructions describe archived qualification runs. Use [native checks](ci.md#execution) for current PRs. Requalify affected startup, reference, storage and handoff controls on material changes. Keep DATA-v1 and BASE approvals separate. A preflight does not run a database.

For v2, freeze the private inventory, approved outgoing Git tree and application projection separately per the [ledger](ledger.md#v2-decision-and-attempt-records). The author and a distinct second contributor each use a new clean copy of the **same final revision and input**. Repeat startup, reference comparison, the six-step aggregate and the linked deliberate failure and correction below. Independently review the current launcher and collector first: do not reuse a helper that assumes `no-commit`, an obsolete path list or v1 output. Keep captures and refusal checks private. The maintainer verifies actual suite membership against the approved files and [application floors](../../scripts/baseline/check.ts), not just a green total.

The storage operator obtains independent review of the final package for fresh BASE A/B, recovery A, both cleanups and separate retained-A handoff and retirement as below. Also obtain the **separate** DATA01–05 rehearsal (private qualification archive) with its own reviewed supervisor, rollback target, distinct fresh A/B, operation grants, verification and cleanup. Never share targets, permissions or receipts across the procedures. Record denials and verify retirement even after failure. No prior-package exception. Reconcile local results privately before collecting real hosted proof; this step alone cannot pass the default verifier.

### Operator checks

From a separate approved isolated tools copy use the pinned Node, no network or live credentials. The host captures each stdout into a **new private regular file** outside the source tree (`core.json`, `workers.json`; substitute their absolute paths). Check both exits independently. Use these exact sorted paths, not an unchecked glob:

```sh
node --test --test-reporter=./scripts/baseline/check.ts \
  ops/review/tests/acceptance.test.ts ops/review/tests/aggregate.test.ts \
  ops/review/tests/baseline.test.ts ops/review/tests/catchup.test.ts \
  ops/review/tests/ci-dependencies.test.ts ops/review/tests/ci.test.ts \
  ops/review/tests/decision.test.ts ops/review/tests/deepsec-integration.test.ts \
  ops/review/tests/deepsec.test.ts ops/review/tests/evaluation.test.ts \
  ops/review/tests/export.test.ts ops/review/tests/factory-feedback.test.ts \
  ops/review/tests/factory-recovery.test.ts ops/review/tests/factory-status.test.ts ops/review/tests/factory-trial.test.ts \
  ops/review/tests/factory.test.ts \
  ops/review/tests/gateway.test.ts \
  ops/review/tests/inventory.test.ts \
  ops/review/tests/issues.test.ts ops/review/tests/main.test.ts \
  ops/review/tests/managed.test.ts \
  ops/review/tests/meter.test.ts ops/review/tests/readiness.test.ts \
  ops/review/tests/recommendations.test.ts ops/review/tests/records.test.ts \
  ops/review/tests/release.test.ts ops/review/tests/repairs.test.ts \
  ops/review/tests/smoke.test.ts \
  ops/review/tests/storage.test.ts ops/review/tests/t042-cutover.test.ts >core.json
```

For the offline worker use the [CPython archive](https://github.com/astral-sh/python-build-standalone/releases/download/20260814/cpython-3.12.14%2B20260814-aarch64-apple-darwin-install_only_stripped.tar.gz) with SHA-256 `dd5b76ab11451a4a4367c17c61d944dded56b425396b07f102922a7ebef7d55f`. Copy only bin/python3.12, lib/libpython3.12.dylib and lib/python3.12 excluding site-packages and bytecode caches. Use the pristine archive before any installer rewrites local paths. Verify each of the 25 wheels against [the lock](../../ops/review/evaluation/requirements.lock) and extract their files directly into an empty site-packages, rejecting paths outside it, duplicate entries, .data and .pth files. These wheels require no install scripts. Generated entry points, cache timestamps, installer metadata and bytecode would change the pinned inventory. Use owner-only permissions for the runtime root, python3.12 library directory and site-packages. Preserve the independent source pin and verify both trees against [the worker constants](../../ops/review/worker.ts).

Only in the private worker stage, with an empty environment and independently pinned offline runtime, inputs and dependencies (no public pin files):

```sh
node --test --test-concurrency=1 --test-reporter=./scripts/baseline/check.ts \
  ops/review/tests/worker-calibration.test.ts ops/review/tests/worker-review.test.ts \
  ops/review/tests/worker.test.ts >workers.json
```

Only after **both** exits are zero, run the trusted [coverage verifier](../../ops/review/coverage.ts) on those unchanged files. Require 686 core tests in 30 files and 15 worker tests in three files (701 total), no skips, substitutions, cancellations or todos. In the locked Python environment also run the controlled evaluation tests. Retire the private worker stage and verify cleanup.

```sh
node ops/review/coverage.ts 3<core.json 4<workers.json
python3.12 -I -B -m unittest discover -s ops/review/evaluation -p 'test_*.py'
```

## Independent clean run

**Historical local-001 kit:** the following names, `no-commit` identity and collector expectations describe the original rehearsal, not a v2 release recipe.

Use the private, owner-supplied macOS runner kit. In these commands replace `D` with its canonical absolute directory and `NAME` with a **new**, unused name beginning with `second` for the second contributor or `author` for the author (e.g. `second1`, `author1`; letters, digits, hyphens and underscores only, 61 characters maximum). These are placeholders, not environment variables. Run from the private repository root with Python 3.9+ and assertions enabled. The kit is not in the checkout. Do not use a helper from an old copy, `prep`, the partial `startup` filter or an unpinned system npm.

1. Confirm the owner supplied the reviewed final package digest and path list, `no-commit` revision, isolation and egress-denial evidence, reviewed helper versions, pinned runtime, cache, empty npm configs, browser and fonts. Check that `D/reference`, `D/evidence` and `D/evidence/visual` are private directories with the immutable approvals above. The kit must keep private sources and evidence out of the package and build. Without these prerequisites stop and name the runner owner; do not create replacements or fetch missing tools.
2. Inspect `AGENTS.md`, `design-references/README.md`, the roadmap, source register and both original assembler scripts. Check the single root policy, preservation record and Git state without printing private contents. Check the approved package paths for unexpected additions, links or sensitive filenames **before** copying. Reserve loopback port 3109 for smoke, port 3000 for standalone start tests and exclusive WebKit use with the operator. Run one contributor at a time; the author must finish first. Stop on any unexpected status and keep the failed evidence.

```sh
git status --short --branch
python3 -B "D/isolated.py" node --version
python3 -B "D/isolated.py" --version
python3 -B "D/isolated.py" node design-references/checks/test-engagement-plan.mjs
python3 -B "D/fresh.py" NAME
```

3. Require Node `v24.24.0`, npm `11.21.3`, both layouts and negative controls passing, and clean admission. Before install compare `D/evidence/NAME.inputs.json` (0400) with the independent path list and digest. Check the UUID has never been used. The second run must have the **same** digest but a different directory and ID from the author. Do not edit, reuse or copy their package, observations or outputs.
4. **Second contributor:** execute each line in order. **Author:** use `prove.py` and `collect.py` in place of `second-prove.py` and `second-collect.py` with an `author`-prefixed name; all other arguments stay the same. Never relabel a run. The helpers launch commands in `D/NAME` and write private evidence alongside it. Allow the replay to finish (up to 15 minutes for references); do not start another WebKit run or retry an active process.

```sh
python3 -B "D/second-prove.py" NAME install lint typecheck test build smoke settings collision
python3 -B "D/second-collect.py" NAME security check worker denials test:gate ci:gate verify:baseline
python3 -B "D/replay.py" NAME
python3 -B "D/fresh.py" NAME verify
```

5. Expect each helper to exit 0. Check the startup results above, safe refusal of missing settings and occupied ports, `idle`, zero unintended effects, six clean aggregate components with no skipped tests, and the [failure drill](#storage-and-automation). The collector expects **two child exits of 2**: `ci:gate` with `offline=0 independent-review=2`, and the default `verify:baseline` without detached approval (BASE04 and BASE05 outstanding). These are refusal checks, not approvals. Keep them in history outside the local verification snapshot.
6. `replay.py` runs `inventory` **then** `references` using the protected sibling originals, approved overlay and calibrated WebKit. Do not also pass `inventory` to the collector. Require exactly one matching successful author replay before the second. Check `D/evidence/NAME-references.json` for `pass`, the correct contributor, run and digest, four distinct observation IDs (`inventory`, `pdf`, `layouts`, `references`) and a new capture directory under `D/evidence/visual`. The reviewed fixture has 15 HTML pairs, 1,199 state comparisons and 2,056 distinct images, including diffs. Preserve known source findings; stop on drift, missing approvals or unreviewed differences. Never regenerate the baseline to fix a replay.
7. Confirm `fresh.py NAME verify` reports preservation, including the lock. Check the complete path set still matches the reviewed projection. Release the browser and port. Give the independent collector the run ID, digest, observation links and any gaps privately; verify `second` observations belong to BASE05. If a check failed, stop dependent work, retain the attempt, resolve the cause with its owner and repeat from a new name and UUID. Do not splice partial runs.

## Storage and automation

`npm run check` is the six-part offline aggregate. Run `npm run worker`, `npm run test:storage -- --case denials` and `npm run test:gate` separately. The last command requires write access to a disposable sibling directory and the staged npm cache; it must identify one deliberately failing assertion, remove the child copy and pass the untouched aggregate. Retain the linked failure and clean observation. In v2, `npm run ci:gate` **always refuses** with exit 2 and cannot provide independent evidence. It does not run checks or consume review files. Probe `npm run verify:baseline` without detached metadata too; require exit 2. Neither refusal is milestone acceptance.

### Local OrbStack rehearsal during development

During spec development use disposable run-owned local OrbStack databases only. BASE uses two fresh targets. DATA requires a separate rollback target and its own fresh pair. Never reuse their grants. This is not permission for cloud resources, shared targets or other providers. Follow the [supervisor settings](settings.md#local-orbstack-supervisor), isolation contract (private qualification archive) and ordered validation steps (private qualification archive). Stop before access if the supervisor, admission checks or isolation cannot be verified; never substitute a simulation, reset or second schema.

Use the independently reviewed `ops/orbstack/run.py` supervisor outside the clean application package. Record the pinned arm64 image identity, two distinct container IDs, loopback identities and certificate fingerprints, never secrets. Run the same reviewed migration and checks: fresh A, fresh B, recovery on A, then separate cleanup for every admitted run, including on failure. Check each result before advancing.

Before either fresh start, an independent operator reviews the restricted package and supervisor, then recomputes `storageManifest()` with the pinned Node, npm, TypeScript and pg on the Linux arm64 execution platform. The digest includes platform and architecture; do not reuse a macOS digest. Check effective versions and cached dependency integrity before every protected invocation. Keep this versioned digest, reviewed revision and full input digest separate. The transitive scan only supports literal imports and known worker and SQL entries. Review all non-import edges and external runner policies before approving; unsupported dependencies must block the run. Withhold approval on any uncertainty. Retain the exact read-only package for separately authorized cleanup, even on interruption or candidate drift.

From the operator-controlled checkout on Apple Silicon, use Python 3.9+, the local `orbstack` Docker context and the cached image digest from [settings](settings.md). Stage the official checksum-verified Linux arm64 Node 24.24.0 distribution (including npm 11.21.3) separately. Use a clean installed package from step 2 of the quickstart, not the checkout. **Only for the original pair**, substitute canonical absolute paths outside the repository for `PACKAGE` (installed copy), `TOOLS` (Linux distribution), `PREFLIGHT` and `PRIOR` (separate new directories) and `APPROVAL` (independent verdict).

```sh
python3 -B -m unittest discover -s ops/orbstack
python3 -B ops/orbstack/run.py PACKAGE TOOLS PREFLIGHT
# Stop for independent review. This first invocation never starts PostgreSQL.
python3 -B ops/orbstack/run.py PACKAGE TOOLS PRIOR --review APPROVAL
```

The independent reviewer checks both operator files, staged dependencies, the image, storage closure, package hashes and denial tests. It reproduces `preflight.json` and delivers a private 0400 regular file in an operator-owned 0700 directory: `reviewer` (identity), `approved` (true) and `review` (the complete independently checked preflight object). Authenticate its provenance outside the candidate process. A matching JSON file alone is not authority. Do not substitute the preflight output itself. A changed fingerprint requires a new review.

For the pre-live automated qualification, `ops/orbstack/package.py` creates a clean, offline installed application export from an exact Git revision. `ops/orbstack/approve.py` independently compares the package and staged archive with that revision, then checks the pinned Linux Node binary and preflight before writing the private review record. Run the operator code outside the candidate package. `REPO`, `PACKAGE`, `TOOLS`, `PREFLIGHT` and `APPROVAL` are separate canonical paths; `HOST_NODE` is the pinned macOS Node binary.

```sh
python3 -B ops/orbstack/package.py REPO REVISION HOST_NODE PACKAGE
python3 -B ops/orbstack/run.py PACKAGE TOOLS PREFLIGHT
python3 -B ops/orbstack/approve.py REPO REVISION PACKAGE TOOLS PREFLIGHT/preflight.json APPROVAL
python3 -B ops/orbstack/run.py PACKAGE TOOLS PRIOR --review APPROVAL
```

The test migration includes one permanently inactive control assignment outside the admitted run namespace. It has no sample or file. Verify its exact contents and row identity along with extension, history and journal identity on both sides of cleanup. Never clear that control to make a destination appear fresh. Keep pre-DDL observations, migration and seed hashes, per-operation results, receipts and cleanup evidence outside the run root. After both initial proofs, recovery and both cleanups, the trusted collector can check the private regular 0400 JSON record `{manifest, a, b, recovery, cleanup}` on stdin with `node tests/integration/storage.test.ts`. Never accept a sample fixture as a real result. Reconcile those observations with the [local ledger](ledger.md) and operator attestations. Collect hosted verdicts separately before merge. If a run was admitted but cleanup or receipt ownership is uncertain, quiesce it, retain its journal, and request explicit renewed cleanup authority. Never retry as fresh.

Run cleanup removes only recorded synthetic rows and files. Keep initialized A available for the separately gated BASE05 handoff; never substitute a newly provisioned A or rerun its migration. When no longer needed, retire only verified run-owned containers and temporary material, confirm removal and retain sanitized evidence separately. If A cannot be retained safely, record the handoff as blocked.

## Protected handoff on retained A

**Operator only:** before approval require the independent local BASE01–04 verdict, both complete contributor runs, verified pair oracle and cleanup records, stopped A with the original identity and leaf pin, and a fresh review of the supervisor, helper and read-only boundary. Recompute the Linux arm64 storage manifest on the final package and compare it with the frozen pair manifest. If any covered dependency changed or the comparison is uncertain, reopen the proofs. Keep the original pair package digest; never edit earlier evidence. Do not rerun `run.py`, reset a database or substitute a new A for handoff.

From the operator-controlled repository root replace `PACKAGE` with the approved installed final copy, `TOOLS` with the reviewed Linux distribution, `PRIOR` with the protected pair results, `PREFLIGHT` and `OUT` with **different new** private output directories, and `APPROVAL` with the independent 0400 verdict for this handoff preflight. Keep approval outside the checkout, package, tools, prior and execution output. Use canonical absolute paths. The first command inspects the retained target but does not start it. Stop for the same independent review procedure as above, covering the new handoff/request digest, prior proofs and executable bytes. Confirm the lifecycle fingerprint (exact container, volume, last start and stop). A restart invalidates approval; reconcile process, journal, runtime, TLS and database shutdown evidence and repeat preflight before proceeding. Never reuse the fresh-pair approval.

```sh
python3 -B ops/orbstack/handoff.py PACKAGE TOOLS PRIOR PREFLIGHT
# Only after independent approval, in an operator session:
python3 -B ops/orbstack/handoff.py PACKAGE TOOLS PRIOR OUT --review APPROVAL
```

The one-time automated handoff review is `ops/orbstack/approve_handoff.py`. It checks the retained target, pair and cleanup proofs, two distinct clean exports and six-step check transcripts, and writes a one-use private approval. `SECOND_PACKAGE` is another exact-revision offline export; `CHECK_A` and `CHECK_B` are its independently retained clean-run transcripts. Launch the operator and the reader request in separate sessions, then retire the exact stopped target and volume after the handoff is recorded.

```sh
python3 -B ops/orbstack/approve_handoff.py REPO PACKAGE SECOND_PACKAGE TOOLS PRIOR PREFLIGHT CHECK_A CHECK_B APPROVAL --revision REVISION
python3 -B ops/orbstack/handoff.py PACKAGE TOOLS PRIOR OUT --review APPROVAL
python3 -B ops/orbstack/request.py OUT
python3 -B ops/orbstack/retire.py PRIOR --handoff OUT
```

**Reviewer:** in addition to `reviewer`, `approved: true` and the exact independently checked `review` object, include these top-level fields in the private JSON approval:

- `nonce`: fresh `uuid.uuid4().hex` (32 lowercase hexadecimal characters).
- `expires`: Unix **seconds**, not milliseconds; after now and no more than one hour ahead. Allow time for the full operation: approval must still be current at delivery after cleanup and shutdown.
- `operation`: exactly `"revoke-delayed-partner-W1-1"`. This permits only the operator to revoke the synthetic `delayed-partner` assignment in W1, revision 1, during this handoff's delayed read. The supervisor binds this permission to the operation grant on a separate root-owned read-only descriptor. Neither contributor nor helper may revoke.

The supervisor consumes the approval once **before** readiness by exclusively recording a digest in `PRIOR/used-<nonce>.json`. Preserve that marker even on timeout or failure; never retry with the same approval.

**Second contributor:** wait for the operator's `Waiting for the second contributor request` message. Confirm the exact new `OUT` privately with the operator. In a separate session at the repository root issue this request **once** before the earlier of approval expiry and 300 seconds after readiness. Do not call the supervisor, Docker or the storage CLI directly.

```sh
python3 -B ops/orbstack/request.py OUT
```

The host request signals the operator with a unique request token and waits up to 900 seconds for a matching receipt (`RECEIPT_TIMEOUT_SECONDS` in `ops/orbstack/request.py`). A matching failure receipt ends the wait early. The supervisor starts retained A, runs `handoff-a` with a new run and no migration, then `read-a` under UID 1003 via the isolated helper (1002). Only the helper receives the approved read-only sample descriptor and reader access. The supervisor publishes `delivered.json` only after verified handoff cleanup and confirmation that A has stopped. Require `read-a: processed:5:ALDER unavailable unavailable`: exact W1 result, denied control, and delayed read revoked before delivery. Require independent proof of raw-file and credential denial under UID 1003. Link `read-a` and `read-control` to the second contributor's clean-run ID and the new storage run. No credentials, direct paths or caller-selected identities.

**Operator:** wait for terminal status even after delivery. Require the reader and helper to stop and the independently authorized `cleanup-handoff-a` to finish even after a failed read. Check `denials.json`, the operation proofs, `cleanup-handoff-a.json` (verified, zero remaining, controls intact) and `stopped.json`. A delivered result alone does not prove cleanup. On timeout, failure or interruption, preserve the journal, quiesce the run and reconcile receipts and ownership before any retry. Report pending cleanup and obtain renewed authority if needed. Never repeat a request to conceal a partial result.

## Reconciliation

For the two **v1** scopes only, the reviewer independently checks the [ledger](ledger.md#read-only-reconciliation), contributor and operator proofs and inputs. From the trusted package root use the corresponding private sibling ledger and absolute path to each detached 0400 approval. The first command audits local bootstrap; the second audits historical v1.

```sh
npm run verify:baseline -- --local-001 < LOCAL_REVIEW
npm run verify:baseline -- --history-v1 < HISTORICAL_REVIEW
```

For historical v2 reproduction only, consult [archived verification](#archived-verification). A historical result cannot authorize a new run.

For a v1 refusal probe run the corresponding command without redirection; require exit 2. Never pass the local approval to the release check. Before handoff expect local BASE04 verified only after both real starts, recovery, cleanups and all offline evidence; BASE05 outstanding keeps exit 2. At local closeout require exit 0, five verified rows, both deliberate failures linked to later untouched successes and hosted work pending. The default release check must still refuse without actual hosted proof. Report each ID, its owner, observed result, blocker and next action independently:

| ID | Accountable owner | Required proof or remedy |
| --- | --- | --- |
| BASE01 | maintainer | Reconcile the approved inventory, authority and preservation record. |
| BASE02 | application | Repeat clean startup, general-only shell and unavailable customer routes in WebKit, idle worker and safe setting refusal. |
| BASE03 | design | Resolve source or calibration drift; review all comparisons, layout checks and PDF separately. |
| BASE04 | operator | Require the offline aggregate, deliberate failure and recovery, denials, distinct real pair, recovery and both cleanups. Keep release-only reviews outstanding separately. |
| BASE05 | reviewer | Require both prior branches, the independent complete repeat, protected read and denials, separate cleanup and independent review. |

### Native checks and final browser qualification

Use the [native CI order](ci.md#execution). Verify checks start independently of Preview, DeepSec follows checks and the prompt decision follows both. The isolated Git Preview may build concurrently.

Require the four WebKit dependencies in `turbo.json` and verify their actual latest-attempt results before launch. Bind Preview to the exact PR commit. On the exact protected main revision the Production mapping is validated without a browser. That outcome provides no Production smoke evidence.

Exercise failure and missing-proof cases separately: a failed parallel check, absent or adverse independent security verdict, unresolved applicable prompt decision, failed build and wrong deployment identity must each prevent WebKit launch. Verify the first known failure is reported immediately, even if other checks or the build are still running. Require no model calls for independently verified unchanged uses. A passing trial must demonstrate actual WebKit against the exact protected Preview, not Chromium, localhost or a substitute deployment. Preserve outcomes and verify cleanup; these instructions do not establish hosted success.

### Repair ownership and provider requests

**Repair only:** the corrected run’s automated checks supply `repair-<operation>.json` in the protected repair store with a `turas-repair-receipt/v1` body bound to `{version:1,kind:"repair",id,request,body}`. The correction worker cannot write this store. Verify private file custody, operation, grant digest, validity and withdrawal; preserve separate custody checks for assignments, routing and corrections.

Handle repair separately from routine checks. Never initiate a public write from the failure callback. First notify the assigned coding agent privately with the verified revision, finding, regression expectation and resubmission procedure. This is notification, not concurrent write authority. For DeepSec, `privateHandoff` must be the exact confirmed `{subject, attempt, reference}` in the same ledger. For independent provider or dependency work use `operator` only after confirming a restricted actionable queue entry. Retain it on denial or outage. Unavailable automation does not clear the failure.

1. Authenticate `current` on every read against repository 1504831682, exact head and base, stable finding identity across retries, actor and installation, access, expiry, assignment, grant, audience and [proposal isolation](ci.md#dependency-proposals). Serialize repair requests. Match verified dependency findings to Dependabot first. For unsupported work assign the private coding agent before dispatch; never reassign an outstanding request. `history` must read all matching PRs and events, including closed, superseded or competing proposals. Reject incomplete history, changed permissions, unexpected files or scripts, sensitive metadata, direct writes, force pushes, self-approval and deployment changes.
2. Dependabot is observation only. Keep Agent writes disabled until the live rehearsal qualifies them. For a supported linked-project finding, verify Chat and narrowly scoped permissions, select the exact finding in [Security Review](https://vercel.com/docs/agent/security-review/usage#fix-a-finding-with-vercel-agent) and bind the single-use `request` adapter to **Fix with Vercel Agent**. Verify the intended branch, actor and unchanged authorization immediately before the one explicit new-PR request. No arbitrary Chat payload, private DeepSec text, existing PR edits or unlinked project. If a supervised request cannot be reliably fenced, omit the adapter. Do not invent a REST endpoint. On lost acknowledgement reconcile by authenticated readback only. Preserve reservation on cancellation; on drift withdraw the grant, suspend writes, keep quarantine and investigate privately.
3. `proposed` records one active PR, exact branch, head, base and approved diff. It is not approval. Require a regression test, newly authorized controlled publication, complete checks and current native DeepSec and prompt results for that exact change. Derive `review` only from the authenticated regression receipt and fresh `aggregateReview` joined to the approved source PR and projection. `rechecked` confers no release rights. Reopen review on any change; never transfer a green result to another PR. Keep the original failure and link correction evidence privately.

## Verification and recovery

Verify latest provider results, required status source, strict base, exact Preview and protections from [the release gate](ci.md#action-gates). On failure preserve the previous attempt, route privately to one owner, check current authority and reconcile pending writes before retry. A correction requires fresh verification.

## Archived verification

The remaining two-task collector, private store and v2 commands describe historical runs only. Do not execute them for current PR eligibility.

**Check sources:** use the [attempt fingerprint](ledger.md#v2-decision-and-attempt-records), not the attempt number. Authenticate existing automated security, prompt and execution evidence directly; never let candidate code or a repair agent write these results. Keep reports private. A security failure does not wait for prompt output. No reviewer account, approval ledger, signing service or second decision on routine results. During the initial build, independently verify CI or security changes, including bundled changes, without human approval or peer review. Require human peer review of those changes only after go-live (see [timing](ci.md#execution)).

**Authenticate the results:** match the grant, candidate, revision, policy, controls and latest attempt. Read the current PR from GitHub, the exact attempts, tasks and logs from Vercel CI, and the bound Git Preview from Vercel. Verify execution isolation, custody, sole-writer evidence, DeepSec and applicable prompt results against their trusted sources. A green status or deployment does not supply these facts. Recheck freshness, withdrawals and unchanged inputs across reads. Missing, stale, contradictory or substituted results block progress. Never use a retired delivery command, stdin envelope or archived result as fallback.

- **Browser:** require one exact `TURAS_WEBKIT_V1 passed <projection>` with the expected projection digest, bound to the successful terminal `ci:webkit` task, latest attempt, commit and immutable Preview. Reject missing, conflicting, duplicate, stale, unbound or truncated proof. The line alone cannot attest actual browser execution, isolation or cleanup.
- **Hosted observations:** from the trusted linked checkout, run `node ops/review/host/cli.ts collect --store <absolute-private-store>` without a local baseline. The private store must already contain the current grant, `observation-<attempt>.json` and `prompt-<attempt>.json`. The collector derives the DeepSec reference from Vercel’s `//#ci:deepsec` task status. It does not read a separate DeepSec verdict file. On exit 0, `hosted-<attestation>.json` records `ci:gate`, `deepsec`, `prompt-diff`, `hosted` and any applicable prompt evidence. Retries revalidate live results; the archive cannot authorize a later run. Exit 1 means a confirmed failure; 2 means unavailable or invalid evidence.
- **Terminal:** from the trusted linked checkout, run `node ops/review/host/cli.ts verify --store <absolute-private-store> --baseline <absolute-baseline-directory>`. Require exit 0 (1 means a check failed, 2 means unavailable or invalid evidence). Verify the prompt decision followed core, Preview and security success and preceded browser startup. After WebKit reconcile completed checks, browser proof and local evidence, generate [detached v2 metadata](ledger.md#read-only-reconciliation) and run the default verifier in one pass. Require exit 0 and the exact passing decision. Do not request another approval. No result grants merge or deployment authority.

1. **Preflight:** verify the complete outgoing history and tree, controls, rights and [Preview isolation](settings.md#native-preview-and-browser-access). Inspect the reviewed task graph and provider configuration. Require uncached `ci:checks` without a deployment dependency and uncached `ci:webkit` with both native dependencies above. Graph inspection alone cannot prove execution order, deduplication or enforcement.
2. **Budget owner:** reserve each authorized attempt once before dispatch. Keep concurrency and cancellation limits; reconcile the original operation before retry. A reservation does not push, grant model spend or authorize a deployment.
3. **CI results:** on authorized read access use `vercel ci list --git-branch <branch> --commit <sha> --json` and `vercel ci inspect <run> --attempt <n> --json`. Check all pages, retries, task identities and actual uncached results. Verify the native DeepSec task against the same invocation and attempt. Require its pass and one corroborated `TURAS_CI_V3` summary covering all four parallel checks. **Report any known failure immediately**, without waiting for the summary, Preview or another gate. Reconcile outstanding work separately.
4. **Prompt results:** once the early checks, independent security and exact Preview build pass, verify the effective-use prompt decision (private qualification archive). No paid work on drafts or unchanged uses. Require independent proof for applicable changes, including evaluation, rollback and approval. A readiness transition requires a current decision, not a dummy push. Recheck withdrawals and scope. A changed base, tree, projection or execution policy invalidates prior execution.
5. **Browser and release checks:** verify all preceding gates again before launching WebKit. Require a successful isolated Git Preview of this exact commit, the authenticated deployment target and `ci:oidc:deployments`. If anything is missing or failed, stop before browser launch. Bind the last `ci:webkit` result to the immutable Preview and [record the evidence](ledger.md#v2-decision-and-attempt-records). Before merge independently revalidate the default baseline, all active tasks and follow-ups, per-task proof, current base, prospective tree, protected project and action grant. Require the [sole native status](settings.md#pr-check-readback), `Vercel CI` pinned to Vercel App ID `8329`, on the exact current head with strict current-base enforcement. Verify exclusive update restrictions separately, including denial of bypass and auto-merge. Require the current independent private merge decision before any authorized update. A green status alone never permits merge. No additional App or public release check is needed. Production needs separate authority, smoke and cleanup on the actual merged revision.

**Diagnosis and recovery:** within five minutes identify the failed check, elapsed time, owner role and safe next action from the redacted status and private evidence. Known failure (1) dominates unavailable proof (2); pending is not pass (0). Route failed assertions to the application owner, setup or missing attempt proof to CI operations, and expired or withdrawn results to the responsible check owner. Preserve failures and obtain fresh evidence after correction. Reconcile lost operation or issue acknowledgements by exact identity before any repeat; never assume a timeout means no write.

After interruption, freeze dispatch and keep the reservation. Use authenticated terminal readback for recovery and settlement, not publication. If still uncertain and expressly permitted, request cancellation once; recheck authenticated records until terminal proof is available within the approved bounds. Even before PR and invocation, recovery or cancellation is possible with a separate unexpired recovery grant bound to operation, execution and team, explicitly permitting cancellation when needed. Verify the original binding and receipt. For native attempt grants with unavailable cost, bind the precise attempt in the recovery grant and supply a distinct authenticated shutdown digest with `cost: null`. Never substitute zero. Priced grants still require actual cost. If ownership, cleanup, terminal state or required evidence remains uncertain, keep the hold and escalate to the responsible owner; do not redispatch or discard the journal. On control drift stop the route, preserve existing protections and restore only independently approved settings under separate authority.

**Retired Sandbox route:** keep its original grants, operation IDs, receipts, cleanup and failure records for audit and recovery of historical attempts only. Never restart that executor or restore a challenge relay as fallback. If native ordering, isolation or authentication cannot be verified, stop the affected route and withhold merge. Keep ordinary authorized isolated Git Previews independent of the pre-browser checks. Restore reviewed protections only under separate authority, then requalify on fresh evidence.

## DATA-v1 isolated qualification

Use only the trusted operator checkout and an independently reviewed regular Git export. Run the offline supervisor tests first. Use an existing private 0700 registry outside the repository for PREFLIGHT, APPROVAL and RESULTS. Each must be a new absolute sibling path. The trusted automation runs admission separately from the installation and database processes. Authenticate the review channel before consuming its record. Never load a candidate's reviewer.

```sh
python3 -B ops/orbstack/data.py PACKAGE TOOLS PREFLIGHT
python3 -B ops/orbstack/data_review.py admit REPO REVISION PACKAGE TOOLS PREFLIGHT/preflight.json APPROVAL
python3 -B ops/orbstack/data.py PACKAGE TOOLS RESULTS --review APPROVAL
python3 -B ops/orbstack/data_review.py reconcile RESULTS PREFLIGHT/preflight.json
```

Stop on any failed step. Admission verifies Git bytes and archive, compares an independent Linux staging result and issues a single-use DATA review. BASE grants cannot substitute. Expect separate forced rollback, two fresh runs with refused reapplication, six suites, 14 distinct grants, quiescence, oracle and confirmed retirement. The final command reconciles existing evidence without restarting any target. Preserve the journal after interruption and reconcile ownership and effects before any retry. Keep all fixture roles out of shared environments.

The isolated runtime adds a companion record to the rollback and both exercise journals. The existing DATA-v1 grants stay unchanged. Target A applies the two migrations together. Target B commits the customer migration and opens a new connection before upgrading. Check the prior revision after rolling back the runtime schema on the negative target. Require two distinct sessions, one successful resume, denied cross-owner and cross-workspace reads, and seven admitted child journals per exercise. The two runtime workers stop after committing their checkpoint and continuation, before acknowledgement. These observations cover synthetic database recovery only. They cannot authorize a model, establish Workflow recovery or grant hosted customer access.

## Isolated customer browser rehearsal

The temporary site login protects all three application pages. Generate the Sensitive Production verifier bundle TURAS_BUILD_ACCESS in a trusted process with provision(localAccounts()) from src/access.ts using the ignored local account environment. Generate TURAS_SESSION_KEY separately as 32 random bytes encoded in lowercase hexadecimal. Pipe both values directly to the Vercel CLI over stdin. Never print them, put them in command arguments or provide them to Preview. Rotate either secret and redeploy to invalidate outstanding sessions. Sign out removes the current browser cookie. Sessions expire after eight hours. Retire this gate when the permanent identity provider replaces it. These logins grant no database roles.

Before merging and after deploying the login, require a successful live check with `python3 ops/review/sign-in-firewall.py` from the trusted operator checkout. The handler restricts hosted password verification to this Production project. To diagnose a failed check, run `vercel firewall rules list --project turas` and inspect the live **Turas sign-in rate limit** with `vercel firewall rules inspect RULE_ID --project turas`. Require an enabled IP-based rate limit of 10 requests per 60-second fixed window for method POST and path /session with rate_limit on excess. Verify again after deployment. This rule protects sign-in and sign-out across instances. Stop release if the rule is absent or broader access is possible. Also require **Turas shared password check** with API ID `turas-password`, the same limit and window, and the SDK key header `x-vercel-rate-limit-key`. The app uses the platform IP as the key. Vercel counts regionally. Missing or unavailable SDK checks stop password work with 503 after at most a two-second fetch timeout. A limit returns 429. Sign-out needs only the edge rule. If the policy cannot be restored, roll back to the protected Basic Auth deployment and verify anonymous denial. Each process separately caps password work at four concurrent and 30 per minute to bound resource use.

Anonymous Production smoke expects a no-store redirect only to /login. Preview verifies the login UI and excluded route 404s without either secret. The clean local WebKit build uses generated credentials for sign-in, session and sign-out checks, assets, response headers, general chat and unavailable customer pages. Isolated VIEW uses only disposable synthetic credentials over loopback. Do not configure a hosted fixture or database binding.

For the synthetic exercise, follow DATA-v1 through admission. Use a separate Linux ARM64 copy of the exact application export with the reviewed lock and offline dependencies. Approve its digest independently. Keep the approved operator, checkout, installed packages and private journal separate. Use the pinned Playwright and Node images in the existing isolated OrbStack context. Run these commands from the trusted operator copy, using absolute paths and fresh private output directories.

```sh
python3 -B ops/orbstack/view.py LINUX
python3 -B ops/orbstack/view.py LINUX --approved SHA256 --registry REGISTRY
python3 -B ops/orbstack/view_join.py PACKAGE TOOLS RESULTS APPROVAL LINUX SHA256
python3 -B ops/orbstack/data_review.py reconcile RESULTS PREFLIGHT/preflight.json
```

The joined command replaces the ordinary post-admission DATA invocation. It verifies source equality before substituting the test composition root in an isolated container. Two tabs straddle the interrupted review. Require DATA reconciliation, unique retired browser owners for both targets, four passing phase records and a matching private view.json. Check one changed finding, one decision and recipient effects of two, zero and one across the three delivery cases. Scripted answers incur no model calls. Keep failure records private. Reconcile exact targets and owner labels before retrying with a fresh admission. Never publish ports or enable the test adapter in a deployment.
