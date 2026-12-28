# Turas security review context

## What this codebase does

Turas is a Next.js application under development. The repository includes a web shell, server-side domain logic, native Vercel CI scripts, and PostgreSQL domain migration and integration adapters. Neon is the intended permanent PostgreSQL store. The local database and its data are disposable rehearsal resources, but `tests/integration/migrations/002-customer.sql` is currently the sole source of domain DDL. Code location alone does not make that migration safe for Production.

## Auth shape

The application does not yet have a production user authentication provider or protected domain API route. Three username/password pairs in an ignored local environment file are for build/test only; their values are never part of the scanned source and they do not authenticate a production database session. The integration adapter sets transaction-local `turas.*` PostgreSQL settings. A SQL client with the same database role can set custom settings too. The migration defines separate migrator, fixture, service, consumer, verifier and cleanup roles with different grants.

## Threat model

- An untrusted PR can change application code, SQL, tests and CI configuration. Its output and model generated markers cannot grant approval or alter GitHub's required Vercel-owned status.
- A caller with an application database role may try to impersonate another principal, cross a workspace or customer boundary, or invoke a fixture-only function against persistent data.
- A stale grant, cached answer, background delivery or interrupted write may expose withdrawn information or duplicate an effect.
- Private customer content, credentials and reviewer evidence must remain outside public CI output, Preview builds and unauthorized model context.

## Known false-positives

None are preapproved. Test-only code and a local fixture role require reachability analysis; neither label is an exemption. The production identity and connection boundary have not yet been built.
