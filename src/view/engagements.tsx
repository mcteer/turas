'use client';
import { useEffect, useRef, useState } from 'react';
import type {
  EngagementDetail,
  EngagementSummary,
  EntryInput,
  ListPosition,
  ViewAdapter,
} from './contracts';

import { Icon } from './sidebar';

const statuses = ['All', 'On Track', 'At Risk', 'Blocked', 'My Engagements'] as const;
const columns = ['Customer', 'Status', 'Progress', 'Latest Engineer Update'] as const;
const tones = ['', 'ceGood', 'ceCaution', 'ceBlocked', 'ceMine'];
export function day(value: string | null, compact = false) {
  return value
    ? new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        year: compact ? undefined : 'numeric',
        timeZone: 'UTC',
      }).format(new Date(value))
    : 'Unavailable';
}
export function ShortDate({ value }: { value: string | null }) {
  return value ? (
    <time dateTime={value} title={day(value)}>
      {day(value, true)}
    </time>
  ) : (
    <>Unavailable</>
  );
}
type Draft = (text: string) => void;

function reviewSubject(customer: string, title: string) {
  // Do not let customer text supply separators in the explicit command syntax.
  if ([customer, title].some((value) => !value.trim() || /[/:|\r\n]/u.test(value))) return null;
  const subject = customer.trim() + ' / ' + title.trim();
  return subject.length <= 1500 ? subject : null;
}

