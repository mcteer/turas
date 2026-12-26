# Offline toolchain review — 2026-12-22

Use the [support, alternatives and provider references](../../specs/001-establish-build-baseline/research.md#2-which-stack-and-isolation-boundary-base02). Pin the [Node LTS distribution](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt) (24.24.0, MIT and bundled notices) and bundled npm 11.21.3 (Artistic-2.0); verify the archive checksum before extraction. Do not use the host's newer Node major or change global settings.

| Packages | Role and license |
| --- | --- |
| Next 16.5.3, React and react-dom 19.3.1 | MIT; App Router only, no generated starter or remote fonts |
| TypeScript 6.0.3, Playwright and @playwright/test 1.66.1 | Apache-2.0; explicit no-emit check plus WebKit 27.2 (2413 on tested platform) |
| Biome 2.6.11 | MIT OR Apache-2.0; Next-aware lint and formatting without ESLint plugin version coupling |
| Turbo 2.11.17 | MIT; Vercel CI selection, not local test caching |
| pg 8.23.1 | MIT; direct sessions for authorized integration only, no embedded server |
| @types/node 24.19.5, react 19.3.4, react-dom 19.3.0, pg 8.23.1 | MIT; matching runtime majors |

Preparation on macOS 27.2.1 arm64: npm registry SHA-512 integrity for all resolved tarballs; `npm audit` reported zero known vulnerabilities, `npm audit signatures` verified all 51 installed packages and 27 attestations. Signatures are not build provenance; not every package has an attestation. Recheck at each refresh and on each runner platform. Lifecycle scripts disabled. Verified native Biome and Turbo, Next CLI, compiler, pg module load, headless WebKit launch and system font check. Do not infer Linux compatibility from this run. Use [Neon's extension matrix](https://neon.com/docs/extensions/pg-extensions) only for planning: require PostgreSQL 18 and pgvector 0.8.7 on both actual owner-attested targets before using them. No live compatibility claim.
