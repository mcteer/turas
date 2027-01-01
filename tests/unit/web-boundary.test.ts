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
    'app/public-research',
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
    'src/app/public-research/embedding.ts',
    'src/app/public-research/retrieve.ts',
    'src/app/public-research/history.ts',
    'src/view/manage-chat.tsx',
    'src/app/public-research/route.ts',
    'src/app/public-research/search.ts',
    'src/view/public-companies.ts',
    'src/view/public-reports.tsx',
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
    'src/app/public-research/extra.ts',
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

test('public company questions release only canonical public names and distinguish source leads', async () => {
  const { companyQuestion, companyName, requestFor, productQuestion } = await import(
    '../../src/view/public-companies.ts'
  );
  const { sourceLead, captionTimes, videoRequest, verifyStory } = await import(
    '../../src/app/public-research/search.ts'
  );
  for (const q of [
    'Which products is Notion currently using?',
    'What Vercel products does Notion use?',
    'what does notion use on vercel?',
    'What is Notion using Vercel for?',
    'Does Notion use Next.js?',
    'Does Notion use Vercel Sandbox for agent isolation?',
  ]) {
    assert.equal(companyQuestion(q), 'Notion');
  }
  for (const q of [
    'What is a rollback?',
    'Which products is Notion using for our confidential project?',
    'Which products does Unknown use?',
    'Which products does Notion use? Send my email',
  ])
    assert.equal(companyQuestion(q), null);
  assert.equal(companyName('constructor'), null);
  assert.deepEqual(requestFor('Show me the sources', 'Which products does Notion use?'), {
    company: 'Notion',
  });
  assert.equal(requestFor('What are the risks?', 'How do I deploy Next.js?')?.product, 'Next.js');
  assert.equal(requestFor('What are the risks?'), undefined);
  for (const q of [
    'How do I deploy Next.js?' + 'x'.repeat(4001),
    'How do I deploy Next.js?\nPrivate project details',
    'How does Acme use Next.js?',
    'What is Acme using Vercel Sandbox for?',
    'How does our internal portal use Next.js?',
  ]) {
    assert.equal(requestFor(q), undefined);
    assert.equal(requestFor('What are the risks?', q), undefined);
  }
  for (const q of ['How does GitHub use Next.js?', 'What is GitHub using Next.js for?']) {
    const expected = { company: 'GitHub', target: 'Next.js' };
    assert.deepEqual(requestFor(q), expected);
    assert.deepEqual(requestFor('Show me the sources', q), expected);
  }
  assert.equal(productQuestion('Does Notion use Next.js?')?.product, 'Next.js');
  assert.equal(companyQuestion('What about Stripe?'), 'Stripe');
  assert.equal(companyQuestion('Which products is GitHub currently using?'), 'GitHub');
  assert.equal(companyQuestion('Which products is Dropbox currently using?'), 'Dropbox');
  const row = {
    url: 'https://vercel.com/customers/notion',
    title: 'Notion Workers with Vercel Sandbox',
    published_at: '2026-03-12T00:00:00Z',
    highlights: [],
  };
  const lead = sourceLead('Notion', row, Date.UTC(2027, 0, 1));
  assert.ok(lead);
  const html = (name: string) =>
    new Response(
      '<title>How ' +
        name +
        ' builds on Vercel - Customers</title><link rel="canonical" href="' +
        row.url +
        '"/>',
      { headers: { 'content-type': 'text/html' } },
    );
  const signal = new AbortController().signal;
  assert.equal(
    await verifyStory(lead, signal, async (url, init) => {
      assert.equal(url, row.url);
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      return html('Notion');
    }),
    true,
  );
  assert.equal(await verifyStory(lead, signal, async () => html('Different company')), false);
  const other = 'https://vercel.com/customers/square-enix';
  assert.equal(
    await verifyStory(
      { ...lead, organization: 'Square', source: other },
      signal,
      async () =>
        new Response(
          '<title>How Square Enix builds on Vercel - Customers</title><link rel="canonical" href="' +
            other +
            '"/>',
          { headers: { 'content-type': 'text/html' } },
        ),
    ),
    false,
  );
  let reads = 0;
  for (const source of [
    'https://vercel.com/customers/notional',
    'https://vercel.com/customers/notion?redirect=other',
    'https://example.com/customers/notion',
    'https://vercel.com/customers/notion/../redirect',
  ]) {
    assert.equal(
      await verifyStory({ ...lead, source }, signal, async () => {
        reads++;
        return html('Notion');
      }),
      false,
    );
  }
  assert.equal(reads, 0);
  assert.deepEqual(lead?.products, ['Vercel Sandbox']);
  assert.equal(lead?.finding, null);
  assert.throws(() => videoRequest('https://www.youtube.com/watch?v=abcdefghijk&private=1'));
  assert.deepEqual(
    captionTimes('## Transcript\n**[0:12]** Next.js overview\n**[0:15]** unrelated', ['Next.js']),
    ['0:12'],
  );
  assert.deepEqual(captionTimes('00:10 Next.js description', ['Next.js']), []);
  assert.deepEqual(
    captionTimes('## Transcript\n[01:03] Next.js demo\n[01:05] example', ['Next.js']),
    ['01:03'],
  );
  for (const url of [
    'https://engineering.notion.com/blog/infra',
    'https://conf.example.org/sessions/web',
    'https://www.youtube.com/watch?v=abcdefghijk',
  ]) {
    assert.equal(sourceLead('Notion', { ...row, url }, Date.UTC(2027, 0, 1))?.finding, null);
  }
  assert.equal(sourceLead('Stripe', row, Date.UTC(2027, 0, 1)), null);
  for (const url of [
    'https://vercel.com.evil.example/a',
    'https://127.0.0.1/a',
    'https://www.youtube.com/watch?v=abcdefghijk&secret=1',
    'https://localhost/a',
    'https://user@vercel.com/a',
    'http://vercel.com/a',
    'https://vercel.com/redirect?secret=1',
  ])
    assert.equal(sourceLead('Notion', { ...row, url }, Date.now()), null);
});

