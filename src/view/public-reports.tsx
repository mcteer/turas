import { useEffect, useEffectEvent, useState } from 'react';
import {
  companyName,
  companyQuestion,
  contextFor,
  focusFor,
  type PublicReport,
  type PublicResult,
  technicalQuestion,
  topicNamed,
  transferFor,
} from './public-companies';

export type Answer = {
  answer: string;
  revision?: string;
  reports?: PublicReport[];
  docs?: string[];
  matched?: string[];
};
const endpoint = '/public-research';
const headers = { 'x-turas-research': '1' };
// Revalidate open results without repeating a paid search. Hidden tabs drop
// results immediately. A failed authorization or version check clears them too.
export function useResearchLease(revision: string | undefined, clear: () => void) {
  const invalidate = useEffectEvent(clear);
  useEffect(() => {
    if (!revision) return;
    const controller = new AbortController();
    const check = async () => {
      try {
        const response = await fetch(endpoint, {
          headers: { 'x-turas-research': 'revision' },
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
        });
        if (response.ok && (await response.json()).revision === revision) return;
      } catch {}
      if (!controller.signal.aborted) invalidate();
    };
    const hidden = () => {
      if (document.hidden) invalidate();
    };
    const timer = window.setInterval(check, 45000);
    document.addEventListener('visibilitychange', hidden);
    hidden();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [revision]);
}
export async function research(text: string, signal: AbortSignal): Promise<Answer> {
  const company = companyQuestion(text);
  const topic = company ? undefined : technicalQuestion(text);
  const focus = focusFor(text);
  if (!company && !topic)
    return {
      answer:
        'Try “Which products is Notion currently using?” or ask about Sandbox isolation, feature flags, Next.js deployment, AI SDK tools or rollbacks.',
    };
  const context = contextFor(text);
  const request = company ? { company } : { product: topic?.product, focus, context };
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    cache: 'no-store',
    signal,
    redirect: 'error',
    body: JSON.stringify({ ...request, id: crypto.randomUUID() }),
  });
  if (!response.ok)
    return {
      answer:
        response.status === 429
          ? 'The shared research limit was reached. Please try again in a minute.'
          : response.status === 401
            ? 'Sign in again to continue.'
            : 'Public research is unavailable right now.',
    };
  const data: PublicResult = await response.json();
  if (!data.revision || document.hidden) return { answer: 'Please refresh the research.' };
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
    const history = data.decisions?.map(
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
  const confirmed = data.reports.filter((r) => r.finding);
  const products = [...new Set(confirmed.flatMap((r) => r.products))];
  return {
    answer:
      note +
      (products.length
        ? company +
          ' has publicly reported use of ' +
          products.join(', ') +
          '. Current use is unconfirmed.'
        : `I found no reviewed public evidence of product use by ${company}.`),
    revision: data.revision,
    reports: data.reports.slice(0, 6),
    matched: data.matched,
  };
}

function profile(name: string) {
  return `/customer-profile-details?company=${encodeURIComponent(name)}`;
}
export function Sources({ reports = [], docs = [], matched = [] }: Partial<Answer>) {
  return (
    <>
      {docs.map((link) => (
        <a className="source" href={link} key={link} target="_blank" rel="noreferrer">
          {new URL(link).hostname} · {new URL(link).pathname.split('/').filter(Boolean).at(-1)} ↗
        </a>
      ))}
      {reports.map((row) => (
        <div className="report" key={row.source}>
          <strong>
            {row.finding
              ? row.products.join(' · ')
              : `Unreviewed match · ${row.products.join(', ')}`}
          </strong>
          <div>{row.finding ?? 'A search match alone does not establish product use.'}</div>
          <small>
            {row.published ? `Published ${row.published}` : `Found ${row.observed}`}
            {matched.includes(row.source) ? ' · Matched this search' : ''}
          </small>
          <a className="source" href={row.source} target="_blank" rel="noreferrer">
            {new URL(row.source).hostname} ↗
          </a>
        </div>
      ))}
    </>
  );
}
export function PublicProfiles({ detail }: { detail: boolean }) {
  const [revision, track] = useState<string>();
  const [rows, set] = useState<PublicReport[]>([]);
  const [notice, status] = useState('Loading public research…');
  useResearchLease(revision, () => {
    set([]);
    track(undefined);
    status('Refresh this page to load current evidence.');
  });
  const [company, select] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    select(companyName(new URLSearchParams(location.search).get('company')));
    fetch(endpoint, {
      headers,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      cache: 'no-store',
      redirect: 'error',
    })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const data: PublicResult = await response.json();
        if (controller.signal.aborted) return;
        if (!data.revision) throw Error();
        track(data.revision);
        set(data.reports);
        status(data.reports.length ? '' : 'No public evidence yet.');
      })
      .catch(() => {
        if (!controller.signal.aborted)
          status('Public profiles are unavailable. Try again in a minute.');
      });
    return () => controller.abort();
  }, []);
  const selected = rows.filter((r) => r.organization === company);
  return (
    <section className="profiles">
      {detail && (
        <a className="source" href="/customer-profiles">
          ← Customer Profiles
        </a>
      )}
      <h1>{detail ? (company ?? 'Profile unavailable') : 'Customer Profiles'}</h1>
      <h2>Public research</h2>
      <p>
        These reports describe past use. Current deployments and customer status are unconfirmed.
      </p>
      {notice && <p role="status">{notice}</p>}
      {detail ? (
        <Sources reports={selected} />
      ) : (
        <div className="publicGrid">
          {[...new Set(rows.map((r) => r.organization))].sort().map((name) => {
            const reports = rows.filter((r) => r.organization === name && r.finding);
            return (
              <a className="report" key={name} href={profile(name)}>
                <strong>{name}</strong>
                <p>
                  {[...new Set(reports.flatMap((r) => r.products))].join(' · ') ||
                    'Search matches awaiting review'}
                </p>
              </a>
            );
          })}
        </div>
      )}
    </section>
  );
}
