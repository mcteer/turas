import { z } from 'zod';
import {
  type Company,
  companies,
  contexts,
  type PublicReport,
  topics,
} from '../../view/public-companies.ts';

export const requestSchema = z.union([
  z.strictObject({
    id: z.uuidv4(),
    company: z.enum(companies),
    target: z.enum([...topics.map((t) => t.product), 'v0', 'Turborepo', 'Vercel Agent']).optional(),
  }),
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
  // Discovery never fetches a result URL. Unknown publishers stay plain text
  // until independently reviewed. Only the canonical video ID can carry a query.
  const publisher = address.hostname;
  const video =
    publisher === 'www.youtube.com' &&
    address.pathname === '/watch' &&
    /^\?v=[a-zA-Z0-9_-]{11}$/.test(address.search);
  if (
    address.protocol !== 'https:' ||
    address.href !== url ||
    address.username ||
    address.password ||
    address.port ||
    address.hash ||
    (address.search && !video) ||
    !/^\/[a-z0-9./_-]*$/i.test(address.pathname) ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(publisher) ||
    /(?:^|\.)(?:localhost|local|internal|example|invalid|test|arpa|onion|lan)$|(?:^|\.)xn--|(?:^|\.)(?:vercel\.com|youtube\.com|notion\.com|github\.com)\./.test(
      publisher,
    )
  )
    return null;
  const body = [title, ...highlights].join(' ').toLowerCase();
  if (!new RegExp(`\\b${organization}\\b`, 'i').test(body)) return null;
  const products = signals.filter((product) =>
    new RegExp(`\\b${product.replace('.', '\\.')}\\b`, 'i').test(body),
  );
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
          : 'engineering deployment platform conference talk transcript Vercel',
        'Vercel migration alternatives moved away customer infrastructure',
        'Vercel products customer infrastructure',
      ]
    : [
        'Vercel customer deployment case study',
        'implementation engineering best practices',
        'limitations risks alternatives incidents',
      ];
  const seen = new Set<string>();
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
      if (!lead || seen.has(lead.source)) continue;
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
