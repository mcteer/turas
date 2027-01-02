'use client';
import { type ReactNode, useEffect, useRef, useState } from 'react';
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
function link(item: Tile, tab: Tab) {
  return '/customer-profile-details?' + new URLSearchParams({ selection: item.selection, tab });
}
async function read(
  adapter: ViewAdapter,
  signal: AbortSignal,
  detail: boolean,
  connected: boolean,
): Promise<Screen | null> {
  const items: Tile[] = [];
  let cursor: string | undefined;
  do {
    const result = await adapter(
      {
        version: 1,
        action: 'directory',
        ...(!detail && adapter.assessedDirectory ? { assessed: true as const } : {}),
        ...(cursor ? { cursor } : {}),
      },
      signal,
    );
    if (
      !('items' in result) ||
      result.status !== 'complete' ||
      (result.cursor && !result.items.length)
    )
      return null;
    items.push(...result.items);
    if (
      items.length > (adapter.assessedDirectory ? 20 : 100) ||
      new Set(items.map((i) => i.selection)).size !== items.length
    )
      return null;
    cursor = result.cursor;
  } while (cursor && !signal.aborted);
  if (signal.aborted) return null;
  if (!detail) return { items, tab: 'Overview' };
  const params = new URLSearchParams(location.search);
  const selected = items.find((i) => i.selection === params.get('selection'));
  const tab = tabs.find((t) => t === (params.get('tab') ?? 'Overview'));
  if (!selected || !tab) return null;
  const now = Date.now();
  const period = adapter.profilePeriod ?? {
    from: new Date(now - 90 * 86400000).toISOString(),
    to: new Date(now).toISOString(),
  };
  const request = { version: 1, action: 'profile', selection: selected.selection, period } as const;
  const [result, active] = await Promise.all([
    adapter({ ...request, tab }, signal),
    connected && tab === 'Overview'
      ? adapter({ ...request, tab: 'Engagements' }, signal)
      : undefined,
  ]);
  if (
    active &&
    (!('engagements' in active) ||
      active.status !== 'complete' ||
      active.engagements.some((row) => row.profile !== selected.selection))
  )
    return null;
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
  // Detail data has been reauthorized since the directory request.
  const health = 'profile' in result ? result.profile?.healthHistory?.at(-1)?.score : undefined;
  return {
    items,
    selected: { ...selected, health },
    tab,
    result,
    engagements: active?.engagements,
  };
}

