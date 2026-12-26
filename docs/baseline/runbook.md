# Private baseline runbook

**Scope:** this procedure does not authorize a push, CI activation, paid work, provider changes, merge or deployment. For the current v2 gate, start with [offline startup](#offline-startup), collect [final-package evidence](#final-package-evidence), then use [reconciliation](#reconciliation) and the [protected operator](#protected-operator-and-recovery). Controlled runs do not prove hosted enforcement.

The original spec 001 authorization covered local completion only. Its [independent clean run](#independent-clean-run), [protected handoff on retained A](#protected-handoff-on-retained-a) and local reconciliation are preserved below. A separate fx agent can act as the second contributor, distinct from author, operator and reviewer. The startup and reference sections describe what the launcher and reviewers must establish, not additional runs to splice into the proof.

## Offline startup

Use a disposable macOS arm64 runner with the [reviewed toolchain](toolchain.md), matching Playwright WebKit and system fonts. The runner owner must prepare an integrity-checked npm cache and native binaries before disconnecting. No install scripts. Use a clean profile with telemetry disabled, empty npm configuration, no inherited application credentials and OS-enforced egress denial except loopback. Test denial against a reserved documentation address before startup. Never change a developer profile, set application environment variables, or start Next in the private checkout.

1. Record the review revision (or `no-commit`), contributor and a new UUID before installation. Prepare a new empty directory, not a worktree. Match [sourceEntries](../../scripts/baseline/prepare.ts) in both directions. Copy only `package.json`, `package-lock.json`, `tsconfig.json`, `next.config.ts`, `biome.json`, the reviewed `turbo.json`, approved `.ts`/`.tsx` files under `src`, `scripts` and `tests`, both `tests/integration/migrations/{001-baseline,002-customer}.sql` files and any approved root `agent/` Markdown or TypeScript. Never include `src/agent/`, operator code or bootstrap shell scripts. No `.env*`, links, credentials, private material, Git metadata, dependency directories, caches, `next-env.d.ts` or prior outputs. Keep evidence outside the runner per [ledger](ledger.md).
2. Compare `node --version` and `npm --version` to the pins. In the trusted launcher, call `prepare(root, review, used)` from a trusted copy of `scripts/baseline/prepare.ts`. Supply independent `{run, digest, isolated, node, npm}` and an exclusive registry of previously used IDs. Persist the new ID before launching npm. The digest is SHA-256 of compact JSON of sorted `[relative path, lowercase SHA-256 of bytes]` rows. Never approve the staged tree against itself. Stop if isolation, identity or input hashes are uncertain.
3. In that directory run each command below. Capture exit status, elapsed time and non-sensitive outcomes under the same ID. Any nonzero status stops acceptance. On a cache miss return to controlled preparation; do not enable network during verification.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm run lint
npm run typecheck
npm test
npm run build
npm run smoke
npm run worker
```

The tests include malformed/missing [owner settings](settings.md) and invalid job handles. Smoke owns loopback port 3000 and must release it. If occupied, stop and ask the listener owner; never reuse or kill it. Expect an empty `main`, title and language in WebKit, 404 for private routes, and an idle worker with a passing observation. For manual inspection only, use `npm run start` and stop it before smoke. Rehash the exact input list after execution and compare with the review, including the lock. Preserve failures and discard only disposable runner outputs; use a fresh run ID after changes. This local sequence is not hosted, storage, reference or independent handoff acceptance.

## Private reference comparison

In a separate offline copy mount the private originals and register (`docs/baseline/sources.md`) at sibling `../reference`, read-only. Keep `../evidence` and `../evidence/visual` private, canonical, mode 0700. Never copy those directories to build inputs, caches or CI. Use `npm run inventory` first: without a reviewed list, expect exit 2 and a new `candidate.json`. An independent maintainer must compare all records and cases and supply the exact approved records, cases, version and reviewer as `inventory.json` (0400). Resolve omissions at the owner; never edit sources to make them match.

For first review only, `node scripts/baseline/corrections.ts` creates a separate overlay and proposal and exits 2. A different reviewer checks every original/corrected digest and label change, supplies `corrections.json` and independently measures the browser and font calibration for `platform.json`. See `Approval` in `scripts/baseline/corrections.ts` and `Calibration` in `tests/browser/references.config.ts`. Do not accept calibration from another image. Run `npm run inventory` then `npm run references`. Capture results are private per-run directories. Review the original layout results, separate PDF digest, paths, focus, blocked dependencies and every pixel difference before providing `baseline.json` per `verifyImages` and `reviewed`. The first run cannot approve itself. Rerun against that immutable review; stop on drift or unexplained differences. Keep original defects separate from the narrow correction.

## Final package evidence

For v2, freeze the private inventory, approved outgoing Git tree and application projection separately per the [ledger](ledger.md#v2-decision-and-attempt-records). The author and a distinct second contributor each use a new clean copy of the **same final revision and input**. Repeat startup, reference comparison, the six-step aggregate and the linked deliberate failure and correction below. Independently review the current launcher and collector first: do not reuse a helper that assumes `no-commit`, an obsolete path list or v1 output. Keep captures and refusal checks private. The maintainer verifies actual suite membership against the approved files and [application floors](../../scripts/baseline/check.ts) (280 mandatory cases across the current suites), not just a green total.

The storage operator obtains independent review of the final package for fresh BASE A/B, recovery A, both cleanups and separate retained-A handoff and retirement as below. Also obtain the **separate** [DATA01–05 rehearsal](../../specs/002-customer-data-foundation/quickstart.md#3-supervised-integration-rehearsal) with its own reviewed supervisor, rollback target, distinct fresh A/B, operation grants, verification and cleanup. Never share targets, permissions or receipts across the procedures. Record denials and verify retirement even after failure. No prior-package exception. Reconcile local results privately before collecting real hosted proof; this step alone cannot pass the default verifier.

### Operator checks

From a separate approved isolated tools copy use the pinned Node, no network or live credentials. The host captures each stdout into a **new private regular file** outside the source tree (`core.json`, `workers.json`; substitute their absolute paths). Check both exits independently. Use these exact sorted paths, not an unchecked glob:

```sh
node --test --test-reporter=./scripts/baseline/check.ts \
  ops/review/tests/acceptance.test.ts ops/review/tests/aggregate.test.ts \
  ops/review/tests/baseline.test.ts ops/review/tests/catchup.test.ts \
  ops/review/tests/ci-dependencies.test.ts ops/review/tests/ci.test.ts \
  ops/review/tests/decision.test.ts ops/review/tests/evaluation.test.ts \
  ops/review/tests/export.test.ts ops/review/tests/gateway.test.ts \
  ops/review/tests/github.test.ts ops/review/tests/inventory.test.ts \
  ops/review/tests/issues.test.ts ops/review/tests/main.test.ts \
  ops/review/tests/managed-status.test.ts ops/review/tests/managed.test.ts \
  ops/review/tests/meter.test.ts ops/review/tests/readiness.test.ts \
  ops/review/tests/recommendations.test.ts ops/review/tests/records.test.ts \
  ops/review/tests/release.test.ts ops/review/tests/smoke.test.ts \
  ops/review/tests/storage.test.ts >core.json
```

Only in the private worker stage, with an empty environment and independently pinned offline runtime, inputs and dependencies (no public pin files):

```sh
node --test --test-concurrency=1 --test-reporter=./scripts/baseline/check.ts \
  ops/review/tests/worker-calibration.test.ts ops/review/tests/worker-review.test.ts \
  ops/review/tests/worker.test.ts >workers.json
```

Only after **both** exits are zero, run the trusted [coverage verifier](../../ops/review/coverage.ts) on those unchanged files. Require 623 core tests in 23 files and 14 worker tests in three files (637 total), no skips, substitutions, cancellations or todos. In the locked Python environment also run the controlled evaluation tests. Retire the private worker stage and verify cleanup.

```sh
node ops/review/coverage.ts 3<core.json 4<workers.json
python3.12 -I -B -m unittest discover -s ops/review/evaluation -p 'test_*.py'
```

## Independent clean run

**Historical local-001 kit:** the following names, `no-commit` identity and collector expectations describe the original rehearsal, not a v2 release recipe.

Use the private, owner-supplied macOS runner kit. In these commands replace `D` with its canonical absolute directory and `NAME` with a **new**, unused name beginning with `second` for the second contributor or `author` for the author (e.g. `second1`, `author1`; letters, digits, hyphens and underscores only, 61 characters maximum). These are placeholders, not environment variables. Run from the private repository root with Python 3.9+ and assertions enabled. The kit is not in the checkout. Do not use a helper from an old copy, `prep`, the partial `startup` filter or an unpinned system npm.

1. Confirm the owner supplied the reviewed final package digest and path list, `no-commit` revision, isolation and egress-denial evidence, reviewed helper versions, pinned runtime, cache, empty npm configs, browser and fonts. Check that `D/reference`, `D/evidence` and `D/evidence/visual` are private directories with the immutable approvals above. The kit must keep private sources and evidence out of the package and build. Without these prerequisites stop and name the runner owner; do not create replacements or fetch missing tools.
2. Inspect `AGENTS.md`, `design-references/README.md`, the roadmap, source register and both original assembler scripts. Check the single root policy, preservation record and Git state without printing private contents. Check the approved package paths for unexpected additions, links or sensitive filenames **before** copying. Reserve port 3000 and exclusive WebKit use with the operator. Run one contributor at a time; the author must finish first. Stop on any unexpected status and keep the failed evidence.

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

`npm run check` is the six-part offline aggregate. Run `npm run worker`, `npm run test:storage -- --case denials` and `npm run test:gate` separately. The last command requires write access to a disposable sibling directory and the staged npm cache; it must identify one deliberately failing assertion, remove the child copy and pass the untouched aggregate. Retain the linked failure and clean observation. In v2, `npm run ci:gate` **always refuses** with exit 2 and directs the caller to the protected operator. It does not run checks or consume review files. Probe `npm run verify:baseline` without detached approval too; require exit 2. Neither refusal is milestone acceptance.

### Local OrbStack rehearsal before Preview

[Constitution 1.2.0](../../.specify/memory/constitution.md#platform-and-data-boundaries) explicitly permits agents to create and retire two disposable, run-owned OrbStack databases for this spec. No further provisioning exception is needed for this local pair. This is not permission for cloud resources, shared targets or other providers. Follow the [supervisor settings](settings.md#local-orbstack-supervisor), [isolation contract](../../specs/001-establish-build-baseline/contracts/isolation.md) and [ordered validation steps](../../specs/001-establish-build-baseline/quickstart.md#5-prove-actual-storage-only-after-authorization). Stop before access if the supervisor, admission checks or isolation cannot be verified; never substitute a simulation, reset or second schema.

Use the independently reviewed `ops/orbstack/run.py` supervisor outside the clean application package. Record the pinned arm64 image identity, two distinct container IDs, loopback identities and certificate fingerprints, never secrets. Run the same reviewed migration and checks: fresh A, fresh B, recovery on A, then separate cleanup for every admitted run, including on failure. Check each result before advancing.

Before either fresh start, an independent operator reviews the restricted package and supervisor, then recomputes `storageManifest()` with the pinned Node, npm, TypeScript and pg on the Linux arm64 execution platform. The digest includes platform and architecture; do not reuse a macOS digest. Check effective versions and cached dependency integrity before every protected invocation. Keep this versioned digest, reviewed revision and full input digest separate. The transitive scan only supports literal imports and known worker and SQL entries. Review all non-import edges and external runner policies before approving; unsupported dependencies must block the run. Withhold approval on any uncertainty. Retain the exact read-only package for separately authorized cleanup, even on interruption or candidate drift.

From the operator-controlled checkout on Apple Silicon, use Python 3.9+, the local `orbstack` Docker context and the cached image digest from [settings](settings.md). Stage the official checksum-verified Linux arm64 Node 24.24.0 distribution (including npm 11.21.3) separately. Use a clean installed package from step 2 of the quickstart, not the checkout. **Only for the original pair**, substitute canonical absolute paths outside the repository for `PACKAGE` (installed copy), `TOOLS` (Linux distribution), `PREFLIGHT` and `PRIOR` (separate new directories) and `APPROVAL` (independent verdict).

```sh
python3 -B -m unittest discover -s ops/orbstack
python3 -B ops/orbstack/run.py PACKAGE TOOLS PREFLIGHT
# Stop for independent review. This first invocation never starts PostgreSQL.
python3 -B ops/orbstack/run.py PACKAGE TOOLS PRIOR --review APPROVAL
```

The reviewer checks both operator files, staged dependencies, the image, storage closure, package hashes and denial tests. They independently reproduce `preflight.json` and deliver a private 0400 regular file in an operator-owned 0700 directory: `reviewer` (identity), `approved` (true) and `review` (the complete independently checked preflight object). Authenticate its provenance outside the candidate process. A matching JSON file alone is not authority. Do not substitute the preflight output itself. A changed fingerprint requires a new review.

The test migration includes one permanently inactive control assignment outside the admitted run namespace. It has no sample or file. Verify its exact contents and row identity along with extension, history and journal identity on both sides of cleanup. Never clear that control to make a destination appear fresh. Keep pre-DDL observations, migration and seed hashes, per-operation results, receipts and cleanup evidence outside the run root. After both initial proofs, recovery and both cleanups, the trusted collector can check the private regular 0400 JSON record `{manifest, a, b, recovery, cleanup}` on stdin with `node tests/integration/storage.test.ts`. Never accept a sample fixture as a real result. Reconcile those observations with the [local ledger](ledger.md) and operator attestations. Collect hosted verdicts separately before Preview. If a run was admitted but cleanup or receipt ownership is uncertain, quiesce it, retain its journal, and request explicit renewed cleanup authority. Never retry as fresh.

Run cleanup removes only recorded synthetic rows and files. Keep initialized A available for the separately gated BASE05 handoff; never substitute a newly provisioned A or rerun its migration. When no longer needed, retire only verified run-owned containers and temporary material, confirm removal and retain sanitized evidence separately. If A cannot be retained safely, record the handoff as blocked.

## Protected handoff on retained A

**Operator only:** before approval require the independent local BASE01–04 verdict, both complete contributor runs, verified pair oracle and cleanup records, stopped A with the original identity and leaf pin, and a fresh review of the supervisor, helper and read-only boundary. Recompute the Linux arm64 storage manifest on the final package and compare it with the frozen pair manifest. If any covered dependency changed or the comparison is uncertain, reopen the proofs. Keep the original pair package digest; never edit earlier evidence. Do not rerun `run.py`, reset a database or substitute a new A for handoff.

From the operator-controlled repository root replace `PACKAGE` with the approved installed final copy, `TOOLS` with the reviewed Linux distribution, `PRIOR` with the protected pair results, `PREFLIGHT` and `OUT` with **different new** private output directories, and `APPROVAL` with the independent 0400 verdict for this handoff preflight. Keep approval outside the checkout, package, tools, prior and execution output. Use canonical absolute paths. The first command inspects the retained target but does not start it. Stop for the same independent review procedure as above, covering the new handoff/request digest, prior proofs and executable bytes. Confirm the lifecycle fingerprint (exact container, volume, last start and stop). A restart invalidates approval; reconcile process, journal, runtime, TLS and database shutdown evidence and repeat preflight before proceeding. Never reuse the fresh-pair approval.

```sh
python3 -B ops/orbstack/handoff.py PACKAGE TOOLS PRIOR PREFLIGHT
# Only after independent approval, in an operator session:
python3 -B ops/orbstack/handoff.py PACKAGE TOOLS PRIOR OUT --review APPROVAL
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

The host request signals the operator with a unique request token and waits up to 120 seconds for a matching receipt. The supervisor starts retained A, runs `handoff-a` with a new run and no migration, then `read-a` under UID 1003 via the isolated helper (1002). Only the helper receives the approved read-only sample descriptor and reader access. The supervisor publishes `delivered.json` only after verified handoff cleanup and confirmation that A has stopped. Require `read-a: processed:5:ALDER unavailable unavailable`: exact W1 result, denied control, and delayed read revoked before delivery. Require independent proof of raw-file and credential denial under UID 1003. Link `read-a` and `read-control` to the second contributor's clean-run ID and the new storage run. No credentials, direct paths or caller-selected identities.

**Operator:** wait for terminal status even after delivery. Require the reader and helper to stop and the independently authorized `cleanup-handoff-a` to finish even after a failed read. Check `denials.json`, the operation proofs, `cleanup-handoff-a.json` (verified, zero remaining, controls intact) and `stopped.json`. A delivered result alone does not prove cleanup. On timeout, failure or interruption, preserve the journal, quiesce the run and reconcile receipts and ownership before any retry. Report pending cleanup and obtain renewed authority if needed. Never repeat a request to conceal a partial result.

## Reconciliation

The reviewer independently checks the [ledger](ledger.md#read-only-reconciliation), the contributor and operator proofs and current inputs. Only the trusted runner uses the detached 0400 approval files. From its reviewed package root, with the corresponding private sibling ledger for **each** command, substitute absolute paths to the distinct detached approvals. The first two commands audit local bootstrap and historical v1 respectively; only the last checks a current v2 release. For action decisions the [protected verifier](../../ops/review/baseline.ts) runs the independently installed `scripts/baseline/verify.ts` directly, with no scope argument, in a fresh empty working directory beside private evidence. Never execute candidate package scripts with protected inputs.

```sh
npm run verify:baseline -- --local-001 < LOCAL_REVIEW
npm run verify:baseline -- --history-v1 < HISTORICAL_REVIEW
npm run verify:baseline < RELEASE_REVIEW
```

If a review is unavailable run the corresponding command without redirection; require exit 2. Never pass the local approval to the release check. Before handoff expect local BASE04 verified only after both real starts, recovery, cleanups and all offline evidence; BASE05 outstanding keeps exit 2. At local closeout require exit 0, five verified rows, both deliberate failures linked to later untouched successes and hosted work pending. The default release check must still refuse without actual hosted proof. Report each ID, its owner, observed result, blocker and next action independently:

| ID | Accountable owner | Required proof or remedy |
| --- | --- | --- |
| BASE01 | maintainer | Reconcile the approved inventory, authority and preservation record. |
| BASE02 | application | Repeat clean startup, empty WebKit page, idle worker and safe setting refusal. |
| BASE03 | design | Resolve source or calibration drift; review all comparisons, layout checks and PDF separately. |
| BASE04 | operator | Require the offline aggregate, deliberate failure and recovery, denials, distinct real pair, recovery and both cleanups. Keep release-only reviews outstanding separately. |
| BASE05 | reviewer | Require both prior branches, the independent complete repeat, protected read and denials, separate cleanup and independent review. |

### Managed check handoff

The independently installed host calls `runManagedTask(request, host, cancel)` in `ops/review/main.ts` only for a reserved live run. No CLI flag loads live adapters. Before first dispatch independently pin the approved temporary Ed25519 public key per stable `ci/managed/<64 lowercase hex>` branch, repository 1504831682, owner writer 14141920, precise revision and projection. Do not place a signing key in the task. Only a separately authorized operator may supply one; destroy it when its approved attempts close. No more than two active refs (final and rehearsal), distinct heads, no other writers. Authorize each revision separately. The native launcher discovers routing via public refs, not an assumed CI environment variable. A fresh challenge and the protected provider reader bind the live task; a branch alone proves nothing.

Authenticate `admission` against the latest task, ledger, effective rights, deadline and withdrawal at every stage. Cancel on drift. Require a single-send provider adapter, a clean command environment and exclusive write access. Upload only reviewed public files at `/opt/turas`, not local generated roots. Retain full authenticated command inventory and logs before stopping; wait on the original command ID with `wait=true`. Never repeat a mutation to collect an exit code. Verify stop, removal, project history by immutable session ID and absence of snapshots. Preserve the stage and failure evidence privately. On abandonment, `recoverManaged` requires a separately confirmed abandoned lease and reconciles only the owned resource by deterministic name. On publication ambiguity read back the exact signed status; never resend. Require confirmed ledger and provider evidence via `confirmedPublication` before eligibility. If the operator, observations or writer controls are unavailable, withdraw admission and keep release closed. Roll back to no execution, not the old direct executor. Requalify image, browser, lock or boundary changes before use.

### Repair ownership and provider requests

The protected host calls `runRepair` in `ops/review/main.ts` separately from `review`. Never initiate a public write from the failure callback. First notify the assigned coding agent privately with the verified revision, finding, regression expectation and resubmission procedure. This is notification, not concurrent write authority. For DeepSec, `privateHandoff` must be the exact confirmed `{subject, attempt, reference}` in the same ledger. For independent provider or dependency work use `operator` only after confirming a restricted actionable queue entry. Retain it on denial or outage. Unavailable automation does not clear the failure.

1. Authenticate `current` on every read against repository 1504831682, exact head and base, stable finding identity across retries, actor and installation, access, expiry, assignment, grant, audience and [proposal isolation](ci.md#dependency-proposals). Use one serialized writer. Match verified dependency findings to Dependabot first. For unsupported work assign the private coding agent before dispatch; never reassign an outstanding request. `history` must read all matching PRs and events, including closed, superseded or competing proposals. Reject incomplete history, changed permissions, unexpected files or scripts, sensitive metadata, direct writes, force pushes, self-approval and deployment changes.
2. Dependabot is observation only. Keep Agent writes disabled until the live rehearsal qualifies them. For a supported linked-project finding, verify Chat and narrowly scoped permissions, select the exact finding in [Security Review](https://vercel.com/docs/agent/security-review/usage#fix-a-finding-with-vercel-agent) and bind the single-use `request` adapter to **Fix with Vercel Agent**. Verify the intended branch, actor and unchanged authorization immediately before the one explicit new-PR request. No arbitrary Chat payload, private DeepSec text, existing PR edits or unlinked project. If a supervised request cannot be reliably fenced, omit the adapter. Do not invent a REST endpoint. On lost acknowledgement reconcile by authenticated readback only. Preserve reservation on cancellation; on drift withdraw the grant, suspend writes, keep quarantine and investigate privately.
3. `proposed` records one active PR, exact branch, head, base and approved diff. It is not approval. Require a regression test, newly authorized controlled publication, complete checks and current independent DeepSec and prompt decisions for that exact change. Derive `review` only from the authenticated regression receipt and fresh `aggregateReview` joined to the approved source PR and projection. `rechecked` confers no release rights. Reopen review on any change; never transfer a green result to another PR. Keep the original failure and link correction evidence privately.

## Protected operator and recovery

**Do not push or deploy under this runbook.** Use the [release gate](ci.md) and [release contract](../../specs/003-enforce-ci-gates/contracts/release.md). The sole built-in CLI, `node ops/review/main.ts --rehearse`, exercises controlled fixtures only. All commands below are selectors for the independently installed [runOperator(command, host)](../../ops/review/main.ts), **not CLI arguments**. The operator supplies authenticated adapters, private records, a trusted clock and current grants. Without the host or verified controls, stop.

1. **Publisher:** verify the complete outgoing history and tree, rights, installation controls, provider isolation and absence of every automatic deployment path. In the approved installed projection use `./node_modules/.bin/turbo run ci:checks --dry=json`; expect only `ci:checks`, no deployment dependency, cache disabled and tags `ci`, `ci:os:ubuntu`, `ci:oidc:none`. This is graph inspection only. Do not retire existing protections before verifying their replacement.
2. **Budget owner:** set the authorized push and attempt counts. Use `budget.unit: 'attempts'` and `maximum: 1` for native CI. Call `reserve` once **before** each authorized dispatch; it returns pending, never pushes. Reconcile concurrent work and require authenticated shutdown for each terminal attempt. Keep attributable charges separately when available. Keep operational timeouts and cancellation controls. Before a PR or invocation exists, use the exact preflight binding. Never extend a budget implicitly. Paid assessments require separate scoped caps and grants; a native reservation is not permission for model calls.
3. **CI operator:** only with authorized read access, inspect `vercel ci list --git-branch <branch> --commit <sha> --json` and `vercel ci inspect <run> --attempt <n> --json`. Independently reconcile all pages, retries, attempt tree and unfiltered terminal task logs against the approved operation, execution and team. Require one `TURAS_CI_REQUEST_V1` and one `TURAS_CI_RESULT_V1` in the native logs, one corroborated `TURAS_CI_V2 ` summary in the private verification command output, actual uncached checks, one build and WebKit on that build, cleanup and independent proof of OS controls. Preserve measured cost and resources per [ledger](ledger.md#v2-decision-and-attempt-records). Require fresh and repeated hosted success on the same frozen final PR, and separate non-mergeable failure/correction trials. Only the latest attempt counts; missing or contradictory proof blocks.
4. **Protected reviewer:** use `ready` for readiness only, `check` for manual readiness and advisory catch-up, or `tick` for authorized scheduled catch-up. Re-read live PR and timeline; a ready transition needs a new decision, not a dummy push. Draft, withdrawal or expiry invalidates eligibility. Reuse only still-compatible execution and assessment evidence. Changed tested content, base, projection or execution policy requires fresh execution. Verify independent DeepSec and the [prompt verdict](../../specs/003-enforce-ci-gates/contracts/review.md), including evaluation, tuning, rollback and human approval for changed uses.
5. **Release operator:** `review` checks Preview eligibility; `guard` checks merge eligibility. Both require current terminal evidence and verified shutdown or, for priced grants, actual charge evidence. A verified security finding fails CI immediately and triggers the [private repair handoff](ci.md#operator-budget-and-recovery); recover the original attempt separately. Revalidate the default baseline, complete active `tasks.md` including follow-ups, per-task proof, protected project and action grant. Missing, reopened, altered or stale evidence blocks. Only the dedicated App writes `Turas / release`; Preview eligibility leaves merge pending. Merge also needs actual immutable Preview WebKit evidence, strict current-base protections and matching prospective tree. No selector deploys or merges. Production needs separate authority for the verified merged revision, actual smoke and cleanup. Track final spec-owned cleanup after confirmed Production; do not delay run or post-merge cleanup.

**Diagnosis and recovery:** within five minutes identify the failed check, elapsed time, owner role and safe next action from the redacted status and private evidence. Known failure (1) dominates unavailable proof (2); pending is not pass (0). Route failed assertions to the application owner, setup or missing attempt proof to CI operations, and expired or withdrawn decisions to the independent reviewer. Preserve failures and obtain fresh evidence after correction. Reconcile lost check or issue acknowledgements by exact identity before any repeat; never assume a timeout means no write.

After interruption, freeze dispatch and keep the reservation. Use `recover` for authenticated terminal readback and settlement, not publication. If still uncertain and expressly permitted, `cancel` can request cancellation once; recheck with `recover` until terminal proof is available within the approved bounds. Even before PR and invocation, the preflight host can recover or cancel with a separate unexpired recovery grant bound to operation, execution and team, explicitly permitting cancellation when needed. Verify the original binding and receipt. For native attempt grants with unavailable cost, bind the precise attempt in the recovery grant and supply a distinct authenticated shutdown digest with `cost: null`. Never substitute zero. Priced grants still require actual cost. If ownership, cleanup, terminal state or required evidence remains uncertain, keep the hold and escalate to the operator; do not redispatch or discard the journal. On control drift stop the route, preserve existing protections and restore only independently approved settings under separate authority.
