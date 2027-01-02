import { estimates, reportedProducts } from './provisional.ts';
// Reviewed public names, never a CRM directory. Search strings are rebuilt
// on the server from the exact entry. Free-form chat never reaches public search.
export const companies = [
  'Notion',
  'Dropbox',
  'GitHub',
  'Figma',
  'Linear',
  'Loom',
  'Shopify',
  'OpenAI',
  'Anthropic',
  'Nike',
  'Adobe',
  'Salesforce',
  'Microsoft',
  'Google',
  'Amazon',
  'Netflix',
  'Airbnb',
  'Spotify',
  'Twilio',
  'Slack',
  'Zoom',
  'Atlassian',
  'Canva',
  'HashiCorp',
  'Snowflake',
  'Cloudflare',
  'Uber',
  'Lyft',
  'Pinterest',
  'Walmart',
  'Target',
  'PayPal',
  'Square',
  'Robinhood',
  'Coinbase',
  'Duolingo',
  'Reddit',
  'Discord',
  'HubSpot',
  'Asana',
  'Datadog',
  'Chatbase',
  'Sonos',
  'Stripe',
  'Ramp',
  'Klaviyo',
  'Rogo',
  'Stably',
  'Searchable',
  'The Weather Company',
  'Fern',
  'Code and Theory',
  'OpenEvidence',
  'Avalara',
  'Sensay',
  'PAIGE',
  'Tonies',
  'Zo Computer',
] as const;
// Dynamic names come only from the server's public catalogue resolver.
export type Company =
  (typeof companies)[number] | (string & { readonly publicLabel: unique symbol });
