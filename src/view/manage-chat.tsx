import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { historyRequest } from './conversation';
import { useResearchLease } from './public-reports';
import { Icon } from './sidebar';

export function ManageChat({
  thread,
  close,
  save,
}: {
  thread: { id: string; title: string; archived: boolean };
  close: () => void;
  save: (command: { action: string; id: string; [k: string]: unknown }) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(thread.title);
  const [confirm, ask] = useState(false);
  const { id, archived } = thread;
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  function send(command: { action: string; [k: string]: unknown }) {
    save({ ...command, id });
    close();
  }
  return (
    <dialog
      className="cpAccount manageChat"
      ref={ref}
      aria-label="Manage Conversation"
      onClose={close}
    >
      <h2>Manage Conversation</h2>
      {confirm ? (
        <>
          <p>Delete this entire conversation? This cannot be undone.</p>
          <button type="button" onClick={() => send({ action: 'erase', confirm: id })}>
            Confirm deletion
          </button>
        </>
      ) : (
        <>
          <label>
            Conversation title
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={80}
            />
          </label>
          <div className="ceBetween">
            <button type="button" onClick={() => send({ action: 'archive', archived: !archived })}>
              {archived ? 'Restore' : 'Archive'}
            </button>
            <button type="button" onClick={() => ask(true)}>
              Delete
            </button>
            <button
              type="button"
              disabled={!title.trim()}
              onClick={() => send({ action: 'rename', title })}
            >
              Save
            </button>
          </div>
        </>
      )}
      <button type="button" onClick={close}>
        Cancel
      </button>
    </dialog>
  );
}

function pendingReviews(state: Awaited<ReturnType<typeof historyRequest>> | undefined) {
  return (
    (state?.queue?.filter((item) => item.id).length ?? 0) +
    (state?.guidance?.filter((item) => !item.series).length ?? 0)
  );
}

export function ReviewSources({
  close,
  inert,
  pendingChanged,
  updated,
  binding,
}: {
  binding: string;
  inert: boolean;
  pendingChanged: (count: number) => void;
  close: () => void;
  updated: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, select] = useState<string>();
  const [filters, expand] = useState(false);
  const [pendingOnly, pendingTab] = useState(true);
  const [state, set] = useState<Awaited<ReturnType<typeof historyRequest>>>();
  const [notice, status] = useState('Loading sources…');
  const [category, choose] = useState('All');
  const [until, limit] = useState('');
  const [erase, confirm] = useState<string>();
  const [filter, search] = useState('');
  const pending = useRef<AbortController | null>(null);
  useResearchLease(state?.revision, close, binding);
  async function load(
    command?:
      | { action: 'publishGuidance' | 'rejectGuidance'; proposal: string; revision: string }
      | { action: 'withdrawGuidance'; proposal: string; revision: string; confirm: string }
      | { action: 'approve' | 'reject'; proposal: string; revision: string }
      | {
          action: 'eraseSource';
          organization: string;
          source: string;
          confirm: string;
          revision: string;
        },
  ) {
    // At most one decision can be outstanding, including the subsequent queue refresh.
    if (pending.current || document.hidden) return;
    const request = new AbortController();
    pending.current = request;
    confirm(undefined);
    pendingChanged(0);
    set(undefined);
    status(command ? 'Checking the decision…' : 'Loading sources…');
    try {
      if (command) {
        await historyRequest(command, request.signal, binding);
        if (request.signal.aborted || document.hidden) return;
        updated();
        if (command.action !== 'eraseSource') pendingTab(true);
        resetChoice();
        choose('All');
      }
      const data = await historyRequest({ action: 'queue' }, request.signal, binding);
      if (!request.signal.aborted && !document.hidden) {
        set(data);
        pendingChanged(pendingReviews(data));
        status(data.queue?.length || data.guidance?.length ? '' : 'No current sources.');
      }
    } catch {
      if (!request.signal.aborted) status('Close and reopen to check the latest decision.');
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }
  function decide(action: 'approve' | 'reject', proposal: string | null) {
    if (proposal && state) void load({ action, proposal, revision: state.revision });
  }
  const rows = state?.queue ?? [];
  const pendingCount = pendingReviews(state);
  const guidance =
    state?.guidance?.filter((item) => {
      if (pendingOnly && item.series) return false;
      if (category !== 'All' && category !== (item.series ? 'Reviewed' : 'Pending review'))
        return false;
      // A publication ballot has no source deadline of its own. URLs can
      // belong to several organizations and cannot establish one.
      if (until) return false;
      return [item.product, item.recommendation, item.excerpt, item.source]
        .join(' ')
        .toLowerCase()
        .includes(filter.toLowerCase());
    }) ?? [];
  function resetChoice() {
    confirm(undefined);
    select(undefined);
  }
  const visible = rows.filter(
    (row) =>
      (!pendingOnly || row.id) &&
      [row.organization, row.source, row.product, row.finding]
        .join(' ')
        .toLowerCase()
        .includes(filter.toLowerCase()) &&
      (category === 'All' ||
        category === (row.id ? 'Pending review' : row.finding ? 'Reviewed' : 'Unverified')) &&
      (!until || row.review_by.slice(0, 10) <= until),
  );
  const initial = useEffectEvent(() => load());
  const dismiss = useEffectEvent(close);
  useEffect(() => {
    heading.current?.focus();
    // A pending queue has no revision lease yet. Close it immediately on tab change.
    const cancel = () => {
      pending.current?.abort();
      pending.current = null;
    };
    const hidden = () => {
      if (!document.hidden) return;
      cancel();
      dismiss();
    };
    document.addEventListener('visibilitychange', hidden);
    if (document.hidden) hidden();
    else void initial();
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      cancel();
    };
  }, []);

  const row = visible.find((item) => item.organization + item.source === selected) ?? visible[0];
  return (
    <section id="contextAdmin" inert={inert} aria-labelledby="context-heading">
      <div className="reviewWrap">
        <h1 id="context-heading" ref={heading} tabIndex={-1}>
          Context Management
        </h1>
        <p>Review submissions and manage the context Turi can use.</p>
        <div className="reviewTools">
          <div>
            <button
              type="button"
              aria-pressed={pendingOnly}
              onClick={() => {
                pendingTab(true);
                choose('All');
                resetChoice();
              }}
            >
              Pending Review <span>{pendingCount}</span>
            </button>
            <button
              type="button"
              aria-pressed={!pendingOnly}
              onClick={() => {
                pendingTab(false);
                resetChoice();
              }}
            >
              Search Context
            </button>
          </div>
          <div>
            <label>
              <Icon name="search" />
              <input
                type="search"
                aria-label="Search public sources"
                placeholder={pendingOnly ? 'Search pending notes' : 'Search public sources'}
                value={filter}
                onChange={(event) => {
                  search(event.target.value);
                  resetChoice();
                }}
              />
            </label>
            <button type="button" aria-expanded={filters} onClick={() => expand(!filters)}>
              Filters
            </button>
          </div>
        </div>
        {filters && (
          <div className="reviewFilters">
            {!pendingOnly && (
              <label>
                Review status
                <select
                  onChange={(event) => {
                    choose(event.target.value);
                    resetChoice();
                  }}
                  value={category}
                >
                  {['All', 'Pending review', 'Reviewed', 'Unverified'].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Review by (sources only)
              <input
                type="date"
                value={until}
                onChange={(event) => {
                  limit(event.target.value);
                  resetChoice();
                }}
              />
            </label>
            <button
              type="button"
              onClick={() => {
                limit('');
                choose('All');
                search('');
                resetChoice();
              }}
            >
              Clear Filters
            </button>
          </div>
        )}
        {state &&
          guidance.map((g) => (
            <section key={g.id} aria-label="Anonymous guidance">
              <h3>
                {g.product} · {g.series ? 'Published' : 'Review technical guidance'}
              </h3>
              {!g.series && (
                <p>
                  {g.timecode} · {g.excerpt}
                </p>
              )}
              <p>{g.recommendation}</p>
              {g.series ? (
                <button
                  type="button"
                  onClick={() => {
                    if (
                      g.series &&
                      window.confirm('Remove this guidance, its vector and its saved answers?')
                    )
                      void load({
                        action: 'withdrawGuidance',
                        revision: state.revision,
                        proposal: g.id,
                        confirm: g.series,
                      });
                  }}
                >
                  Withdraw guidance
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      void load({
                        action: 'rejectGuidance',
                        revision: state.revision,
                        proposal: g.id,
                      })
                    }
                  >
                    Reject guidance
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (
                        window.confirm(
                          'Does the excerpt support this exact de-identified recommendation?',
                        )
                      )
                        void load({
                          action: 'publishGuidance',
                          revision: state.revision,
                          proposal: g.id,
                        });
                    }}
                  >
                    Approve and publish
                  </button>
                </>
              )}
            </section>
          ))}
        {notice ? (
          <p role="status">{notice}</p>
        ) : (
          !row &&
          !guidance.length && (
            <p role="status">
              {pendingOnly && !pendingCount ? 'No pending submissions.' : 'No Results'}
            </p>
          )
        )}
        {state && row && (
          <div className="reviewPanels">
            <section aria-label="Sources" className="reviewList">
              {visible.map((item) => (
                <button
                  type="button"
                  key={item.organization + item.source}
                  aria-pressed={item === row}
                  onClick={() => {
                    confirm(undefined);
                    select(item.organization + item.source);
                  }}
                >
                  <span>
                    <b>{item.organization.slice(0, 1)}</b>
                    {item.organization}
                    <small>{item.published?.slice(0, 10)}</small>
                  </span>
                  <strong>{item.product || item.finding || item.source}</strong>
                  <small>Public research {item.id && <em>Pending</em>}</small>
                </button>
              ))}
            </section>
            <article key={row.organization + row.source}>
              <div className="reviewContent">
                <div className="reviewLine">
                  {row.organization}
                  <span>{row.id ? 'Pending' : row.finding ? 'Reviewed' : 'Unverified'}</span>
                </div>
                <h2>{row.product || 'Public research'}</h2>
                <small>Review by {row.review_by.slice(0, 10)}</small>
                <section>
                  <h3>Current Context</h3>
                  <p>{row.finding || 'No approved finding for this source.'}</p>
                </section>
                {row.id && (
                  <section>
                    <h3>Proposed Context</h3>
                    <p>
                      Proposed product use for {row.organization} — {row.product}.
                    </p>
                  </section>
                )}
                <details open>
                  <summary>
                    Source · {row.published?.slice(0, 10) || 'Publication date unknown'}
                  </summary>
                  <p>{row.source}</p>
                </details>
                {row.id && (
                  <p>
                    Verify the publisher, date, customer relationship and product use before
                    approving.
                  </p>
                )}
              </div>
              <div className="reviewActions">
                {row.id && !erase && (
                  <>
                    <button type="button" onClick={() => decide('reject', row.id)}>
                      Reject
                    </button>
                    <button
                      type="button"
                      className="approve"
                      onClick={() => decide('approve', row.id)}
                    >
                      <Icon name="check" />
                      Verify and approve
                    </button>
                  </>
                )}
                {erase === row.organization + row.source ? (
                  <fieldset>
                    <legend>Erase this source permanently?</legend>
                    <p>
                      Retiring this source removes it, known aliases, vectors and dependent replies
                      for all accounts. It cannot be restored.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        confirm(undefined);
                        void load({
                          action: 'eraseSource',
                          organization: row.organization,
                          source: row.source,
                          confirm: row.source,
                          revision: state.revision,
                        });
                      }}
                    >
                      Confirm erasure
                    </button>
                    <button type="button" onClick={() => confirm(undefined)}>
                      Cancel
                    </button>
                  </fieldset>
                ) : (
                  <button type="button" onClick={() => confirm(row.organization + row.source)}>
                    {row.finding ? 'Retire and erase' : 'Erase source'}
                  </button>
                )}
              </div>
            </article>
          </div>
        )}
        <p className="reviewFoot">
          Confirmed erasure also removes linked research from saved answers.{' '}
          <button type="button" onClick={close}>
            Close
          </button>
        </p>
      </div>
    </section>
  );
}
