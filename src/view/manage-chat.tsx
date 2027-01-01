import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { historyRequest } from './conversation';
import { useResearchLease } from './public-reports';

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

export function ReviewSources({
  close,
  updated,
  binding,
}: {
  binding: string;
  close: () => void;
  updated: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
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
    set(undefined);
    status(command ? 'Checking the decision…' : 'Loading sources…');
    try {
      if (command) {
        await historyRequest(command, request.signal, binding);
        if (request.signal.aborted || document.hidden) return;
        updated();
      }
      const data = await historyRequest({ action: 'queue' }, request.signal, binding);
      if (!request.signal.aborted && !document.hidden) {
        set(data);
        status(data.queue?.length ? '' : 'No current sources.');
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
  const visible = rows.filter(
    (row) =>
      (row.organization + ' ' + row.source).toLowerCase().includes(filter.toLowerCase()) &&
      (category === 'All' ||
        category === (row.id ? 'Pending review' : row.finding ? 'Reviewed' : 'Unverified')) &&
      (!until || row.review_by.slice(0, 10) <= until),
  );
  const initial = useEffectEvent(() => load());
  const dismiss = useEffectEvent(close);
  useEffect(() => {
    ref.current?.showModal();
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
  return (
    <dialog
      className="cpAccount manageChat sourceReview"
      ref={ref}
      aria-label="Context Management"
      onClose={close}
    >
      <div className="ceBetween">
        <h2>Context Management</h2>
        <button type="button" onClick={close}>
          Close
        </button>
      </div>
      <p>
        Verify the publisher, date, Vercel customer relationship and product use independently
        before approving. A mention alone is insufficient.
      </p>
      <input
        type="search"
        aria-label="Search public sources"
        placeholder="Search public sources"
        value={filter}
        onChange={(event) => search(event.target.value)}
      />
      <div className="ceBetween">
        <label>
          Review status
          <select onChange={(event) => choose(event.target.value)} value={category}>
            {['All', 'Pending review', 'Reviewed', 'Unverified'].map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
        <label>
          Review by
          <input type="date" value={until} onChange={(event) => limit(event.target.value)} />
        </label>
      </div>
      <p role="status">
        {notice ||
          visible.length + ' shown · ' + rows.filter((row) => row.id).length + ' pending review'}
      </p>
      {state &&
        visible.map((row) => (
          <section key={row.organization + row.source}>
            <strong>
              {row.organization} ·{' '}
              {row.id ? 'Pending review' : row.finding ? 'Reviewed' : 'Unverified'}
            </strong>
            <p>{row.source}</p>
            <small>
              {row.published ? 'Published ' + row.published + ' · ' : ''}Review by{' '}
              {row.review_by.slice(0, 10)}
            </small>
            <p>{row.finding}</p>
            {row.id && (
              <>
                <p>
                  {row.organization} reported using {row.product}.
                </p>
                <button type="button" onClick={() => decide('approve', row.id)}>
                  Verify and approve
                </button>
                <button type="button" onClick={() => decide('reject', row.id)}>
                  Reject
                </button>
              </>
            )}
            {erase === row.organization + row.source ? (
              <fieldset>
                <legend>Erase this source permanently?</legend>
                <p>
                  Retiring this source removes it, known aliases, vectors and dependent replies for
                  all accounts. It cannot be restored.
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
          </section>
        ))}
    </dialog>
  );
}
