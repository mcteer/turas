# BASE04 native CI and release decisions

Vercel CI runs the repository checks and publishes `Vercel CI` to GitHub. `main` requires that status from Vercel App 8329 with strict current-base protection. This is the ongoing PR gate; a failed, pending, missing, stale or wrong-source result blocks merge. The separate evidence issuer and per-PR private ledger are retired from this gate. Historical baseline verification remains available for Spec 003 completion and audit, not routine PR eligibility.

## Execution

1. `//#ci:checks` runs lint, typecheck, mandatory tests and the existing security checks without a deployment dependency. It bypasses Turbo caching. A Git Preview may build the same commit in parallel.
2. `//#ci:deepsec` follows passing checks and scans added, modified and renamed application files from the protected `main` merge base, except `tests/integration/migrations/002-customer.sql` using DeepSec direct mode and `zai/glm-5.2`. It verifies a clean tracked HEAD, complete selected/ignored partition and revalidation of all selected-file findings. Keep model-written finding titles out of the public verdict. A verified empty changed-code set passes without a model call; an unverifiable diff blocks. Unresolved, uncertain, unavailable or failed scans block. The task is uncached and Vercel Remote Cache is disabled for this graph. Vercel starts dependent tasks in isolated environments, so their Turbo dependency traversal can run DeepSec again; inspect every invocation and keep the required status failed if any is unresolved. Do not change the model, suppress findings or switch executors as a recovery tactic.

   **Temporary build/test exception:** The owner approved excluding only `002-customer.sql` from the AI file list while production identity is deferred. The native verdict names this exclusion. CI pins the exact approved SQL digest and fails on any edit until the exception is reviewed again. The rehearsal database guard and migration/security tests remain mandatory. Remove the exclusion and redesign the SQL identity boundary before any production domain migration or route is enabled. This is not a false-positive verdict or permission to deploy the fixture grants to Neon.

   Each isolated scan stages the versioned [project context](../../scripts/baseline/deepsec-info.md) as DeepSec's `INFO.md`. Its exact bytes are pinned by `ci-deepsec.ts` before any model call; a context edit requires a reviewed pin update as a CI control change. It states the actual auth and Neon boundaries and grants no preapproved false-positive exemption. Changed reviewed CI shell scripts enter the scanner input; all reviewed scripts remain in the fingerprint, and the scanner child receives only its scratch home, executable path and Gateway credential. Review file-admission changes as CI security-control changes too. Model output can still vary; inspect the private report in an isolated reproduction when a finding needs diagnosis, and require a fresh changed-file scan after a code correction.
3. The prompt task checks both sides of moves against the verified base. Only the complete isolated Turi package can stage after the deterministic tests and DeepSec pass. Introduce the regression suites in an earlier control PR. Do not mix instructions and changes to their tests, evaluator or build controls. Unknown prompts and incomplete packages block. DeepSec's `INFO.md` still requires its reviewed digest and scanner check. A PR can stage a candidate but cannot select a live instruction version. Standalone control changes report inactive even before registration. Once registered, changes to runtime inputs and CI controls must land separately.
4. `ci:webkit` depends on checks, DeepSec, prompt and `//#deployment`. On a PR it uses `ci:oidc:deployments` only to test the exact immutable HTTPS Git Preview for the commit. Its origin parser binds the Turas project and Vercel team scope as well as the deployment-host shape; a project or scope change requires review. On the exact fetched protected `main` HEAD, Vercel supplies a Production deployment: the task validates that identity and reports Preview WebKit as not applicable without opening Production or emitting a browser pass. A stale main run or PR cannot use that path. It must finish after the earlier gates. The task has no issuer token scope or receipt call.
5. Inspect the current Vercel invocation and GitHub required status before merge. A successful deployment alone is insufficient. Report the first known failure promptly with stage, owner and safe next action; preserve private findings and link each correction to a fresh full run.

## Private activation

The native task emits the prompt inventory and a separate staging decision. Treat `inactive` as requiring private evaluation. A Git merge or `unchanged` result never confers model access. The hosted app has no Turi activation path. Keep synthetic rehearsals separate from any live promotion.

At promotion, use the protected reviewer revision and trusted clock. Compare the candidate to the last active revision using independently signed complete inventories. Bind every Turi use to `runtimeDependencies` and its ordered parts, including its scope, owner settings, tools and instructions. Run the existing private bounded evaluation on the changed uses. Keep holdouts, review keys, comparison and rollback evidence outside the candidate. A new use requires independent approval. The existing restricted wording policy applies only to proven eligible edits.

Use `activationTarget` from the protected reviewer before changing selection. Supply authenticated worker assessments, the current withdrawal list and independent decisions. A positive result names only the exact candidate revision. Compare and swap the expected active base atomically against that result. On any failure, including conflicting promotion, retain the previous version or stay disabled. A rollback must restore a previously vetted selection with current authorization. Never select by reading the latest checkout. There is no hosted evaluator, CI approval exchange or automatic promotion.

## Commands and evidence

