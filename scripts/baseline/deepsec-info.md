# Turas security review context

## What this codebase does

Turas is a Next.js application under development. The repository includes a web shell, server-side domain logic, native Vercel CI scripts, and PostgreSQL domain migration and integration adapters. Neon is the intended permanent PostgreSQL store. The local database and its data are disposable rehearsal resources. `tests/integration/migrations/002-customer.sql` and the additive `tests/integration/migrations/003-runtime.sql` are rehearsal DDL. Their opening guards permit only the DATA rehearsal database names, role and PostgreSQL version. The protected runner separately attests isolated targets. No production domain migration or application database route exists yet.

## Auth shape

The application does not yet have a production user authentication provider or protected domain API route. Temporary build/test sign-in uses password verifiers and a signed session. It supplies no customer database identity. The isolated integration adapter sets transaction-local `turas.*` PostgreSQL settings. A SQL client with the same database role can set custom settings too. The rehearsal migration defines separate migrator, fixture, service, consumer, verifier and cleanup roles with different grants. The fixture role has no direct execute grant on `change_assignment`. DATA01's lock tests use `fixture_change_assignment`, which admits only the fixed synthetic workspace, Admin, Partner and customer IDs on the disposable rehearsal databases; it produces no command receipts or outbox events. `account_bindings` also denies use outside those disposable rehearsal databases if a function is copied independently of the migration guard. The production data adapter must derive tenant identity from a verified server account before it is enabled. The owner approved a temporary exclusion of exactly `002-customer.sql` from AI review; CI pins its exact SHA-256, so editing the excluded SQL fails until that exception is reviewed again. Review all changed runtime SQL, including the scope, expiry and privileges of synthetic bindings.

The separate BASE04/05 storage adapter in `tests/integration/admission.ts` exposes a metadata shape validator for offline tests. It cannot authorize a storage operation. Its runtime `authenticate` entry first reads an exact root-owned, read-only descriptor from stdin, checks the grant's UID against the process UID and the reviewed package fingerprint, and only then opens role credentials. The baseline reconciler requires its protected storage operator to be distinct from the author, second contributor, reviewer and CI runner. No application route calls this adapter.

The App Router shell uses a local scripted general response. It has no authenticated customer context. The proxy supplies a fresh nonce for hydration. The web boundary checks the interactive source files against reviewed hashes, preserves the inert rollback graph and rejects alternate entry points. WebKit exercises the built shell, requests and private-route denials. The loopback read adapter in tests/integration/view-host.ts is test-only. It must remain outside the shipped graph. The view and storage contracts share only the reviewed data types and tab vocabulary.

## Threat model

- An untrusted PR can change application code, SQL, tests and CI configuration. Its output and model generated markers cannot grant approval or alter GitHub's required Vercel-owned status.
- A caller with an application database role may try to impersonate another principal, cross a workspace or customer boundary, or invoke a fixture-only function against persistent data.
- A stale grant, cached answer, background delivery or interrupted write may expose withdrawn information or duplicate an effect.
- Private customer content, credentials and reviewer evidence must remain outside public CI output, Preview builds and unauthorized model context.

## Known false-positives

None are preapproved. Test-only code and a local fixture role require reachability analysis; neither label is an exemption. The production identity and connection boundary have not yet been built.
