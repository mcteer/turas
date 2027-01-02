import { z } from 'zod';
import {
  type Company,
  companies,
  companyName,
  contexts,
  type PublicReport,
  publicAddress,
  requestFor,
  topics,
} from '../../view/public-companies.ts';

export function schemaForSelection(label?: Company) {
  return z.union([
    z.strictObject({
      id: z.uuidv4(),
      company: label ? z.literal(label) : z.enum(companies),
      target: z
        .enum([...topics.map((t) => t.product), 'v0', 'Turborepo', 'Vercel Agent'])
        .optional(),
    }),
    z.strictObject({
      id: z.uuidv4(),
      product: z.enum(topics.map((topic) => topic.product)),
      context: z.enum(contexts).optional(),
      focus: z.enum(['general', 'banking', 'pci']),
    }),
  ]);
}
export const requestSchema = schemaForSelection();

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
  if (!publicAddress(url)) return null;
  const body = [title, ...highlights].join(' ').toLowerCase();
  if (!new RegExp(`\\b${organization}\\b`, 'i').test(body)) return null;
  const products = signals.filter((product) =>
    new RegExp(`\\b${product.replace('.', '\\.')}\\b`, 'i').test(body),
  );
  if (!products.length && storyPath(organization, url)) products.push('Vercel');
  if (!products.length || products.length > 16) return null;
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

const recording = /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/;
export function videoRequest(source: string) {
  if (!recording.test(source)) throw Error('invalid recording');
  return { url: source, formats: { markdown: true } };
}
// Caption matches are review hints. A timecode alone never verifies a
// speaker, their employer, or a production rollout.
export function captionTimes(markdown: unknown, products: readonly string[]) {
  if (typeof markdown !== 'string' || markdown.length > 500000) return [];
  const times = new Set<string>();
  let captions = false;
  for (const line of markdown.split('\n')) {
    if (/^#{1,4}\s+(?:video )?(?:transcript|captions)\b/i.test(line)) {
      captions = true;
      continue;
    }
    if (!captions) continue;
    if (/^#{1,4} /.test(line)) break;
    const match = /^\s*(?:\*\*)?\[?((?:\d{1,2}:)?[0-5]?\d:[0-5]\d)\]?(?:\*\*)?\s+(.{1,600})$/.exec(
      line,
    );
    if (match && products.some((name) => match[2].toLowerCase().includes(name.toLowerCase())))
      times.add(match[1]);
    if (times.size === 4) break;
  }
  return [...times];
}

export async function discover(
  subject: Company | (typeof topics)[number],
  signal: AbortSignal,
  ports: {
    allowed: () => Promise<boolean>;
    target?: string;
    readVideo?: (source: string) => Promise<unknown>;
    hints?: Map<string, string[]>;
    search: (query: string) => Promise<unknown>;
    record: (
      step: number,
      receipt: string,
      credits: number,
      leads: PublicReport[],
    ) => Promise<void>;
  },
) {
  // A fixed schedule reserves three public calls at $0.50 each and one
  // embedding batch at $0.50. Failed or missing receipts end the schedule.
  const deadline = Date.now() + 60000;
  const company = typeof subject === 'string' ? subject : null;
  const prefix =
    typeof subject === 'string'
      ? [subject, ports.target].filter(Boolean).join(' ')
      : subject.product;
  const queries = company
    ? [
        ports.target
          ? 'conference talk YouTube Vercel'
          : 'Vercel customer story engineering deployment platform conference talk transcript',
        'Vercel migration alternatives moved away customer infrastructure',
        'Vercel customer case study products infrastructure site:vercel.com/customers',
      ]
    : [
        'Vercel customer deployment case study',
        'implementation engineering best practices',
        'limitations risks alternatives incidents',
      ];
  const seen = new Set<string>();
  const observed = new Map<string, Set<string>>();
  let video: PublicReport | undefined;
  for (const [index, suffix] of queries.entries()) {
    const step = index + 1;
    if (step > 3 || Date.now() >= deadline || signal.aborted || !(await ports.allowed()))
      throw Error('blocked');
    signal.throwIfAborted();
    const candidate = step === 3 && ports.readVideo ? video : undefined;
    const data =
      candidate && ports.readVideo
        ? await ports.readVideo(candidate.source)
        : await ports.search(`${prefix} ${suffix}`);
    if (!data || typeof data !== 'object') throw Error('no receipt');
    const {
      request_id: id,
      key_metadata: meta,
      results,
      markdown,
    } = data as Record<string, unknown>;
    const credits =
      meta && typeof meta === 'object' && 'credits_consumed' in meta ? meta.credits_consumed : null;
    if (
      typeof id !== 'string' ||
      !/^[a-z0-9_-]{1,128}$/i.test(id) ||
      typeof credits !== 'number' ||
      !Number.isInteger(credits) ||
      credits < 0 ||
      credits > 4 ||
      (!candidate && (!Array.isArray(results) || results.length > 10))
    )
      throw Error('invalid receipt');
    const leads: PublicReport[] = [];
    if (candidate) {
      await ports.record(step, id, credits, []);
      signal.throwIfAborted();
      if (
        !markdown ||
        typeof markdown !== 'object' ||
        !('data' in markdown) ||
        typeof markdown.data !== 'string' ||
        !markdown.data.trim() ||
        markdown.data.length > 500000 ||
        ('url' in data && data.url !== candidate.source) ||
        ('url' in markdown && markdown.url !== candidate.source) ||
        !(await ports.allowed())
      )
        throw Error('unavailable transcript');
      signal.throwIfAborted();
      ports.hints?.set(candidate.source, captionTimes(markdown.data, candidate.products));
      continue;
    }
    if (!Array.isArray(results)) throw Error('missing results');
    for (const raw of results) {
      if (!company) {
        collectConcerns(raw, seen);
        continue;
      }
      const lead = sourceLead(company, raw, Date.now());
      if (!lead) continue;
      const previous = observed.get(lead.source) ?? new Set<string>();
      lead.products = lead.products.filter((product) => !previous.has(product));
      if (!lead.products.length) continue;
      for (const product of lead.products) previous.add(product);
      observed.set(lead.source, previous);
      if (video?.source === lead.source) video = { ...lead, products: [...previous] };
      seen.add(lead.source);
      if (
        !video &&
        recording.test(lead.source) &&
        (!ports.target || lead.products.includes(ports.target))
      )
        video = lead;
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
        const page = await referencePage(url, signal, read);
        return !!page && phrases.every((p) => page.includes(p));
      }),
    );
    return !signal.aborted && results.every(Boolean);
  } catch {
    return false;
  }
}