function Mark({ name }: { name: string }) {
  return (
    <span className="cpMark" aria-hidden="true">
      {name === 'Notion' ? (
        <svg aria-hidden="true" viewBox="0 0 100 106" fill="none">
          <path
            d="M6 7L72 2Q76 2 79 4L96 16Q99 18 99 23V94Q99 100 93 100L27 104Q22 105 18 100L3 81Q1 79 1 75V13Q1 8 6 7Z"
            fill="#111"
          />
          <path
            d="M9 11L73 6L90 18L24 22Z M24 27L94 22V95L24 99Z"
            fill="white"
            strokeLinejoin="round"
            stroke="white"
            strokeWidth="1.2"
          />
          <path
            d="M32 40Q32 36 36 36L53 35L77 71V39L70 39Q70 34 74 34L89 33V37L85 39V87L76 89Q72 89 70 85L46 48V84L54 84Q54 89 48 89L32 90V86L38 84V41Z"
            fill="#111"
          />
        </svg>
      ) : (
        name
          .split(/\s+/)
          .slice(0, 2)
          .map((word) => word[0])
          .join('')
          .toUpperCase()
      )}
    </span>
  );
}
function DateStamp({ date }: { date?: string }) {
  if (!date || !Number.isFinite(Date.parse(date))) return null;
  return (
    <time className="ceAsOf" dateTime={date}>
      <svg
        aria-hidden="true"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
      >
        <rect x="3" y="5" width="18" height="16" rx="3" />
        <path d="M7 3v5m10-5v5M3 11h18" />
      </svg>
      {new Date(date).toLocaleDateString('en-US', {
        timeZone: 'UTC',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })}
    </time>
  );
}
function Health({ item }: { item: Tile }) {
  const band = healthBand(item.health);
  return (
    <span data-health={band} className="ceFlag">
      <i aria-hidden="true" />
      {band}
    </span>
  );
}
export function Directory({
  items,
  date,
  href = link,
  provisional,
}: {
  provisional?: (item: Tile) => string | undefined;
  items: Tile[];
  date?: string;
  href?: (item: Tile, tab: Tab) => string;
}) {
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
    // The return anchor is a focus hint only. Resolve it against this fresh
    // directory and remove it before the user opens a conversation.
    const prior = location.hash.startsWith('#workload-')
      ? location.hash.slice('#workload-'.length)
      : new URLSearchParams(location.search).get('return');
    if (prior) history.replaceState(history.state, '', directory);
    if (prior && items.some((item) => item.selection === prior))
      document.getElementById(prior)?.focus();
  }, [items]);
  return (
    <>
      <div className="ceHeading">
        <h1>Customer Profiles</h1>
        <DateStamp date={date} />
      </div>
      <div className="ceTools">
        <fieldset id="cpTabs" aria-label="Customer Health">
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
        <div className="customerSearch ceFilters">
          <label className="ceSearch">
            <Icon name="search" />
            <input
              type="search"
              autoComplete="off"
              placeholder="Search customers"
              aria-label="Search Customers"
              value={query}
              onChange={(e) => change(e.currentTarget.value)}
            />
          </label>
          <label className="cePick">
            <Icon name="sort" />
            <select
              aria-label="Sort Customers"
              value={sort}
              onChange={(event) => order(event.currentTarget.value)}
            >
              <option value="name">Name A–Z</option>
              <option value="health">Lowest Health</option>
            </select>
          </label>
        </div>
      </div>
      <div className="tiles">
        {visible.map((workloads) => {
          const item = workloads[0];
          return (
            <article className="cpTile" key={item.group}>
              <div className="ceBetween">
                <h2>
                  <Mark name={item.customer} />
                  {item.customer}
                </h2>
                <Health item={item} />
              </div>
              {workloads.map((row) => (
                <a
                  aria-label={[row.customer, row.label, provisional?.(row)]
                    .filter(Boolean)
                    .join(' · ')}
                  id={row.selection}
                  key={row.selection}
                  href={href(row, 'Overview')}
                >
                  <span>
                    {row.label}
                    {row.stage && stages[row.stage - 1] ? ' · Stage ' + row.stage : ''}
                  </span>
                  <strong>
                    {row.stage && stages[row.stage - 1]
                      ? stages[row.stage - 1]
                      : row.stage === null
                        ? 'No Verified Stage'
                        : (provisional?.(row) ?? 'Assessment unavailable')}
                  </strong>
                </a>
              ))}
            </article>
          );
        })}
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

export function ProfileHeader({
  selected,
  tab,
  onTab,
  focusTab,
  date,
  brief,
  children,
}: {
  selected: Tile;
  tab: Tab;
  onTab: (name: Tab) => void;
  focusTab: boolean;
  date?: string;
  brief: ReactNode;
  children: ReactNode;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusTab && active.current?.textContent === tab) active.current.focus();
  }, [focusTab, tab]);
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <a
        className="ceBack"
        href={directory + '#workload-' + encodeURIComponent(selected.selection)}
      >
        <Icon name="back" />
        Customer Profiles
      </a>
      <div className="cpHead ceBetween">
        <div className="cpTitle">
          <Mark name={selected.customer} />
          <div>
            <div className="cpName">
              <h1>{selected.customer}</h1>
              <Health item={selected} />
            </div>
            {children}
          </div>
        </div>
        <div className="cpActions">
          <DateStamp date={date} />
          <button ref={opener} type="button" onClick={() => dialog.current?.showModal()}>
            <Icon name="file" />
            Account Brief
          </button>
        </div>
      </div>
      <dialog ref={dialog} aria-labelledby="briefTitle" onClose={() => opener.current?.focus()}>
        <button
          className="exit"
          type="button"
          aria-label="Close"
          onClick={() => dialog.current?.close()}
        >
          ×
        </button>
        <h2 id="briefTitle">{selected.customer} · Account Brief</h2>
        {brief}
      </dialog>
      <nav
        aria-label="Profile sections"
        ref={(el) => {
          if (el && tab !== 'Overview')
            el.querySelector('[aria-current="page"]')?.scrollIntoView({
              block: 'nearest',
              inline: 'nearest',
            });
        }}
      >
        {tabs.map((name) => (
          <button
            type="button"
            ref={tab === name ? active : undefined}
            aria-current={tab === name ? 'page' : undefined}
            onClick={() => {
              if (name === tab) return;
              onTab(name);
            }}
            key={name}
          >
            <Icon name={sectionIcons[name]} />
            {name}
          </button>
        ))}
      </nav>
    </>
  );
}

