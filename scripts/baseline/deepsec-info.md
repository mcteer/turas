# Turas security review context

## What this codebase does

Turas is a Next.js application under development. The repository includes a web shell, server-side domain logic, native Vercel CI scripts, and PostgreSQL domain migration and integration adapters. Neon is the intended permanent PostgreSQL store. The local database and its data are disposable rehearsal resources. `tests/integration/migrations/002-customer.sql` is the only domain DDL currently in the repository; its opening guard permits only the DATA rehearsal database names, role and PostgreSQL version. The protected runner separately attests isolated targets. No production domain migration or application database route exists yet.

## Auth shape

The application does not yet have a production user authentication provider or protected domain API route. Three username/password pairs in an ignored local environment file are for temporary build/test Basic Auth; their values are never part of the scanned source and they do not authenticate a production database session. The isolated integration adapter sets transaction-local `turas.*` PostgreSQL settings. A SQL client with the same database role can set custom settings too. The rehearsal migration defines separate migrator, fixture, service, consumer, verifier and cleanup roles with different grants. The fixture role has no direct execute grant on `change_assignment`. DATA01's lock tests use `fixture_change_assignment`, which admits only the fixed synthetic workspace, Admin, Partner and customer IDs on the disposable rehearsal databases; it produces no command receipts or outbox events. `account_bindings` also denies use outside those disposable rehearsal databases if a function is copied independently of the migration guard. The production data adapter must derive tenant identity from a verified server account before it is enabled. The owner approved a temporary exclusion of this one migration from AI review; CI pins its exact SHA-256, so editing the excluded SQL fails until that exception is reviewed again.

The separate BASE04/05 storage adapter in `tests/integration/admission.ts` exposes a metadata shape validator for offline tests. It cannot authorize a storage operation. Its runtime `authenticate` entry first reads an exact root-owned, read-only descriptor from stdin, checks the grant's UID against the process UID and the reviewed package fingerprint, and only then opens role credentials. The baseline reconciler requires its protected storage operator to be distinct from the author, second contributor, reviewer and CI runner. No application route calls this adapter.

The empty App Router guard in `scripts/baseline/web-boundary.ts` rejects alternate root and `src` entry names before parsing the allowed web files. Its AST check restricts JSX element names to `html`, `body` and `main`, rejects nonwhitespace text, markup attributes except `html lang="en"`, assignments and redirect configuration hooks, and requires the reviewed security header names and values. `tests/unit/web-boundary.test.ts` creates alternate files with inert exports, asserts each is rejected, then removes it; those writes are negative test fixtures, not registered Next entry points. The built app is also checked for unexpected content and traffic by WebKit.

## Threat model

- An untrusted PR can change application code, SQL, tests and CI configuration. Its output and model generated markers cannot grant approval or alter GitHub's required Vercel-owned status.
- A caller with an application database role may try to impersonate another principal, cross a workspace or customer boundary, or invoke a fixture-only function against persistent data.
- A stale grant, cached answer, background delivery or interrupted write may expose withdrawn information or duplicate an effect.
- Private customer content, credentials and reviewer evidence must remain outside public CI output, Preview builds and unauthorized model context.

## Known false-positives

None are preapproved. Test-only code and a local fixture role require reachability analysis; neither label is an exemption. The production identity and connection boundary have not yet been built.
