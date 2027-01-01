// Reviewed public names, never a CRM directory. Search strings are rebuilt
// on the server from the exact entry. Free-form chat stays in the browser.
export const companies = [
  'Notion',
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
export type Company = (typeof companies)[number];
export type PublicReport = {
  organization: Company;
  products: string[];
  source: string;
  published: string | null;
  observed: string;
  finding: string | null;
};
export function companyName(value: unknown) {
  return typeof value === 'string'
    ? (companies.find((c) => c.toLowerCase() === value.toLowerCase()) ?? null)
    : null;
}
export function companyQuestion(input: string) {
  const text = input.trim().replace(/[?.]$/, '').replace(/\s+/g, ' ');
  const match =
    /^(?:which|what) (?:vercel )?(?:products|services|tools|technologies|features) (?:is|does) (.+?) (?:currently )?(?:using|use)(?: (?:from|on) vercel| today| currently)?$/i.exec(
      text,
    ) ??
    /^(?:what (?:does|is)|how (?:does|is)) (.+?) (?:currently )?(?:use|using)(?: (?:on |from )?vercel)?$/i.exec(
      text,
    ) ??
    /^(?:research|look up) (.+?)(?:'s (?:vercel )?(?:products|stack))?$/i.exec(text);
  return companyName(match?.[1]);
}

// Vetted documentation is the recommendation. Company examples and fresh
// discovery are evidence alongside it, never executable instructions.
export const topics = [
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
