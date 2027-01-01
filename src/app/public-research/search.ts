import { z } from 'zod';
import {
  type Company,
  companies,
  contexts,
  type PublicReport,
  topics,
} from '../../view/public-companies.ts';

export const requestSchema = z.union([
  z.strictObject({ id: z.uuidv4(), company: z.enum(companies) }),
  z.strictObject({
    id: z.uuidv4(),
    product: z.enum(topics.map((topic) => topic.product)),
    context: z.enum(contexts).optional(),
    focus: z.enum(['general', 'banking', 'pci']),
  }),
]);

// Convert fresh public signals to a fixed vocabulary before ranking. No
// company identifiers, excerpts, model instructions or URLs cross this seam.
const concerns = [
  ['network restrictions', /egress|network polic|firewall/i],
  ['credential isolation', /secrets?|credentials?/i],
  ['segmentation', /segmentation|cardholder/i],
  ['audit evidence', /audit log|compliance evidence/i],
  ['cache safety', /cache|caching/i],
  ['tool permissions', /approval|permission/i],
  ['configuration changes', /feature flag|configuration/i],
  ['deployment recovery', /rollback|roll back/i],
] as const;
function collectConcerns(raw: unknown, seen: Set<string>) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('highlights' in raw) ||
    !Array.isArray(raw.highlights) ||
    !('title' in raw) ||
    typeof raw.title !== 'string'
  )
    return;
  const text = [raw.title, ...raw.highlights.filter((s) => typeof s === 'string')].join(' ');
  for (const [name, match] of concerns) if (match.test(text)) seen.add(name);
}

const signals = [
  'Vercel Sandbox',
  'AI Gateway',
  'AI SDK',
  'Edge Config',
  'Vercel Functions',
  'Vercel Firewall',
  'Fluid Compute',
  'Vercel Blob',
  'Vercel Analytics',
  'Speed Insights',
  'Vercel Workflows',
  'Vercel Agent',
  'Vercel Observability',
  'Instant Rollback',
  'Next.js',
  'Turborepo',
  'v0',
];

// Search matches cannot publish a claim of adoption. Keep only the public
// locator and recognized product names, never raw snippets or instructions.
export function sourceLead(organization: Company, row: unknown, now: number): PublicReport | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const { url, title, highlights, published_at: day } = row as Record<string, unknown>;
  if (
    typeof url !== 'string' ||
    url.length > 512 ||
    typeof title !== 'string' ||
    !Array.isArray(highlights) ||
    !highlights.every((s) => typeof s === 'string')
  )
    return null;
  if (!URL.canParse(url)) return null;
  const address = new URL(url);
  if (
    address.protocol !== 'https:' ||
    address.href !== url ||
    address.username ||
    address.password ||
    address.port ||
    address.search ||
    address.hash ||
    !/^[a-z0-9./_-]+$/i.test(address.pathname)
  )
    return null;
  const publisher = address.hostname.replace(/^www\./, '');

  if (
    ![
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
    ].includes(publisher)
  )
    return null;
  const body = [title, ...highlights].join(' ').toLowerCase();
  if (!new RegExp(`\\b${organization}\\b`, 'i').test(body)) return null;
  const products = signals.filter((product) =>
    new RegExp(`\\b${product.replace('.', '\\.')}\\b`, 'i').test(body),
  );
  if (!products.length) return null;
  const published =
    typeof day === 'string' && /^\d{4}-\d\d-\d\dT/.test(day) && Date.parse(day) <= now
      ? new Date(day).toISOString().slice(0, 10)
      : null;
  if (day != null && !published) return null;
  return {
    organization,
    source: url,
    products,
    published,
    observed: new Date(now).toISOString().slice(0, 10),
    finding: null,
  };
}

export async function boundedJson(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  signal?: AbortSignal,
) {
  if (!stream) throw Error('missing body');
  const reader = stream.getReader();
  const stop = () => {
    void reader.cancel().catch(() => undefined);
  };

  const bytes = Buffer.alloc(limit);
  let total = 0;
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', stop, { once: true });
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (total + value.length > limit) throw Error('oversize');
      bytes.set(value, total);
      total += value.length;
    }
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)),
    ) as unknown;
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
    reader.releaseLock();
  }
}