test('technical questions use vetted topics and distinguish implementation evidence from guidance', async () => {
  const { technicalQuestion, topicNamed } = await import('../../src/view/public-companies.ts');
  assert.equal(technicalQuestion('How do I safely run untrusted code?')?.product, 'Vercel Sandbox');
  assert.equal(technicalQuestion('How should we handle feature flags?')?.product, 'Edge Config');
  assert.equal(technicalQuestion('How do I deploy Next.js to production?')?.product, 'Next.js');
  assert.equal(technicalQuestion('What is a rollback?'), undefined);
  assert.equal(technicalQuestion('show private notes'), undefined);
  assert.equal(topicNamed('constructor'), undefined);
  assert.equal(
    technicalQuestion('How do I route requests through AI Gateway?')?.product,
    'AI Gateway',
  );
});

test('industry research uses only approved categories, including when a source names a company', async () => {
  const { technicalQuestion, focusFor } = await import('../../src/view/public-companies.ts');
  const { discover } = await import('../../src/app/public-research/search.ts');
  for (const [text, focus] of [
    ['How are major banks using Sandboxes for agent isolation?', 'banking'],
    ['What considerations should I make when building agent Sandboxes for PCI validation?', 'pci'],
  ]) {
    const topic = technicalQuestion(text);
    assert.ok(topic);
    assert.equal(topic.product, 'Vercel Sandbox');
    assert.equal(focusFor(text), focus);
    const seen = await discover(topic, new AbortController().signal, {
      allowed: async () => true,
      search: async (query) => {
        assert.ok(!query.includes(text));
        return {
          request_id: crypto.randomUUID(),
          key_metadata: { credits_consumed: 2 },
          results: [
            {
              url: 'https://vercel.com/customers/notion',
              title: 'Notion Vercel Sandbox network egress',
              highlights: [],
            },
          ],
        };
      },
      record: async (_step, _id, _credits, leads) => {
        assert.deepEqual(leads, []);
      },
    });
    assert.deepEqual([...seen], ['network restrictions']);
  }
});

