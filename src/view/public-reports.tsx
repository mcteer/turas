import { useEffect, useEffectEvent, useState } from 'react';
import { type Tile, tabs } from './contracts';
import { Milestones } from './milestones';
import { Directory, HealthPanel, ProductPanel, ProfileHeader } from './profile';
import { estimates, reportedProducts } from './provisional';
import {
  type Answer,
  citationAddress,
  formatResearch,
  type PublicReport,
  type PublicResult,
  requestFor,
} from './public-companies';
import { Icon } from './sidebar';

export type { Answer } from './public-companies';

const endpoint = '/public-research';
const headers = { 'x-turas-research': '1' };
// Revalidate open results without repeating a paid search. Hidden tabs drop
// results immediately. A failed authorization or version check clears them too.
export function useResearchLease(
  revision: string | undefined,
  clear: () => void,
  binding?: string,
) {
  const invalidate = useEffectEvent(clear);
  useEffect(() => {
    if (!revision) return;
    const controller = new AbortController();
    const check = async () => {
      try {
        const response = await fetch(endpoint, {
          headers: {
            'x-turas-research': 'revision',
            'x-turas-binding': binding ?? '',
          },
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
  }, [revision, binding]);
}
export async function research(text: string, signal: AbortSignal, prior?: string): Promise<Answer> {
  if (signal.aborted || document.hidden) return { answer: 'Please refresh the research.' };
  const request = requestFor(text, prior);
  if (!request)
    return {
      answer:
        'Which public company or Vercel product should I research? Try “What does Notion use?” or “How should I isolate agent code?”',
    };
  // Enumerate the wire fields so new conversational state cannot be forwarded by a spread.
  const selection = request.company
    ? { company: request.company, target: request.target }
    : { product: request.product, focus: request.focus, context: request.context };
  const response = await fetch(endpoint, {
    credentials: 'same-origin',
    mode: 'same-origin',
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    cache: 'no-store',
    signal,
    redirect: 'error',
    body: JSON.stringify({ ...selection, id: crypto.randomUUID() }),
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
  if (signal.aborted || !data.revision || document.hidden)
    return { answer: 'Please refresh the research.' };
  return formatResearch(text, request, data);
}
function Citation({ source, doc = false }: { source: string; doc?: boolean }) {
  const url = citationAddress(source);
  if (!url || url.protocol !== 'https:') return <div className="source">{source}</div>;
  return (
    <a className="source" href={url.href} target="_blank" rel="noopener noreferrer">
      {url.hostname}
      {doc && ' · ' + url.pathname.split('/').filter(Boolean).at(-1)} ↗
    </a>
  );
}
export function Sources({ reports = [], docs = [], matched = [] }: Partial<Answer>) {
  return (
    <>
      {docs.map((link) => (
        <Citation key={link} source={link} doc />
      ))}
      {reports.map((row, index) => (
        <div className="report" key={row.source}>
          {row.story && <p>Vercel customer story · Customer relationship reported by Vercel</p>}
          <strong>
            {row.finding
              ? row.products.join(' · ')
              : `Unreviewed match · ${row.products.join(', ')}`}
          </strong>
          <div>{row.finding ?? 'A search match alone does not establish product use.'}</div>
          <small>
            Source {index + 1} ·{' '}
            {row.published ? `Published ${row.published}` : `Found ${row.observed}`}
            {matched.includes(row.source) ? ' · Matched this search' : ''}
          </small>
          {!!row.additional?.length && (
            <p>
              Additional matches awaiting review · {row.additional.join(', ')} · {row.latest}
            </p>
          )}
          {row.clip && (
            <>
              <p>
                {row.clip.reported
                  ? 'Provisional product use'
                  : 'Technical example · Customer attribution unconfirmed'}{' '}
                · {row.clip.product} · {row.clip.time}
              </p>
              {row.clip.excerpt && <blockquote>{row.clip.excerpt}</blockquote>}
              <small>Speaker and implementation awaiting verification.</small>
            </>
          )}
          {!row.clip && !!row.captionTimes?.length && (
            <p>
              Caption matches for review · {row.captionTimes.join(', ')}. Speaker and use
              unverified.
            </p>
          )}
          {row.finding || row.story || row.clip ? (
            <Citation source={row.source} />
          ) : (
            <div className="source">{row.source}</div>
          )}
        </div>
      ))}
    </>
  );
}
export function PublicProfiles({
  detail,
  binding,
  refresh,
}: {
  binding?: string;
  detail: boolean;
  refresh: number;
}) {
  const [generation, reload] = useState(0);
  const [revision, track] = useState<string>();
  const [rows, set] = useState<PublicReport[]>([]);
  const [notice, status] = useState('Loading public research…');
  useResearchLease(
    revision,
    () => {
      set([]);
      track(undefined);
      status('Loading public research…');
      if (!document.hidden) reload((n) => n + 1);
    },
    binding,
  );
  const [tab, change] = useState<(typeof tabs)[number]>('Overview');
  const [company, select] = useState<string | null>(null);
  useEffect(() => {
    // Revoke the pending read even before a first response establishes a lease.
    // Back-forward caching can hide the page without unmounting this component.
    const controller = new AbortController();
    function discard() {
      controller.abort();
      set([]);
      select(null);
      track(undefined);
      status('Loading public research…');
    }
    function visibility() {
      if (document.hidden) discard();
      else reload((n) => n + 1);
    }
    window.addEventListener('pagehide', discard);
    document.addEventListener('visibilitychange', visibility);
    function cleanup() {
      controller.abort();
      window.removeEventListener('pagehide', discard);
      document.removeEventListener('visibilitychange', visibility);
    }
    if (document.hidden) {
      discard();
      return cleanup;
    }
    if (refresh || generation) status('Updating public research…');
    change(tabs.find((t) => t === new URLSearchParams(location.search).get('tab')) ?? 'Overview');
    const requested = new URLSearchParams(location.search).get('company')?.toLowerCase();
    select(null);
    fetch(endpoint, {
      headers: binding ? { ...headers, 'x-turas-binding': binding } : headers,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      cache: 'no-store',
      redirect: 'error',
    })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const data: PublicResult = await response.json();
        if (controller.signal.aborted || document.hidden) return;
        if (!data.revision) throw Error();
        track(data.revision);
        select(
          data.reports.find((row) => row.organization.toLowerCase() === requested)?.organization ??
            null,
        );
        set(data.reports);
        status(data.reports.length ? '' : 'No public evidence yet.');
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          set([]);
          track(undefined);
          status('Public profiles are unavailable. Try again in a minute.');
        }
      });
    return cleanup;
  }, [refresh, generation, binding]);

  const groups = Map.groupBy(rows, (row) => row.organization);
  for (const [name, records] of groups)
    if (!records.some((r) => r.story || r.finding)) groups.delete(name);
  const items: Tile[] = Array.from(groups, ([name, reports]) => {
    const count = reports.filter((row) => row.finding).length;
    return {
      group: name,
      customer: name,
      selection: 'company-' + name.replaceAll(' ', '-'),

      label: count
        ? 'Public research · ' + count + (count === 1 ? ' report' : ' reports')
        : 'Vercel customer story · Product details awaiting review',
    };
  });
  const selected = items.find((i) => i.customer === company);
  const href = (item: Tile, section: (typeof tabs)[number]) =>
    '/customer-profile-details?' + new URLSearchParams({ company: item.customer, tab: section });
  const reports = rows
    .filter((row) => row.organization === company)
    .sort((a, b) => (b.published ?? b.observed).localeCompare(a.published ?? a.observed));
  const products = reportedProducts(reports);
  const suggestions = estimates(reports);
  const provisional = (item: Tile) =>
    estimates(groups.get(item.customer as PublicReport['organization']) ?? [])[0]?.label;
  const latest = (detail ? reports : rows)
    .map((row) => row.latest ?? row.observed)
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
      products={products}
      open={tab === 'Overview' ? () => go('Products') : undefined}
    />
  );
  const engagements = (
    <section>
      <h2>
        <Icon name="engagements" /> Services Engagements
      </h2>
      <p>Engagement records are unavailable in public research.</p>
      {binding && <a href="/current-engagements">Current Engagements</a>}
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
                        <dd>
                          {metric === 'Product Adoption' && products.length
                            ? 'Provisional'
                            : 'Unknown'}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </HealthPanel>
                <Milestones suggestions={suggestions} assess={() => go('Maturity')} />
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
            {tab === 'Maturity' && (
              <>
                <Milestones suggestions={suggestions} />
                {suggestions.map(({ label, next, report, evidence }) => (
                  <section key={report.source}>
                    <h2>{label}</h2>
                    <p>{evidence}</p>
                    <small>
                      {report.published
                        ? 'Published ' + report.published
                        : 'Observed ' + report.observed}
                      {report.clip?.reported ? ' · ' + report.clip.time : ''} · Limited confidence
                    </small>
                    <Citation source={report.source} />
                    <p>{next}</p>
                  </section>
                ))}
              </>
            )}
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
            <Directory provisional={provisional} items={items} href={href} date={latest} />
            <p>Public research · Current deployments and customer status are unconfirmed.</p>
          </>
        )}
      </div>
    </div>
  );
}