type ReadPage = (url: string, options: RequestInit) => Promise<Response>;
async function referencePage(url: string, signal: AbortSignal, read: ReadPage) {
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
    return null;
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(1048576);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) return null;
      bytes.set(value, offset);
      offset += value.length;
    }
    const page = bytes.toString('utf8', 0, offset).replace(/\s+/g, ' ');
    return page;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

// The search result only nominates a slug. Verify the publisher's page itself,
// without cookies, redirects, query strings or any caller-selected origin.
export function storyPath(company: Company, source: string) {
  const slug = /^https:\/\/vercel\.com\/customers\/([a-z0-9-]{2,180})$/.exec(source)?.[1];
  if (!slug || !publicLabel.test(company)) return;
  const name = company.toLowerCase().replaceAll(' ', '-');
  if (('-' + slug + '-').includes('-' + name + '-')) return slug;
}

export async function verifyStory(lead: PublicReport, parent: AbortSignal, read: ReadPage = fetch) {
  const slug = storyPath(lead.organization, lead.source);
  if (!slug || parent.aborted) return false;
  const url = 'https://vercel.com/customers/' + slug;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(4500)]);
  try {
    const page = await referencePage(url, signal, read);
    if (!page || signal.aborted || !page.includes('<link rel="canonical" href="' + url + '"'))
      return false;
    const title = /<title>([^<]{1,300})<\/title>/i.exec(page)?.[1]?.toLowerCase();
    if (!title || !title.endsWith(' - customers')) return false;
    const subject = title.replace(/^(how|why) /, '');
    const company = lead.organization.toLowerCase();
    // A name prefix alone can refer to a different company (Square vs Square Enix).
    // Only accept an unambiguous subject. Other titles stay in review.
    if (!subject.startsWith(company)) return false;
    const tail = subject.slice(company.length);
    return /^(?:: |[’']s | (?:builds|built|kept|uses|used|moved|moves|migrated|migrates|scaled|scales|delivers|delivered|reduced|cuts|cut|launched|launches|runs|improved|improves|ships|shipped|powers|chose|switched|achieved|grew|accelerates|deploys|adopted) )/.test(
      tail,
    );
  } catch {
    return false;
  }
}

// This is vocabulary for matching only. A logo cannot establish customer status.
const publicLabel = /^[A-Za-z0-9][A-Za-z0-9 ]{0,62}[A-Za-z0-9]$/;
export async function resolveResearch(
  text: string,
  prior: string | undefined,
  parent: AbortSignal,
  read: ReadPage = fetch,
) {
  const known = requestFor(text, prior);
  if (known || parent.aborted) return known;
  let candidate = false;
  const inspect = (value: unknown) => {
    if (typeof value === 'string' && publicLabel.test(value)) candidate = true;
    return companyName(value);
  };
  requestFor(text, prior, inspect);
  if (!candidate) return;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(4500)]);
  try {
    const page = await referencePage('https://vercel.com/customers', signal, read);
    if (!page || signal.aborted) return;
    const names = new Set<string>();
    for (const match of page.matchAll(
      /<img alt="([A-Za-z0-9 ]{2,64})" data-slot="geist-logo"|<a aria-label="Read ([A-Za-z0-9 ]{2,64}) story"/g,
    )) {
      const label = match[1] ?? match[2];
      if (publicLabel.test(label)) names.add(label);
    }
    return requestFor(text, prior, (value) => {
      const reviewed = companyName(value);
      if (reviewed || typeof value !== 'string') return reviewed;
      const matches = [...names].filter((name) => name.toLowerCase() === value.toLowerCase());
      return matches.length === 1 ? (matches[0] as Company) : null;
    });
  } catch {
    return;
  }
}