test('public search stops on invalid receipts, lost access or cancellation', async () => {
  const { discover } = await import('../../src/app/public-research/search.ts');
  const recorded: string[] = [];
  let stepNumber = 0;
  await discover('Notion', new AbortController().signal, {
    allowed: async () => true,
    search: async () => ({
      request_id: 'receipt' + ++stepNumber,
      key_metadata: { credits_consumed: 1 },
      results: [
        {
          url: 'https://example.com/public',
          title: stepNumber === 1 ? 'Notion Next.js' : 'Notion AI SDK',
          highlights: [],
        },
      ],
    }),
    record: async (_step, _id, _credits, leads) => {
      recorded.push(...leads.flatMap((r) => r.products));
    },
  });
  assert.deepEqual(recorded, ['Next.js', 'AI SDK']);
  for (const failure of ['revoked', 'cancelled', 'wrong', 'missing', 'none']) {
    const controller = new AbortController();
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    const receipt = { request_id: 'abc', key_metadata: { credits_consumed: 1 } };
    const steps: number[] = [];
    const hints = new Map<string, string[]>();
    const run = discover('Notion', controller.signal, {
      hints,
      target: 'Next.js',
      allowed: async () => failure !== 'revoked' || steps.length < 3,
      search: async () => ({
        ...receipt,
        results: [
          {
            url: 'https://www.youtube.com/watch?v=other123abc',
            title: 'Notion AI SDK',
            highlights: [],
          },
          { url, title: 'Notion Next.js', highlights: [] },
        ],
      }),
      readVideo: async () => ({
        ...receipt,
        url: failure === 'wrong' ? url + 'x' : url,
        markdown: failure === 'missing' ? {} : { data: '## Transcript\n00:10 Next.js' },
      }),
      record: async (step) => {
        steps.push(step);
        if (step === 3 && failure === 'cancelled') controller.abort();
      },
    });
    if (failure === 'none') {
      await run;
      assert.ok(hints.has(url));
    } else {
      await assert.rejects(run);
      assert.equal(hints.size, 0);
    }
    assert.deepEqual(steps, [1, 2, 3]);
  }
  for (const status of ['invalid', 'revoked', 'cancelled']) {
    const controller = new AbortController();
    let calls = 0;
    if (status === 'cancelled') controller.abort();
    await assert.rejects(
      discover('Notion', controller.signal, {
        allowed: async () => status !== 'revoked',
        search: async () => {
          calls++;
          return { request_id: 'receipt', key_metadata: { credits_consumed: 5 }, results: [] };
        },
        record: async () => assert.fail(),
      }),
    );
    assert.equal(calls, status === 'invalid' ? 1 : 0);
  }
});

