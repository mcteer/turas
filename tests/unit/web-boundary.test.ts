import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyWeb } from '../../scripts/baseline/web-boundary.ts';

test('empty App Router accepts only reviewed web entry points and type dependencies', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'web-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src/app'), { recursive: true });
  const put = (file: string, text: string) => writeFileSync(join(root, file), text);
  const config = readFileSync(new URL('../../next.config.ts', import.meta.url), 'utf8');
  put('next.config.ts', config);
  put(
    'src/app/layout.tsx',
    `import type { ReactNode } from 'react';export default function Layout({children}:{children:ReactNode}){return <body>{children}</body>}`,
  );
  const page = 'src/app/page.tsx';
  const empty = 'export default function Home(){return <main/>}';
  put(page, empty);
  verifyWeb(root);
  for (const alternate of [
    'proxy.ts',
    'instrumentation.ts',
    'instrumentation-client.ts',
    'pages',
  ]) {
    const path = join(root, 'src', alternate);
    if (alternate === 'pages') mkdirSync(path);
    else writeFileSync(path, `import './server/operation.ts'`);
    assert.throws(() => verifyWeb(root));
    rmSync(path, { recursive: true });
  }
  for (const alternate of [
    'app',
    'pages',
    'public',
    'middleware.ts',
    'proxy.ts',
    'instrumentation.ts',
    'instrumentation-client.ts',
    'next.config.mjs',
  ]) {
    // Each file is a negative fixture: the root guard must reject the name
    // before its inert export can become a Next entry point.
    const path = join(root, alternate);
    if (['app', 'pages', 'public'].includes(alternate)) mkdirSync(path);
    else writeFileSync(path, 'export default {}');
    assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
    rmSync(path, { recursive: true });
  }
  for (const source of [
    `import '../server/helper.ts'`,
    `export * from '../server/data.ts'`,
    `const x=import(name)`,
    `const x=require('node:fs')`,
    `import pg from 'pg'`,
    `void process.env`,
    `import type { Actor } from '../../tests/fixture.ts'`,
  ]) {
    put(page, `${source};${empty}`);
    assert.throws(() => verifyWeb(root));
  }
  put(page, empty);
  for (const content of [
    `export default function Home(){return <meta httpEquiv="refresh" content="0;url=https://example.test"/>}`,
    `export default function Home(){return <main><a href="https://example.test">leave</a></main>}`,
    `export default function Home(){return <form action="https://example.test"/>}`,
    `export default function Home(){return <main>unexpected text</main>}`,
    `export default function Home(){location.href='https://example.test';return <main/>}`,
  ]) {
    put(page, content);
    assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
  }
  put(page, empty);
  put(
    'next.config.ts',
    `import type { NextConfig } from 'next';const config:NextConfig={async redirects(){return [{source:'/',destination:'https://example.test',permanent:false}]}};export default config;`,
  );
  assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
  put(
    'next.config.ts',
    `import type { NextConfig } from 'next';const config:NextConfig={};config.redirects=async()=>[];export default config;`,
  );
  assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
  put(
    'next.config.ts',
    `import type { NextConfig } from 'next';const config:NextConfig={async headers(){return [{source:'/:path*',headers:[{key:'Refresh',value:'0;url=https://example.test'}]}]}};export default config;`,
  );
  assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
  for (const [original, weakened] of [
    ['poweredByHeader: false', 'poweredByHeader: true'],
    ['  poweredByHeader: false,\n', ''],
    ['turbopack: { root: process.cwd() }', "turbopack: { root: '/tmp' }"],
    ["default-src 'self'", 'default-src *'],
    ['max-age=63072000', 'max-age=0'],
    ['Content-Security-Policy', 'Refresh'],
    ["source: '/:path*'", "source: '/open'"],
    ["{ key: 'X-Content-Type-Options', value: 'nosniff' },", ''],
  ]) {
    assert.ok(config.includes(original));
    put('next.config.ts', config.replace(original, weakened));
    assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
  }
  put(
    'next.config.ts',
    config
      .replace('    return [\n', '    const unused = [\n')
      .replace('    ];\n  },', '    ];\n    return [];\n  },'),
  );
  assert.throws(() => verifyWeb(root), /unexpected entry or runtime dependency/);
  put('next.config.ts', config);
  put('src/app/route.ts', 'export function GET(){}');
  assert.throws(() => verifyWeb(root));
});

