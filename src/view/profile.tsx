'use client';
import { useEffect, useRef, useState } from 'react';
import {
  type EngagementSummary,
  healthBand,
  type Profile,
  type Tile,
  tabs,
  type ViewAdapter,
  type ViewResult,
} from './contracts';
import { Avatar, Status as EngagementStatus, ReviewDates, ShortDate } from './engagements';
import { Milestones, stages } from './milestones';
import { Icon } from './sidebar';

type Tab = (typeof tabs)[number];
const sectionIcons = {
  Overview: 'overview',
  Products: 'products',
  Maturity: 'maturity',
  Engagements: 'engagements',
  Sentiment: 'sentiment',
  Timeline: 'clock',
} as const;
type Screen = {
  engagements?: EngagementSummary[];
  items: Tile[];
  selected?: Tile;
  result?: ViewResult;
  tab: Tab;
};
const directory = '/customer-profiles';
const period = { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' };
function link(item: Tile, tab: Tab) {
  return '/customer-profile-details?' + new URLSearchParams({ selection: item.selection, tab });
}
async function read(
  adapter: ViewAdapter,
  signal: AbortSignal,
  detail: boolean,
): Promise<Screen | null> {
  const items: Tile[] = [];
  let cursor: string | undefined;
  do {
    const result = await adapter(
      { version: 1, action: 'directory', ...(cursor ? { cursor } : {}) },
      signal,
    );
    if (
      !('items' in result) ||
      result.status !== 'complete' ||
      (result.cursor && !result.items.length)
    )
      return null;
    items.push(...result.items);
    if (items.length > 20 || new Set(items.map((i) => i.selection)).size !== items.length)
      return null;
    cursor = result.cursor;
  } while (cursor && !signal.aborted);
  if (signal.aborted) return null;
  if (!detail) return { items, tab: 'Overview' };
  const params = new URLSearchParams(location.search);
  const selected = items.find((i) => i.selection === params.get('selection'));
  const tab = tabs.find((t) => t === (params.get('tab') ?? 'Overview'));
  if (!selected || !tab) return null;
  const result = await adapter(
    { version: 1, action: 'profile', selection: selected.selection, period, tab },
    signal,
  );
  if (signal.aborted) return null;
  if (tab === 'Engagements' && 'engagements' in result) {
    // One scoped service response. Reject mixed projections instead of
    // receiving a whole portfolio and selecting rows in the browser.
    if (
      result.status !== 'complete' ||
      result.position ||
      result.followUps?.some((group) => group.profile !== selected.selection) ||
      result.engagements.some((row) => row.profile !== selected.selection) ||
      new Set(result.engagements.map((row) => row.selection)).size !== result.engagements.length
    )
      return null;
    return { items, selected, tab, result, engagements: result.engagements };
  }
  if (!('profile' in result || 'delivery' in result)) return null;
  return { items, selected, tab, result };
}

function Directory({ items }: { items: Tile[] }) {
  const [query, change] = useState('');
  const [band, filter] = useState('All');
  const matches = items.filter((i) =>
    (i.customer + ' ' + i.label).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const groups = Map.groupBy(matches, (item) => item.group);
  const [sort, order] = useState('name');
  const all = Array.from(groups.values());
  const byBand = (name: string) =>
    all.filter(([item]) => name === 'All' || healthBand(item.health) === name);
  const visible = byBand(band).sort(([a], [b]) => {
    if (sort === 'health') {
      const score = (item: Tile) =>
        healthBand(item.health) === 'Health unknown' ? Infinity : item.health;
      const delta = (score(a) ?? Infinity) - (score(b) ?? Infinity);
      if (delta) return delta;
    }
    return a.customer.localeCompare(b.customer, 'en');
  });
  useEffect(() => {
    const prior = new URLSearchParams(location.search).get('return');
    if (prior && items.some((item) => item.selection === prior))
      document.getElementById(prior)?.focus();
  }, [items]);
  return (
    <>
      <h1>Customer Profiles</h1>
      <div className="filters">
        <fieldset className="bands" aria-label="Customer Health">
          {['All', 'Healthy', 'Watch', 'At Risk'].map((name) => (
            <button
              type="button"
              key={name}
              aria-pressed={band === name}
              onClick={() => filter(name)}
            >
              {name !== 'All' && <i aria-hidden="true" data-health={name} />}
              {name}
              <span>{byBand(name).length}</span>
            </button>
          ))}
        </fieldset>
        <div className="customerSearch">
          <Icon name="search" />
          <input
            type="search"
            autoComplete="off"
            placeholder="Search customers"
            aria-label="Search Customers"
            value={query}
            onChange={(e) => change(e.currentTarget.value)}
          />
          <Icon name="sort" />
          <select
            aria-label="Sort Customers"
            value={sort}
            onChange={(event) => order(event.currentTarget.value)}
          >
            <option value="name">Name A–Z</option>
            <option value="health">Lowest Health</option>
          </select>
        </div>
      </div>
      <div className="tiles">
        {visible.map((workloads) => (
          <section key={workloads[0].group}>
            <div className="tileHeading">
              <h2>{workloads[0].customer}</h2>
              <small>
                <i aria-hidden="true" data-health={healthBand(workloads[0].health)} />
                {healthBand(workloads[0].health)}
              </small>
            </div>
            {workloads.map((item) => (
              <a
                key={item.selection}
                id={item.selection}
                href={link(item, 'Overview')}
                onClick={() =>
                  history.replaceState(
                    history.state,
                    '',
                    directory + '?return=' + encodeURIComponent(item.selection),
                  )
                }
              >
                <span>
                  {item.label}
                  {item.stage && stages[item.stage - 1] ? ' · Stage ' + item.stage : ''}
                </span>
                {item.stage && stages[item.stage - 1] ? (
                  <strong>{stages[item.stage - 1]}</strong>
                ) : item.stage === null ? (
                  <strong>No Verified Stage</strong>
                ) : null}
              </a>
            ))}
          </section>
        ))}
      </div>
      {!visible.length && (
        <section>
          <p>No customers match these filters.</p>
          <button
            type="button"
            onClick={() => {
              change('');
              filter('All');
            }}
          >
            Clear Filters
          </button>
        </section>
      )}
    </>
  );
}

function Content({ profile: p, tab }: { profile: Profile; tab: Tab }) {
  function latest(kind: string, fallback: string) {
    const value = p.timeline
      .filter((row) => row.kind === kind)
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
    return value ? value.date.slice(0, 10) + ' · ' + value.text : fallback;
  }
  switch (tab) {
    case 'Maturity':
      return <Milestones profile={p} />;
    case 'Products':
      return (
        <section>
          <h2>Products</h2>
          {p.products.length
            ? p.products.map((item) => (
                <p key={item.revision}>
                  {item.name} · {item.kind} · {item.version ?? 'Version unknown'}
                </p>
              ))
            : 'No products recorded.'}
        </section>
      );
    case 'Engagements':
      return (
        <section>
          <h2>Engagements</h2>
          {p.handoffs.map((h) => (
            <p key={JSON.stringify(h)}>
              {h.test} · {h.progress} · {h.accepted.slice(0, 10)} ·{' '}
              {h.independent
                ? 'Independent operation verified'
                : 'Independent operation unverified'}
            </p>
          ))}
        </section>
      );
    case 'Sentiment':
      return (
        <section>
          <h2>Sentiment</h2>
          <p>{latest('sentiment', 'No sentiment recorded for this period.')}</p>
        </section>
      );
    case 'Timeline':
      return (
        <section>
          <h2>Timeline</h2>
          {p.timeline.map((item) => (
            <p key={JSON.stringify(item)}>
              {item.date.slice(0, 10)} · {item.text}{' '}
              {item.historicalRule && `(Historical · ${item.historicalRule})`}
            </p>
          ))}
        </section>
      );
    default:
      return (
        <div className="overview">
          <section>
            <h2>Customer Health</h2>
            <p>{latest('health', 'Not assessed')}</p>
          </section>
          <section>
            <h2>Workload Maturity</h2>
            <p>
              {p.track} · {p.stage === null ? 'No Verified Stage' : `Stage ${p.stage}`}
            </p>
            <p>Operator · {p.operators.join(', ') || 'Unknown'}</p>
            <p>
              {p.period.from.slice(0, 10)} – {p.period.to.slice(0, 10)}
            </p>
            {p.measures.map((m) => (
              <p key={m.revision + m.from}>
                {m.definition} · {m.baseline} → {m.observed} {m.unit} · {m.population}
              </p>
            ))}
          </section>
          <section>
            <h2>Product Adoption</h2>
            <p>{p.products.map((item) => item.name).join(', ') || 'No products recorded.'}</p>
          </section>
          <section>
            <h2>Services Engagements</h2>
            <p>{p.handoffs.map((item) => item.progress).join(', ') || 'No delivery recorded.'}</p>
          </section>
          <section>
            <h2>Customer Sentiment</h2>
            <p>{latest('sentiment', 'No sentiment recorded for this workload.')}</p>
          </section>
          <section>
            <h2>Next Milestone</h2>
            <p>{p.milestones.find((m) => m.next)?.next ?? 'Unknown'}</p>
          </section>
        </div>
      );
  }
}

export function Profiles({
  adapter,
  detail,
  prepareReview,
}: {
  adapter?: ViewAdapter;
  detail: boolean;
  prepareReview?: (text: string) => void;
}) {
  const [screen, set] = useState<Screen | null>();

  const [currentTab, changeTab] = useState<Tab>();
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!adapter) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]);
    const clear = () => {
      controller.abort();
      if (container.current) container.current.hidden = true;
      set(undefined);
    };
    const resume = (event: PageTransitionEvent) => {
      if (event.persisted) location.reload();
    };
    window.addEventListener('pagehide', clear);
    window.addEventListener('pageshow', resume);
    read(adapter, signal, detail).then(
      (value) => {
        if (!controller.signal.aborted)
          set(signal.aborted || (currentTab && value?.tab !== currentTab) ? null : value);
      },
      () => {
        if (!controller.signal.aborted) set(null);
      },
    );
    return () => {
      controller.abort();
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('pageshow', resume);
    };
  }, [adapter, detail, currentTab]);
  if (!adapter || screen === null)
    return (
      <section className="profiles">
        <p>Customer Profiles unavailable.</p>
        {adapter && (
          <button
            type="button"
            onClick={() => {
              location.reload();
            }}
          >
            Retry
          </button>
        )}
        <a href="/">Chat Home</a>
      </section>
    );
  if (!screen)
    return (
      <p className="profiles" role="status">
        Loading…
      </p>
    );
  const { selected, items, tab, result } = screen;
  return (
    <div ref={container} className="profiles">
      {selected && result ? (
        <>
          <a
            className="ceBack"
            href={directory + '?return=' + encodeURIComponent(selected.selection)}
          >
            <Icon name="back" /> Customer Profiles
          </a>
          <h1>{selected.customer}</h1>
          <label>
            Workload{' '}
            <select
              value={selected.selection}
              onChange={(event) => {
                const next = items.find((item) => item.selection === event.currentTarget.value);
                if (next) location.assign(link(next, tab));
              }}
            >
              {items
                .filter((item) => item.group === selected.group)
                .map((item) => (
                  <option key={item.selection} value={item.selection}>
                    {item.label}
                  </option>
                ))}
            </select>
          </label>
          <nav
            aria-label="Profile sections"
            ref={(el) => {
              if (el && tab === 'Engagements')
                el.querySelector('[aria-current="page"]')?.scrollIntoView({
                  block: 'nearest',
                  inline: 'nearest',
                });
            }}
          >
            {tabs.map((name) => (
              <button
                type="button"
                aria-current={tab === name ? 'page' : undefined}
                onClick={() => {
                  if (name === tab) return;
                  history.replaceState(history.state, '', link(selected, name) + location.hash);
                  set(undefined);
                  changeTab(name);
                }}
                key={name}
              >
                <Icon name={sectionIcons[name]} />
                {name}
              </button>
            ))}
          </nav>
          {tab === 'Engagements' && (
            <section className="ceProfile">
              <header className="ceBetween">
                <h2>
                  <Icon name="engagements" />
                  Services Engagements
                </h2>
                {screen.engagements && <small>Active {screen.engagements.length}</small>}
              </header>
              {screen.engagements?.length ? (
                screen.engagements.map((row) => (
                  <article key={row.selection}>
                    <div className="ceBetween">
                      <a
                        href={
                          '/engagement-details?' + new URLSearchParams({ selection: row.selection })
                        }
                      >
                        {row.title}
                      </a>
                      <EngagementStatus health={row.health} />
                    </div>
                    <p>{row.summary}</p>
                    <div className="ceBetween ceProfileByline">
                      <small className="ceBy">
                        <Avatar name={row.lead} />
                        {row.lead} · {row.team} · <ShortDate value={row.day} />
                      </small>
                      {row.day && (
                        <a
                          aria-label={'Latest report for ' + row.title}
                          href={
                            '/engagement-details?' +
                            new URLSearchParams({ selection: row.selection }) +
                            '#latest-report'
                          }
                        >
                          <Icon name="file" />
                          Latest report
                        </a>
                      )}
                    </div>
                  </article>
                ))
              ) : (
                <p>
                  {screen.engagements
                    ? 'No current engagements.'
                    : 'Current engagements unavailable.'}
                </p>
              )}
              {'engagements' in result &&
                result.followUps?.map((group) => (
                  <article key={group.title}>
                    <h3>{group.title} · Post-transfer reviews</h3>
                    <ReviewDates
                      reviews={group.reviews}
                      customer={selected.customer}
                      title={group.title}
                      prepareReview={prepareReview}
                    />
                  </article>
                ))}
            </section>
          )}
          {'engagements' in result ? null : 'delivery' in result && result.delivery.length ? (
            <section>
              <h2>Recovery</h2>
              {result.delivery.map((d) => (
                <p key={JSON.stringify(d)}>
                  {d.status} · {d.observedAt.slice(0, 10)} · {d.proofNeeded}
                </p>
              ))}
            </section>
          ) : 'profile' in result && result.profile ? (
            <Content profile={result.profile} tab={tab} />
          ) : (
            <p>Incomplete evidence for this workload.</p>
          )}
        </>
      ) : (
        <Directory items={items} />
      )}
    </div>
  );
}