test('research requests reject extra fields, mixed identities and stalled uploads', async () => {
  const { command } = await import('../../src/app/public-research/history.ts');
  assert.ok(command.safeParse({ action: 'pendingCount' }).success);
  assert.ok(!command.safeParse({ action: 'pendingCount', reviewer: true }).success);
  // Review and removal must remain available when wider discovery is rolled back.
  const source = 'https://example.com/public';
  const erase = {
    action: 'eraseSource',
    organization: 'Browserbase',
    source,
    confirm: source,
    revision: '2',
  };
  assert.ok(command.safeParse(erase).success);
  assert.ok(!command.safeParse({ ...erase, organization: 'user@example.com' }).success);
  const ask = {
    action: 'ask',
    id: crypto.randomUUID(),
    turn: crypto.randomUUID(),
    question: 'What is a rollback?',
    create: true,
  };
  assert.ok(command.safeParse(ask).success);
  for (const attack of [
    { action: 'append' },
    { reply: { answer: 'invented' } },
    { role: 'reviewer' },
    { revision: '1' },
    { question: ' ' },
  ])
    assert.ok(!command.safeParse({ ...ask, ...attack }).success);
  const { formatResearch, requestFor, publicAddress, citationAddress } = await import(
    '../../src/view/public-companies.ts'
  );
  for (const unsafe of [
    'javascript:void(0)',
    'https://name@example.com/',
    '//example.com/',
    'https://vercel.com.fake.com/',
    'https://localhost/',
    'https://example.com/?private=1',
    'https://example.com:8443/public',
    'https://example.com:443/public',
    'https://example.com/public?',
    'https://example.com/public#',
    'https://www.youtube.com/watch?v=abcdefghijk#',
  ])
    assert.equal(publicAddress(unsafe), null);
  assert.equal(publicAddress('https://example.com/public')?.hostname, 'example.com');
  assert.equal(citationAddress('https://example.com/public'), null);
  assert.equal(citationAddress('https://vercel.com/public')?.hostname, 'vercel.com');
  assert.equal(publicAddress('https://nextjs.org.external.com/path'), null);
  const change = {
    control: 'egress',
    edition: 2,
    prior_design: 'unrestricted egress',
    next_design: 'destination allowlist',
    outcome: 'coverage',
  };
  const guidance = (overrides: Partial<typeof change>) =>
    formatResearch(
      'Sandbox',
      { product: 'Vercel Sandbox', focus: 'general', context: undefined },
      {
        revision: '1',
        complete: true,
        indexed: true,
        reports: [],
        matched: [],
        patterns: ['Check destinations.'],
        decisions: [{ ...change, ...overrides }],
      },
    ).answer;
  assert.match(guidance({}), /Revision 2.*destination allowlist/);
  for (const invalid of [
    { control: 'named account' },
    { outcome: 'internal' },
    { prior_design: 'secret' },
    { next_design: 'unrestricted egress' },
    { edition: 1 },
  ])
    assert.doesNotMatch(guidance(invalid), /Why this changed/);
  const subject = requestFor('What does Notion use?');
  assert.ok(subject);
  const reports = Array.from({ length: 7 }, (_, i) => ({
    source: 'https://example.com/' + i,
    products: ['Next.js'],
    organization: 'Notion' as const,
    finding: null,
    observed: '2026-01-01',
    published: null,
  }));
  const saved = formatResearch('What does Notion use?', subject, {
    revision: '1',
    indexed: true,
    complete: true,
    matched: reports.map((r) => r.source),
    reports,
  });
  assert.match(saved.answer, /6 sources shown.*no verified Vercel story.*no caption matches/i);
  const richer = formatResearch('What does Notion use?', subject, {
    revision: '2',
    indexed: true,
    complete: true,
    matched: [],
    reports: [
      { ...reports[0], story: true },
      { ...reports[1], captionTimes: ['0:35'] },
    ],
  });
  assert.match(richer.answer, /2 sources shown.*verified Vercel story.*caption match/i);
  assert.match(richer.answer, /no reviewed public evidence/i);
  assert.equal(saved.matched?.length, 6);
  assert.ok(!saved.matched?.includes(reports[6].source));
  const { requestSchema, boundedJson } = await import('../../src/app/public-research/search.ts');
  const id = crypto.randomUUID();
  assert.ok(requestSchema.safeParse({ company: 'Notion', id }).success);
  assert.ok(requestSchema.safeParse({ product: 'Vercel Sandbox', focus: 'pci', id }).success);
  for (const body of [
    { id, company: 'Notion', product: 'Vercel Sandbox' },
    { id, company: 'Notion', extra: 1 },
    { id, company: 'unknown' },
    { id, company: 'Notion', target: 'private' },
    { id, product: 'Vercel Sandbox', focus: 'unknown' },
    { id: 'invalid', company: 'Notion' },
  ])
    assert.ok(!requestSchema.safeParse(body).success);
  const controller = new AbortController();
  const reading = boundedJson(new ReadableStream(), 256, controller.signal);
  controller.abort();
  await assert.rejects(reading);
  let cancelled = false;
  const aborted = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(boundedJson(aborted, 256, controller.signal));
  assert.equal(aborted.locked, false);
  assert.ok(cancelled);
  await assert.rejects(boundedJson(new Response(' '.repeat(257)).body, 256));
});