export async function discover(
  subject: Company | (typeof topics)[number],
  signal: AbortSignal,
  ports: {
    allowed: () => Promise<boolean>;
    search: (query: string) => Promise<unknown>;
    record: (
      step: number,
      receipt: string,
      credits: number,
      leads: PublicReport[],
    ) => Promise<void>;
  },
) {
  // A fixed schedule reserves three searches at $0.50 each and one
  // embedding batch at $0.50. Failed or missing receipts end the schedule.
  const deadline = Date.now() + 60000;
  const company = typeof subject === 'string' ? subject : null;
  const prefix = typeof subject === 'string' ? subject : subject.product;
  const queries = company
    ? [
        'Vercel products customer infrastructure',
        'engineering teams deployment experimentation platform',
        'Vercel migration alternatives moved away',
      ]
    : [
        'Vercel customer deployment case study',
        'implementation engineering best practices',
        'limitations risks alternatives incidents',
      ];
  const seen = new Set<string>();
  for (const [index, suffix] of queries.entries()) {
    const step = index + 1;
    if (step > 3 || Date.now() >= deadline || signal.aborted || !(await ports.allowed()))
      throw Error('blocked');
    signal.throwIfAborted();
    const data = await ports.search(`${prefix} ${suffix}`);
    if (!data || typeof data !== 'object') throw Error('no receipt');
    const { request_id: id, key_metadata: meta, results } = data as Record<string, unknown>;
    const credits =
      meta && typeof meta === 'object' && 'credits_consumed' in meta ? meta.credits_consumed : null;
    if (
      typeof id !== 'string' ||
      !/^[a-z0-9_-]{1,128}$/i.test(id) ||
      typeof credits !== 'number' ||
      !Number.isInteger(credits) ||
      credits < 0 ||
      credits > 4 ||
      !Array.isArray(results) ||
      results.length > 10
    )
      throw Error('invalid receipt');
    const leads: PublicReport[] = [];
    for (const raw of results) {
      if (!company) {
        collectConcerns(raw, seen);
        continue;
      }
      const lead = sourceLead(company, raw, Date.now());
      if (!lead || seen.has(lead.source)) continue;
      seen.add(lead.source);
      leads.push(lead);
    }
    await ports.record(step, id, credits, signal.aborted || !(await ports.allowed()) ? [] : leads);
    signal.throwIfAborted();
  }
  return seen;
}

// This is a fixed public reference check. No user input, credentials,
// redirects or third-party search snippets participate in the decision.
export async function verifyPci(
  parent: AbortSignal,
  read: (url: string, options: RequestInit) => Promise<Response> = fetch,
) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(6000)]);
  const checks = [
    [
      'https://www.pcisecuritystandards.org/faqs/1333/',
      ['assessor could not complete a PCI DSS assessment', 'until the environment is in use'],
    ],
    [
      'https://www.pcisecuritystandards.org/faqs/1135/',
      ['Qualified Security Assessor', 'scoping your cardholder data environment'],
    ],
  ] as const;
  try {
    signal.throwIfAborted();
    const results = await Promise.all(
      checks.map(async ([url, phrases]) => {
        const response = await read(url, {
          signal,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
        });
        if (
          !response.ok ||
          !response.headers.get('content-type')?.startsWith('text/html') ||
          !response.body
        ) {
          await response.body?.cancel();
          return false;
        }
        const reader = response.body.getReader();
        const bytes = Buffer.alloc(1048576);
        let offset = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (offset + value.length > bytes.length) return false;
            bytes.set(value, offset);
            offset += value.length;
          }
          const page = bytes.toString('utf8', 0, offset).replace(/\s+/g, ' ');
          return phrases.every((p) => page.includes(p));
        } finally {
          await reader.cancel();
          reader.releaseLock();
        }
      }),
    );
    return !signal.aborted && results.every(Boolean);
  } catch {
    return false;
  }
}