export function ReviewDates({
  reviews,
  customer,
  title,
  prepareReview,
}: {
  reviews: NonNullable<EngagementDetail['reviews']>;
  customer: string;
  title: string;
  prepareReview?: Draft;
}) {
  const subject = reviewSubject(customer, title);
  return (
    <ol>
      {reviews.map((review) => (
        <li key={`${review.days}-${review.due}`}>
          Day {review.days} · <time dateTime={review.due}>{day(review.due)}</time> · {review.state}
          {review.outcome === 'corrective'
            ? ' · Corrective action required'
            : review.outcome === 'independent'
              ? ' · Independent operation verified'
              : review.outcome === 'unknown'
                ? ' · Evidence incomplete'
                : null}
          {subject && (review.state === 'due' || review.state === 'overdue') && (
            <div>
              <button
                type="button"
                className="ceButton"
                disabled={!prepareReview}
                onClick={() =>
                  prepareReview?.('Review outcome for ' + subject + ': ' + review.due + ' | ')
                }
              >
                Review day {review.days} in Turi
              </button>
              <small>
                Enter the evidence revision. For corrective action, append | due date | action.
              </small>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}
export function Avatar({ name }: { name: string }) {
  const initials = name
    .trim()
    .split(/\s+/u)
    .slice(0, 2)
    .map((part) => Array.from(part)[0])
    .join('')
    .toUpperCase();
  return (
    <span className="cePerson" aria-hidden="true">
      {initials}
    </span>
  );
}
export function Status({ health }: { health: EngagementSummary['health'] }) {
  return (
    <span className={`ceFlag ${health ? tones[statuses.indexOf(health)] : ''}`}>
      <i />
      {health ?? 'Unknown'}
    </span>
  );
}
function Meter({ value }: { value: number | null }) {
  if (value === null) return <>Unavailable</>;
  return (
    <div className="ceProgress">
      <progress aria-label="Completion" max="100" value={value} />
      <span>{value}%</span>
    </div>
  );
}
type ReturnState = ListPosition & { selection: string };
function List({
  items,
  saved,
  adapter,
}: {
  items: EngagementSummary[];
  saved?: ReturnState;
  adapter: ViewAdapter;
}) {
  const prior = items.some((row) => row.selection === saved?.selection) ? saved : undefined;
  const searchInput = useRef<HTMLInputElement>(null);
  const target = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (!prior || !target.current) return;
    target.current.focus({ preventScroll: true });
    target.current.closest('#portfolio')?.scrollTo(0, prior.scroll);
  }, [prior]);
  const [search, query] = useState(prior?.search ?? '');
  const [team, choose] = useState<ListPosition['team']>(prior?.team ?? 'All');
  const [tab, select] = useState<(typeof statuses)[number]>(prior?.tab ?? 'All');
  const [order, sort] = useState<Pick<ListPosition, 'key' | 'direction'>>({
    key: prior?.key ?? 3,
    direction: prior?.direction ?? -1,
  });
  const base = items.filter(
    (row) =>
      (team === 'All' || row.team === team) &&
      [row.customer, row.title, row.lead, row.team]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  const matches = (row: EngagementSummary, filter: typeof tab) =>
    filter === 'All' || filter === row.health || (filter === 'My Engagements' && row.assigned);
  const value = (row: EngagementSummary) =>
    [row.customer, row.health ? statuses.indexOf(row.health) : null, row.percent, row.day][
      order.key
    ];
  const rows = base
    .filter((row) => matches(row, tab))
    .sort((a, b) => {
      const x = value(a),
        y = value(b);
      if (x === null && y !== null) return 1;
      if (y === null && x !== null) return -1;
      const diff =
        typeof x === 'string' && typeof y === 'string'
          ? x.localeCompare(y, 'en')
          : typeof x === 'number' && typeof y === 'number'
            ? x - y
            : 0;
      return diff * order.direction || a.selection.localeCompare(b.selection, 'en');
    });
  const latest = items
    .map((r) => r.day)
    .filter((d): d is string => !!d)
    .sort()
    .at(-1);
  return (
    <>
      <div className="ceHeading">
        <h1>Current Engagements</h1>
        <span className="ceAsOf">{latest && `As of ${day(latest)}`}</span>
      </div>
      <div className="ceTools">
        <fieldset id="ceTabs" aria-label="Engagement Filters">
          {statuses.map((name, i) => (
            <button
              type="button"
              className={tones[i]}
              key={name}
              onClick={() => select(name)}
              aria-pressed={tab === name}
            >
              {i > 0 && i < 4 && <i />}
              {name}
              <span>{base.filter((r) => matches(r, name)).length}</span>
            </button>
          ))}
        </fieldset>
        <div className="ceFilters">
          <label className="ceSearch">
            <Icon name="search" />
            <input
              type="search"
              ref={searchInput}
              autoComplete="off"
              aria-label="Search Engagements"
              maxLength={180}
              placeholder="Search"
              value={search}
              onChange={(e) => query(e.target.value)}
            />
          </label>
          <div className="cePick">
            <span className="ci">
              <Icon name="Staffing" />
            </span>
            <select
              aria-label="Delivery Team"
              value={team}
              onChange={(e) =>
                choose(
                  e.target.value === 'Partner'
                    ? 'Partner'
                    : e.target.value === 'FDE'
                      ? 'FDE'
                      : 'All',
                )
              }
            >
              <option value="All">All Teams</option>
              <option>FDE</option>
              <option>Partner</option>
            </select>
            <span className="ci">
              <Icon name="down" />
            </span>
          </div>
        </div>
      </div>
      <div className="ceCompactOrder">
        <small>{latest ? 'As of ' + day(latest) : 'Date unknown'}</small>
        <div className="ceSortChoice">
          <select
            aria-label="Sort engagements"
            value={order.key + ':' + order.direction}
            onChange={(event) => {
              const [key, direction] = event.target.value.split(':');
              sort({ key: Number(key), direction: direction === '1' ? 1 : -1 });
            }}
          >
            {columns.map((label, index) => (
              <optgroup key={label} label={label}>
                <option value={index + ':1'}>{index === 3 ? 'Oldest first' : label + ' ↑'}</option>
                <option value={index + ':-1'}>{index === 3 ? 'Newest first' : label + ' ↓'}</option>
              </optgroup>
            ))}
          </select>
          <Icon name="down" />
        </div>
      </div>
      <div id="ceResult" role="status">
        {rows.length} {rows.length === 1 ? 'engagement' : 'engagements'}
      </div>
      <div className="cePanel" id="ceBody">
        {rows.length ? (
          <table className="ceTable" aria-label="Active Engagements">
            <thead>
              <tr>
                {columns.map((label, i) => (
                  <th
                    key={label}
                    scope="col"
                    aria-sort={
                      order.key === i
                        ? order.direction === 1
                          ? 'ascending'
                          : 'descending'
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      onClick={() =>
                        sort({
                          key: i,
                          direction:
                            i === order.key ? (order.direction === 1 ? -1 : 1) : i === 3 ? -1 : 1,
                        })
                      }
                    >
                      {label} {order.key === i ? (order.direction === 1 ? '↑' : '↓') : '↕'}
                    </button>
                  </th>
                ))}
                <th aria-label="Details" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.selection}>
                  <td>
                    <a
                      className="ceCustomer"
                      ref={row.selection === prior?.selection ? target : undefined}
                      onClick={async (event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                          return;
                        event.preventDefault();
                        const anchor = event.currentTarget;
                        const scroll = Math.max(
                          0,
                          Math.round(anchor.closest('#portfolio')?.scrollTop ?? 0),
                        );
                        const state = {
                          search,
                          team,
                          tab,
                          key: order.key,
                          direction: order.direction,
                          scroll,
                        };
                        try {
                          await adapter(
                            { version: 1, action: 'rememberList', selection: row.selection, state },
                            AbortSignal.timeout(3000),
                          );
                        } catch {
                          // Navigation still reauthorizes the detail when position could not be saved.
                        } finally {
                          if (anchor.isConnected) location.assign(anchor.href);
                        }
                      }}
                      aria-label={`${row.customer} · ${row.title}`}
                      href={`/engagement-details?selection=${encodeURIComponent(row.selection)}`}
                    >
                      <span className="ceLogo">
                        <Avatar name={row.customer} />
                      </span>
                      <span>
                        <strong>{row.customer}</strong>
                        <small>{row.title}</small>
                      </span>
                    </a>
                  </td>
                  <td>
                    <Status health={row.health} />
                  </td>
                  <td>
                    <Meter value={row.percent} />
                  </td>
                  <td>
                    <div className="ceSummary">{row.summary}</div>
                    <div className="ceBy">
                      <Avatar name={row.lead} />
                      {row.lead}
                      <span>·</span>
                      {row.team}
                      <span>·</span>
                      <ShortDate value={row.day} />
                    </div>
                  </td>
                  <td aria-hidden="true">→</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="ceEmpty">
            <h2>No Matching Engagements</h2>
            <button
              type="button"
              onClick={() => {
                query('');
                searchInput.current?.focus();
                choose('All');
                select('All');
                sort({ key: 3, direction: -1 });
              }}
            >
              Clear Filters
            </button>
          </div>
        )}
      </div>
    </>
  );
}
function Detail({
  prepareReview,
  item,
  save,
}: {
  prepareReview?: Draft;
  item: EngagementDetail;
  save: (
    entry: EntryInput,
  ) => Promise<'saved' | 'conflict' | 'pending' | 'invalid' | 'unavailable'>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mode, edit] = useState<'note' | 'activity'>('note');
  const [stale, blockEdits] = useState(false);
  const reload = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (stale) reload.current?.focus();
  }, [stale]);
  const [notice, announce] = useState('');
  const [problem, warn] = useState('');
  const [busy, wait] = useState(false);
  const pending = useRef<EntryInput | null>(null);
  function open(kind: typeof mode) {
    if (stale) return;
    edit(kind);
    warn('');
    announce('');
    requestAnimationFrame(() => {
      dialog.current?.showModal();
      dialog.current?.querySelector('textarea')?.focus();
    });
  }
  async function submit(form: HTMLFormElement) {
    if (busy || stale) return;
    const data = new FormData(form);
    const text = (key: string) => String(data.get(key) ?? '').trim();
    const hours = Number(text('hours')),
      minutes = Number(text('minutes'));
    if (!pending.current) {
      if (
        mode === 'activity' &&
        (!text('work') || hours * 60 + minutes < 1 || hours * 60 + minutes > 1440)
      ) {
        form
          .querySelector<HTMLElement>(
            !text('work') ? '[name=work]' : hours === 24 ? '[name=minutes]' : '[name=hours]',
          )
          ?.focus();
        return warn('Enter the work and a duration between one minute and 24 hours.');
      }
      if (mode === 'note' && !text('text')) {
        form.querySelector('textarea')?.focus();
        return warn('Enter a note.');
      }
      const key = crypto.randomUUID(),
        expected = item.head;
      pending.current =
        mode === 'note'
          ? { action: 'note', key, expected, text: text('text') }
          : {
              action: 'activity',
              key,
              expected,
              day: text('day'),
              hours,
              minutes,
              work: text('work'),
              diagnosis: text('diagnosis'),
              solution: text('solution'),
              result: text('result'),
            };
    }
    wait(true);
    const status = await save(pending.current);
    wait(false);
    if (status === 'pending') return warn('Save unconfirmed. Retry to check the original entry.');
    pending.current = null;
    if (status === 'invalid') return warn('Check the entry and try again.');
    dialog.current?.close();
    if (status === 'saved') {
      form.reset();
      announce(mode === 'note' ? 'Note saved.' : 'Activity saved.');
    } else if (status === 'conflict') {
      blockEdits(true);
      announce('The engagement changed. Reload before editing.');
    }
  }
  const subject = reviewSubject(item.customer, item.title);
  const notes = mode === 'note';
  return (
    <>
      <a className="ceBack" href="/current-engagements">
        <span aria-hidden="true">←</span> Current Engagements
      </a>
      <div className="ceBetween ceReportHeading">
        <div className="ceTitle">
          <span className="ceLogo">
            <Avatar name={item.customer} />
          </span>
          <div>
            <div className="ceTitleLine">
              <h1>
                <a
                  aria-label={`${item.customer} — Open Customer Profile`}
                  href={
                    '/customer-profile-details?' +
                    new URLSearchParams({ selection: item.profile, tab: 'Engagements' })
                  }
                >
                  {item.customer}
                </a>
              </h1>
              <Status health={item.health} />
            </div>
            <p>{item.title}</p>
          </div>
        </div>
        {item.canLog && (
          <button
            type="button"
            className="ceButton ceSave"
            disabled={stale}
            onClick={() => open('activity')}
          >
            <span aria-hidden="true">＋</span> Log Activity
          </button>
        )}
      </div>
      <div role="status">{notice}</div>
      {stale && (
        <button ref={reload} className="ceButton" type="button" onClick={() => location.reload()}>
          Reload engagement
        </button>
      )}
      <section className="ceBand cePanel" aria-label="Engagement Details">
        <div>
          <span>Completion</span>
          <Meter value={item.percent} />
        </div>
        {[
          ['Lead Engineer', item.lead],
          ['Delivery Team', item.team],
          ['Start Date', day(item.start)],
          ['Target Date', day(item.target)],
        ].map(([label, v]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>
              {label === 'Lead Engineer' && <Avatar name={item.lead} />}
              {v}
            </strong>
          </div>
        ))}
      </section>
      <div className="ceDetailGrid">
        <div className="ceStack">
          <section tabIndex={-1} id="latest-report" className="cePanel ceBox">
            <div className="ceBetween">
              <h2>
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M2 12h5l3-9 4 18 3-9h5" />
                </svg>
                Latest Engineer Update
              </h2>
              <small>
                <ShortDate value={item.reportDay} />
              </small>
            </div>
            <p className="ceLead">{item.report}</p>
            {!!item.history?.some((r) => !r.current) && (
              <details>
                <summary>Recent approved updates</summary>
                <ol>
                  {item.history.map((r) => (
                    <li key={r.revision}>
                      <time dateTime={r.day}>{day(r.day)}</time> · {r.health ?? 'Health unknown'} ·{' '}
                      {r.summary}
                    </li>
                  ))}
                </ol>
              </details>
            )}
            {item.coverage && (
              <details>
                <summary>Coverage commitments</summary>
                <p>
                  {item.coverage.own ? 'You are the current ' : 'Current contact role · '}
                  {item.coverage.kind}
                </p>
                <ul>
                  {item.coverage.commitments.map((task) => (
                    <li key={`${task.day}:${task.action}`}>
                      <time dateTime={task.day}>{day(task.day)}</time> · <span>{task.action}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {item.reviews && (
              <details>
                <summary>Post-transfer reviews</summary>
                {item.reviews.length ? (
                  <ReviewDates
                    reviews={item.reviews}
                    customer={item.customer}
                    title={item.title}
                    prepareReview={prepareReview}
                  />
                ) : (
                  <p>No review dates scheduled.</p>
                )}
              </details>
            )}
            {subject && item.reporting?.action === 'submit' && !item.reporting.pending && (
              <details>
                <summary>Submit an update</summary>
                <p>
                  Enter health (On Track, At Risk or Blocked), recovery (open, workaround, exception
                  or verified), summary, blocker and next step. Separate each field with |.
                </p>
                <button
                  className="ceButton"
                  type="button"
                  disabled={stale || !prepareReview}
                  onClick={() => prepareReview?.('Submit report for ' + subject + ': ')}
                >
                  Draft in Turi
                </button>
              </details>
            )}
            {item.reporting?.pending && (
              <details>
                <summary>Pending review · {day(item.reporting.pending.day)}</summary>
                <p>{item.reporting.pending.summary}</p>
                <p>{item.reporting.pending.blocker}</p>
                <p>{item.reporting.pending.next}</p>
                <p>
                  {item.reporting.pending.health} · {item.reporting.pending.recovery}
                </p>
                {subject && item.reporting.action === 'review' && (
                  <>
                    <p>Add your reason in Turi, then confirm the decision.</p>
                    {['Approve', 'Return'].map((verb) => (
                      <button
                        type="button"
                        className="ceButton"
                        key={verb}
                        disabled={stale || !prepareReview}
                        onClick={() => prepareReview?.(verb + ' report for ' + subject + ': ')}
                      >
                        {verb} report
                      </button>
                    ))}
                  </>
                )}
              </details>
            )}
            <p>
              {item.reviewedEffort
                ? `${day(item.reviewedEffort.from)} – ${day(item.reviewedEffort.through)} · ${item.reviewedEffort.minutes} min logged`
                : 'Reviewed effort unknown'}{' '}
              ·{' '}
              {item.commitment === null ? 'Commitment unknown' : `${item.commitment} min committed`}
              <br />
              {item.minutes === null ? 'Lifetime effort unknown' : `${item.minutes} min lifetime`} ·
              {item.context?.forecast ?? 'Forecast unconfirmed'}
            </p>
            {item.blocker && !/^(?:none|no blockers?)[.]?$/i.test(item.blocker.trim()) ? (
              <div className="ceRisk ceBlocked">
                <strong>Blocker</strong>
                <p>{item.blocker}</p>
                <p>{item.recovery}</p>
              </div>
            ) : (
              item.recovery && <p>Next step · {item.recovery}</p>
            )}
          </section>
          <section className="cePanel ceBox">
            <div className="ceBetween ceObjectivesHead">
              <h2>
                <Icon name="tasks" />
                Engagement Objectives
              </h2>
              {item.objectives && (
                <small>
                  {item.objectives.filter((o) => o.complete).length} completed ·{' '}
                  {item.objectives.filter((o) => !o.complete).length} open
                </small>
              )}{' '}
            </div>
            {item.objectives ? (
              <ul className="ceWork">
                {item.objectives.map((o) => (
                  <li key={o.id}>
                    <span
                      role="img"
                      aria-label={o.complete ? 'Complete' : 'Open'}
                      className={o.complete ? 'ceObjective ceDone' : 'ceObjective ceOpen'}
                    >
                      {o.complete && <Icon name="check" />}
                    </span>
                    <div>
                      <strong>{o.title}</strong>
                      <small>{o.owner}</small>
                    </div>
                    <ShortDate value={o.due} />
                  </li>
                ))}
              </ul>
            ) : (
              <p>Unavailable</p>
            )}
            <div className="ceGoal">
              <strong>Target Outcome</strong>
              <p>{item.goal}</p>
              {item.context && (
                <details>
                  <summary>Outcome and recovery evidence</summary>
                  <p>{item.context.outcome}</p>
                  <p>{item.context.source}</p>
                  <p>{item.context.test ?? 'Recovery test unavailable'}</p>
                  <p>
                    {item.context.verified
                      ? 'Customer verified'
                      : 'Independent recovery unverified'}
                  </p>
                  {!item.context.verified && (
                    <p>Verify independent recovery before transferring responsibility.</p>
                  )}
                  {item.context.verified && item.reporting?.action === 'submit' && subject && (
                    <button
                      className="ceButton"
                      type="button"
                      disabled={stale || !prepareReview}
                      onClick={() =>
                        prepareReview?.(
                          'Transfer responsibility for ' + subject + ': accepted handoff',
                        )
                      }
                    >
                      Review transfer in Turi
                    </button>
                  )}
                  <a
                    href={
                      '/customer-profile-details?' +
                      new URLSearchParams({ selection: item.profile, tab: 'Maturity' })
                    }
                  >
                    Review workload maturity
                  </a>
                </details>
              )}
            </div>
          </section>
        </div>
        <div className="ceStack">
          {item.log.length > 0 && (
            <section className="cePanel ceBox">
              <h2>Activity Log</h2>
              {item.log.map((a, i) => (
                <details className="ceHistory" key={a.id} open={i === 0}>
                  <summary>
                    <span>{a.work}</span>
                    <small>
                      {a.author} · <ShortDate value={a.day} /> · {a.minutes} min
                    </small>
                  </summary>
                  {[a.diagnosis, a.solution, a.result].map(
                    (t, i) =>
                      t && (
                        <p key={['Diagnosis', 'Solution', 'Result'][i]}>
                          {['Diagnosis', 'Solution', 'Result'][i]} · {t}
                        </p>
                      ),
                  )}
                </details>
              ))}
            </section>
          )}
          {item.notes && (
            <section className="cePanel ceBox">
              <div className="ceBetween">
                <h2>
                  <Icon name="chat" />
                  Team Notes
                </h2>
                {item.canNote && (
                  <button
                    type="button"
                    className="ceButton"
                    disabled={stale}
                    onClick={() => open('note')}
                  >
                    <Icon name="plus" />
                    Add Note
                  </button>
                )}
              </div>
              {item.notes.map((n) => (
                <article className="ceComment" key={n.id}>
                  <Avatar name={n.author} />
                  <div>
                    <div className="ceBetween">
                      <strong>{n.author}</strong>
                      <small>
                        <ShortDate value={n.day} />
                      </small>
                    </div>
                    <p>{n.text}</p>
                  </div>
                </article>
              ))}
            </section>
          )}
        </div>
      </div>
      <dialog
        className={notes ? 'ceNoteDialog' : 'ceActivityDialog'}
        ref={dialog}
        aria-labelledby="entryTitle"
        onCancel={(e) => {
          if (busy || pending.current) e.preventDefault();
          else e.currentTarget.querySelector('form')?.reset();
        }}
      >
        <form
          key={mode}
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(e.currentTarget);
          }}
        >
          <div className="ceBetween ceDialogContext">
            <span>Current Engagements / Sample Data</span>
            <button
              type="button"
              aria-label="Close dialog"
              disabled={busy || !!pending.current}
              onClick={() => formReset(dialog.current)}
            >
              ×
            </button>
          </div>
          <h2 id="entryTitle">{notes ? 'Add Note' : 'Log Activity'}</h2>
          <p className="ceEntrySubject">
            {!notes && (
              <span className="ceLogo">
                <Avatar name={item.customer} />
              </span>
            )}
            <span>
              {notes ? item.customer : <strong>{item.customer}</strong>} · {item.title}
            </span>
          </p>
          <fieldset disabled={busy || !!pending.current}>
            {notes ? (
              <label>
                Note
                <textarea
                  placeholder="Record a decision, concern, or follow-up…"
                  className="ceNoteText"
                  rows={5}
                  name="text"
                  required
                  maxLength={2000}
                />
              </label>
            ) : (
              <>
                <div className="ceWhen">
                  <label>
                    Activity Date
                    <input
                      aria-label="Activity Date (Work date)"
                      type="date"
                      name="day"
                      required
                      min={item.start}
                      max={item.today}
                      defaultValue={item.today}
                    />
                  </label>
                  <fieldset className="ceTime" aria-labelledby="durationTitle">
                    <span id="durationTitle">Time Spent</span>
                    <div className="ceDuration">
                      <label>
                        <input
                          aria-label="Hours"
                          inputMode="numeric"
                          type="number"
                          name="hours"
                          min="0"
                          max="24"
                          required
                          defaultValue="0"
                        />
                        hr
                      </label>
                      <label>
                        <input
                          aria-label="Minutes"
                          inputMode="numeric"
                          type="number"
                          name="minutes"
                          min="0"
                          max="59"
                          required
                          defaultValue="0"
                        />
                        min
                      </label>
                    </div>
                  </fieldset>
                </div>
                <label>
                  Work Performed
                  <textarea
                    placeholder="What did you work on and why?"
                    name="work"
                    required
                    maxLength={750}
                  />
                </label>
                <label>
                  <span>
                    Issue &amp; Troubleshooting <small>Optional</small>
                  </span>
                  <textarea
                    placeholder="What went wrong? What did you try or rule out?"
                    name="diagnosis"
                    maxLength={3000}
                  />
                </label>
                <label>
                  <span>
                    Solution Implemented <small>Optional</small>
                  </span>
                  <textarea
                    placeholder="Describe the changes you made and how they work."
                    name="solution"
                    maxLength={3000}
                  />
                </label>
                <label>
                  <span>
                    Outcome &amp; Next Steps <small>Optional</small>
                  </span>
                  <textarea
                    placeholder="What did you verify? Include any blockers or follow-up."
                    onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })}
                    name="result"
                    maxLength={3000}
                  />
                </label>
              </>
            )}
          </fieldset>
          <small>Saves to this engagement. Use sample data.</small>
          <p role="alert">{problem}</p>
          <div className={notes ? 'ceActions ceFoot' : 'ceBetween ceActions'}>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (pending.current) {
                  location.reload();
                  return;
                }
                formReset(dialog.current);
              }}
            >
              {pending.current ? 'Reload' : 'Cancel'}
            </button>
            <button type="submit" className="ceButton ceSave" disabled={busy}>
              {problem && pending.current ? 'Check save' : notes ? 'Save Note' : 'Save Activity'}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
function formReset(dialog: HTMLDialogElement | null) {
  dialog?.querySelector('form')?.reset();
  dialog?.close();
}
export function Engagements({
  publicOnly = false,
  adapter,
  detail,
  prepareReview,
}: {
  adapter?: ViewAdapter;
  detail: boolean;
  publicOnly?: boolean;
  prepareReview?: Draft;
}) {
  const [data, set] = useState<EngagementSummary[] | EngagementDetail | null>();
  const prior = useRef<ReturnState | undefined>(undefined);
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!adapter) return;
    const controller = new AbortController();
    lifetime.current = controller;
    const selection = new URLSearchParams(location.search).get('selection') ?? '';
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]);
    adapter(
      detail
        ? { version: 1, action: 'engagement', selection }
        : { version: 1, action: 'engagements' },
      signal,
    ).then(
      (r) => {
        if (controller.signal.aborted) return;
        prior.current = 'engagements' in r ? r.position : undefined;
        set(
          signal.aborted
            ? null
            : detail
              ? 'engagement' in r && r.engagement.selection === selection
                ? r.engagement
                : null
              : 'engagements' in r
                ? r.engagements
                : r.status === 'blocked'
                  ? []
                  : null,
        );
      },
      () => set(null),
    );
    function clear() {
      controller.abort();
      set(null);
    }
    window.addEventListener('pagehide', clear);
    return () => {
      controller.abort();
      window.removeEventListener('pagehide', clear);
    };
  }, [adapter, detail]);
  const showingDetail = detail && !!data;
  useEffect(() => {
    if (showingDetail && location.hash === '#latest-report')
      document.getElementById('latest-report')?.focus();
  }, [showingDetail]);
  if (publicOnly && (!adapter || (Array.isArray(data) && !data.length)) && !detail)
    return (
      <div id="portfolio">
        <div className="ceWrap">
          <div className="ceHeading">
            <h1>Current Engagements</h1>
          </div>
          <div className="ceEmpty">
            <p>This account has no access to engagement records.</p>
            <a href="/customer-profiles">Customer Profiles</a>
          </div>
        </div>
      </div>
    );
  if (!adapter || data === null)
    return (
      <section className="profiles">
        <p>Current Engagements unavailable.</p>
        <a href="/">Chat Home</a>
      </section>
    );
  if (!data) return <p role="status">Loading engagements…</p>;
  return (
    <div id="portfolio">
      <div className="ceWrap">
        {Array.isArray(data) ? (
          <List items={data} saved={prior.current} adapter={adapter} />
        ) : (
          <Detail
            prepareReview={prepareReview}
            item={data}
            save={async (entry) => {
              const controller = lifetime.current;
              if (!controller || controller.signal.aborted) return 'unavailable';
              try {
                const result = await adapter(
                  { version: 1, action: 'saveEntry', selection: data.selection, entry },
                  AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]),
                );
                if (controller.signal.aborted) return 'unavailable';
                if (
                  'engagement' in result &&
                  result.engagement.selection === data.selection &&
                  result.receipt === entry.key
                ) {
                  set(result.engagement);
                  return 'saved';
                }
                if (
                  result.status === 'conflict' ||
                  result.status === 'pending' ||
                  result.status === 'invalid'
                )
                  return result.status;
                set(null);
                return 'unavailable';
              } catch {
                return 'pending';
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