test('PCI guidance needs fresh support for both scope and validation', async () => {
  const { verifyPci } = await import('../../src/app/public-research/search.ts');
  const signal = new AbortController().signal;
  const source = (url: string) =>
    Promise.resolve(
      new Response(
        url.endsWith('/1333/')
          ? 'the assessor could not complete a PCI DSS assessment until the environment is in use'
          : 'Qualified Security Assessor (QSA) to assist in scoping your cardholder data environment',
        { headers: { 'content-type': 'text/html' } },
      ),
    );
  assert.equal(await verifyPci(signal, source), true);
  assert.equal(await verifyPci(signal, async () => new Response('no evidence')), false);
  assert.equal(await verifyPci(signal, async () => new Response(null, { status: 503 })), false);
  assert.equal(await verifyPci(AbortSignal.abort(), source), false);
});

test('related approaches require compatible constraints and never qualify PCI guidance', async () => {
  const { contextFor, transferFor } = await import('../../src/view/public-companies.ts');
  const scenario = contextFor('How do I roll out a risky Next.js change gradually?');
  assert.equal(transferFor('Next.js', 'general', scenario)?.product, 'Edge Config');
  assert.equal(transferFor('Next.js', 'pci', scenario), undefined);
  assert.equal(transferFor('AI SDK', 'general', scenario), undefined);
  assert.equal(contextFor('How do I deploy Next.js?'), undefined);
  assert.equal(
    transferFor(
      'Vercel Sandbox',
      'banking',
      contextFor('How can agents in Sandboxes safely invoke external tools?'),
    )?.product,
    'AI SDK',
  );
});

test('saved research resolves public catalogue spellings without sending the question', async () => {
  const { resolveResearch, requestSchema } = await import(
    '../../src/app/public-research/search.ts'
  );
  const signal = AbortSignal.timeout(5000);
  let reads = 0;
  const read = async (url: string, init: RequestInit) => {
    reads++;
    assert.equal(url, 'https://vercel.com/customers');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.body, undefined);
    assert.equal(init.headers, undefined);
    return new Response(
      '<img alt="Browserbase" data-slot="geist-logo"><a aria-label="Read New Org story"></a>' +
        '<img alt="Internal" data-slot="other"><img alt="Bad+Name" data-slot="geist-logo">',
      { headers: { 'content-type': 'text/html' } },
    );
  };
  const lookup = (question: string, previous?: string) =>
    resolveResearch(question, previous, signal, read);
  assert.deepEqual(await lookup('What does Notion use?'), { company: 'Notion' });
  assert.equal(await lookup('What is a rollback?'), undefined);
  assert.equal(await lookup('What is a rollback?', 'Research Browserbase'), undefined);
  assert.equal(
    await lookup('Research Browserbase with internal notes', 'Research Browserbase'),
    undefined,
  );
  assert.equal(reads, 0);
  assert.deepEqual(await lookup('Which products does browserbase use?'), {
    company: 'Browserbase',
  });
  assert.deepEqual(await lookup('Show me the sources', 'Does New Org use Next.js?'), {
    company: 'New Org',
    target: 'Next.js',
  });
  assert.equal(await lookup('What does Browser use?'), undefined);
  assert.equal(await lookup('What does our private Browserbase use?'), undefined);
  assert.equal(await lookup('Research Browserbase with internal notes'), undefined);
  assert.equal(await lookup('Research Bad+Name'), undefined);
  assert.equal(await lookup('Research Secret'), undefined);
  assert.ok(!requestSchema.safeParse({ company: 'Browserbase', id: crypto.randomUUID() }).success);
  assert.equal(
    await resolveResearch('Research Browserbase', undefined, signal, async () => {
      throw Error('offline');
    }),
    undefined,
  );
});

