import { useEffect, useEffectEvent, useState } from 'react';
import { type Tile, tabs } from './contracts';
import { Milestones } from './milestones';
import { Directory, HealthPanel, ProductPanel, ProfileHeader } from './profile';
import {
  companyName,
  type PublicReport,
  type PublicResult,
  requestFor,
  topicNamed,
  transferFor,
} from './public-companies';
import { Icon } from './sidebar';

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
export async function research(text: string, signal: AbortSignal, prior?: string): Promise<Answer> {
  const request = requestFor(text, prior);
  if (!request)
    return {
      answer:
        'Which public company or Vercel product should I research? Try “What does Notion use?” or “How should I isolate agent code?”',
    };
  const company = request.company;
  const topic = topicNamed(request.product);
  const focus = request.focus ?? 'general';
  const context = request.context;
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
  const target = request.target;
  const reports = data.reports
    .filter((row) => row.organization === company && (!target || row.products.includes(target)))
    .slice(0, 6);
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
        : `I found no reviewed public evidence of ${target ?? 'product'} use by ${company}.`),
    revision: data.revision,
    reports,
    matched: data.matched,
  };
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
          {!!row.captionTimes?.length && (
            <p>
              Caption matches for review · {row.captionTimes.join(', ')}. Speaker and use
              unverified.
            </p>
          )}
          {row.finding ? (
            <a className="source" href={row.source} target="_blank" rel="noreferrer">
              {new URL(row.source).hostname} ↗
            </a>
          ) : (
            <div className="source">{row.source}</div>
          )}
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
  const [tab, change] = useState<(typeof tabs)[number]>('Overview');
  const [company, select] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    change(tabs.find((t) => t === new URLSearchParams(location.search).get('tab')) ?? 'Overview');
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

  const groups = Map.groupBy(rows, (row) => row.organization);
  const items: Tile[] = Array.from(groups, ([name, reports]) => {
    const count = reports.filter((row) => row.finding).length;
    return {
      group: name,
      customer: name,
      selection: 'company-' + name.replaceAll(' ', '-'),

      label: count
        ? 'Public research · ' + count + (count === 1 ? ' report' : ' reports')
        : 'Search matches awaiting review',
    };
  });
  const selected = items.find((i) => i.customer === company);
  const href = (item: Tile, section: (typeof tabs)[number]) =>
    '/customer-profile-details?' + new URLSearchParams({ company: item.customer, tab: section });
  const reports = rows
    .filter((row) => row.organization === company)
    .sort((a, b) => (b.published ?? b.observed).localeCompare(a.published ?? a.observed));
  const products = [
    ...new Set(reports.filter((row) => row.finding).flatMap((row) => row.products)),
  ];
  const latest = (detail ? reports : rows)
    .map((row) => row.observed)
    .sort()
    .at(-1);
  const evidence = (
    <>
      <p>
        These reports describe past use. Current deployments and customer status are unconfirmed.
      </p>
      <Sources reports={reports} />
    </>
  );
  const [focusTab, focus] = useState(false);
  const go = (name: (typeof tabs)[number]) => {
    if (!selected) return;
    history.replaceState(history.state, '', href(selected, name));
    focus(true);
    change(name);
  };
  const adoption = (
    <ProductPanel
      products={products.map((name) => ({ name }))}
      open={tab === 'Overview' ? () => go('Products') : undefined}
    />
  );
  const engagements = (
    <section>
      <h2>
        <Icon name="engagements" /> Services Engagements
      </h2>
      <p>Engagement records are unavailable in public research.</p>
    </section>
  );
  const sentiment = (
    <section>
      <h2>
        <Icon name="sentiment" /> Customer Sentiment
      </h2>
      <p>No verified sentiment assessment available.</p>
    </section>
  );
  return (
    <div id="accounts">
      <div className="profiles ceWrap">
        {notice || (detail && !selected) ? (
          <>
            {detail && (
              <a href="/customer-profiles" className="ceBack">
                ← Customer Profiles
              </a>
            )}
            <h1>Customer Profiles</h1>
            <p role="status">{notice || 'Profile unavailable.'}</p>
            {!notice.startsWith('Loading') && (
              <button type="button" onClick={() => location.reload()}>
                Refresh
              </button>
            )}
          </>
        ) : detail && selected ? (
          <>
            <ProfileHeader
              selected={selected}
              date={latest}
              tab={tab}
              focusTab={focusTab}
              onTab={go}
              brief={evidence}
            >
              {selected.label}
            </ProfileHeader>
            {tab === 'Overview' && (
              <div className="overview">
                <HealthPanel>
                  <dl className="cpMetrics">
                    {['Product Adoption', 'Sentiment', 'Milestones'].map((metric) => (
                      <div key={metric}>
                        <dt>{metric}</dt>
                        <dd>Unknown</dd>
                      </div>
                    ))}
                  </dl>
                </HealthPanel>
                <Milestones assess={() => go('Maturity')} />
                {adoption}
                {engagements}
                {sentiment}
                <section>
                  <h2>Public research</h2>
                  {evidence}
                </section>
              </div>
            )}
            {tab === 'Products' && (
              <>
                {adoption}
                <section>
                  <h2>Public research</h2>
                  {evidence}
                </section>
              </>
            )}
            {tab === 'Maturity' && <Milestones />}
            {tab === 'Engagements' && engagements}
            {tab === 'Sentiment' && sentiment}
            {tab === 'Timeline' && (
              <section>
                <h2>Public research timeline</h2>
                {evidence}
              </section>
            )}
          </>
        ) : (
          <>
            <Directory items={items} href={href} date={latest} />
            <p>Public research · Current deployments and customer status are unconfirmed.</p>
          </>
        )}
      </div>
    </div>
  );
}
