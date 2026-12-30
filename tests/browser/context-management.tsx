'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReviewRow } from '../../src/server/knowledge-review';
import { Icon } from '../../src/view/sidebar';

function stamp(value: string, year = false) {
  return new Date(value).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    year: year ? 'numeric' : undefined,
    timeZone: 'UTC',
  });
}
type Item = Pick<ReviewRow, 'revision' | 'audience' | 'observed' | 'category' | 'state'> & {
  title: string;
};
type Result = { pending: number; total: number; items: Item[] };
type Session = { subject: string; pending: number };
type Choice = 'approve' | 'return' | 'remove';
const labels = {
  approve: 'Approve Context',
  return: 'Return For Revision',
  remove: 'Remove Context',
  history: 'Record History',
} as const;
async function post<T>(body: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/view', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({ version: 3, ...body }),
    signal,
  });
  if (!response.ok) throw Error('Unavailable');
  const value = await response.json();
  if (!value || value.status === 'blocked') throw Error('Unavailable');
  return value;
}
export function useManager() {
  const [manager, set] = useState<Session>();
  const refresh = useCallback(async () => {
    try {
      const next = await post<Session>({ action: 'context' });
      set(next);
    } catch {
      set(undefined);
    }
  }, []);
  useEffect(() => {
    if (location.port !== '3003') return;
    void refresh();
    window.addEventListener('focus', refresh);
    const clear = () => {
      if (document.hidden) set(undefined);
      else void refresh();
    };
    document.addEventListener('visibilitychange', clear);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', clear);
    };
  }, [refresh]);
  return { manager, set, refresh };
}
export function ContextManagement({
  session,
  update,
}: {
  session: Session;
  update: (value?: Session) => void;
}) {
  const { subject } = session;
  const [tab, setTab] = useState<'pending' | 'reviewed'>('pending');
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState('');
  const [expanded, expand] = useState(false);
  const [page, go] = useState(0);
  const [index, select] = useState(0);
  const [result, list] = useState<Result>();
  const [entry, show] = useState<ReviewRow>();
  const [notice, announce] = useState('');

  const [choice, choose] = useState<Choice | 'history'>();
  const [busy, saving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const search = tab === 'reviewed';
  const idle = search && !Object.values(filters).some(Boolean);
  const invalid = !!(filters.to && filters.from && filters.from > filters.to);
  const request = useCallback(
    <T,>(input: object, signal?: AbortSignal) =>
      post<T>({ action: 'knowledge', request: { version: 1, subject, ...input } }, signal),
    [subject],
  );
  useEffect(() => {
    document.title = 'Context Management · Turas';
    const root = document.querySelector('main.shell');
    root?.setAttribute('data-page', 'context');
    return () => {
      root?.removeAttribute('data-page');
      document.title = 'Turas';
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    show(undefined);
    list(undefined);
    if (idle || invalid) return;
    async function read() {
      const response = await request<Result>({ action: 'list', tab, page, filters }, signal);
      if (signal.aborted) return;
      update({ subject, pending: response.pending });
      if (!response.items.length && page > 0) {
        go(page - 1);
        return;
      }
      list(response);
      const item = response.items[index] ?? response.items[0];
      if (item) {
        const row = await request<ReviewRow>(
          { action: 'inspect', revision: item.revision },
          signal,
        );
        if (!signal.aborted && row.state === item.state) show(row);
      }
    }
    void read().catch(() => {
      if (!signal.aborted) update(undefined);
    });
    return () => controller.abort();
  }, [request, tab, page, index, filters, subject, update, idle, invalid]);
  const change = (next: Record<string, string>) => {
    select(0);
    go(0);
    setFilters(Object.fromEntries(Object.entries(next).filter(([, v]) => v.trim())));
  };
  const open = (action: Choice | 'history') => {
    trigger.current = document.activeElement as HTMLElement;
    choose(action);
    dialog.current?.showModal();
  };
  const decide = async (action: Choice, note: string) => {
    if (!entry || busy) return;
    saving(true);
    try {
      const { key } = await post<{ key: string }>({ action: 'intent', subject });
      const reply = await request<{ status: string }>({
        key,
        action: 'decide',
        revision: entry.revision,
        digest: entry.digest,
        expected: entry.expected,
        audience: entry.audience,
        decision: action,
        note,
      });
      if (reply.status !== 'complete') throw Error('Stale');
      announce(
        {
          approve: 'Context approved.',
          return: 'Returned for revision.',
          remove: 'Context removed.',
        }[action],
      );
    } catch {
      announce('This submission changed or is unavailable. Review the current record.');
    } finally {
      dialog.current?.close();
      saving(false);
      select(0);
      setFilters((prev) => ({ ...prev }));
    }
  };
  const sidebar = document.querySelector('main.shell');
  const header = sidebar?.querySelector('header');
  if (!sidebar || !header) return null;
  return createPortal(
    <section id="contextAdmin" aria-label="Context Management">
      {createPortal(
        <span className="cmCrumb">
          <span>Administration / </span>
          <strong>Context Management</strong>
        </span>,
        header,
      )}
      <div className="ceWrap pfWrap cmWrap">
        <div className="ceHeading">
          <h1>Context Management</h1>
        </div>
        <p className="cmIntro">Review submissions and manage the context Turi can use.</p>
        <div className="pfTools cmTools">
          <fieldset id="cmTabs" aria-label="Context Views">
            {(['pending', 'reviewed'] as const).map((value) => (
              <button
                type="button"
                key={value}
                aria-pressed={tab === value}
                onClick={() => {
                  setTab(value);
                  change({});
                  setDraft('');
                  announce('');
                }}
              >
                {value === 'pending' ? (
                  <>
                    Pending Review <span>{session.pending}</span>
                  </>
                ) : (
                  'Search Context'
                )}
              </button>
            ))}
          </fieldset>
          <form
            className={search ? 'pfControls cmQuery' : 'pfControls'}
            onSubmit={(e) => {
              e.preventDefault();
              change({ ...filters, query: draft });
            }}
          >
            <label className="ceSearch">
              <Icon name="search" />
              <input
                type="search"
                aria-label={search ? 'Search Reviewed Notes' : 'Search Pending Review'}
                placeholder={
                  search ? 'Ask a question or search by keyword' : 'Search pending notes'
                }
                value={draft}
                maxLength={500}
                onChange={(e) => setDraft(e.target.value)}
              />
            </label>
            <button
              className="pfBtn"
              type="button"
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              <Icon name="settings" />
              Filters
            </button>
            {(draft || Object.keys(filters).length > 0) && (
              <button
                type="button"
                onClick={() => {
                  change({});
                  setDraft('');
                }}
              >
                Clear
              </button>
            )}
          </form>
        </div>
        {expanded && (
          <div className="cePanel cmFilters cmAdvanced">
            {Object.entries({
              scope: 'Customer Or Shared',
              category: 'Category',
              ...(search
                ? {
                    product: 'Product',
                    tech: 'Technology',
                    author: 'Contributor',
                    status: 'Status',
                    from: 'Updated From',
                    to: 'Updated Through',
                  }
                : {}),
            }).map(([key, title]) => (
              <label key={key} htmlFor={key}>
                {title}
                {['scope', 'status'].includes(key) ? (
                  <select
                    id={key}
                    value={filters[key] ?? ''}
                    onChange={(e) => change({ ...filters, [key]: e.target.value })}
                  >
                    <option value="">{key === 'scope' ? 'All' : 'Active'}</option>
                    {(key === 'scope'
                      ? ['customer', 'shared']
                      : ['all', 'returned', 'removed', 'replaced', 'suspended']
                    ).map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    placeholder="All"
                    type={key === 'from' || key === 'to' ? 'date' : 'text'}
                    id={key}
                    value={filters[key] ?? ''}
                    onChange={(e) => change({ ...filters, [key]: e.target.value })}
                  />
                )}
              </label>
            ))}
            <button
              type="button"
              className="pfLink"
              onClick={() => change({ query: filters.query ?? '' })}
            >
              Clear Filters
            </button>
          </div>
        )}
        <div className="cmNotice" role="status">
          {notice}
        </div>
        <div id="cmPanels">
          {idle ? (
            <div className="cePanel cmStart">
              <div>
                <h2>Find Customer Or Shared Context</h2>
                <p>
                  Search active notes by topic or use filters to narrow the results. Include removed
                  or returned notes with the Status filter.
                </p>
                <div className="cmExamples">
                  <button
                    type="button"
                    className="cmExample"
                    onClick={() => {
                      setDraft('Procurement');
                      change({ query: 'Procurement' });
                    }}
                  >
                    <Icon name="search" /> Procurement
                  </button>
                </div>
              </div>
            </div>
          ) : invalid ? (
            <h2>Check Date Range</h2>
          ) : !result ? (
            <p>Loading…</p>
          ) : !result.items.length ? (
            <h2>{!search && !session.pending ? 'Review Complete' : 'No Results'}</h2>
          ) : (
            <>
              <div className="cePanel cmList">
                {result.items.map((row, i) => (
                  <button
                    type="button"
                    key={row.revision}
                    className="cmRow"
                    aria-pressed={entry?.revision === row.revision}
                    onClick={() => select(i)}
                  >
                    <span className="cmLine">
                      <strong>{row.audience === 'shared' ? 'Shared' : 'Alder'}</strong>
                      <time dateTime={row.observed}>{stamp(row.observed)}</time>
                    </span>
                    <b>{row.title}</b>
                    <span className="cmMeta">{row.category}</span>
                  </button>
                ))}
                {result.total > 8 && (
                  <div className="cmButtons">
                    <button
                      type="button"
                      disabled={!page}
                      onClick={() => {
                        select(0);
                        go(page - 1);
                      }}
                    >
                      Previous
                    </button>
                    {page + 1} / {Math.ceil(result.total / 8)}
                    <button
                      type="button"
                      disabled={(page + 1) * 8 >= result.total}
                      onClick={() => {
                        select(0);
                        go(page + 1);
                      }}
                    >
                      Next
                    </button>
                  </div>
                )}
              </div>
              {entry && (
                <article className="cePanel cmDetail">
                  <div className="cmContent">
                    <div className="cmLine">
                      <strong>{entry.audience === 'shared' ? 'Shared' : 'Alder'}</strong>
                      <span className={entry.state === 'pending' ? 'cmPill cmPending' : 'cmPill'}>
                        {entry.state[0].toUpperCase() + entry.state.slice(1)}
                      </span>
                    </div>
                    <h2 id="cmTitle">{entry.category}</h2>
                    <div className="cmBy">
                      <span aria-hidden="true">
                        <Icon name="chat" />
                      </span>
                      <div>
                        <b>{entry.author}</b>
                        <small>
                          Observed{' '}
                          <time dateTime={entry.observed}>{stamp(entry.observed, true)}</time>
                        </small>
                      </div>
                    </div>

                    {entry.prior && (
                      <section className="cmOld">
                        <h3>{search ? 'Previous Context' : 'Current Context'}</h3>
                        <p>{entry.prior}</p>
                      </section>
                    )}
                    <section>
                      <h3>{search ? 'Reviewed Context' : 'Proposed Context'}</h3>
                      <p>{entry.body}</p>
                    </section>
                    <details className="cmSource">
                      <summary>
                        <span>
                          <small>Source</small>
                          {entry.support ? 'Supporting context' : 'Submitted note'}
                        </span>
                      </summary>
                      <p>{entry.support ?? entry.body}</p>
                    </details>
                  </div>
                  <div className="cmButtons">
                    {(search
                      ? entry.state === 'active'
                        ? (['history', 'remove'] as const)
                        : (['history'] as const)
                      : (['return', 'approve'] as const)
                    ).map((action) => (
                      <button
                        type="button"
                        className={action === 'approve' ? 'pfBtn pfPrimary' : 'pfBtn'}
                        key={action}
                        onClick={() => open(action)}
                      >
                        {labels[action]}
                      </button>
                    ))}
                  </div>
                </article>
              )}
            </>
          )}
        </div>
        <p className="cmFoot">
          Decisions apply only to context. Engagements, product feedback and other source records
          stay intact.
        </p>
      </div>
      <dialog
        ref={dialog}
        aria-labelledby="context-heading"
        onClose={() => {
          choose(undefined);
          trigger.current?.focus();
        }}
      >
        {choice && entry && (
          <form
            id="cmForm"
            onSubmit={(event) => {
              event.preventDefault();
              if (choice === 'history') return;
              const field = event.currentTarget.elements.namedItem('reason') as HTMLTextAreaElement;
              if (choice !== 'approve' && !field.value.trim()) {
                field.setCustomValidity('Enter a reason.');
                field.reportValidity();
                return;
              }
              void decide(choice, field.value.trim());
            }}
          >
            <div className="cmDialogBar">
              Context Management / Sample Data
              <button
                type="button"
                aria-label="Close dialog"
                disabled={busy}
                onClick={() => dialog.current?.close()}
              >
                <Icon name="close" />
              </button>
            </div>
            <h2 id="context-heading">{labels[choice]}</h2>
            <strong>
              {entry.audience === 'shared' ? 'Shared' : 'Alder'} · {entry.category}
            </strong>
            {choice !== 'history' && (
              <p>
                {choice === 'return'
                  ? `Record the changes needed from ${entry.author}. This submission will stay out of active context. No message will be sent.`
                  : choice === 'remove'
                    ? 'Turi will stop using this note. The source record and decision history will remain intact.'
                    : entry.audience === 'shared'
                      ? 'Turi can use this note as shared context.'
                      : 'Turi can use this context for Alder only.'}
              </p>
            )}
            <blockquote>{entry.body}</blockquote>
            {choice === 'history' ? (
              <div className="cmTimeline">
                <ol>
                  {entry.history.map((event) => (
                    <li key={event.revision + event.at}>
                      <b>{event.action}</b> {event.reason}{' '}
                      <small>
                        <time dateTime={event.at}>{stamp(event.at, true)}</time>
                      </small>
                    </li>
                  ))}
                </ol>
              </div>
            ) : (
              <label>
                {choice === 'approve'
                  ? 'Review Note · Optional'
                  : choice === 'return'
                    ? 'Requested Changes'
                    : 'Reason For Removal'}
                <textarea
                  placeholder={
                    choice === 'remove'
                      ? 'What is out of date or incorrect?'
                      : choice === 'approve'
                        ? 'What did you verify?'
                        : 'What should the contributor clarify?'
                  }
                  name="reason"
                  maxLength={800}
                  rows={3}
                  required={choice !== 'approve'}
                  onChange={(e) => e.target.setCustomValidity('')}
                />
              </label>
            )}
            <div className="cmButtons">
              <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>
                Cancel
              </button>
              {choice !== 'history' && (
                <button
                  type="submit"
                  className={choice === 'remove' ? 'pfBtn cmRemove' : 'pfBtn pfPrimary'}
                  disabled={busy}
                >
                  {labels[choice]}
                </button>
              )}
            </div>
          </form>
        )}
      </dialog>
    </section>,
    sidebar,
  );
}