export type PublicReport = {
  organization: Company;
  products: string[];
  source: string;
  published: string | null;
  observed: string;
  finding: string | null;
  story?: boolean;
  additional?: string[];
  latest?: string;
  captionTimes?: string[];
  clip?: { product: string; time: string; reported: boolean; excerpt: string | null };
};
export function companyName(value: unknown): Company | null {
  return typeof value === 'string'
    ? (companies.find((c) => c.toLowerCase() === value.toLowerCase()) ?? null)
    : null;
}
export function companyQuestion(input: string, resolve = companyName) {
  const text = input.trim().replace(/[?.]$/, '').replace(/\s+/g, ' ');
  if (/\b(private|confidential|internal|our|my)\b/i.test(text)) return null;
  const specific = productQuestion(text, resolve);
  if (specific) return specific.company;
  const match =
    /^how mature is (.+)$/i.exec(text) ??
    /^what(?: is|['’]s) (.+?)['’]s (?:provisional |public )?maturity(?: level)?$/i.exec(text) ??
    /^what is the provisional maturity of (.+)$/i.exec(text) ??
    /^(?:what|how) about (.+)$/i.exec(text) ??
    /^what (?:is|does) (.+?) (?:currently )?(?:use|using) vercel for$/i.exec(text) ??
    /^(?:tell me about|show me|research) (.+?)(?:'s)? (?:vercel )?(?:tech stack|stack|product usage|vercel usage)$/i.exec(
      text,
    ) ??
    /^(?:which|what) (?:vercel )?(?:products|services|tools|technologies|features) (?:is|does) (.+?) (?:currently )?(?:using|use)(?: (?:from|on) vercel| today| currently)?$/i.exec(
      text,
    ) ??
    /^(?:what (?:does|is)|how (?:does|is)) (.+?) (?:currently )?(?:use|using)(?: (?:on |from )?vercel)?$/i.exec(
      text,
    ) ??
    /^(?:research|look up) (.+?)(?:'s (?:vercel )?(?:products|stack))?$/i.exec(text);
  return resolve(match?.[1]);
}

// Vetted documentation is the recommendation. Company examples and fresh
// discovery are evidence alongside it, never executable instructions.
export const topics = [
  {
    product: 'AI Gateway',
    match: /\bai gateway\b/i,
    query: 'route inference requests with budgets and approved failover',
    docs: 'https://vercel.com/docs/ai-gateway',
  },
  {
    product: 'Vercel Functions',
    match: /\bvercel functions?\b/i,
    query: 'Vercel Functions execution and scaling limits',
    docs: 'https://vercel.com/docs/functions',
  },
  {
    product: 'Vercel Firewall',
    match: /\bvercel firewall\b/i,
    query: 'Vercel Firewall rules and request rate limits',
    docs: 'https://vercel.com/docs/vercel-firewall',
  },
  {
    product: 'Fluid Compute',
    match: /\bfluid compute\b/i,
    query: 'Fluid compute concurrency and scaling',
    docs: 'https://vercel.com/docs/fluid-compute',
  },
  {
    product: 'Vercel Blob',
    match: /\bvercel blob\b/i,
    query: 'Vercel Blob access and object storage',
    docs: 'https://vercel.com/docs/vercel-blob',
  },
  {
    product: 'Vercel Analytics',
    match: /\bvercel (?:web )?analytics\b/i,
    query: 'Vercel Analytics event collection and privacy',
    docs: 'https://vercel.com/docs/analytics',
  },
  {
    product: 'Speed Insights',
    match: /\bspeed insights\b/i,
    query: 'Speed Insights web performance measurement',
    docs: 'https://vercel.com/docs/speed-insights',
  },
  {
    product: 'Vercel Workflows',
    match: /\bvercel workflows?\b/i,
    query: 'Vercel Workflows retries and durable steps',
    docs: 'https://vercel.com/docs/workflows',
  },
  {
    product: 'Vercel Observability',
    match: /\bvercel observability\b/i,
    query: 'Vercel Observability production troubleshooting',
    docs: 'https://vercel.com/docs/observability',
  },

  {
    product: 'Vercel Sandbox',
    match:
      /\b(sandboxes|sandbox|untrusted code|isolat\w* (?:code|execution)|run (?:user|generated) code)\b/i,
    query: 'isolate execution of untrusted developer code with restricted network access',
    docs: 'https://vercel.com/docs/vercel-sandbox/concepts/firewall',
  },
  {
    product: 'Edge Config',
    match: /\b(edge config|feature flags?|a\/b test\w*|experimentation)\b/i,
    query: 'feature flags and experimentation with distributed low latency configuration',
    docs: 'https://vercel.com/docs/edge-config',
  },
  {
    product: 'Instant Rollback',
    match: /\b(instant rollback|roll back|rollbacks?|revert a deployment)\b/i,
    query: 'revert a deployment to a known good build after a regression',
    docs: 'https://vercel.com/docs/instant-rollback',
  },
  {
    product: 'AI SDK',
    match: /\b(ai sdk|tool (?:calls?|calling|approval)|approv\w* tool\w*)\b/i,
    query: 'AI SDK tool calling and approval for sensitive actions',
    docs: 'https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling',
  },
  {
    product: 'Next.js',
    match: /\bnext\.?js\b/i,
    query: 'deploy and validate Next.js production builds and performance',
    docs: 'https://nextjs.org/docs/app/guides/production-checklist',
  },
];
export function topicNamed(product: unknown) {
  return topics.find((t) => t.product === product);
}
export function technicalQuestion(input: string) {
  if (
    /^what is (a )?rollback\??$/i.test(input.trim()) ||
    !/(?:^how |^when |^should |^can |^what |^which |^why |best practices?|guidance|recommend|advice|^explain )/i.test(
      input.trim(),
    )
  )
    return;
  if (
    /\b(children|kids|playground equipment|sand pit|private|confidential)\b/i.test(input) ||
    /^which (?:major )?banks/i.test(input.trim())
  )
    return;
  const matches = topics.filter((t) => t.match.test(input));
  if (matches.length > 1) {
    const named = matches.filter((t) => input.toLowerCase().includes(t.product.toLowerCase()));
    if (named.length === 1 && transferFor(named[0].product, focusFor(input), contextFor(input)))
      return named[0];
  }
  if (matches.length !== 1) return;
  if (
    matches[0].product === 'Vercel Sandbox' &&
    !/\b(vercel|agents?|agentic|code|execution|pci|network|egress|isolation|credentials?|security|runtime|ai|sandboxing)\b/i.test(
      input,
    )
  )
    return;
  return matches[0];
}
export function focusFor(input: string) {
  return /\bpci(?:[ -]?dss)?\b/i.test(input)
    ? 'pci'
    : /\b(banks?|banking|financial institutions?|financial services)\b/i.test(input)
      ? 'banking'
      : 'general';
}
export type PublicResult = {
  revision: string;
  patterns?: string[];
  related?: string;
  decisions?: {
    control: string;
    edition: number;
    prior_design: string;
    next_design: string;
    outcome: string;
  }[];
  reports: PublicReport[];
  complete: boolean;
  indexed: boolean;
  matched: string[];
};

// Mirror the anonymous vocabulary in lifecycle.sql. Free text, even from a
// previously saved record, is never a measured design change.
const designs = new Set([
  'unrestricted egress',
  'destination allowlist',
  'network disabled',
  'in-process secrets',
  'managed credentials',
  'isolated credentials',
  'manual review',
  'automated checks',
  'independent validation',
  'manual deployment',
  'staged release',
  'feature flags',
  'manual recovery',
  'verified rollback',
  'scoped tool approval',
  'shared caching',
  'private caching',
  'request isolation',
  'per-task isolation',
]);
export function publicDecision(d: NonNullable<PublicResult['decisions']>[number]) {
  return (
    !!d &&
    Number.isSafeInteger(d.edition) &&
    d.edition > 1 &&
    [
      'egress',
      'credentials',
      'scope',
      'evidence',
      'fallback',
      'verification',
      'approval',
      'compatibility',
    ].includes(d.control) &&
    designs.has(d.prior_design) &&
    designs.has(d.next_design) &&
    d.prior_design !== d.next_design &&
    [
      'latency',
      'failure rate',
      'recovery time',
      'cost per task',
      'success rate',
      'coverage',
    ].includes(d.outcome)
  );
}

export const contexts = ['rollout', 'tools', 'execution', 'recovery'] as const;
export function contextFor(text: string) {
  if (/\b(gradual\w*|canary|rollout|roll out|progressive\w*|phased|cohorts?)\b/i.test(text))
    return 'rollout';
  if (/\b(tools?|actions?|permissions?|side effects?)\b/i.test(text)) return 'tools';
  if (/\b(generated code|untrusted code|code execution|execute code)\b/i.test(text))
    return 'execution';
  if (/\b(failed deploy\w*|recovery|regressions?|revert\w*)\b/i.test(text)) return 'recovery';
}

const transfers = [
  {
    from: ['Next.js', 'Instant Rollback'],
    context: 'rollout',
    product: 'Edge Config',
    purpose: 'experimentation',
    constraint:
      'Limit exposure during a gradual release by controlling feature rollout for small cohorts.',
    check:
      'A feature switch cannot undo a database change. Test the disabled path and monitor one cohort before expanding.',
  },
  {
    from: ['Vercel Sandbox'],
    context: 'tools',
    product: 'AI SDK',
    purpose: 'tools',
    constraint: 'Require approval for sensitive tool calls made by an isolated agent.',
    check:
      'Isolation limits code execution, but a tool can still change external state. Verify that a denied action leaves the target unchanged.',
  },
  {
    from: ['AI SDK'],
    context: 'execution',
    product: 'Vercel Sandbox',
    purpose: 'isolation',
    constraint:
      'Isolate generated code execution from secrets and restrict network access for each agent task.',
    check:
      'Tool approval alone does not isolate a process. Test that generated code cannot read a credential or contact an unapproved host.',
  },
  {
    from: ['Next.js', 'Edge Config'],
    context: 'recovery',
    product: 'Instant Rollback',
    purpose: 'recovery',
    constraint: 'Recover a working deployment while preserving database schema compatibility.',
    check:
      'Switching builds cannot repair stored data. Rehearse reading new records from the previous release before switching traffic.',
  },
];
export function transferFor(product: string, focus: string, context: unknown) {
  if (focus === 'pci') return;
  return transfers.find((t) => t.from.includes(product) && t.context === context);
}

// Named engagement questions and mutations cannot use public research, even
// when the engagement title is also a recognized technical product.
export function deliveryRequest(text: string) {
  const release = /^what changed for (.{1,64}) in the (?:latest|new|last) release[?.]?$/i.exec(
    text.trim().replace(/\s+/g, ' '),
  );
  if (release && topics.some(({ product }) => product.toLowerCase() === release[1].toLowerCase()))
    return false;
  return /^(?:what changed for|who owns recovery for|what are the incident roles for|add a note to|log \d{1,4} minutes on|review outcome for|transfer responsibility for|change coverage for|submit report for|approve report for|return report for)\b|\b(?:(?:my|current|assigned) engagements?|maturity (?:score|stage|proof))\b/i.test(
    text.trim().replace(/\s+/g, ' '),
  );
}

// Follow-ups can reuse an approved subject, never a previous free-form search string.
export function productQuestion(text: string, resolve = companyName) {
  const match =
    /^(?:(?:how|what) )?(?:does|is|did|has) (.+?) (?:currently )?(?:use|using|used|adopted|run|running) (.+)$/i.exec(
      text.trim().replace(/[?.]$/, '').replace(/\s+/g, ' '),
    );
  if (!match) return;
  const company = resolve(match[1]);
  const target = match[2].replace(
    / (?:for (?:agent isolation|deployment)|for|in production|today|currently)$/i,
    '',
  );
  const product = [
    ...topics.map((t) => t.product),
    'v0',
    'Turborepo',
    'Vercel Agent',
    'Vercel',
  ].find((name) => name.toLowerCase() === target.toLowerCase());
  if (!company || !product) return;
  return { company, product: product === 'Vercel' ? undefined : product };
}
export function requestFor(text: string, prior?: string, resolve = companyName) {
  // The transient chat also calls this without going through the saved-turn schema.
  if (typeof text !== 'string' || text.length > 4000) return;
  if (typeof prior !== 'string' || prior.length > 4000) prior = undefined;
  if (deliveryRequest(text)) return;
  const follow =
    /^(?:what about (?:their )?(?:stack|products|services)|(?:show|list)(?: me)? (?:their |the )?(?:sources|evidence)|are they still using (?:it|them))\??$/i.test(
      text.trim(),
    );
  const company = follow
    ? prior
      ? companyQuestion(prior, resolve)
      : null
    : companyQuestion(text, resolve);
  if (company) {
    const target = productQuestion(follow && prior ? prior : text, resolve)?.product;
    return target ? { company, target } : { company };
  }
  const risks = /^(?:what (?:about|are) (?:the )?risks|what should i watch (?:out )?for)\??$/i.test(
    text.trim(),
  );
  const subject = risks && prior ? prior : text;
  if (risks && prior && deliveryRequest(prior)) return;
  if (
    companyQuestion(subject, resolve) ||
    /\binternal\b|^(?:how|what|why|when|which) (?:does|is|did|has|products? (?:does|is)) .+? (?:use|using|used|adopted|run|running)\b/i.test(
      subject.trim().replace(/\s+/g, ' '),
    )
  )
    return;
  const topic = technicalQuestion(subject);
  if (topic)
    return { product: topic.product, focus: focusFor(subject), context: contextFor(subject) };
}
export type Answer = {
  answer: string;
  replacement?: string;
  revision?: string;
  reports?: PublicReport[];
  docs?: string[];
  matched?: string[];
};
export function formatResearch(
  text: string,
  request: NonNullable<ReturnType<typeof requestFor>>,
  data: PublicResult,
): Answer {
  const company = request.company;
  const topic = topicNamed(request.product);
  const focus = request.focus ?? 'general';
  const context = request.context;
  const note = !data.complete
    ? 'Live search was incomplete. Showing previously reviewed information.\n\n'
    : !data.indexed
      ? 'Semantic ranking is unavailable. Showing saved evidence.\n\n'
      : '';
  if (topic) {
    const bank =
      focus === 'banking' || /\b(banks?|banking|financial institutions?)\b/i.test(text)
        ? 'There is insufficient reviewed evidence to describe adoption by major banks. These are general design considerations.\n\n'
        : '';
    const pci = focus === 'pci';
    const docs = [topic.docs];
    if (topic.product === 'Vercel Sandbox')
      docs.push('https://vercel.com/docs/sandbox/concepts/credentials');
    if (pci)
      docs.push(
        'https://www.pcisecuritystandards.org/faqs/1333/',
        'https://www.pcisecuritystandards.org/faqs/1135/',
      );
    if (!data.patterns?.length && !data.related)
      return {
        answer:
          note +
          bank +
          'No reviewed guidance is available for this topic. See the documentation below.',
        docs,
      };
    const guidance = data.patterns?.length ? data.patterns : ['No direct match is available.'];
    const transfer = transferFor(topic.product, focus, context);
    const other = topicNamed(transfer?.product);
    const analogy =
      transfer && other && data.related
        ? `\n\nRelated approach to test · ${other.product}\n${transfer.constraint} ${data.related} ${transfer.check}`
        : '';
    if (analogy && other) docs.push(other.docs);
    const history = data.decisions
      ?.filter(publicDecision)
      .map(
        (d) =>
          `${d.control} · Revision ${d.edition} · ${d.prior_design} → ${d.next_design} met the improvement target for ${d.outcome}.`,
      );
    const evolution = history?.length ? '\n\nWhy this changed\n' + history.join('\n') : '';
    return {
      revision: data.revision,
      answer:
        note +
        bank +
        topic.product +
        '\n\n' +
        guidance.join('\n\n') +
        evolution +
        analogy +
        (pci ? '\n\nConfirm scope and validation requirements with your assessor.' : ''),
      docs,
    };
  }
  const target = request.target;
  const reports = data.reports
    .filter(
      (row) =>
        row.organization === company &&
        (!target || row.products.includes(target) || row.additional?.includes(target)),
    )
    .slice(0, 6)
    .map((row) =>
      target && row.clip && row.clip.product !== target ? { ...row, clip: undefined } : row,
    );
  // Describe only the returned references, so withdrawn sources cannot affect
  // a saved summary without also appearing in its redaction dependencies.
  const coverage = [
    `${reports.length} ${reports.length === 1 ? 'source' : 'sources'} shown`,
    reports.some((row) => row.story) ? 'verified Vercel story' : 'no verified Vercel story',
    reports.some((row) => row.clip || row.captionTimes?.length)
      ? 'caption matches for review'
      : 'no caption matches',
  ].join(' · ');
  const provisional = estimates(reports)[0];
  const uses = reportedProducts(reports).filter((name) => !target || name === target);
  const maturity = /\b(?:mature|maturity)\b/i.test(text);
  const notes: string[] = [];
  if (uses.length)
    notes.push(
      'Provisional product use · ' +
        uses.join(', ') +
        '. Confirm current use and the implementation with the customer.',
    );
  if (provisional) {
    const { report, label, next } = provisional;
    notes.push(
      label +
        ' for the reported work only. Limited confidence. Source ' +
        (reports.indexOf(report) + 1) +
        ' · ' +
        (report.published ?? report.observed) +
        (report.clip?.reported ? ' · ' + report.clip.time : '') +
        '. ' +
        next,
    );
  } else if (maturity)
    notes.push(
      'Insufficient public evidence to estimate a stage. Ask which workload uses the product and what changed.',
    );
  const confirmed = reports.filter((r) => r.finding);
  const products = [...new Set(confirmed.flatMap((r) => r.products))].filter(
    (name) => !target || name === target,
  );
  return {
    answer:
      note +
      (products.length
        ? company +
          ' has publicly reported use of ' +
          products.join(', ') +
          '. Current use is unconfirmed.'
        : uses.length
          ? company + ' has a public report of product use awaiting verification.'
          : `I found no reviewed public evidence of ${target ?? 'product'} use by ${company}.`) +
      '\n\n' +
      [...notes, coverage].join('\n\n'),
    revision: data.revision,
    reports,
    matched: data.matched.filter((url) => reports.some((r) => r.source === url)),
  };
}

// This list controls outbound navigation only. Discovery can retain other
// public publishers as non-interactive references for independent review.
const publishers = new Set([
  'vercel.com',
  'nextjs.org',
  'ai-sdk.dev',
  'notion.so',
  'notion.com',
  'stripe.com',
  'ramp.com',
  'sonos.com',
  'chatbase.co',
  'github.com',
  'infoq.com',
  'techcrunch.com',
  'thenewstack.io',
  'klaviyo.com',
  'youtube.com',
  'pcisecuritystandards.org',
]);
export function citationAddress(source: string) {
  const url = publicAddress(source);
  if (!url || !publishers.has(url.hostname.replace(/^www\./, ''))) return null;
  if (url.hostname.endsWith('youtube.com') && !url.search) return null;
  return url;
}
const reserved = new Set([
  'localhost',
  'local',
  'internal',
  'example',
  'invalid',
  'test',
  'arpa',
  'onion',
  'lan',
  'home',
  'corp',
]);
// Apply the same restrictions at ingestion and before creating links in saved replies.
export function publicAddress(url: string) {
  if (typeof url !== 'string' || url.length > 512) return null;
  if (!URL.canParse(url)) return null;
  const address = new URL(url);
  // Discovery never fetches a result URL. Unknown publishers stay plain text
  // until independently reviewed. Only the canonical video ID can carry a query.
  const publisher = address.hostname;
  const video =
    publisher === 'www.youtube.com' &&
    address.pathname === '/watch' &&
    /^\?v=[a-zA-Z0-9_-]{11}$/.test(address.search);
  // Compare to a URL built from permitted parts only. The parsed port,
  // query and fragment can be empty even when delimiters were supplied.
  const canonical = 'https://' + publisher + address.pathname + (video ? address.search : '');
  if (
    url !== canonical ||
    address.protocol !== 'https:' ||
    !/^\/[a-z0-9./_-]*$/i.test(address.pathname)
  )
    return null;
  const labels = publisher.split('.');
  const suffix = labels.at(-1);
  if (
    !suffix ||
    publisher.length > 253 ||
    labels.length < 2 ||
    reserved.has(suffix) ||
    !/^[a-z]{2,24}$/.test(suffix)
  )
    return null;
  for (const [index, label] of labels.entries()) {
    if (label.startsWith('xn--') || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      return null;
    if (index < labels.length - 2 && publishers.has(label + '.' + labels[index + 1])) return null;
  }
  return address;
}