| Command | Purpose |
| --- | --- |
| `npm run check` | Local checks, build and local WebKit smoke in the reviewed clean package. |
| `npm run test:gate` | Deliberate local failure and correction rehearsal. |
| `npm run ci:checks` | Native pre-Preview lint, typecheck, test and security summary. |
| `npm run ci:webkit` | Exact Preview browser smoke after native dependencies pass. |
| `npm run ci:gate` | Historical fail-closed placeholder; always exits 2 and is not the GitHub gate. |
| `npm run verify:baseline` | Read-only historical or Spec 003 feature-completion reconciliation; not a per-PR merge command. |

For Spec 003 completion, retain one-time evidence of a failed required check, corrected GLM 5.2 pass, task ordering, exact Preview smoke, GitHub protection readback and control-change denial/rollback. An authenticated provider result is needed for hosted claims; local fixtures and markers alone do not establish them. Preserve baseline, prompt, repair and storage audit material under their own access rules.

## Budget and recovery

The only current domain DDL, `tests/integration/migrations/002-customer.sql`, is confined to the protected DATA rehearsal databases by an opening database, role and PostgreSQL-version guard. Its fixture and service grants are for synthetic build/test data. The fixture role cannot call `change_assignment` directly; DATA01's lock tests use a wrapper limited to the fixed synthetic identities and admitted rehearsal databases, without producing command receipts or outbox events. The permanent Neon database needs a separate production migration and server-derived identity before those domain functions are reachable there. The temporary Admin/User/Partner passwords stay in ignored local configuration. Production uses a Sensitive verifier bundle and a separate session key. Neither enters the reviewed package or Preview.

Bound provider retries and spend. DeepSec retries an incomplete network, rate-limit or batch-error scan once within the task deadline using its pending/error checkpoints and lower concurrency. A strict partial report can also resume once even when the CLI gives no recognizable error label; all earlier findings must remain in the completed report and receive revalidation. Do not automatically retry quota, budget, credential or model failures. For quota failures, inspect both Gateway credits and active team, project and key budgets; change a shared budget only under owner authority, then rerun the entire native CI attempt. A newer failure supersedes an older pass. Reconcile interrupted repairs before dispatching another, and keep the GitHub gate closed when evidence is missing.

## Dependency proposals

[Dependabot](../../.github/dependabot.yml) covers the two public npm manifest and lock pairs (`/` and `/ops/review`). The review tools package is not for registry publication or application installation. Only this exact YAML file is a public control under `.github`; no workflow or private manifest is eligible. Monday version checks allow three open routine PRs, group minor and patch proposals, and leave majors separate. [Security updates](https://docs.github.com/en/code-security/dependabot/dependabot-security-updates/about-dependabot-security-updates) require the dependency graph, alerts and the separate repository setting. They do not wait for Monday or share the routine group. Never enable auto-merge.

The root update stream includes the pinned `deepsec` package. Review each proposed version and lockfile change, refresh the reviewed CI lockfile digest, and require a full native CI run before merging. Keep `zai/glm-5.2` as the scanner backend unless the owner separately changes that decision. The Dependabot configuration becomes active only after it reaches the default branch.

**Quarantine untrusted proposals** before they can invoke privileged setup or deploy. Verify effective update and actor restrictions, including delayed events and pending writes. Never deploy an untrusted bot proposal. A filter inside a job is too late. Check history, resolved sources, integrity, scripts, exact pins and lock parity. Submit only independently reviewed bytes on an authorized ref. Keep ordinary authorized isolated Git Previews enabled. If source isolation cannot be verified, block the affected route and escalate.

After authorized merge, independently verify the schedule, alerts, update policy and an authentic proposal. On drift, stop affected admission, preserve evidence and reconcile outstanding proposals. Restore prior protections only with separate authority and verified readback. Never silently disable alerts or change settings as a test.

## Action gates

- **Automatic Preview:** use only the authorized isolated Git Preview for the candidate commit. It may build in parallel with core checks and does not itself grant merge.
- **Merge:** require the latest Vercel-owned `Vercel CI` success on the exact PR head and current base, strict required-status protection, authorized PR-only update, and any applicable protected-control review. Verify exact Preview WebKit evidence from that run. A new head or base needs a fresh passing result. No per-PR issuer decision or `Merge eligible` receipt is required.
- **Production:** require separate authority for the merged revision and post-deployment smoke. Vercel Deployment Checks may protect promotion after their selected tasks and missing-task behavior are qualified; they are not an alternate PR status.

## Protected routine repair inbox

Use one authorized repair owner for a stable private finding. Verify current assignment, exact candidate and attempt, access, review generation, policy and retry budget before delivery and pickup. Send only an opaque reference through the existing private queue. Require an authenticated acknowledgement bound to that operation. On lost acknowledgement reconcile existing delivery before retrying; never dispatch a duplicate or reset the budget on a new head.

Require a regression test, independently reviewed correction and separate verification of a fresh full run for the new revision. Independent recheck is not release approval. Exhausted budget, missing owner, uncertain delivery or a control change requires escalation. Preserve prior assignments and receipts for audit, never as new authority. See [repair ownership](runbook.md#repair-ownership-and-provider-requests).