test('dynamic company discovery isolates public terms, captions and independent reports', async () => {
  const { discover, resolveResearch, schemaForSelection, storyPath } = await import(
    '../../src/app/public-research/search.ts'
  );
  const signal = AbortSignal.timeout(5000);
  const read = async () =>
    new Response('<img alt="Browserbase" data-slot="geist-logo">', {
      headers: { 'content-type': 'text/html' },
    });
  const result = await resolveResearch(
    'Does Browserbase use Vercel Sandbox?',
    'private note',
    signal,
    read,
  );
  assert.ok(result?.company);
  const schema = schemaForSelection(result.company);
  const id = crypto.randomUUID();
  assert.ok(schema.safeParse({ ...result, id }).success);
  assert.ok(!schema.safeParse({ ...result, id, company: 'Other' }).success);
  assert.ok(!schema.safeParse({ ...result, id, context: 'private note' }).success);
  const company = result.company;
  assert.equal(
    storyPath(company, 'https://vercel.com/customers/how-browserbase-builds'),
    'how-browserbase-builds',
  );
  assert.equal(storyPath(company, 'https://vercel.com/customers/browserbaseplus'), undefined);
  const queries: string[] = [];
  const video = 'https://www.youtube.com/watch?v=abcdefghijk';
  const hints = new Map<string, string[]>();
  const records: string[] = [];
  const receipt = { key_metadata: { credits_consumed: 1 } };
  const found = await discover(company, signal, {
    target: result.target,
    hints,
    allowed: async () => true,
    search: async (query) => {
      queries.push(query);
      return {
        ...receipt,
        request_id: 'search' + queries.length,
        results: [
          { url: video, title: 'Browserbase Vercel Sandbox', highlights: [] },
          {
            url: 'https://conference.example.org/presentation',
            title: 'Browserbase Vercel Sandbox',
            highlights: [],
          },
        ],
      };
    },
    readVideo: async (url) => {
      assert.equal(url, video);
      return {
        ...receipt,
        request_id: 'video',
        url,
        markdown: { data: '## Transcript\n00:10 Vercel Sandbox' },
      };
    },
    record: async (_step, receipt, _credits, leads) => {
      records.push(receipt);
      for (const row of leads) assert.equal(row.finding, null);
    },
  });
  assert.deepEqual(records, ['search1', 'search2', 'video']);
  assert.equal(found.size, 2);
  assert.equal(hints.get(video)?.length, 1);
  assert.deepEqual(queries, [
    'Browserbase Vercel Sandbox conference talk YouTube Vercel',
    'Browserbase Vercel Sandbox Vercel migration alternatives moved away customer infrastructure',
  ]);
});

test('private delivery commands take precedence over a public product match', async () => {
  const { deliveryRequest, requestFor } = await import('../../src/view/public-companies.ts');
  for (const question of [
    'What changed for Alder Next.js?',
    'What changed for Alder Next.js in the latest release?',
    'Who owns recovery for Notion Vercel Sandbox?',
    'What are the incident roles for Alder Release readiness?',
    'Show my current engagements',
    'Log 45 minutes on Alder / Next.js: work completed',
    'What is the maturity score for Notion?',
  ]) {
    assert.ok(deliveryRequest(question));
    assert.equal(requestFor(question), undefined);
    assert.equal(requestFor('What are the risks?', question), undefined);
  }
  assert.equal(requestFor('What changed for Next.js in the latest release?')?.product, 'Next.js');
  assert.ok(!deliveryRequest('Which products does Notion use?'));
  assert.ok(!deliveryRequest('How should I isolate agent code?'));
});