export function HealthPanel({ profile, children }: { profile?: Profile; children?: ReactNode }) {
  const [days, range] = useState(90);
  const history = profile?.healthHistory ?? [];
  const end = Date.parse(profile?.period.to ?? '');
  const start = Math.max(Date.parse(profile?.period.from ?? ''), end - days * 86400000);
  const points = history
    .filter(
      (row) =>
        Date.parse(row.date) >= start &&
        Date.parse(row.date) < end &&
        healthBand(row.score) !== 'Health unknown',
    )
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const last = points.at(-1);
  const delta = last && points.length > 1 ? last.score - points[0].score : undefined;
  return (
    <section className="cpHealth">
      <div className="ceBetween">
        <h2>
          <svg
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            aria-hidden="true"
          >
            <path d="M1 12h5l4-10 5 20 3-10h5" />
          </svg>
          Customer Health
        </h2>
        {history.length > 0 && (
          <select
            value={days}
            aria-label="Health history"
            onChange={(event) => range(Number(event.currentTarget.value))}
          >
            {[30, 60, 90].map((n) => (
              <option key={n} value={n}>
                Last {n} days
              </option>
            ))}
          </select>
        )}
      </div>
      {last ? (
        <div className="ceBetween">
          <div>
            <strong>{last.score}</strong> / 100
            <p>
              {last.date.slice(0, 10)} · {healthBand(last.score)}
            </p>
          </div>
          {points.length > 1 && (
            <svg role="img" aria-label="Health history" viewBox="0 0 300 110" width="56%">
              <title>{points.map((p) => p.date.slice(0, 10) + ' · ' + p.score).join(', ')}</title>
              <polyline
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                points={points
                  .map(
                    (p) =>
                      ((Date.parse(p.date) - start) / (end - start)) * 300 + ',' + (105 - p.score),
                  )
                  .join(' ')}
              />
            </svg>
          )}
        </div>
      ) : (
        <p>Health history unavailable</p>
      )}
      {delta !== undefined && (
        <small>
          {delta > 0 ? '+' : ''}
          {Number(delta.toFixed(2))} points since {points[0].date.slice(0, 10)}
        </small>
      )}
      {children}
    </section>
  );
}
export function ProductPanel({
  products,
  open,
}: {
  // Public reports can supply names only. Numeric readings require the scoped profile.
  products: readonly string[] | Profile['products'];
  open?: () => void;
}) {
  return (
    <section className="cpAdoption">
      <div className="ceBetween">
        <h2>
          <Icon name="products" /> Product Adoption <small>{products.length}</small>
        </h2>
        {open && (
          <button type="button" onClick={open}>
            View all
          </button>
        )}
      </div>
      {products.length ? (
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th>Primary Use Case</th>
              <th>Adoption</th>
            </tr>
          </thead>
          <tbody>
            {products.map((item) =>
              typeof item === 'string' ? (
                <tr key={item}>
                  <th scope="row">{item}</th>
                  <td>Awaiting verification</td>
                  <td>Provisional</td>
                </tr>
              ) : (
                <tr key={item.name}>
                  <th scope="row">{item.name}</th>
                  <td>{item.useCase ?? 'Unknown'}</td>
                  <td>
                    {item.adoption !== undefined &&
                    healthBand(item.adoption) !== 'Health unknown' ? (
                      <>
                        <progress aria-label={item.name} value={item.adoption} max={100} />
                        {item.adoption}%
                      </>
                    ) : (
                      'Unknown'
                    )}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      ) : (
        <p>No reviewed products available.</p>
      )}
    </section>
  );
}
function Content({
  profile: p,
  tab,
  go,
  engagements,
}: {
  engagements?: EngagementSummary[];
  profile: Profile;
  tab: Tab;
  go: (tab: Tab) => void;
}) {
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
                  {[
                    item.name,
                    item.kind,
                    item.version ?? 'Version unknown',
                    item.feature,
                    item.vendor,
                    item.environment,
                    item.entitlement,
                    item.from &&
                      item.from.slice(0, 10) + (item.to ? ' – ' + item.to.slice(0, 10) : ''),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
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
              {[item.owner, item.status, item.due ? 'Due ' + item.due.slice(0, 10) : null]
                .filter(Boolean)
                .join(' · ')}
              {item.historicalRule && `(Historical · ${item.historicalRule})`}
            </p>
          ))}
        </section>
      );
    default:
      return (
        <div className="overview">
          <HealthPanel profile={p}>
            {p.timeline.some((row) => row.kind === 'health') && <p>{latest('health', '')}</p>}
          </HealthPanel>
          <Milestones profile={p} assess={() => go('Maturity')} />
          <ProductPanel products={p.products} open={() => go('Products')} />
          <section>
            <h2>
              <Icon name="engagements" /> Services Engagements
            </h2>
            {engagements?.map((row) => (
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
              </article>
            ))}
            {p.handoffs.length > 0 && <p>{p.handoffs.map((item) => item.progress).join(', ')}</p>}
            {!engagements?.length && !p.handoffs.length && <p>No handoff recorded.</p>}
            <button type="button" className="ceButton" onClick={() => go('Engagements')}>
              View engagements
            </button>
          </section>
          <section>
            <h2>
              <Icon name="sentiment" /> Customer Sentiment
            </h2>
            <p>{latest('sentiment', 'No sentiment recorded for this workload.')}</p>
          </section>
          <section>
            <h2>Workload Maturity</h2>
            {p.account && (
              <p>
                Account · {p.account.lifecycle} · {p.account.footprint} · {p.account.entryMotion} ·{' '}
                {p.account.effectiveFrom.slice(0, 10)}
              </p>
            )}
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
            <h2>Next Milestone</h2>
            <p>{p.milestones.find((m) => m.next)?.next ?? 'Unknown'}</p>
          </section>
        </div>
      );
  }
}

