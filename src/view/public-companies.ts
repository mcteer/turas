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
  patterns?: string[];
  reports: PublicReport[];
  complete: boolean;
  indexed: boolean;
  matched: string[];
};
