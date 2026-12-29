'use client';
import { useEffect, useRef, useState } from 'react';
import { type Profile, tabs, type ViewAdapter, type ViewResult } from './contracts';
import { Milestones } from './milestones';

type Tile = { selection: string; label: string };
type Tab = (typeof tabs)[number];
type Screen = { items: Tile[]; selected?: Tile; result?: ViewResult; tab: Tab };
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
  if (!('profile' in result || 'delivery' in result)) return null;
  return { items, selected, tab, result };
}

function Directory({ items }: { items: Tile[] }) {
  const [query, change] = useState('');
  const visible = items.filter((i) => i.label.toLowerCase().includes(query.trim().toLowerCase()));
  useEffect(() => {
    const prior = new URLSearchParams(location.search).get('return');
    if (prior) document.getElementById(prior)?.focus();
  }, []);
  return (
    <>
      <h1>Customer Profiles</h1>
      <div className="filters">
        <strong>All · {visible.length}</strong>
        <input
          type="search"
          autoComplete="off"
          placeholder="Search customers"
          aria-label="Search Customers"
          value={query}
          onChange={(e) => change(e.currentTarget.value)}
        />
      </div>
      <div className="tiles">
        {visible.map((item) => (
          <a key={item.selection} id={item.selection} href={link(item, 'Overview')}>
            <h2>{item.label}</h2>
            <span>Review workload →</span>
          </a>
        ))}
      </div>
      {!visible.length && (
        <section>
          <p>No customers match these filters.</p>
          <button type="button" onClick={() => change('')}>
            Clear Filters
          </button>
        </section>
      )}
    </>
  );
}

function Content({ profile: p, tab }: { profile: Profile; tab: Tab }) {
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
          <p>No sentiment recorded for this period.</p>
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
        <>
          <section>
            <h2>Customer Health</h2>
            <p>Not assessed</p>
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
            <p>Next proof · {p.milestones.find((m) => m.next)?.next ?? 'Unknown'}</p>
          </section>
        </>
      );
  }
}

export function Profiles({ adapter, detail }: { adapter?: ViewAdapter; detail: boolean }) {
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
          <a href={directory + '?return=' + encodeURIComponent(selected.selection)}>
            Customer Profiles
          </a>
          <h1>{selected.label}</h1>
          <label>
            Workload{' '}
            <select
              value={selected.selection}
              onChange={(event) => {
                const next = items.find((item) => item.selection === event.currentTarget.value);
                if (next) location.assign(link(next, tab));
              }}
            >
              {items.map((item) => (
                <option key={item.selection} value={item.selection}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <nav aria-label="Profile sections">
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
                {name}
              </button>
            ))}
          </nav>
          {'delivery' in result ? (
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