test('eve has one root outside Next, with no runtime or type edge into the web graph', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'web-eve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['src/app', 'agent/skills/example'])
    mkdirSync(join(root, path), { recursive: true });
  for (const file of ['src/app/layout.tsx', 'src/app/page.tsx'])
    writeFileSync(join(root, file), 'export default {}');
  writeFileSync(
    join(root, 'next.config.ts'),
    readFileSync(new URL('../../next.config.ts', import.meta.url)),
  );
  writeFileSync(join(root, 'agent/instructions.md'), 'Synthetic only.');
  writeFileSync(join(root, 'agent/skills/example/SKILL.md'), 'Synthetic skill.');
  verifyWeb(root);
  for (const edge of [
    "import '../../agent/tools/x'",
    "import type { X } from '../../agent/tools/x'",
    "import 'eve'",
  ]) {
    writeFileSync(join(root, 'src/app/page.tsx'), edge);
    assert.throws(() => verifyWeb(root));
  }
  writeFileSync(join(root, 'src/app/page.tsx'), 'export default {}');
  mkdirSync(join(root, 'src/agent'));
  assert.throws(() => verifyWeb(root));
  rmSync(join(root, 'src/agent'), { recursive: true });
  writeFileSync(join(root, 'agent/skills/example/package.json'), '{}');
  assert.throws(() => verifyWeb(root));
  rmSync(join(root, 'agent/skills/example/package.json'));
  writeFileSync(join(root, 'agent/package.json'), '{}');
  assert.throws(() => verifyWeb(root));
});

test('view contract cannot open another runtime edge or hidden entry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'view-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [
    'app',
    'app/login',
    'app/session',
    'view',
    'app/customer-profiles',
    'app/current-engagements',
    'app/engagement-details',
    'app/customer-profile-details',
  ])
    mkdirSync(join(root, 'src', name), { recursive: true });
  for (const name of [
    'next.config.ts',
    'src/app/page.tsx',
    'src/app/layout.tsx',
    'src/view/contracts.ts',
    'src/proxy.ts',
    'src/access.ts',
    'src/app/login/page.tsx',
    'src/app/session/route.ts',
    'src/view/password.tsx',
    'src/view/appearance.tsx',
    'src/app/shell.css',
    'src/view/shell.tsx',
    'src/view/sidebar.tsx',
    'src/app/profile.css',
    'src/app/customer-profiles/page.tsx',
    'src/app/customer-profile-details/page.tsx',
    'src/view/profile.tsx',
    'src/view/engagements.tsx',
    'src/app/current-engagements/page.tsx',
    'src/app/engagement-details/page.tsx',
    'src/view/milestones.tsx',
    'src/view/conversation.tsx',
  ]) {
    writeFileSync(join(root, name), readFileSync(new URL(`../../${name}`, import.meta.url)));
  }
  verifyWeb(root);
  for (const name of [
    'src/view/extra.ts',
    'src/view/context-management.tsx',
    'src/app/context-management.css',
    'src/view/route.ts',
    'src/app/unapproved.css',
    'src/app/customer-profiles/route.ts',
    'src/app/current-engagements/route.ts',
    'src/app/engagement-details/route.ts',
  ]) {
    const path = join(root, name);
    writeFileSync(path, '');
    assert.throws(() => verifyWeb(root));
    rmSync(path);
  }
  for (const [file, change] of [
    ['src/view/sidebar.tsx', "import '../../tests/browser/context-management';"],
    ['src/proxy.ts', '/* unreviewed policy */'],
    ['src/access.ts', '/* unreviewed auth change */'],
    ['src/app/shell.css', '@import url(https://example.invalid);'],
    ['src/view/shell.tsx', 'fetch("https://example.invalid")'],
  ]) {
    const path = join(root, file);
    const original = readFileSync(path, 'utf8');
    putExtra(path, original, change);
  }
  function putExtra(file: string, original: string, change: string) {
    writeFileSync(file, original + change);
    assert.throws(() => verifyWeb(root));
    writeFileSync(file, original);
  }
  const path = join(root, 'src/view/contracts.ts');
  const allowed = readFileSync(path, 'utf8');
  for (const code of [
    "import '../server/data-policy.ts'",
    "fetch('https://example.invalid')",
    'process.env',
    "export * from '../../tests/integration/view-host.ts'",
  ]) {
    writeFileSync(path, `${allowed}\n${code}`);
    assert.throws(() => verifyWeb(root));
  }
});