export function Profiles({
  connected = false,
  adapter,
  detail,
  prepareReview,
}: {
  connected?: boolean;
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
    read(adapter, signal, detail, connected).then(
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
  }, [adapter, detail, currentTab, connected]);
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
  const go = (name: Tab) => {
    if (!selected) return;
    history.replaceState(history.state, '', link(selected, name) + location.hash);
    set(undefined);
    changeTab(name);
  };
  return (
    <div ref={container} id="accounts">
      <div className="profiles ceWrap">
        {selected && result ? (
          <>
            <ProfileHeader
              selected={selected}
              tab={tab}
              focusTab={Boolean(currentTab)}
              onTab={go}
              date={'profile' in result ? result.profile?.decidedAt : undefined}
              brief={
                <>
                  <p>
                    {selected.label} · {healthBand(selected.health)}
                  </p>
                  {'profile' in result && result.profile ? (
                    <>
                      <p>Operator · {result.profile.operators.join(', ') || 'Unknown'}</p>
                      <p>
                        {result.profile.products.map((item) => item.name).join(', ') ||
                          'No products recorded.'}
                      </p>
                    </>
                  ) : (
                    <p>Open Overview to review the workload evidence.</p>
                  )}
                </>
              }
            >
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
            </ProfileHeader>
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
                            '/engagement-details?' +
                            new URLSearchParams({ selection: row.selection })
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
              <Content
                engagements={screen.engagements}
                go={go}
                profile={result.profile}
                tab={tab}
              />
            ) : (
              <p>Incomplete evidence for this workload.</p>
            )}
          </>
        ) : (
          <Directory items={items} />
        )}
      </div>
    </div>
  );
}
