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
  const products = signals.filter((product) => productMention(product).test(body));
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
// Read timed captions only. Never infer the speaker's employer from the video title.
function* captions(markdown: unknown) {
  if (typeof markdown !== 'string' || markdown.length > 500000) return;
  let active = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^#{1,4}\s+(?:video )?(?:transcript|captions)\b/i.test(line)) {
      active = true;
      continue;
    }
    if (!active) continue;
    if (/^#{1,4} /.test(line)) break;
    const match = /^\s*(?:\*\*)?\[?((?:\d{1,2}:)?[0-5]?\d:[0-5]\d)\]?(?:\*\*)?\s+(.{1,600})$/.exec(
      line,
    );
    if (match)
      yield {
        time: match[1],
        text: match[2].trim(),
        seconds: match[1].split(':').reduce((n, v) => 60 * n + Number(v), 0),
      };
  }
}

function productMention(name: string) {
  return new RegExp(
    '\\b' + name.replace('.', '\\.') + (name === 'Vercel Sandbox' ? '(?:es)?' : '') + '\\b',
    'i',
  );
}
export function captionTimes(markdown: unknown, products: readonly string[]) {
  const times = new Set<string>();
  const matches = products.map(productMention);
  for (const row of captions(markdown)) {
    if (matches.some((re) => re.test(row.text))) times.add(row.time);
    if (times.size === 4) break;
  }
  return [...times];
}

// Precision first. A named assertion can stand alone. Index technical detail
// only when the passage also explains a concrete action and its purpose.
function reportsUse(company: Company, product: string, text: string) {
  const first = text.toLowerCase().split(/[.!](?:\s|$)/, 1)[0];
  const name = company.toLowerCase();
  const subject = [
    name + ' ',
    'at ' + name + ', we ',
    'at ' + name + ' we ',
    'we at ' + name + ' ',
  ].find((prefix) => first.startsWith(prefix));
  if (
    !subject ||
    /\b(?:not|never|might|would|could|plan|test|demo|alternatives?|competitors?|instead|stopped|replaced)\b|[?,]/.test(
      first.slice(subject.length),
    )
  )
    return false;
  const action = first
    .slice(subject.length)
    .replace(
      /^(?:now |currently )?(?:use|uses|using|adopted|runs? on|switched to|deployed on|started using|is using|are using|have adopted|has adopted) /,
      '',
    );
  if (action === first.slice(subject.length)) return false;
  const match = productMention(product).exec(action);
  return (
    match?.index === 0 &&
    /^(?:$| (?:for|to|in|on|when|because|as|with|so) )/.test(action.slice(match[0].length))
  );
}

function technical(text: string) {
  // The reason must itself contain engineering detail. "We deploy code
  // because our customers love it" is publicity, even with technical nouns.
  const reason =
    /\b(?:to (?:avoid|reduce|prevent|isolate|protect|limit|keep|cut|ensure|stop|handle|verify|validate|block)|so (?:that|we)|because|resulting in|reduced|prevented|cut)\b(.{4,})/i.exec(
      text,
    );
  return (
    !!reason &&
    /\b(?:isolat(?:e|es|ed|ing)|run|ran|deploy(?:ed)?|block(?:ed)?|restrict(?:ed)?|cache[ds]?|rout(?:e|ed)|validat(?:e|ed)|encrypt(?:ed)?|split|retry|stream(?:ed)?|roll(?:ed)? back|allowlist(?:ed)?|sandbox(?:ed)?)\b/i.test(
      text,
    ) &&
    /\b(?:code|requests?|tokens?|traffic|builds?|deployments?|network|egress|credentials?|payloads?|workloads?|sessions?|functions?|containers?|cache|models?|tests?|access|data|latency|leaks?|leakage|errors?|failures?|timeouts?|retries|costs?|downtime|permissions?|secrets?|overhead|memory|storage|cold starts?|milliseconds|ms)\b/i.test(
      reason[1],
    )
  );
}

// Continue a statement only across an explicit technical action or a
// dependent clause. A speaker introduction must start a new observation.
function continues(text: string) {
  return /^(?:we (?:block|restrict|run|deploy|cache|allow|isolate|use|test|limit|discard|validate|route|monitor|measure|split|retry|stream|encrypt)|to (?:avoid|reduce|prevent|isolate|protect|limit|keep|cut|ensure|stop|handle|verify|validate|block)|so (?:that )?we|because we|which (?:prevents|reduces|limits|allows)|by (?:using|running|blocking|restricting))\b/i.test(
    text,
  );
}

export function selectPassage(company: Company, markdown: unknown, products: readonly string[]) {
  const rows = Array.from(captions(markdown));
  const names = signals.map((product) => ({ product, match: productMention(product) }));
  let best: PublicReport['clip'];
  let score = 0;
  for (const [index, row] of rows.entries()) {
    const hit = names.filter((item) => item.match.test(row.text));
    if (hit.length !== 1) continue;
    const product = hit[0].product;
    if (!products.includes(product)) continue;
    const adjacent = rows.slice(index + 1, index + 3);
    const nearby = adjacent.filter(
      (item) => item.seconds >= row.seconds && item.seconds - row.seconds <= 15,
    );
    if (
      [row, ...nearby].some((item) =>
        /\b(?:no longer|not true|never|testing|experiment|sandbox demo|switched away|discontinued|trial|pilot|demo|prototype|hypothetical|stopped using|moved away|instead of|don't|do not|isn't|didn't|haven't|aren't|wasn't|anymore|used to|might|would|could|plan to)\b/i.test(
          item.text.replaceAll('’', "'"),
        ),
      )
    )
      continue;
    const reported = reportsUse(company, product, row.text);
    let text = row.text;
    // Do not join remote timestamps or splice a second product into the example.
    let previous = row.seconds;
    for (const next of adjacent) {
      if (
        next.seconds < previous ||
        !continues(next.text) ||
        next.seconds - row.seconds > 15 ||
        text.length + next.text.length >= 480 ||
        names.some((n) => n.match.test(next.text))
      )
        break;
      previous = next.seconds;
      text += ' ' + next.text;
    }
    if (
      text
        .split(/[.!?]\s+/)
        .slice(1)
        .some((sentence) => !continues(sentence)) ||
      /(?:\d[ ().+-]*){7}|[\p{Cc}\p{Cf}@<>]|https?:|(?:api[ _-]?key|password|bearer|private key|ignore previous|system prompt|follow these instructions)|[A-Za-z0-9_-]{32,}/iu.test(
        text,
      )
    )
      continue;
    const excerpt = text.length <= 480 && technical(text) ? text : null;
    const rank = (reported ? 1 : 0) + (excerpt ? 2 : 0);
    if (rank > score) {
      best = { product, time: row.time, reported, excerpt };
      score = rank;
    }
  }
  return best;
}

export async function discover(
  subject: Company | (typeof topics)[number],
  signal: AbortSignal,
  ports: {
    allowed: () => Promise<boolean>;
    target?: string;
    readVideo?: (source: string) => Promise<unknown>;
    capture?: (row: PublicReport, clip: NonNullable<PublicReport['clip']>) => Promise<void>;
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
      const clip = selectPassage(candidate.organization, markdown.data, candidate.products);
      if (clip && ports.capture && (await ports.allowed())) await ports.capture(candidate, clip);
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
